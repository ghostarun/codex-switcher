//! Prime each local Claude subscription through its isolated official CLI profile.
use crate::claude_usage::Usage;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, future::Future, path::{Path, PathBuf}, sync::OnceLock};

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct State {
    pub profile_id: String,
    pub label: String,
    pub account: String,
    pub enabled: bool,
    pub status: String,
    pub last_check_at: Option<String>,
    pub last_attempt_at: Option<String>,
    pub last_success_at: Option<String>,
    pub last_error: Option<String>,
    pub reset_at: Option<String>,
}

// These credentials are local profiles, not the paired Codex account pool.
// A secondary PC can hold a Claude login that the primary has never received.
pub fn owns_local_profiles(remote_mode: &str) -> bool {
    !matches!(remote_mode, "client" | "solo")
}
fn state_path(base: &Path, id: &str) -> Result<PathBuf, String> {
    match id {
        "default" => Ok(base.join("claude-priming.json")),
        _ if crate::claude_accounts::is_slot_id(id) => Ok(base.join(format!("claude-priming-{id}.json"))),
        _ => Err("Unknown Claude account".into()),
    }
}
fn path(id: &str) -> Result<PathBuf, String> {
    state_path(&dirs::home_dir().ok_or("Home directory unavailable")?.join(".codex-switcher"), id)
}
fn read(path: &Path) -> Result<State, String> {
    match std::fs::read(path) {
        // An unclean Windows shutdown can leave the renamed file at its size but full of NUL bytes (seen 16 Dec 2026:
        // 8 of 9 files, priming paused for 5 days). Nothing readable was ever on disk, so recover instead of pausing
        // forever, and count it as an attempt at the file's modified time so the 5-hour no-retry rule still holds.
        Ok(bytes) if bytes.iter().all(|b| *b == 0 || b.is_ascii_whitespace()) => {
            let at = std::fs::metadata(path).and_then(|m| m.modified()).ok().map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339());
            Ok(State { status: "recovered".into(), last_attempt_at: at.or_else(|| Some(chrono::Utc::now().to_rfc3339())), ..Default::default() })
        }
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "Cannot read Claude priming state; automatic requests are paused".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(State::default()),
        Err(_) => Err("Cannot read Claude priming state; automatic requests are paused".into()),
    }
}
fn snapshot_for(id: &str) -> State {
    let mut state = path(id).and_then(|p| read(&p)).unwrap_or_else(|error| State { status: "storage_error".into(), last_error: Some(error), ..Default::default() });
    state.profile_id = id.into();
    state.label = format!("Claude {}", crate::claude_accounts::label_for(id));
    state
}
pub fn snapshot() -> State { snapshot_for("default") }
pub fn snapshots() -> Vec<State> {
    crate::claude_accounts::ids().iter().map(|id| snapshot_for(id)).collect()
}
fn save(path: &Path, state: &State) -> Result<(), String> {
    let parent = path.parent().ok_or("Priming state folder unavailable")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        // Flush the data before the rename: without it a power loss can keep the rename but not the bytes.
        { use std::io::Write;
          let mut file = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
          file.write_all(&serde_json::to_vec(state).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
          file.sync_all().map_err(|e| e.to_string())?; }
        std::fs::rename(&tmp, path).map_err(|e| e.to_string())?;
        #[cfg(unix)] { if let Ok(dir) = std::fs::File::open(parent) { let _ = dir.sync_all(); } }
        Ok(())
    })();
    if result.is_err() { let _ = std::fs::remove_file(&tmp); }
    result
}
fn due(usage: &Usage, state: &State, now: i64) -> bool {
    if !usage.session_known || !usage.weekly_available { return false; }
    if usage.session_reset_at.is_none() && usage.session_used_percent != Some(0.0) { return false; }
    let reset = usage.session_reset_at.as_ref().and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()).map(|d| d.timestamp());
    if reset.is_some_and(|r| r > now) || (usage.session_reset_at.is_some() && reset.is_none()) { return false; }
    let last = state.last_attempt_at.as_ref().and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()).map(|d| d.timestamp());
    last.is_none_or(|last| now - last >= 5 * 3600)
}

