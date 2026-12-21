//! Stable, isolated subscription slots. The first slot keeps the existing login.
use serde::Serialize;
use std::path::{Path, PathBuf};

/// The first six slots keep their historical ids and numbers. Slots added later are folders named
/// `account-N` (N >= 7) under `~/.codex-switcher/claude-accounts/`; their number is part of the id,
/// so removing one never renumbers another.
pub const LEGACY_IDS: [&str; 6] = ["default", "secondary", "tertiary", "quaternary", "quinary", "senary"];
const EXTRA_PREFIX: &str = "account-";
const FIRST_EXTRA: u32 = 7;
const LAST_EXTRA: u32 = 99;

#[derive(Serialize, serde::Deserialize)]
pub struct ClaudeAccount {
    pub id: String,
    pub label: String,
    pub config_dir: String,
    /// Short tag (e.g. "IC") and colour ("#2563eb") shown on the card and the widget; set by the user.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, serde::Deserialize)]
pub struct SlotTag { pub tag: String, pub color: String }

fn tags_path(home: &Path) -> PathBuf { home.join(".codex-switcher/claude-tags.json") }

/// 1-3 letters or digits, upper-cased; colour as #rrggbb. Anything else is refused.
fn clean_tag(tag: &str, color: &str) -> Result<SlotTag, String> {
    let tag = tag.trim().to_ascii_uppercase();
    if tag.is_empty() || tag.len() > 3 || !tag.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err("Use 1 to 3 letters or digits for the tag".into());
    }
    let color = color.trim().to_ascii_lowercase();
    if color.len() != 7 || !color.starts_with('#') || !color[1..].bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Use a colour like #2563eb".into());
    }
    Ok(SlotTag { tag, color })
}

/// Saved tags, ignoring any entry that is no longer valid. A missing or unreadable file means no tags.
fn read_tags(home: &Path) -> std::collections::BTreeMap<String, SlotTag> {
    std::fs::read(tags_path(home)).ok()
        .and_then(|raw| serde_json::from_slice::<std::collections::BTreeMap<String, SlotTag>>(&raw).ok())
        .unwrap_or_default().into_iter()
        .filter(|(id, t)| is_slot_id(id) && clean_tag(&t.tag, &t.color).is_ok())
        .collect()
}

fn write_tag(home: &Path, id: &str, tag: Option<SlotTag>) -> Result<(), String> {
    if !is_slot_id(id) { return Err("Unknown Claude account".into()); }
    let mut tags = read_tags(home);
    match tag { Some(t) => { tags.insert(id.into(), t); } None => { tags.remove(id); } }
    let path = tags_path(home);
    std::fs::create_dir_all(path.parent().ok_or("Settings folder unavailable")?).map_err(|_| "Cannot save Claude account tag")?;
    let tmp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let result = std::fs::write(&tmp, serde_json::to_vec_pretty(&tags).map_err(|_| "Cannot encode Claude account tags")?)
        .and_then(|_| std::fs::rename(&tmp, &path)).map_err(|_| "Cannot save Claude account tag".to_string());
    if result.is_err() { let _ = std::fs::remove_file(&tmp); }
    result
}

/// Sets (or, with an empty tag, clears) the tag and colour of one Claude slot.
#[tauri::command]
pub fn set_claude_account_tag(account_id: String, tag: String, color: String) -> Result<(), String> {
    let home = dirs::home_dir().ok_or("Home directory unavailable")?;
    let value = if tag.trim().is_empty() { None } else { Some(clean_tag(&tag, &color)?) };
    write_tag(&home, &account_id, value)
}

/// N for an added slot id `account-N`; strict, so an id can never become an unexpected path.
fn extra_number(id: &str) -> Option<u32> {
    let digits = id.strip_prefix(EXTRA_PREFIX)?;
    if digits.is_empty() || digits.starts_with('0') || !digits.bytes().all(|b| b.is_ascii_digit()) { return None; }
    digits.parse().ok().filter(|n| (FIRST_EXTRA..=LAST_EXTRA).contains(n))
}

fn slots_root(home: &Path) -> PathBuf { home.join(".codex-switcher/claude-accounts") }

