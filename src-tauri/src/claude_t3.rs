//! T3 publishes a small, expiring summary of its actual thread selections.
use serde::{Deserialize, Serialize};
#[derive(Deserialize)]
struct Report { version: u8, pid: u32, checked_at: chrono::DateTime<chrono::Utc>, profiles: Vec<Profile> }
#[derive(Deserialize)]
struct Profile { id: String, config_dir: String, selected_threads: u32, active_threads: u32 }
#[derive(Serialize)]
pub struct AccountStatus { id: String, selected_threads: u32, active_threads: u32 }
#[derive(Serialize)]
pub struct Status { connected: bool, profiles: Vec<AccountStatus> }
fn fresh(report: &Report, now: chrono::DateTime<chrono::Utc>) -> bool {
    let age = now.signed_duration_since(report.checked_at).num_seconds();
    report.version == 1 && report.pid > 1 && report.pid <= i32::MAX as u32 && (0..=150).contains(&age)
        && report.profiles.iter().all(|p| p.active_threads <= p.selected_threads)
}
#[tauri::command]
pub fn get_claude_t3_status() -> Status {
    let disconnected = || Status { connected: false, profiles: vec![] };
    let Some(home) = dirs::home_dir() else { return disconnected() };
    let Some(report) = std::fs::read(home.join(".codex-switcher/t3-claude-status.json")).ok()
        .and_then(|raw| serde_json::from_slice::<Report>(&raw).ok()) else { return disconnected() };
    if !fresh(&report, chrono::Utc::now()) { return disconnected() }
    #[cfg(unix)]
    if unsafe { libc::kill(report.pid as i32, 0) } != 0 { return disconnected() }
    let profiles = report.profiles.into_iter().filter(|p| {
        let expected = crate::claude_accounts::config_dir(&p.id).ok().and_then(|p| p.canonicalize().ok());
        let reported = std::fs::canonicalize(&p.config_dir).ok();
        expected.is_some() && expected == reported && std::path::Path::new(&p.config_dir).is_absolute()
    }).map(|p| AccountStatus { id:p.id, selected_threads:p.selected_threads, active_threads:p.active_threads }).collect();
    Status { connected:true, profiles }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn claude_t3_report_expires_and_rejects_future_or_invalid_counts() {
        let now = chrono::Utc::now();
        let mut r=Report {version:1,pid:20,checked_at:now,profiles:vec![Profile {id:"default".into(),config_dir:"/first".into(),selected_threads:1,active_threads:1}]};
        assert!(fresh(&r,now));
        assert!(!fresh(&r,now+chrono::Duration::seconds(151)));
        assert!(!fresh(&r,now-chrono::Duration::seconds(2)));
        r.profiles[0].active_threads=2;
        assert!(!fresh(&r,now));
    }
    // Opt-in cross-repository contract test. A broker fixture writer owns the
    // live PID and file; the child test isolates HOME without mutating this
    // process's environment or touching the operator's account directories.
    #[test]
    fn claude_t3_broker_legacy_file_passes_existing_checks() {
        let Some(home) = std::env::var_os("BROKER_LEGACY_HOME") else {
            eprintln!("BROKER_LEGACY_HOME not set; cross-repository fixture not requested");
            return;
        };
        if std::env::var_os("BROKER_LEGACY_CHILD").is_none() {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "claude_t3::tests::claude_t3_broker_legacy_file_passes_existing_checks", "--nocapture"])
                .env("HOME", &home).env("BROKER_LEGACY_CHILD", "1")
                .output().expect("start isolated legacy reader test");
            assert!(output.status.success(), "{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
            println!("Broker-written legacy JSON passed the production Rust reader in isolated HOME");
            return;
        }
        assert_eq!(dirs::home_dir().unwrap(), std::path::PathBuf::from(home));
        let status = get_claude_t3_status();
        assert!(status.connected, "real broker fixture PID, timestamp and v1 format must be accepted");
        assert_eq!(status.profiles.len(), 3, "all canonical account directories must survive validation");
        let active = status.profiles.iter().find(|p| p.id == "default").unwrap();
        assert_eq!((active.selected_threads, active.active_threads), (1, 1));
        assert!(status.profiles.iter().filter(|p| p.id != "default")
            .all(|p| p.selected_threads == 0 && p.active_threads == 0));
    }

}