async fn prime_if_due<F, Fut>(path: &Path, state: &mut State, usage: &Usage, now: chrono::DateTime<chrono::Utc>, send: F) -> Result<bool, String>
where F: FnOnce() -> Fut, Fut: Future<Output = Result<(), String>> {
    state.reset_at = usage.session_reset_at.clone();
    if !due(usage, state, now.timestamp()) {
        state.status = if !usage.weekly_available { "weekly_exhausted" } else if state.last_error.is_some() && state.last_attempt_at.is_some() { "cooldown" } else { "watching" }.into();
        save(path, state)?;
        return Ok(false);
    }
    // Persist an independent reservation before sending, including uncertain failures.
    state.last_error = None;
    state.last_attempt_at = Some(now.to_rfc3339());
    state.status = "sending".into();
    save(path, state)?;
    match send().await {
        Ok(()) => { state.last_success_at = Some(chrono::Utc::now().to_rfc3339()); state.status = "success".into(); }
        Err(error) => { state.status = "failed".into(); state.last_error = Some(error); }
    }
    save(path, state)?;
    Ok(true)
}

pub fn start(store: std::sync::Arc<std::sync::Mutex<crate::account::AccountStore>>, app: tauri::AppHandle) {
    use tauri::Emitter;
    tauri::async_runtime::spawn(async move {
        loop {
            let config = store.lock().ok().map(|s| (s.settings.claude_priming_enabled, owns_local_profiles(&s.settings.remote_mode)));
            if let Some((enabled, owner)) = config {
                check(enabled, owner).await;
                let _ = app.emit("claude-accounts-updated", ());
            }
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        }
    });
}

pub async fn check(enabled: bool, owner: bool) {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    let Ok(_guard) = LOCK.get_or_init(|| tokio::sync::Mutex::new(())).try_lock() else { return; };
    let mut identities = HashSet::new();
    let mut tokens = HashSet::new();
    for id in crate::claude_accounts::ids() {
        if let Err(error) = check_profile(&id, enabled, owner, &mut identities, &mut tokens).await {
            crate::priming_monitor::event(&format!("Claude {}", crate::claude_accounts::label_for(&id)), "storage_error", &error);
        }
    }
}