/// A syntactically valid slot id (fixed or added). Use `ids()` to know whether it exists.
pub fn is_slot_id(id: &str) -> bool { LEGACY_IDS.contains(&id) || extra_number(id).is_some() }

/// The six fixed slots in their order, then each added `account-N` folder by N.
/// Symlinks and hidden (removed) folders are ignored.
pub fn ids_in(home: &Path) -> Vec<String> {
    let mut extra: Vec<u32> = std::fs::read_dir(slots_root(home)).into_iter().flatten().flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| e.file_name().to_str().and_then(extra_number))
        .collect();
    extra.sort_unstable();
    extra.dedup();
    LEGACY_IDS.iter().map(|id| id.to_string()).chain(extra.into_iter().map(|n| format!("{EXTRA_PREFIX}{n}"))).collect()
}

pub fn ids() -> Vec<String> {
    dirs::home_dir().map(|home| ids_in(&home)).unwrap_or_else(|| LEGACY_IDS.iter().map(|id| id.to_string()).collect())
}

/// Slot identity never follows an inherited CLAUDE_CONFIG_DIR: a Switcher started from a shell
/// that points it at Account 2 or 3 would otherwise give two slots the same login.
fn resolve_root(home: &Path, id: &str) -> Result<PathBuf, String> {
    match id {
        "default" => Ok(home.join(".claude")),
        _ if is_slot_id(id) => Ok(slots_root(home).join(id)),
        _ => Err("Unknown Claude account".into()),
    }
}

/// "Account N" for a slot id, as shown on the cards.
pub fn label_for(id: &str) -> String {
    match LEGACY_IDS.iter().position(|i| *i == id) {
        Some(p) => format!("Account {}", p + 1),
        None => extra_number(id).map_or_else(|| "Claude account".into(), |n| format!("Account {n}")),
    }
}

/// Folder of an existing slot. An added slot must still have its folder, so a stale or
/// made-up id is refused rather than creating a new folder at sign-in.
pub fn config_dir(id: &str) -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or("Home directory unavailable")?;
    let root = resolve_root(&home, id)?;
    if extra_number(id).is_some() && !ids_in(&home).iter().any(|i| i == id) {
        return Err("This Claude account was removed".into());
    }
    Ok(root)
}

pub fn prepare_login_dir(root: &Path) -> Result<(), String> {
    std::fs::create_dir_all(root).map_err(|_| "Cannot create Claude account folder")?;
    #[cfg(unix)] {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(root, std::fs::Permissions::from_mode(0o700))
            .map_err(|_| "Cannot secure Claude account folder")?;
    }
    Ok(())
}

fn account_for(home: &Path, id: &str) -> Result<ClaudeAccount, String> {
    let saved = read_tags(home).remove(id);
    Ok(ClaudeAccount { id: id.into(), label: label_for(id), config_dir: resolve_root(home, id)?.to_string_lossy().into_owned(),
        tag: saved.as_ref().map(|t| t.tag.clone()), color: saved.map(|t| t.color) })
}

#[tauri::command]
pub fn get_claude_accounts() -> Result<Vec<ClaudeAccount>, String> {
    let home = dirs::home_dir().ok_or("Home directory unavailable")?;
    ids_in(&home).iter().map(|id| account_for(&home, id)).collect()
}

/// Creates the next `account-N` folder (private, empty). Its path goes into T3 as the
/// provider's home path before anyone signs in, so no login lands in another slot's folder.
fn add_in(home: &Path) -> Result<ClaudeAccount, String> {
    let root = slots_root(home);
    std::fs::create_dir_all(&root).map_err(|_| "Cannot create Claude accounts folder")?;
    let taken = ids_in(home);
    let n = (FIRST_EXTRA..=LAST_EXTRA).find(|n| {
        let id = format!("{EXTRA_PREFIX}{n}");
        !taken.contains(&id) && std::fs::symlink_metadata(root.join(&id)).is_err()
    }).ok_or("No free Claude account number")?;
    let id = format!("{EXTRA_PREFIX}{n}");
    let slot_dir = root.join(&id);
    std::fs::create_dir(&slot_dir).map_err(|_| "Cannot create Claude account folder")?;
    prepare_login_dir(&slot_dir)?;
    if let Err(e) = crate::skills::provision_claude_slot_skills_in(home, &slot_dir) {
        eprintln!("[ClaudeAccounts] Non-fatal skill provisioning error for {id}: {e}");
    }
    if let Err(e) = seed_claude_settings_in(home, &slot_dir) {
        eprintln!("[ClaudeAccounts] Non-fatal settings seeding error for {id}: {e}");
    }
    account_for(home, &id)
}

