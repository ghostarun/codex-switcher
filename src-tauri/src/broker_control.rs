//! Controls for the T3 account broker, used by the Accounts page's broker tab.
//!
//! A fixed set of actions only: start/stop/restart its systemd user service, pause or resume
//! automatic moves (the `automatic` key in its config.json, read at startup, so the service is
//! restarted), per-account reserve/skip (account-prefs.json, read live by the broker), and opening
//! the broker's own recovery page for threads that need a click. No shell, no other keys touched.
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(not(windows))]
const UNIT: &str = "t3-account-broker.service";
#[cfg(windows)]
const TASK_NAME: &str = "T3AccountBroker";

#[cfg(windows)]
fn hidden_cmd(program: &str) -> Command {
    use std::os::windows::process::CommandExt;
    let mut cmd = Command::new(program);
    cmd.creation_flags(0x08000000);
    cmd
}

fn home() -> Result<PathBuf, String> { dirs::home_dir().ok_or_else(|| "Home directory unavailable".to_string()) }
fn config_file(home: &Path) -> PathBuf { home.join(".config/t3-account-broker/config.json") }
fn prefs_file(home: &Path) -> PathBuf { home.join(".config/t3-account-broker/account-prefs.json") }
fn state_dir(home: &Path) -> PathBuf { home.join(".local/state/t3-account-broker") }

#[derive(Serialize)]
pub struct Controls {
    /// systemd says the service is active (running).
    service_active: bool,
    /// config.json `automatic` (missing means true, as in the broker).
    automatic: bool,
    priority: Vec<String>,
    reserve: Vec<String>,
    skip: Vec<String>,
    /// The broker's recovery page is configured (actionPort) and its token exists.
    action_page: bool,
}

#[derive(Deserialize, Serialize, Default)]
struct Prefs {
    #[serde(default)] priority: Vec<String>,
    #[serde(default)] reserve: Vec<String>,
    #[serde(default)] skip: Vec<String>,
}

fn read_json(file: &Path) -> Option<serde_json::Value> {
    std::fs::read(file).ok().and_then(|raw| serde_json::from_slice(&raw).ok())
}

fn read_prefs(home: &Path) -> Prefs {
    std::fs::read(prefs_file(home)).ok().and_then(|raw| serde_json::from_slice(&raw).ok()).unwrap_or_default()
}

/// Same rule as the broker's prefs.mjs, so an id the broker would drop is refused here.
fn valid_instance_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || "_.:-".contains(c))
}

#[cfg(not(windows))]
fn service_active() -> bool {
    Command::new("systemctl").args(["--user", "is-active", "--quiet", UNIT]).status().map(|s| s.success()).unwrap_or(false)
}

#[cfg(windows)]
fn service_active() -> bool {
    hidden_cmd("schtasks")
        .args(["/Query", "/TN", TASK_NAME, "/FO", "CSV", "/NH"])
        .output()
        .map(|out| out.status.success() && String::from_utf8_lossy(&out.stdout).to_ascii_lowercase().contains(",\"running\""))
        .unwrap_or(false)
}

#[cfg(not(windows))]
fn systemctl(verb: &str) -> Result<(), String> {
    let out = Command::new("systemctl").args(["--user", verb, UNIT]).output().map_err(|e| format!("systemctl: {e}"))?;
    if out.status.success() { Ok(()) } else { Err(format!("systemctl --user {verb} failed: {}", String::from_utf8_lossy(&out.stderr).trim())) }
}

