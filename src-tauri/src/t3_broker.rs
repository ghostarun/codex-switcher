//! Read-only broker widget summary. Never opens T3 or provider endpoints.
use serde::{Deserialize, Serialize};
use std::{io::Read, path::Path};

/// One T3 thread on an account, as published by the broker (additive; older status files omit it).
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadRow { title: String, active: bool, model: Option<String>, updated_at: Option<chrono::DateTime<chrono::Utc>> }
const THREAD_LIST_CAP: usize = 40;
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    instance_id: String,
    switcher_id: String,
    active_turns: u32,
    threads: u32,
    #[serde(default)]
    thread_list: Vec<ThreadRow>,
    limit: Limit,
    tier: Option<String>,
    rank: Option<u32>,
    is_next: bool,
}
#[derive(Clone, Deserialize, Serialize)]
pub struct Limit { state: LimitState, until: Option<chrono::DateTime<chrono::Utc>> }
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum LimitState { Available, Stopped, Unknown }
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum RecentKind { Moved, Resumed, Scheduled }
#[derive(Clone, Deserialize, Serialize)]
pub struct Recent { at: chrono::DateTime<chrono::Utc>, kind: RecentKind, title: String, from: Option<String>, to: Option<String> }
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum UpcomingKind { ScheduledResume, NeedsClick, Pending }
#[derive(Clone, Deserialize, Serialize)]
pub struct Upcoming { kind: UpcomingKind, title: String, account: Option<String>, at: Option<chrono::DateTime<chrono::Utc>> }
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    version: u8,
    generated_at: chrono::DateTime<chrono::Utc>,
    broker_pid: u32,
    state: String,
    connected: bool,
    version_verified: bool,
    accounts: Vec<Account>,
    recent: Vec<Recent>,
    upcoming: Vec<Upcoming>,
}
#[derive(Serialize)]
#[serde(untagged)]
pub enum Status {
    Available { available: bool, #[serde(flatten)] report: Report },
    Unavailable { available: bool, reason: String },
}
fn unavailable(reason: &str) -> Status { Status::Unavailable { available: false, reason: reason.into() } }
fn known(id: &str) -> bool { crate::claude_accounts::ids().iter().any(|i| i == id) }
fn known_id(id: Option<String>) -> Option<String> { id.filter(|id| known(id)) }
fn validate(mut report: Report, now: chrono::DateTime<chrono::Utc>, alive: impl Fn(u32) -> bool) -> Status {
    if report.version != 1 { return unavailable("Unsupported status version"); }
    let age = now.signed_duration_since(report.generated_at);
    if age < chrono::Duration::zero() || age > chrono::Duration::seconds(150) { return unavailable("Broker status expired or in the future"); }
    if report.broker_pid <= 1 || report.broker_pid > i32::MAX as u32 || !alive(report.broker_pid) { return unavailable("Broker process is not running"); }
    if !report.connected { return unavailable("Broker disconnected or awaiting shell snapshot"); }
    report.accounts.retain(|a| known(&a.switcher_id));
    for a in &mut report.accounts {
        a.thread_list.truncate(THREAD_LIST_CAP);
        for t in &mut a.thread_list { if t.title.chars().count() > 120 { t.title = t.title.chars().take(120).collect(); } }
    }
    let mut seen = std::collections::HashSet::new();
    if report.accounts.iter().any(|a| a.active_turns > a.threads || a.rank == Some(0) || !seen.insert(a.switcher_id.clone())) { return unavailable("Invalid broker account summary"); }
    report.recent.sort_by(|a,b| b.at.cmp(&a.at));
    report.recent.truncate(5);
    for item in &mut report.recent { item.from = known_id(item.from.take()); item.to = known_id(item.to.take()); }
    report.upcoming.sort_by_key(|a| a.at.unwrap_or(chrono::DateTime::<chrono::Utc>::MAX_UTC));
    report.upcoming.truncate(20);
    for item in &mut report.upcoming { item.account = known_id(item.account.take()); }
    Status::Available { available:true, report }
}
fn read_status(file: &Path, now: chrono::DateTime<chrono::Utc>, alive: impl Fn(u32) -> bool) -> Status {
    let Ok(file) = std::fs::File::open(file) else { return unavailable("Broker status absent"); };
    let mut raw = Vec::new();
    if file.take(262_145).read_to_end(&mut raw).is_err() || raw.len() > 262_144 { return unavailable("Broker status unreadable or too large"); }
    match serde_json::from_slice(&raw) {
        Ok(report) => validate(report, now, alive),
        Err(_) => unavailable("Malformed broker status"),
    }
}
#[tauri::command]
pub fn get_t3_broker_status() -> Status {
    let Some(home) = dirs::home_dir() else { return unavailable("Home directory unavailable"); };
    read_status(&home.join(".local/state/t3-account-broker/switcher-status.json"), chrono::Utc::now(), |pid| {
        #[cfg(unix)]
        { unsafe { libc::kill(pid as i32, 0) == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) } }
        #[cfg(not(unix))]
        { let _ = pid; false }
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    fn report(now: chrono::DateTime<chrono::Utc>) -> Report {
        serde_json::from_value(serde_json::json!({"version":1,"generatedAt":now,"brokerPid":20,"state":"automatic","connected":true,"versionVerified":true,
          "accounts":[{"instanceId":"claude-work","switcherId":"default","activeTurns":1,"threads":2,"limit":{"state":"available","until":null},"tier":"normal","rank":1,"isNext":true},
          {"instanceId":"evil","switcherId":"unknown","activeTurns":0,"threads":0,"limit":{"state":"unknown","until":null},"tier":null,"rank":null,"isNext":false}],"recent":[],"upcoming":[]})).unwrap()
    }
    fn available(s: Status) -> bool { matches!(s, Status::Available { .. }) }
    #[test]
    fn t3_broker_freshness_pid_version_and_connection() {
        let now=chrono::Utc::now(); let r=report(now);
        assert!(available(validate(r.clone(),now+chrono::Duration::seconds(150), |_| true)));
        assert!(!available(validate(r.clone(),now+chrono::Duration::milliseconds(150001), |_| true)));
        assert!(!available(validate(r.clone(),now-chrono::Duration::milliseconds(1), |_| true)));
        assert!(!available(validate(r.clone(),now, |_| false)));
        let mut bad=r.clone(); bad.version=2;assert!(!available(validate(bad,now, |_| true)));
        let mut bad=r.clone(); bad.connected=false;assert!(!available(validate(bad,now, |_| true)));
        let mut bad=r.clone(); bad.broker_pid=0;assert!(!available(validate(bad,now, |_| true)));
        let mut bad=r; bad.accounts[0].active_turns=3;assert!(!available(validate(bad,now, |_| true)));
    }
    #[test]
    fn t3_broker_thread_list_is_optional_and_capped() {
        let now=chrono::Utc::now();
        // Older status files have no threadList and must still read.
        let mut r=report(now);
        assert!(r.accounts[0].thread_list.is_empty());
        let rows: Vec<serde_json::Value> = (0..60).map(|i| serde_json::json!({"title": format!("T{i}"), "active": i == 0, "model": "opus", "updatedAt": now})).collect();
        let mut v = serde_json::to_value(&r).unwrap();
        v["accounts"][0]["threadList"] = serde_json::Value::Array(rows);
        v["accounts"][0]["threadList"][1]["title"] = serde_json::Value::String("x".repeat(300));
        r = serde_json::from_value(v).unwrap();
        match validate(r, now, |_| true) {
            Status::Available { report, .. } => {
                let list = &report.accounts[0].thread_list;
                assert_eq!(list.len(), 40);
                assert!(list[0].active && !list[1].active);
                assert_eq!(list[1].title.chars().count(), 120);
            }
            _ => panic!("fresh report refused"),
        }
    }
    #[test]
    fn t3_broker_known_accounts_only_and_injected_file() {
        let now=chrono::Utc::now();
        let dir=std::env::temp_dir().join(format!("t3-broker-test-{}",std::process::id()));std::fs::create_dir_all(&dir).unwrap();let file=dir.join("status.json");
        assert!(!available(read_status(&file,now, |_| true)));
        std::fs::write(&file,"broken").unwrap();assert!(!available(read_status(&file,now, |_| true)));
        std::fs::write(&file,serde_json::to_vec(&report(now)).unwrap()).unwrap();
        match read_status(&file,now, |_| true) {Status::Available {report,..}=>assert_eq!(report.accounts.len(),1),_=>panic!("fresh report refused")};
        std::fs::remove_dir_all(dir).unwrap();
    }
}