const SHARED_SETTINGS_KEYS: [&str; 5] = [
    "advisorModel",
    "hooks",
    "disableClaudeAiConnectors",
    "skillOverrides",
    "permissions",
];

/// Reads the allowlisted shared policy keys from the first configured Claude slot's settings.json
/// (or `~/.codex-switcher/claude-settings-template.json` if present). Never reads credentials or `env`.
fn load_shared_settings_template(home: &Path) -> Option<serde_json::Map<String, serde_json::Value>> {
    let mut candidates = vec![home.join(".codex-switcher/claude-settings-template.json")];
    for id in ids_in(home) {
        if id != "default" {
            candidates.push(slots_root(home).join(&id).join("settings.json"));
        }
    }
    candidates.push(home.join(".claude/settings.json"));

    for path in candidates {
        let Ok(raw) = std::fs::read(&path) else { continue };
        let Ok(serde_json::Value::Object(obj)) = serde_json::from_slice(&raw) else { continue };
        if !obj.get("hooks").is_some_and(|v| v.is_object() && !v.as_object().unwrap().is_empty()) {
            continue;
        }
        let mut template = serde_json::Map::new();
        for key in SHARED_SETTINGS_KEYS {
            if let Some(val) = obj.get(key) {
                template.insert(key.to_string(), val.clone());
            }
        }
        if !template.is_empty() {
            return Some(template);
        }
    }
    None
}

fn hook_commands(rule: &serde_json::Value) -> Vec<String> {
    rule.get("hooks")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|h| h.get("command").and_then(|c| c.as_str()).map(String::from))
                .collect()
        })
        .unwrap_or_default()
}

/// Non-destructively merges allowlisted shared settings into `existing`. Preserves all existing keys.
pub fn merge_shared_claude_settings(
    existing: &mut serde_json::Map<String, serde_json::Value>,
    template: &serde_json::Map<String, serde_json::Value>,
) -> bool {
    let mut changed = false;
    for scalar in ["advisorModel", "disableClaudeAiConnectors"] {
        if !existing.contains_key(scalar) {
            if let Some(val) = template.get(scalar) {
                existing.insert(scalar.to_string(), val.clone());
                changed = true;
            }
        }
    }
    if let Some(serde_json::Value::Object(tpl_ov)) = template.get("skillOverrides") {
        let entry = existing
            .entry("skillOverrides")
            .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
        if let Some(dst_ov) = entry.as_object_mut() {
            for (k, v) in tpl_ov {
                if !dst_ov.contains_key(k) {
                    dst_ov.insert(k.clone(), v.clone());
                    changed = true;
                }
            }
        }
    }
    if let Some(tpl_deny) = template.get("permissions").and_then(|p| p.get("deny")).and_then(|v| v.as_array()) {
        let perms = existing
            .entry("permissions")
            .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
        if let Some(perms_obj) = perms.as_object_mut() {
            let deny = perms_obj
                .entry("deny")
                .or_insert_with(|| serde_json::Value::Array(Vec::new()));
            if let Some(dst_deny) = deny.as_array_mut() {
                for item in tpl_deny {
                    if !dst_deny.contains(item) {
                        dst_deny.push(item.clone());
                        changed = true;
                    }
                }
            }
        }
    }
    if let Some(serde_json::Value::Object(tpl_hooks)) = template.get("hooks") {
        let hooks = existing
            .entry("hooks")
            .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
        if let Some(dst_hooks) = hooks.as_object_mut() {
            for (event, rules_val) in tpl_hooks {
                let Some(tpl_rules) = rules_val.as_array() else { continue };
                let event_arr = dst_hooks
                    .entry(event.clone())
                    .or_insert_with(|| serde_json::Value::Array(Vec::new()));
                if let Some(dst_rules) = event_arr.as_array_mut() {
                    for rule in tpl_rules {
                        let cmds = hook_commands(rule);
                        let present = dst_rules.iter().any(|r| {
                            if !cmds.is_empty() {
                                hook_commands(r) == cmds
                            } else {
                                r == rule
                            }
                        });
                        if !present {
                            dst_rules.push(rule.clone());
                            changed = true;
                        }
                    }
                }
            }
        }
    }
    changed
}