#[cfg(windows)]
fn systemctl(verb: &str) -> Result<(), String> {
    match verb {
        "start" => {
            let out = hidden_cmd("schtasks").args(["/Run", "/TN", TASK_NAME]).output().map_err(|e| format!("schtasks: {e}"))?;
            if out.status.success() { Ok(()) } else { Err(format!("schtasks /Run failed: {}", String::from_utf8_lossy(&out.stderr).trim())) }
        }
        "stop" => {
            let out = hidden_cmd("schtasks").args(["/End", "/TN", TASK_NAME]).output().map_err(|e| format!("schtasks: {e}"))?;
            if out.status.success() { Ok(()) } else { Err(format!("schtasks /End failed: {}", String::from_utf8_lossy(&out.stderr).trim())) }
        }
        "restart" => {
            let _ = hidden_cmd("schtasks").args(["/End", "/TN", TASK_NAME]).output();
            std::thread::sleep(std::time::Duration::from_millis(500));
            let out = hidden_cmd("schtasks").args(["/Run", "/TN", TASK_NAME]).output().map_err(|e| format!("schtasks: {e}"))?;
            if out.status.success() { Ok(()) } else { Err(format!("schtasks /Run failed: {}", String::from_utf8_lossy(&out.stderr).trim())) }
        }
        _ => Err(format!("Unknown broker action: {verb}")),
    }
}

/// Write next to the target, fsync, rename; mode 0600 like the broker's own files.
fn atomic_write(file: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let dir = file.parent().ok_or("bad path")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!(".{}.{}.tmp", file.file_name().and_then(|n| n.to_str()).unwrap_or("f"), std::process::id()));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    { use std::os::unix::fs::OpenOptionsExt; opts.mode(0o600); }
    let result = (|| {
        let mut f = opts.open(&tmp).map_err(|e| e.to_string())?;
        f.write_all(bytes).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, file).map_err(|e| e.to_string())
    })();
    if result.is_err() { let _ = std::fs::remove_file(&tmp); }
    result
}

/// Set only `automatic` in config.json; every other key (phonePush, ports, paths) is kept as is.
fn set_automatic(home: &Path, on: bool) -> Result<(), String> {
    let file = config_file(home);
    let raw = std::fs::read(&file).map_err(|e| format!("Broker config unreadable: {e}"))?;
    let mut json: serde_json::Value = serde_json::from_slice(&raw).map_err(|_| "Broker config is not valid JSON; not changing it".to_string())?;
    let obj = json.as_object_mut().ok_or("Broker config is not a JSON object; not changing it")?;
    obj.insert("automatic".into(), serde_json::Value::Bool(on));
    let backup = file.with_extension("json.bak-switcher");
    std::fs::write(&backup, &raw).map_err(|e| format!("Could not back up broker config: {e}"))?;
    #[cfg(unix)]
    { use std::os::unix::fs::PermissionsExt; let _ = std::fs::set_permissions(&backup, std::fs::Permissions::from_mode(0o600)); }
    let mut out = serde_json::to_vec_pretty(&json).map_err(|e| e.to_string())?;
    out.push(b'\n');
    atomic_write(&file, &out)
}

#[tauri::command]
pub fn get_t3_broker_controls() -> Result<Controls, String> {
    let home = home()?;
    let config = read_json(&config_file(&home));
    let automatic = config.as_ref().and_then(|c| c.get("automatic")).and_then(|v| v.as_bool()).unwrap_or(true);
    let port = config.as_ref().and_then(|c| c.get("actionPort")).and_then(|v| v.as_u64());
    let prefs = read_prefs(&home);
    Ok(Controls {
        service_active: service_active(),
        automatic,
        priority: prefs.priority,
        reserve: prefs.reserve,
        skip: prefs.skip,
        action_page: port.is_some() && state_dir(&home).join("action-token").exists(),
    })
}

/// start | stop | restart | pause | resume
#[tauri::command]
pub async fn t3_broker_action(action: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let home = home()?;
        match action.as_str() {
            "start" | "stop" | "restart" => systemctl(&action),
            "pause" | "resume" => {
                set_automatic(&home, action == "resume")?;
                // The broker reads `automatic` at startup only.
                if service_active() { systemctl("restart") } else { Ok(()) }
            }
            _ => Err(format!("Unknown broker action: {action}")),
        }
    }).await.map_err(|e| e.to_string())?
}

