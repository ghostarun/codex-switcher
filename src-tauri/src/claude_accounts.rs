//! Stable, isolated subscription slots. The first slot keeps the existing login.
use serde::Serialize;
use std::path::{Path, PathBuf};

pub const IDS: [&str; 4] = ["default", "secondary", "tertiary", "quaternary"];

#[derive(Serialize, serde::Deserialize)]
pub struct ClaudeAccount {
    pub id: String,
    pub label: String,
    pub config_dir: String,
}

/// Slot identity never follows an inherited CLAUDE_CONFIG_DIR: a Switcher started from a shell
/// that points it at Account 2 or 3 would otherwise give two slots the same login.
fn resolve_root(home: &Path, id: &str) -> Result<PathBuf, String> {
    match id {
        "default" => Ok(home.join(".claude")),
        "secondary" | "tertiary" | "quaternary" => Ok(home.join(".codex-switcher/claude-accounts").join(id)),
        _ => Err("Unknown Claude account".into()),
    }
}

pub fn config_dir(id: &str) -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or("Home directory unavailable")?;
    resolve_root(&home, id)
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

#[tauri::command]
pub fn get_claude_accounts() -> Result<Vec<ClaudeAccount>, String> {
    IDS.into_iter().enumerate().map(|(index, id)| Ok(ClaudeAccount {
        id: id.into(), label: format!("Account {}", index + 1),
        config_dir: config_dir(id)?.to_string_lossy().into_owned(),
    })).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn slots_are_fixed_distinct_directories_whatever_the_environment() {
        let home = Path::new("/example");
        assert_eq!(resolve_root(home, "default").unwrap(), home.join(".claude"));
        assert_eq!(resolve_root(home, "secondary").unwrap(), home.join(".codex-switcher/claude-accounts/secondary"));
        assert_eq!(resolve_root(home, "tertiary").unwrap(), home.join(".codex-switcher/claude-accounts/tertiary"));
        assert_eq!(resolve_root(home, "quaternary").unwrap(), home.join(".codex-switcher/claude-accounts/quaternary"));
        assert_eq!(IDS, ["default", "secondary", "tertiary", "quaternary"]);
        assert!(resolve_root(home, "../default").is_err());
        // The process environment is not consulted, even when it names another slot.
        std::env::set_var("CLAUDE_CONFIG_DIR", home.join(".codex-switcher/claude-accounts/secondary"));
        let roots: Vec<_> = IDS.iter().map(|id| config_dir(id).unwrap()).collect();
        std::env::remove_var("CLAUDE_CONFIG_DIR");
        assert_eq!(roots[0], dirs::home_dir().unwrap().join(".claude"));
        assert_eq!(roots.iter().collect::<std::collections::HashSet<_>>().len(), IDS.len());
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