/// Seeds or merges shared Claude settings.json hooks & defaults into `slot_dir` atomically.
pub fn seed_claude_settings_in(home: &Path, slot_dir: &Path) -> Result<bool, String> {
    let Some(template) = load_shared_settings_template(home) else {
        return Ok(false);
    };
    let path = slot_dir.join("settings.json");
    let mut obj = match std::fs::read(&path) {
        Ok(raw) => match serde_json::from_slice::<serde_json::Value>(&raw) {
            Ok(serde_json::Value::Object(map)) => map,
            _ => return Ok(false),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => serde_json::Map::new(),
        Err(_) => return Err("Cannot read Claude settings.json".into()),
    };
    if !merge_shared_claude_settings(&mut obj, &template) {
        return Ok(false);
    }
    let bytes = serde_json::to_vec_pretty(&serde_json::Value::Object(obj))
        .map_err(|_| "Cannot encode Claude settings.json")?;
    let tmp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    use std::io::Write;
    let res = (|| {
        let mut f = opts.open(&tmp).map_err(|_| "Cannot write Claude settings.json")?;
        f.write_all(&bytes).map_err(|_| "Cannot write Claude settings.json")?;
        std::fs::rename(&tmp, &path).map_err(|_| "Cannot replace Claude settings.json")
    })();
    if res.is_err() { let _ = std::fs::remove_file(&tmp); }
    res?;
    Ok(true)
}

/// Parks an added slot: its folder (login included) is renamed to a hidden
/// `.removed-account-N-<time>` folder, never deleted. The six fixed slots cannot be removed.
fn remove_in(home: &Path, id: &str, stamp: &str) -> Result<PathBuf, String> {
    if extra_number(id).is_none() { return Err("Only added Claude accounts (7 and up) can be removed".into()); }
    if !ids_in(home).iter().any(|i| i == id) { return Err("This Claude account was already removed".into()); }
    let root = slots_root(home);
    let parked = root.join(format!(".removed-{id}-{stamp}"));
    std::fs::rename(root.join(id), &parked).map_err(|_| "Cannot remove Claude account folder")?;
    Ok(parked)
}

#[cfg(test)]
pub(crate) fn add_in_for_test(home: &Path) -> Result<ClaudeAccount, String> {
    add_in(home)
}

#[tauri::command]
pub fn add_claude_account() -> Result<ClaudeAccount, String> {
    add_in(&dirs::home_dir().ok_or("Home directory unavailable")?)
}

#[tauri::command]
pub fn remove_claude_account(account_id: String) -> Result<String, String> {
    let home = dirs::home_dir().ok_or("Home directory unavailable")?;
    let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
    remove_in(&home, &account_id, &stamp).map(|p| p.to_string_lossy().into_owned())
}

/// Settings that silently replace the subscription login with an API key or another endpoint.
/// Only the setting names are reported, never their values.
fn override_names(settings: &serde_json::Value) -> Vec<String> {
    let mut names = Vec::new();
    if settings.get("apiKeyHelper").is_some_and(|v| !v.is_null() && v.as_str() != Some("")) {
        names.push("apiKeyHelper".to_string());
    }
    for key in ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"] {
        if settings.pointer(&format!("/env/{key}")).is_some_and(|v| v.as_str().map_or(!v.is_null(), |s| !s.is_empty())) {
            names.push(key.to_string());
        }
    }
    names
}