async fn check_profile(id: &str, enabled: bool, owner: bool, identities: &mut HashSet<String>, tokens: &mut HashSet<Vec<u8>>) -> Result<(), String> {
    let path = path(id)?;
    let root = crate::claude_accounts::config_dir(id)?;
    let mut state = read(&path)?;
    state.profile_id = id.into();
    state.label = format!("Claude {}", crate::claude_accounts::label_for(id));
    let now = chrono::Utc::now();
    let was_enabled = state.enabled;
    state.enabled = enabled;
    if was_enabled == enabled && state.status != "standby" && state.last_check_at.as_ref().and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()).is_some_and(|t| now.timestamp() - t.timestamp() < 60) {
        if state.account.contains('@') { identities.insert(state.account.to_lowercase()); }
        if let Ok(token) = read_token(&root).await { tokens.insert(Sha256::digest(token.as_bytes()).to_vec()); }
        return Ok(());
    }
    state.last_check_at = Some(now.to_rfc3339());
    if !enabled || !owner {
        state.status = if enabled { "standby" } else { "disabled" }.into();
        return save(&path, &state);
    }
    let usage = match crate::claude_usage::get_claude_usage(true, Some(id.into())).await {
        Ok(u) => u,
        Err(error) => {
            state.status = "quota_error".into();
            if state.last_error.as_ref() != Some(&error) { crate::priming_monitor::event(&state.label, "quota_error", &error); }
            state.last_error = Some(error);
            return save(&path, &state);
        }
    };
    if matches!(state.status.as_str(), "quota_error" | "duplicate_account") { state.last_error = None; }
    if state.account != usage.account {
        state = State { profile_id: id.into(), label: state.label.clone(), account: usage.account.clone(), enabled, last_check_at: Some(now.to_rfc3339()), ..Default::default() };
    }
    let token = read_token(&root).await?;
    let identity = usage.account.to_lowercase();
    let duplicate = !tokens.insert(Sha256::digest(token.as_bytes()).to_vec())
        || (identity.contains('@') && !identities.insert(identity));
    if duplicate {
        state.status = "duplicate_account".into();
        state.last_error = Some("This subscription is already managed by the other Claude profile.".into());
        return save(&path, &state);
    }
    let label = state.label.clone();
    let attempted = prime_if_due(&path, &mut state, &usage, now, || async {
        crate::priming_monitor::event(&label, "sending", "Starting this profile's idle 5-hour window with one tool-free Haiku request.");
        send(&root, &token, id).await
    }).await?;
    if attempted {
        match &state.last_error {
            None => crate::priming_monitor::event(&state.label, "success", "Haiku priming request completed. The next quota check verifies the reset deadline."),
            Some(error) => crate::priming_monitor::event(&state.label, "failed", &format!("{error} No blind retry during this 5-hour interval.")),
        }
    }
    Ok(())
}
async fn read_token(root: &Path) -> Result<String, String> {
    let raw = tokio::fs::read(root.join(".credentials.json")).await.map_err(|_| "Claude login unavailable")?;
    let auth: serde_json::Value = serde_json::from_slice(&raw).map_err(|_| "Cannot read Claude login")?;
    auth.pointer("/claudeAiOauth/accessToken").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(String::from).ok_or("No Claude OAuth login".into())
}
/// The official CLI: ~/.local/bin/claude (claude.exe on Windows), else whatever `claude` is on PATH.
/// On Windows also the WinGet link (`winget install Anthropic.ClaudeCode`).
pub(crate) fn claude_binary(home: &Path) -> PathBuf {
    let local = home.join(".local/bin").join(if cfg!(windows) { "claude.exe" } else { "claude" });
    let winget = home.join("AppData/Local/Microsoft/WinGet/Links/claude.exe");
    if local.is_file() { local } else if cfg!(windows) && winget.is_file() { winget } else { PathBuf::from("claude") }
}
fn prime_command(binary: &Path, root: &Path, token: &str, cwd: &Path) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(binary);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    command.current_dir(cwd).kill_on_drop(true).args(["--print", "--model", "haiku", "--effort", "low", "--max-turns", "1", "--output-format", "json", "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--mcp-config", "{\"mcpServers\":{}}", "--setting-sources", "", "--settings", "{\"disableAllHooks\":true}", "--disable-slash-commands", "--system-prompt", "Reply exactly OK.", "Reply exactly OK."])
        .env("CLAUDE_CONFIG_DIR", root).env("CLAUDE_CODE_OAUTH_TOKEN", token).env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
    for key in ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDECODE"] { command.env_remove(key); }
    command
}
async fn send(root: &Path, token: &str, id: &str) -> Result<(), String> {
    let home = dirs::home_dir().ok_or("Home directory unavailable")?;
    let cwd = home.join(".codex-switcher/claude-prime-work").join(id);
    tokio::fs::create_dir_all(&cwd).await.map_err(|e| e.to_string())?;
    let binary = claude_binary(&home);
    let output = tokio::time::timeout(std::time::Duration::from_secs(90), prime_command(&binary, root, token, &cwd).output()).await
        .map_err(|_| "Claude priming timed out; outcome uncertain")?.map_err(|_| "Could not start Claude CLI")?;
    let body: serde_json::Value = serde_json::from_slice(&output.stdout).map_err(|_| "Claude CLI returned no valid completion result")?;
    if !output.status.success() || body["is_error"] == true || body["subtype"] != "success" { return Err("Claude priming did not complete successfully. Check this profile's login and quota.".into()); }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn usage() -> Usage { serde_json::from_value(serde_json::json!({"account":"test","plan":"pro","rate_limit_tier":null,"windows":[],"updated_at":"now","session_known":true,"session_reset_at":null,"session_used_percent":0,"weekly_available":true})).unwrap() }
    #[test]
    fn only_idle_known_available_windows_are_primed() {
        let mut u = usage(); let mut s = State::default();
        assert!(due(&u, &s, 10000));
        u.weekly_available = false; assert!(!due(&u, &s, 10000)); u.weekly_available = true;
        u.session_reset_at = Some("2099-01-01T00:00:00Z".into()); assert!(!due(&u, &s, 10000));
        u.session_reset_at = None; u.session_used_percent = None; assert!(!due(&u, &s, 10000)); u.session_used_percent = Some(0.0);
        s.last_attempt_at = Some(chrono::DateTime::from_timestamp(9999, 0).unwrap().to_rfc3339()); assert!(!due(&u, &s, 10000));
        u.session_known = false; assert!(!due(&u, &State::default(), 10000));
    }
    #[test]
    fn local_profiles_are_independent_of_codex_two_pc_ownership() {
        assert!(owns_local_profiles("off")); assert!(owns_local_profiles("server"));
        assert!(!owns_local_profiles("client")); assert!(!owns_local_profiles("solo"));
    }
    #[test]
    fn cli_is_bound_to_the_selected_profile_and_token() {
        let cmd = prime_command(Path::new("claude"), Path::new("/second"), "synthetic-token", Path::new("/work"));
        let env: std::collections::HashMap<_, _> = cmd.as_std().get_envs().collect();
        assert_eq!(env.get(std::ffi::OsStr::new("CLAUDE_CONFIG_DIR")), Some(&Some(std::ffi::OsStr::new("/second"))));
        assert_eq!(env.get(std::ffi::OsStr::new("CLAUDE_CODE_OAUTH_TOKEN")), Some(&Some(std::ffi::OsStr::new("synthetic-token"))));
        assert_eq!(env.get(std::ffi::OsStr::new("ANTHROPIC_API_KEY")), Some(&None));
    }
    #[tokio::test]
    async fn independent_profiles_reserve_once_and_uncertain_failures_do_not_retry() {
        let base = std::env::temp_dir().join(format!("claude-prime-{}", uuid::Uuid::new_v4()));
        let now = chrono::Utc::now(); let u = usage();
        let mut first = State::default(); let mut second = State::default();
        let p1 = state_path(&base, "default").unwrap(); let p2 = state_path(&base, "secondary").unwrap();
        let p3 = state_path(&base, "tertiary").unwrap();
        assert_ne!(p1, p3); assert_ne!(p2, p3);
        let p4 = state_path(&base, "quaternary").unwrap();
        assert_eq!(p4, base.join("claude-priming-quaternary.json")); assert_eq!(state_path(&base, "quinary").unwrap(), base.join("claude-priming-quinary.json")); assert_eq!(state_path(&base, "senary").unwrap(), base.join("claude-priming-senary.json")); assert_eq!(state_path(&base, "account-7").unwrap(), base.join("claude-priming-account-7.json")); assert!(state_path(&base, "septenary").is_err()); assert!(state_path(&base, "../x").is_err());
        let mut third = State::default();
        assert!(prime_if_due(&p3, &mut third, &u, now, || async { Ok(()) }).await.unwrap());
        assert_ne!(p1, p2);
        assert!(prime_if_due(&p1, &mut first, &u, now, || async { Ok(()) }).await.unwrap());
        assert!(prime_if_due(&p2, &mut second, &u, now, || async { Err("uncertain".into()) }).await.unwrap());
        assert!(read(&p1).unwrap().last_success_at.is_some()); assert!(read(&p2).unwrap().last_success_at.is_none());
        assert_eq!(read(&p2).unwrap().last_error.as_deref(), Some("uncertain"));
        assert!(!prime_if_due(&p2, &mut second, &u, now, || async { panic!("duplicate request") }).await.unwrap());
        assert_eq!(read(&p2).unwrap().last_error.as_deref(), Some("uncertain"));
        std::fs::remove_dir_all(base).unwrap();
    }
    #[test]
    fn zeroed_state_from_an_unclean_shutdown_recovers_as_an_attempt_at_its_mtime() {
        let path = std::env::temp_dir().join(format!("claude-prime-nul-{}", uuid::Uuid::new_v4()));
        std::fs::write(&path, vec![0u8; 314]).unwrap();
        let state = read(&path).unwrap();
        assert_eq!(state.status, "recovered");
        let at = chrono::DateTime::parse_from_rfc3339(state.last_attempt_at.as_deref().unwrap()).unwrap().timestamp();
        assert!(!due(&usage(), &state, at + 3600), "no prime within 5 h of the damage");
        assert!(due(&usage(), &state, at + 5 * 3600));
        std::fs::write(&path, "").unwrap(); assert_eq!(read(&path).unwrap().status, "recovered");
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn corrupt_reservation_state_pauses_instead_of_forgetting_attempts() {
        let path = std::env::temp_dir().join(format!("claude-prime-corrupt-{}", uuid::Uuid::new_v4()));
        std::fs::write(&path, "broken state").unwrap();
        assert!(read(&path).is_err());
        std::fs::remove_file(path).unwrap();
    }
    #[tokio::test]
    async fn reservation_storage_failure_prevents_any_request() {
        let base = std::env::temp_dir().join(format!("claude-prime-denied-{}", uuid::Uuid::new_v4()));
        std::fs::write(&base, "not a directory").unwrap();
        let result = prime_if_due(&base.join("state.json"), &mut State::default(), &usage(), chrono::Utc::now(), || async { panic!("must not send") }).await;
        assert!(result.is_err()); std::fs::remove_file(base).unwrap();
    }
}
