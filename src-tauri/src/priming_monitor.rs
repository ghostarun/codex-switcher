//! Bounded, credential-free priming activity persisted across app restarts.
use serde::{Deserialize, Serialize};
use std::sync::{Mutex, OnceLock};
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Monitor {
    pub last_check_at: Option<String>,
    pub owner: String,
    pub events: Vec<Event>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Event {
    pub at: String,
    pub account: String,
    pub status: String,
    pub message: String,
    /// First occurrence of a run of identical (account, status) events.
    pub first_at: Option<String>,
    /// Number of identical events merged into this entry.
    pub count: u32,
}
impl Default for Event {
    fn default() -> Self { Self { at: String::new(), account: String::new(), status: String::new(), message: String::new(), first_at: None, count: 1 } }
}
/// History the Accounts timeline needs (24 h) plus margin.
const RETAIN_HOURS: i64 = 48;
/// Hard cap so a pathological event source cannot grow the file without bound.
const MAX_EVENTS: usize = 2000;
/// Identical repeats within this gap merge into one entry instead of evicting history.
const MERGE_GAP_MINUTES: i64 = 60;
fn state() -> &'static Mutex<Monitor> {
    static STATE: OnceLock<Mutex<Monitor>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(std::fs::read(path()).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()))
}
fn path() -> std::path::PathBuf {
    dirs::home_dir().unwrap_or_default().join(".codex-switcher/priming-monitor.json")
}
fn save(monitor: &Monitor) {
    let path = path();
    if let Some(parent) = path.parent() { let _ = std::fs::create_dir_all(parent); }
    let tmp = path.with_extension("tmp");
    if let Ok(bytes) = serde_json::to_vec(monitor) {
        if std::fs::write(&tmp, bytes).is_ok() { let _ = std::fs::rename(tmp, path); }
    }
}
pub fn tick(owner: &str) {
    if let Ok(mut state) = state().lock() {
        state.last_check_at = Some(chrono::Utc::now().to_rfc3339());
        state.owner = owner.into();
        save(&state);
    }
}
pub fn event(account: &str, status: &str, message: &str) {
    if let Ok(mut state) = state().lock() {
        record(&mut state.events, chrono::Utc::now(), account, status, message);
        save(&state);
    }
}
fn record(events: &mut Vec<Event>, now: chrono::DateTime<chrono::Utc>, account: &str, status: &str, message: &str) {
    let at = now.to_rfc3339();
    let message: String = message.chars().take(350).collect();
    let parse = |s: &str| chrono::DateTime::parse_from_rfc3339(s).ok().map(|t| t.with_timezone(&chrono::Utc));
    // Merge into this account's most recent event when it is the same status and recent.
    let previous = events.iter_mut().rev().find(|e| e.account == account);
    match previous {
        Some(last) if last.status == status
            && parse(&last.at).is_some_and(|t| now - t <= chrono::Duration::minutes(MERGE_GAP_MINUTES)) => {
            if last.first_at.is_none() { last.first_at = Some(last.at.clone()); }
            last.at = at;
            last.message = message;
            last.count = last.count.max(1).saturating_add(1);
        }
        _ => events.push(Event { at, account: account.into(), status: status.into(), message, first_at: None, count: 1 }),
    }
    // Keep events whose latest occurrence is inside the retention window, so a merged
    // run stays visible while it is still happening.
    let cutoff = now - chrono::Duration::hours(RETAIN_HOURS);
    events.retain(|e| parse(&e.at).map_or(false, |t| t >= cutoff));
    // Merged entries are updated in place, so order by latest occurrence before trimming.
    events.sort_by(|a, b| a.at.cmp(&b.at));
    if events.len() > MAX_EVENTS { let excess = events.len() - MAX_EVENTS; events.drain(..excess); }
}
pub fn snapshot() -> Monitor { state().lock().map(|s| s.clone()).unwrap_or_default() }

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{Duration, TimeZone, Utc};
    fn t0() -> chrono::DateTime<Utc> { Utc.with_ymd_and_hms(2026, 11, 6, 12, 0, 0).unwrap() }

    #[test]
    fn repeated_errors_merge_and_keep_older_history() {
        let mut events = Vec::new();
        record(&mut events, t0(), "a", "success", "primed");
        for minute in 1..=200 { record(&mut events, t0() + Duration::minutes(minute), "b", "quota_error", "boom"); }
        assert_eq!(events.len(), 2, "200 identical errors must not evict the earlier success");
        let merged = &events[1];
        assert_eq!(merged.count, 200);
        assert_eq!(merged.first_at.as_deref(), Some((t0() + Duration::minutes(1)).to_rfc3339().as_str()));
        assert_eq!(events[0].status, "success");
    }

    #[test]
    fn status_change_or_long_gap_starts_new_entry() {
        let mut events = Vec::new();
        record(&mut events, t0(), "a", "quota_error", "x");
        record(&mut events, t0() + Duration::minutes(1), "a", "success", "y");
        record(&mut events, t0() + Duration::minutes(2), "a", "quota_error", "x");
        record(&mut events, t0() + Duration::minutes(200), "a", "quota_error", "x");
        assert_eq!(events.len(), 4);
        assert!(events.iter().all(|e| e.count == 1));
    }

    #[test]
    fn events_older_than_retention_are_dropped() {
        let mut events = Vec::new();
        record(&mut events, t0(), "a", "success", "old");
        record(&mut events, t0() + Duration::hours(RETAIN_HOURS + 1), "b", "success", "new");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].account, "b");
    }

    #[test]
    fn legacy_file_without_new_fields_still_loads() {
        let m: Monitor = serde_json::from_str(r#"{"events":[{"at":"2026-11-05T21:01:52+00:00","account":"a","status":"success","message":"m"}]}"#).unwrap();
        assert_eq!(m.events[0].count, 1);
        assert!(m.events[0].first_at.is_none());
    }
}