/// pref: priority | normal | reserve | skip
#[tauri::command]
pub fn set_t3_broker_account_pref(instance_id: String, pref: String) -> Result<(), String> {
    if !valid_instance_id(&instance_id) { return Err("Invalid T3 instance id".into()); }
    if !["priority", "normal", "reserve", "skip"].contains(&pref.as_str()) { return Err(format!("Unknown preference: {pref}")); }
    let home = home()?;
    let mut prefs = read_prefs(&home);
    prefs.priority.retain(|i| i != &instance_id && valid_instance_id(i));
    prefs.reserve.retain(|i| i != &instance_id && valid_instance_id(i));
    prefs.skip.retain(|i| i != &instance_id && valid_instance_id(i));
    match pref.as_str() {
        "priority" => prefs.priority.push(instance_id),
        "reserve" => prefs.reserve.push(instance_id),
        "skip" => prefs.skip.push(instance_id),
        _ => {}
    }
    let mut out = serde_json::to_vec_pretty(&prefs).map_err(|e| e.to_string())?;
    out.push(b'\n');
    atomic_write(&prefs_file(&home), &out)
}

/// Opens the broker's own page for threads that need a click (loopback only, token-protected).
#[tauri::command]
pub fn open_t3_broker_action_page() -> Result<(), String> {
    let home = home()?;
    let port = read_json(&config_file(&home)).and_then(|c| c.get("actionPort").and_then(|v| v.as_u64()))
        .filter(|p| *p > 0 && *p <= 65535).ok_or("The broker's recovery page is not configured (actionPort)")?;
    let token = std::fs::read_to_string(state_dir(&home).join("action-token")).map_err(|_| "Broker recovery page token missing; is the broker running?".to_string())?;
    let token = token.trim();
    if token.len() < 32 || !token.chars().all(|c| c.is_ascii_hexdigit()) { return Err("Broker recovery page token looks wrong".into()); }
    let url = format!("http://127.0.0.1:{port}/?token={token}");
    #[cfg(windows)]
    {
        hidden_cmd("cmd").args(["/C", "start", "", &url]).spawn().map_err(|e| format!("Could not open the browser: {e}"))?;
    }
    #[cfg(not(windows))]
    {
        Command::new("xdg-open").arg(&url).spawn().map_err(|e| format!("Could not open the browser: {e}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn instance_ids_follow_the_broker_rule() {
        assert!(valid_instance_id("claudeAgent_meen"));
        assert!(valid_instance_id("claude-switcher-secondary"));
        assert!(!valid_instance_id(""));
        assert!(!valid_instance_id("bad id"));
        assert!(!valid_instance_id(&"x".repeat(65)));
    }
    #[test]
    fn pause_changes_only_automatic_and_keeps_a_backup() {
        let dir = std::env::temp_dir().join(format!("broker-ctl-{}", std::process::id()));
        let file = config_file(&dir);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, r#"{"baseUrl":"http://127.0.0.1:3773","automatic":true,"phonePush":{"server":"https://ntfy.sh","topic":"t"},"actionPort":18773}"#).unwrap();
        set_automatic(&dir, false).unwrap();
        let v: serde_json::Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!(v["automatic"], false);
        assert_eq!(v["phonePush"]["topic"], "t");
        assert_eq!(v["actionPort"], 18773);
        assert!(file.with_extension("json.bak-switcher").exists());
        std::fs::write(&file, "not json").unwrap();
        assert!(set_automatic(&dir, true).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "not json");
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn priority_pref_round_trips_and_stays_exclusive() {
        let mut prefs: Prefs = serde_json::from_str(r#"{"priority":["a1"],"reserve":["a2"]}"#).unwrap();
        assert_eq!(prefs.priority, vec!["a1"]);
        assert_eq!(prefs.reserve, vec!["a2"]);
        assert!(prefs.skip.is_empty());
        prefs.priority.retain(|i| i != "a1");
        prefs.reserve.push("a1".into());
        assert!(prefs.priority.is_empty());
        assert_eq!(prefs.reserve, vec!["a2", "a1"]);
    }
}