/// Read-only: which auth-overriding settings this slot's settings.json holds (empty = a plain subscription slot).
#[tauri::command]
pub fn get_claude_auth_overrides(account_id: String) -> Result<Vec<String>, String> {
    let root = config_dir(&account_id)?;
    match std::fs::read(root.join("settings.json")) {
        Ok(raw) => Ok(serde_json::from_slice::<serde_json::Value>(&raw).map(|v| override_names(&v)).unwrap_or_default()),
        Err(_) => Ok(Vec::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn auth_overrides_report_names_only() {
        let s = serde_json::json!({"apiKeyHelper": "/bin/get-key", "env": {"ANTHROPIC_API_KEY": "sk-secret", "ANTHROPIC_BASE_URL": "https://x.example", "FOO": "1", "ANTHROPIC_AUTH_TOKEN": ""}});
        let names = override_names(&s);
        assert_eq!(names, ["apiKeyHelper", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"]);
        assert!(!names.join(" ").contains("sk-secret"));
        assert!(override_names(&serde_json::json!({"env": {"FOO": "1"}, "theme": "dark"})).is_empty());
        assert!(override_names(&serde_json::json!({})).is_empty());
    }
    #[test]
    fn slots_are_fixed_distinct_directories_whatever_the_environment() {
        let home = Path::new("/example");
        assert_eq!(resolve_root(home, "default").unwrap(), home.join(".claude"));
        assert_eq!(resolve_root(home, "secondary").unwrap(), home.join(".codex-switcher/claude-accounts/secondary"));
        assert_eq!(resolve_root(home, "senary").unwrap(), home.join(".codex-switcher/claude-accounts/senary"));
        assert_eq!(resolve_root(home, "account-7").unwrap(), home.join(".codex-switcher/claude-accounts/account-7"));
        for bad in ["../default", "account-07", "account-6", "account-100", "account-", "account-7/..", ".removed-account-7", "Account-7", ""] {
            assert!(resolve_root(home, bad).is_err(), "{bad}");
        }
        // The process environment is not consulted, even when it names another slot.
        std::env::set_var("CLAUDE_CONFIG_DIR", home.join(".codex-switcher/claude-accounts/secondary"));
        let roots: Vec<_> = LEGACY_IDS.iter().map(|id| config_dir(id).unwrap()).collect();
        std::env::remove_var("CLAUDE_CONFIG_DIR");
        assert_eq!(roots[0], dirs::home_dir().unwrap().join(".claude"));
        assert_eq!(roots.iter().collect::<std::collections::HashSet<_>>().len(), LEGACY_IDS.len());
        assert_eq!(label_for("default"), "Account 1");
        assert_eq!(label_for("senary"), "Account 6");
        assert_eq!(label_for("account-12"), "Account 12");
    }
    #[cfg(unix)]
    #[test]
    fn added_slots_keep_their_numbers_and_removal_parks_the_login() {
        use std::os::unix::fs::PermissionsExt;
        let home = std::env::temp_dir().join(format!("switcher-home-{}", uuid::Uuid::new_v4()));
        assert_eq!(ids_in(&home), LEGACY_IDS.map(String::from).to_vec(), "six fixed slots even with no folders");
        let seven = add_in(&home).unwrap();
        assert_eq!((seven.id.as_str(), seven.label.as_str()), ("account-7", "Account 7"));
        let eight = add_in(&home).unwrap();
        assert_eq!(eight.id, "account-8");
        // Stray folders, symlinks and parked slots are not accounts.
        let root = slots_root(&home);
        std::fs::create_dir(root.join("backup")).unwrap();
        std::fs::create_dir(root.join("account-07")).unwrap();
        std::os::unix::fs::symlink(root.join("account-8"), root.join("account-9")).unwrap();
        std::fs::write(root.join("account-8/.credentials.json"), "login").unwrap();
        assert_eq!(ids_in(&home)[6..], ["account-7", "account-8"]);
        assert!(remove_in(&home, "senary", "t").is_err(), "fixed slots stay");
        let parked = remove_in(&home, "account-7", "t").unwrap();
        assert!(parked.ends_with(".removed-account-7-t"));
        assert_eq!(ids_in(&home)[6..], ["account-8"], "8 keeps its number");
        assert!(remove_in(&home, "account-7", "t2").is_err());
        assert_eq!(std::fs::read_to_string(root.join("account-8/.credentials.json")).unwrap(), "login");
        // The freed number is reused; 9 is taken by the symlink, so the next after 7 is 10.
        assert_eq!(add_in(&home).unwrap().id, "account-7");
        assert_eq!(add_in(&home).unwrap().id, "account-10");
        // Tags: validated, upper-cased, cleared with None, and shown on the account.
        assert!(clean_tag("toolong", "#123456").is_err() && clean_tag("a-b", "#123456").is_err() && clean_tag("", "#123456").is_err());
        assert!(clean_tag("MR", "green").is_err() && clean_tag("MR", "#12345g").is_err());
        write_tag(&home, "account-8", Some(clean_tag("mr", "#16A34A").unwrap())).unwrap();
        write_tag(&home, "default", Some(clean_tag("IC", "#2563eb").unwrap())).unwrap();
        assert!(write_tag(&home, "../x", None).is_err());
        let eight = account_for(&home, "account-8").unwrap();
        assert_eq!((eight.tag.as_deref(), eight.color.as_deref()), (Some("MR"), Some("#16a34a")));
        write_tag(&home, "account-8", None).unwrap();
        assert!(account_for(&home, "account-8").unwrap().tag.is_none());
        assert_eq!(account_for(&home, "default").unwrap().tag.as_deref(), Some("IC"));
        assert_eq!(std::fs::metadata(root.join("account-10")).unwrap().permissions().mode() & 0o777, 0o700);
        std::fs::remove_dir_all(home).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn login_folder_is_private_and_existing_contents_survive() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("switcher-claude-{}", uuid::Uuid::new_v4()));
        prepare_login_dir(&root).unwrap();
        std::fs::write(root.join("sentinel"), "original").unwrap();
        prepare_login_dir(&root).unwrap();
        assert_eq!(std::fs::read_to_string(root.join("sentinel")).unwrap(), "original");
        assert_eq!(std::fs::metadata(&root).unwrap().permissions().mode() & 0o777, 0o700);
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[derive(Serialize, serde::Deserialize)]
pub struct HandoffSettings {
    pub version: u8,
    pub enabled: bool,
    pub threshold_remaining: u8,
    pub profiles: Vec<ClaudeAccount>,
}
fn handoff_path() -> Result<PathBuf, String> {
    Ok(dirs::home_dir().ok_or("Home directory unavailable")?.join(".codex-switcher/claude-handoff.json"))
}
#[tauri::command]
pub fn get_claude_handoff_settings() -> Result<HandoffSettings, String> {
    let enabled = match std::fs::read(handoff_path()?) {
        Ok(raw) => serde_json::from_slice::<HandoffSettings>(&raw)
            .map_err(|_| "Cannot read Claude handoff settings")?.enabled,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => return Err("Cannot read Claude handoff settings".into()),
    };
    Ok(HandoffSettings { version: 1, enabled, threshold_remaining: 10, profiles: get_claude_accounts()? })
}
#[tauri::command]
pub fn set_claude_handoff_enabled(enabled: bool) -> Result<HandoffSettings, String> {
    let settings = HandoffSettings { version: 1, enabled, threshold_remaining: 10, profiles: get_claude_accounts()? };
    let path = handoff_path()?;
    let parent = path.parent().ok_or("Claude handoff settings folder unavailable")?;
    prepare_login_dir(parent)?;
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)] {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    use std::io::Write;
    let result = (|| {
        let mut file = options.open(&temp).map_err(|_| "Cannot save Claude handoff settings")?;
        file.write_all(&serde_json::to_vec_pretty(&settings).map_err(|_| "Cannot encode Claude handoff settings")?)
            .map_err(|_| "Cannot save Claude handoff settings")?;
        std::fs::rename(&temp, &path).map_err(|_| "Cannot save Claude handoff settings")
    })();
    if result.is_err() { let _ = std::fs::remove_file(&temp); }
    result?;
    Ok(settings)
}
