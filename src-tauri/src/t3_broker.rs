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
pub(crate) fn broker_alive(pid: u32) -> bool {
    #[cfg(unix)]
    { unsafe { libc::kill(pid as i32, 0) == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) } }
    #[cfg(windows)]
    {
        const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
        const STILL_ACTIVE: u32 = 259;
        #[link(name = "kernel32")]
        extern "system" {
            fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
            fn GetExitCodeProcess(handle: isize, exit_code: *mut u32) -> i32;
            fn CloseHandle(handle: isize) -> i32;
        }
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle == 0 {
                return false;
            }
            let mut code: u32 = 0;
            let ok = GetExitCodeProcess(handle, &mut code) != 0 && code == STILL_ACTIVE;
            CloseHandle(handle);
            ok
        }
    }
    #[cfg(not(any(unix, windows)))]
    { let _ = pid; false }
}
#[tauri::command]
pub fn get_t3_broker_status() -> Status {
    let Some(home) = dirs::home_dir() else { return unavailable("Home directory unavailable"); };
    read_status(&home.join(".local/state/t3-account-broker/switcher-status.json"), chrono::Utc::now(), broker_alive)
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum AntigravityAuth { Authenticated, Unauthenticated, Unknown }

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum AntigravityState { Unknown, Available, Held, Limited }

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum AntigravityReason {
    UnverifiedBroker, Disabled, AuthUnknown, UsageUnavailable, StaleSample, AwaitingRefresh, ApplicabilityUnknown,
    /// The instance's own Google access token has expired and only Antigravity renews it.
    TokenExpired,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
enum AntigravityGroup { Gemini, GeminiArgon, GeminiCarbon, Shared, Claude, Gpt }

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum AntigravityWindowKind { Session, Weekly, Other }

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum AntigravityScope { Group, Models, Unknown }

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct AntigravityWindow {
    id: String,
    kind: AntigravityWindowKind,
    group: AntigravityGroup,
    scope: AntigravityScope,
    model_ids: Vec<String>,
    left: Option<f64>,
    reset_at: Option<i64>,
    awaiting_refresh: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_known_left: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_known_reset_at: Option<i64>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityAccount {
    instance_id: String,
    label: String,
    enabled: bool,
    auth: AntigravityAuth,
    at: Option<i64>,
    state: AntigravityState,
    check_after: Option<i64>,
    reason: Option<AntigravityReason>,
    windows: Vec<AntigravityWindow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tag: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    managed: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AntigravityFamily {
    broker_pid: u32,
    connected: bool,
    accounts: Vec<AntigravityAccount>,
}

#[derive(Deserialize)]
struct CapacityFamilies { antigravity: Option<AntigravityFamily> }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Capacity {
    version: u8,
    generated_at: chrono::DateTime<chrono::Utc>,
    families: CapacityFamilies,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum AntigravityStatus {
    Available {
        #[serde(rename = "generatedAt")]
        generated_at: chrono::DateTime<chrono::Utc>,
        accounts: Vec<AntigravityAccount>,
    },
    Unavailable { reason: &'static str },
}

fn antigravity_alias(id: &str) -> Option<&str> {
    if id == "antigravity" { return Some(id); }
    let rest = id.strip_prefix("antigravity_")?;
    let label = rest.strip_suffix("_ag").unwrap_or(rest);
    (id.len() <= 64 && !label.is_empty() && label.split('_').all(|part| {
        !part.is_empty() && part.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    })).then_some(label)
}

fn valid_antigravity_model(id: &str) -> bool {
    id.len() <= 64 &&
        ["gemini-", "claude-", "gpt-"].iter().any(|prefix| id.strip_prefix(*prefix).is_some_and(|rest| {
            rest.split(['-', '.']).all(|part| !part.is_empty() &&
                part.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
        }))
}

fn valid_antigravity_window(w: &AntigravityWindow) -> bool {
    use AntigravityGroup::*;
    use AntigravityWindowKind::*;
    let allowed = match (&w.group, &w.kind) {
        (Gemini, Session) => &["gemini-5h"][..],
        (Gemini, Weekly) => &["gemini-weekly"],
        (Gemini, Other) => &["gemini-quota"],
        (GeminiArgon, Session) => &["gemini-argon-5h", "gemini-argon-wtu-5h"],
        (GeminiArgon, Weekly) => &["gemini-argon-weekly", "gemini-argon-wtu-weekly"],
        (GeminiCarbon, Session) => &["gemini-carbon-5h", "gemini-carbon-wtu-5h"],
        (GeminiCarbon, Weekly) => &["gemini-carbon-weekly", "gemini-carbon-wtu-weekly"],
        (Shared, Session) => &["3p-5h"],
        (Shared, Weekly) => &["3p-weekly"],
        (Claude, Weekly) => &["claude-weekly"],
        (Claude, Other) => &["claude-quota"],
        (Gpt, Weekly) => &["gpt-weekly"],
        (Gpt, Other) => &["gpt-quota"],
        _ => return false,
    };
    allowed.contains(&w.id.as_str()) &&
        w.model_ids.len() <= 60 && w.model_ids.iter().all(|m| valid_antigravity_model(m)) &&
        (w.scope == AntigravityScope::Models) != w.model_ids.is_empty() &&
        (w.scope != AntigravityScope::Unknown || (w.left.is_none() && w.reset_at.is_none())) &&
        w.left.is_none_or(|left| (0.0..=100.0).contains(&left)) &&
        w.reset_at.is_none_or(|ms| chrono::DateTime::from_timestamp_millis(ms).is_some()) &&
        w.last_known_left.is_none_or(|left| (0.0..=100.0).contains(&left)) &&
        w.last_known_reset_at.is_none_or(|ms| chrono::DateTime::from_timestamp_millis(ms).is_some())
}

fn validate_antigravity(capacity: Capacity, now: chrono::DateTime<chrono::Utc>, alive: impl Fn(u32) -> bool) -> AntigravityStatus {
    let unavailable = |reason| AntigravityStatus::Unavailable { reason };
    if capacity.version != 2 { return unavailable("Unsupported capacity version"); }
    let Some(mut family) = capacity.families.antigravity else { return unavailable("Antigravity capacity absent"); };
    let age = now.signed_duration_since(capacity.generated_at);
    if age < chrono::Duration::zero() || age > chrono::Duration::seconds(150) {
        return unavailable("Broker capacity expired or in the future");
    }
    if family.broker_pid <= 1 || family.broker_pid > i32::MAX as u32 || !alive(family.broker_pid) {
        return unavailable("Broker process is not running");
    }
    if !family.connected { return unavailable("Broker connection unverified"); }
    let mut ids = std::collections::HashSet::new();
    if family.accounts.len() > 32 || family.accounts.iter().any(|a| {
        let mut windows = std::collections::HashSet::new();
        antigravity_alias(&a.instance_id) != Some(a.label.as_str()) || !ids.insert(a.instance_id.as_str()) ||
            [a.at, a.check_after].into_iter().flatten().any(|ms| chrono::DateTime::from_timestamp_millis(ms).is_none()) ||
            a.windows.len() > 32 || a.windows.iter().any(|w| !windows.insert(w.id.as_str()) || !valid_antigravity_window(w))
    }) {
        return unavailable("Malformed Antigravity capacity");
    }

    let now_ms = now.timestamp_millis();
    for account in &mut family.accounts {
        let sample_fresh = account.at.is_some_and(|at| at <= capacity.generated_at.timestamp_millis() &&
            at >= now_ms - 15 * 60_000);
        if !account.enabled || account.auth != AntigravityAuth::Authenticated || !sample_fresh {
            account.check_after = None;
            let keep_last_known = account.enabled && account.auth == AntigravityAuth::Authenticated;
            for window in &mut account.windows {
                if keep_last_known {
                    if window.last_known_left.is_none() {
                        window.last_known_left = window.left;
                        window.last_known_reset_at = window.reset_at;
                    }
                    if window.last_known_reset_at.is_some_and(|reset| reset <= now_ms && account.at.is_some_and(|at| at <= reset)) {
                        window.last_known_left = None;
                        window.last_known_reset_at = None;
                    }
                } else {
                    window.last_known_left = None;
                    window.last_known_reset_at = None;
                }
                window.left = None;
                window.reset_at = None;
                window.awaiting_refresh = false;
            }
            if !account.enabled || account.auth != AntigravityAuth::Authenticated {
                account.state = AntigravityState::Held;
                account.reason = Some(if account.enabled { AntigravityReason::AuthUnknown } else { AntigravityReason::Disabled });
            } else {
                account.state = AntigravityState::Unknown;
                if account.reason != Some(AntigravityReason::UsageUnavailable) {
                    account.reason = Some(AntigravityReason::StaleSample);
                }
            }
            continue;
        }
        for window in &mut account.windows {
            if window.reset_at.is_some_and(|reset| reset <= now_ms && account.at.is_some_and(|at| at <= reset)) {
                window.left = None;
                window.awaiting_refresh = true;
            }
        }
        if account.windows.iter().any(|w| w.awaiting_refresh) {
            account.state = AntigravityState::Held;
            account.reason = Some(AntigravityReason::AwaitingRefresh);
            account.check_after = None;
        }
    }
    AntigravityStatus::Available { generated_at: capacity.generated_at, accounts: family.accounts }
}

fn read_antigravity(file: &Path, now: chrono::DateTime<chrono::Utc>, alive: impl Fn(u32) -> bool) -> AntigravityStatus {
    let Ok(file) = std::fs::File::open(file) else {
        return AntigravityStatus::Unavailable { reason: "Broker capacity absent" };
    };
    let mut raw = Vec::new();
    const MAX_CAPACITY_BYTES: usize = 2 * 1024 * 1024;
    if file.take((MAX_CAPACITY_BYTES + 1) as u64).read_to_end(&mut raw).is_err() || raw.len() > MAX_CAPACITY_BYTES {
        return AntigravityStatus::Unavailable { reason: "Broker capacity unreadable or too large" };
    }
    match serde_json::from_slice(&raw) {
        Ok(capacity) => validate_antigravity(capacity, now, alive),
        Err(_) => AntigravityStatus::Unavailable { reason: "Malformed broker capacity" },
    }
}

fn rfc3339_ms(value: Option<&str>) -> Option<i64> {
    value.and_then(|v| chrono::DateTime::parse_from_rfc3339(v).ok()).map(|d| d.timestamp_millis())
}

fn is_gemini_model(model: &str) -> bool { model.starts_with("gemini-") && !model.contains("-image") }
fn is_shared_model(model: &str) -> bool { model.starts_with("claude-") || model.starts_with("gpt-oss-") }

/// Group-level 5h and weekly windows (Gemini, and the Claude/GPT pool Google calls "3p")
/// from per-model quotas that already carry their window details.
fn independent_windows(quotas: &std::collections::HashMap<String, crate::antigravity::quota::ModelQuota>) -> Vec<AntigravityWindow> {
    let mut models: Vec<&String> = quotas.keys().collect();
    models.sort();
    let pools: [(AntigravityGroup, &str, fn(&str) -> bool); 2] =
        [(AntigravityGroup::Gemini, "gemini", is_gemini_model), (AntigravityGroup::Shared, "3p", is_shared_model)];
    let mut out = Vec::new();
    for (group, prefix, in_pool) in pools {
        let Some(sample) = models.iter().filter(|m| in_pool(m.as_str())).filter_map(|m| quotas.get(*m))
            .find(|q| q.five_hour.is_some() || q.weekly.is_some()) else { continue };
        for (kind, suffix, window) in [(AntigravityWindowKind::Session, "5h", &sample.five_hour), (AntigravityWindowKind::Weekly, "weekly", &sample.weekly)] {
            let Some(window) = window else { continue };
            out.push(AntigravityWindow {
                id: format!("{prefix}-{suffix}"), kind, group, scope: AntigravityScope::Group, model_ids: Vec::new(),
                left: Some((window.remaining_fraction * 100.0).clamp(0.0, 100.0)),
                reset_at: rfc3339_ms(window.reset_time.as_deref()),
                awaiting_refresh: false, last_known_left: None, last_known_reset_at: None,
            });
        }
    }
    out
}

/// One T3 Antigravity instance read straight from Google (no broker, no T3), in the shape the
/// dashboard and widget already render. A reading carried over from an earlier success (the
/// login has expired) is stale: its numbers go in the last-known fields, as the broker path does.
fn from_independent(account: &crate::antigravity::t3_readonly::T3AntigravityAccount, now_ms: i64) -> AntigravityAccount {
    use crate::antigravity::t3_readonly::Status as Read;
    let label = antigravity_alias(&account.instance_id).unwrap_or(&account.instance_id).to_string();
    let mut windows = independent_windows(&account.quotas);
    let mut out = AntigravityAccount {
        instance_id: account.instance_id.clone(), label, enabled: true, auth: AntigravityAuth::Authenticated,
        at: None, state: AntigravityState::Unknown, check_after: None, reason: None, windows: Vec::new(),
        tag: account.tag.clone(), color: account.accent_color.clone(),
        email: account.email.clone(), managed: account.managed.then_some(true),
    };
    match account.status {
        Read::Ok => {
            out.at = rfc3339_ms(Some(&account.checked_at));
            out.state = if windows.is_empty() { AntigravityState::Unknown }
                else if windows.iter().any(|w| w.group == AntigravityGroup::Gemini && w.left.is_some_and(|left| left <= 0.0)) { AntigravityState::Limited }
                else { AntigravityState::Available };
            out.reason = windows.is_empty().then_some(AntigravityReason::UsageUnavailable);
            out.windows = windows;
        }
        Read::NoToken => {
            out.auth = AntigravityAuth::Unauthenticated;
            out.state = AntigravityState::Held;
            out.reason = Some(AntigravityReason::AuthUnknown);
        }
        Read::TokenExpired | Read::Error => {
            out.reason = Some(if account.status == Read::TokenExpired { AntigravityReason::TokenExpired } else { AntigravityReason::UsageUnavailable });
            out.at = rfc3339_ms(account.last_good_at.as_deref());
            for window in &mut windows {
                window.last_known_left = window.left.take();
                window.last_known_reset_at = window.reset_at.take();
                if window.last_known_reset_at.is_some_and(|reset| reset <= now_ms && out.at.is_some_and(|at| at <= reset)) {
                    window.last_known_left = None;
                    window.last_known_reset_at = None;
                }
            }
            out.windows = windows;
        }
    }
    out
}

fn has_fresh_broker_sample(account: &AntigravityAccount, now_ms: i64) -> bool {
    account.auth == AntigravityAuth::Authenticated
        && account.windows.iter().any(|w| w.group == AntigravityGroup::Gemini && w.left.is_some())
        && account.at.is_some_and(|at| now_ms - at <= 15 * 60_000)
}

/// The broker's reading wins for an account only while it is fresh; otherwise the independent
/// reading replaces it (or adds the account), so the numbers no longer depend on T3 supporting Antigravity.
fn merge_antigravity(broker: AntigravityStatus, independent: Vec<AntigravityAccount>, now: chrono::DateTime<chrono::Utc>) -> AntigravityStatus {
    let (mut accounts, why) = match broker {
        AntigravityStatus::Available { accounts, .. } => (accounts, "No Antigravity instances reported by T3"),
        AntigravityStatus::Unavailable { reason } => (Vec::new(), reason),
    };
    let now_ms = now.timestamp_millis();
    for account in independent {
        match accounts.iter().position(|a| a.instance_id == account.instance_id) {
            Some(i) if has_fresh_broker_sample(&accounts[i], now_ms) => {
                if account.tag.is_some() { accounts[i].tag = account.tag; }
                if account.color.is_some() { accounts[i].color = account.color; }
                if account.email.is_some() { accounts[i].email = account.email; }
                if account.managed.is_some() { accounts[i].managed = account.managed; }
            }
            Some(i) => accounts[i] = account,
            None => accounts.push(account),
        }
    }
    if accounts.is_empty() { return AntigravityStatus::Unavailable { reason: why }; }
    accounts.sort_by(|a, b| a.instance_id.cmp(&b.instance_id));
    AntigravityStatus::Available { generated_at: now, accounts }
}

#[tauri::command]
pub async fn get_t3_antigravity_status(force: Option<bool>) -> AntigravityStatus {
    let Some(home) = dirs::home_dir() else { return AntigravityStatus::Unavailable { reason: "Home directory unavailable" }; };
    let now = chrono::Utc::now();
    let force_read = force.unwrap_or(false);
    let broker = read_antigravity(&home.join(".local/state/t3-account-broker/capacity.json"), now, broker_alive);
    let independent = match crate::antigravity::t3_readonly::read_t3_antigravity_limits(force_read).await {
        Ok(list) => list.iter().map(|a| from_independent(a, now.timestamp_millis())).collect(),
        Err(_) => Vec::new(),
    };
    merge_antigravity(broker, independent, now)
}

// ---- Cross-project quota balance (A7 + Claude, earliest reset first) ----
// Written every 2 minutes by `t3-broker balance --write` (t3-broker-balance.timer). Read-only here: the
// Switcher shows the plan, it never routes from it. Only the fields the broker tab shows are kept.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BalanceRow {
    tag: String,
    switcher_id: String,
    instance_id: Option<String>,
    weekly_left: Option<f64>,
    weekly_reset_at: Option<String>,
    session_left: Option<f64>,
    active_turns: Option<u32>,
    cap: u32,
    eligible: bool,
    #[serde(default)]
    reserved: bool,
    #[serde(default)]
    reasons: Vec<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BalanceClaude {
    rows: Vec<BalanceRow>,
    edf: Vec<String>,
    reserve: Vec<String>,
    total_left_percent: Option<f64>,
    waste_at_risk_percent: Option<f64>,
    status_fresh: bool,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BalanceA7 {
    instance_id: String,
    state: String,
    weekly_left: Option<f64>,
    weekly_reset_at: Option<String>,
    session_left: Option<f64>,
    avg_burn_per_h: Option<f64>,
    need_rate_per_h: Option<f64>,
    pace_ratio: Option<f64>,
    exhaust_in_h: Option<f64>,
    #[serde(default)]
    reasons: Vec<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BalanceDecision {
    family: String,
    instance_id: Option<String>,
    tag: Option<String>,
    model: Option<String>,
    reason: Option<String>,
    warning: Option<String>,
    defer_until: Option<String>,
}
#[derive(Deserialize, Serialize)]
pub struct BalancePin { title: String }
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BalancePlan {
    version: u8,
    generated_at: chrono::DateTime<chrono::Utc>,
    claude: BalanceClaude,
    antigravity: BalanceA7,
    decisions: std::collections::BTreeMap<String, BalanceDecision>,
    #[serde(default)]
    pins: Vec<BalancePin>,
}
#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum BalanceStatus {
    Available { plan: BalancePlan },
    Unavailable { reason: &'static str },
}
fn clip(s: &mut String, n: usize) { if s.chars().count() > n { *s = s.chars().take(n).collect(); } }
fn validate_balance(mut plan: BalancePlan, now: chrono::DateTime<chrono::Utc>) -> BalanceStatus {
    let unavailable = |reason| BalanceStatus::Unavailable { reason };
    if plan.version != 1 { return unavailable("Unsupported balance version"); }
    let age = now.signed_duration_since(plan.generated_at);
    // The timer writes every 2 minutes; 10 minutes covers a missed run or two.
    if age < -chrono::Duration::seconds(60) || age > chrono::Duration::minutes(10) { return unavailable("Balance snapshot expired or in the future"); }
    let pct = |v: Option<f64>| v.is_none_or(|v| (0.0..=100.0).contains(&v));
    if plan.claude.rows.len() > 32 || plan.decisions.len() > 8 || plan.pins.len() > 16
        || plan.claude.rows.iter().any(|r| !pct(r.weekly_left) || !pct(r.session_left) || r.cap > 5)
        || !pct(plan.antigravity.weekly_left) || !pct(plan.antigravity.session_left) {
        return unavailable("Malformed balance snapshot");
    }
    for r in &mut plan.claude.rows {
        clip(&mut r.tag, 8);
        r.reasons.truncate(6);
        for x in &mut r.reasons { clip(x, 120); }
    }
    plan.claude.edf.truncate(32); plan.claude.reserve.truncate(4);
    plan.antigravity.reasons.truncate(4);
    for x in &mut plan.antigravity.reasons { clip(x, 200); }
    for d in plan.decisions.values_mut() {
        if let Some(r) = d.reason.as_mut() { clip(r, 300); }
        if let Some(w) = d.warning.as_mut() { clip(w, 160); }
    }
    for p in &mut plan.pins { clip(&mut p.title, 60); }
    BalanceStatus::Available { plan }
}
fn read_balance(file: &Path, now: chrono::DateTime<chrono::Utc>) -> BalanceStatus {
    let Ok(file) = std::fs::File::open(file) else { return BalanceStatus::Unavailable { reason: "Balance snapshot absent (is t3-broker-balance.timer enabled?)" }; };
    let mut raw = Vec::new();
    if file.take(262_145).read_to_end(&mut raw).is_err() || raw.len() > 262_144 { return BalanceStatus::Unavailable { reason: "Balance snapshot unreadable or too large" }; }
    match serde_json::from_slice(&raw) {
        Ok(plan) => validate_balance(plan, now),
        Err(_) => BalanceStatus::Unavailable { reason: "Malformed balance snapshot" },
    }
}
#[tauri::command]
pub fn get_quota_balance() -> BalanceStatus {
    let Some(home) = dirs::home_dir() else { return BalanceStatus::Unavailable { reason: "Home directory unavailable" }; };
    read_balance(&home.join(".local/state/t3-account-broker/balance.json"), chrono::Utc::now())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn balance_json(now: chrono::DateTime<chrono::Utc>) -> serde_json::Value {
        serde_json::json!({"version":1,"generatedAt":now,"policy":{"x":1},
          "claude":{"rows":[{"tag":"ME","switcherId":"account-8","instanceId":"claudeAgent_alpha","weeklyLeft":24.0,"weeklyResetAt":"2026-12-19T19:00:00Z","sessionLeft":75.0,"activeTurns":1,"cap":3,"eligible":true,"reasons":[],"extra":"ignored"},
            {"tag":"G1","switcherId":"quinary","instanceId":"claudeAgent_beta","weeklyLeft":100.0,"weeklyResetAt":null,"sessionLeft":null,"activeTurns":null,"cap":3,"eligible":true,"reserved":true,"reasons":[]}],
            "edf":["ME","G1"],"reserve":["G1"],"totalLeftPercent":124.0,"wasteAtRiskPercent":60.0,"statusFresh":true},
          "antigravity":{"instanceId":"antigravity_main","state":"over-pace","weeklyLeft":22.7,"weeklyResetAt":"2026-12-19T22:10:00Z","sessionLeft":85.0,"avgBurnPerH":0.89,"needRatePerH":0.28,"paceRatio":3.2,"exhaustInH":25.4,"reasons":["runs dry early"]},
          "decisions":{"work":{"family":"claude","instanceId":"claudeAgent_alpha","tag":"ME","model":"claude-opus-5-5","reason":"EDF"},"gemini":{"family":"antigravity","instanceId":"antigravity_main","model":"gemini-4-neon","reason":"stays"}},
          "pins":[{"title":"Lead","threadId":"x"},{"title":"Planner"}],"excluded":["codex"]})
    }
    fn balance_ok(s: BalanceStatus) -> bool { matches!(s, BalanceStatus::Available { .. }) }
    #[test]
    fn quota_balance_snapshot_is_validated_and_trimmed() {
        let now = chrono::Utc::now();
        let plan: BalancePlan = serde_json::from_value(balance_json(now)).unwrap();
        let BalanceStatus::Available { plan } = validate_balance(plan, now + chrono::Duration::minutes(9)) else { panic!("fresh plan refused") };
        assert_eq!(plan.claude.edf, vec!["ME", "G1"]);
        assert!(plan.claude.rows[1].reserved && !plan.claude.rows[0].reserved);
        assert_eq!(plan.decisions["work"].tag.as_deref(), Some("ME"));
        let out = serde_json::to_value(BalanceStatus::Available { plan }).unwrap();
        assert_eq!(out["status"], "available");
        assert_eq!(out["plan"]["claude"]["rows"][0]["weeklyResetAt"], "2026-12-19T19:00:00Z");
        assert!(out["plan"].get("policy").is_none(), "only the shown fields pass through");
        let stale: BalancePlan = serde_json::from_value(balance_json(now)).unwrap();
        assert!(!balance_ok(validate_balance(stale, now + chrono::Duration::minutes(11))));
        let mut v = balance_json(now); v["version"] = 2.into();
        assert!(!balance_ok(validate_balance(serde_json::from_value(v).unwrap(), now)));
        let mut v = balance_json(now); v["claude"]["rows"][0]["weeklyLeft"] = 140.0.into();
        assert!(!balance_ok(validate_balance(serde_json::from_value(v).unwrap(), now)));
        let mut v = balance_json(now); v["antigravity"]["reasons"] = serde_json::json!(["x".repeat(500)]);
        let BalanceStatus::Available { plan } = validate_balance(serde_json::from_value(v).unwrap(), now) else { panic!() };
        assert_eq!(plan.antigravity.reasons[0].chars().count(), 200);
    }
    #[test]
    fn quota_balance_file_absent_large_or_malformed() {
        let dir = std::env::temp_dir().join(format!("balance-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let now = chrono::Utc::now();
        assert!(!balance_ok(read_balance(&dir.join("none.json"), now)));
        let f = dir.join("balance.json");
        std::fs::write(&f, "{").unwrap();
        assert!(!balance_ok(read_balance(&f, now)));
        std::fs::write(&f, vec![b' '; 262_145]).unwrap();
        assert!(!balance_ok(read_balance(&f, now)));
        std::fs::write(&f, serde_json::to_vec(&balance_json(now)).unwrap()).unwrap();
        assert!(balance_ok(read_balance(&f, now)));
        let _ = std::fs::remove_dir_all(&dir);
    }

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

    fn antigravity_capacity(now: chrono::DateTime<chrono::Utc>) -> serde_json::Value {
        let at = now.timestamp_millis();
        serde_json::json!({
            "version": 2, "generatedAt": now,
            "families": {
                "claude": {"accounts": []}, "codex": {"accounts": []},
                "antigravity": {
                    "brokerPid": 20, "connected": true,
                    "accounts": [{
                        "instanceId": "antigravity_test_ag", "label": "test", "enabled": true,
                        "auth": "authenticated", "at": at - 1000, "state": "limited",
                        "checkAfter": at + 1000, "reason": null, "ignored": "fixture-email@example.invalid",
                        "windows": [{
                            "id": "gemini-5h", "kind": "session", "group": "gemini",
                            "scope": "group", "modelIds": [], "left": 0, "resetAt": at + 1000,
                            "awaitingRefresh": false
                        }]
                    }]
                }
            }
        })
    }

    fn ag_validate(value: serde_json::Value, now: chrono::DateTime<chrono::Utc>, alive: bool) -> serde_json::Value {
        let status = validate_antigravity(serde_json::from_value(value).unwrap(), now, |_| alive);
        serde_json::to_value(status).unwrap()
    }

    #[test]
    fn t3_antigravity_reader_rechecks_publisher_sample_and_reset() {
        let now = chrono::Utc::now();
        let input = antigravity_capacity(now);
        let fresh = ag_validate(input.clone(), now, true);
        assert_eq!(fresh["status"], "available");
        assert_eq!(fresh["accounts"][0]["windows"][0]["left"].as_f64(), Some(0.0));
        assert!(!fresh.to_string().contains("fixture-email"));

        let crossed = ag_validate(input.clone(), now + chrono::Duration::seconds(1), true);
        assert_eq!(crossed["accounts"][0]["state"], "held");
        assert_eq!(crossed["accounts"][0]["reason"], "awaiting_refresh");
        assert!(crossed["accounts"][0]["windows"][0]["left"].is_null());
        assert!(crossed["accounts"][0]["checkAfter"].is_null());

        let mut stale = input.clone();
        stale["families"]["antigravity"]["accounts"][0]["at"] =
            serde_json::json!(now.timestamp_millis() - 900_001);
        let stale = ag_validate(stale, now, true);
        assert_eq!(stale["accounts"][0]["state"], "unknown");
        assert!(stale["accounts"][0]["windows"][0]["left"].is_null());

        let mut future = input.clone();
        future["families"]["antigravity"]["accounts"][0]["at"] =
            serde_json::json!(now.timestamp_millis() + 1);
        assert_eq!(ag_validate(future, now, true)["accounts"][0]["reason"], "stale_sample");

        let mut expired = input.clone();
        expired["families"]["antigravity"]["accounts"][0]["auth"] = serde_json::json!("unauthenticated");
        assert_eq!(ag_validate(expired, now, true)["accounts"][0]["reason"], "auth_unknown");

        let mut disconnected = input.clone();
        disconnected["families"]["antigravity"]["connected"] = serde_json::json!(false);
        assert_eq!(ag_validate(disconnected, now, true)["status"], "unavailable");
        assert_eq!(ag_validate(input.clone(), now, false)["status"], "unavailable");
        assert_eq!(ag_validate(input.clone(), now + chrono::Duration::seconds(151), true)["status"], "unavailable");
        assert_eq!(ag_validate(input, now - chrono::Duration::seconds(1), true)["status"], "unavailable");
    }

    #[test]
    fn t3_antigravity_reader_bounds_output_and_handles_legacy_capacity() {
        let now = chrono::Utc::now();
        let mut old = antigravity_capacity(now);
        old["families"].as_object_mut().unwrap().remove("antigravity");
        assert_eq!(ag_validate(old, now, true)["reason"], "Antigravity capacity absent");

        let mut ag_main = antigravity_capacity(now);
        ag_main["families"]["antigravity"]["accounts"][0]["instanceId"] = serde_json::json!("antigravity_main");
        ag_main["families"]["antigravity"]["accounts"][0]["label"] = serde_json::json!("main");
        assert_eq!(ag_validate(ag_main, now, true)["status"], "available");

        let mut alias = antigravity_capacity(now);
        alias["families"]["antigravity"]["accounts"][0]["label"] = serde_json::json!("private@example.invalid");
        assert_eq!(ag_validate(alias, now, true)["reason"], "Malformed Antigravity capacity");

        let mut malformed = antigravity_capacity(now);
        malformed["families"]["antigravity"]["accounts"][0]["windows"][0]["left"] = serde_json::json!(101);
        assert_eq!(ag_validate(malformed, now, true)["reason"], "Malformed Antigravity capacity");

        let dir = std::env::temp_dir().join(format!("t3-antigravity-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("capacity.json");
        assert!(matches!(read_antigravity(&file, now, |_| true), AntigravityStatus::Unavailable {..}));
        std::fs::write(&file, vec![b' '; 2 * 1024 * 1024 + 1]).unwrap();
        assert!(matches!(read_antigravity(&file, now, |_| true), AntigravityStatus::Unavailable {..}));
        std::fs::write(&file, serde_json::to_vec(&antigravity_capacity(now)).unwrap()).unwrap();
        assert!(matches!(read_antigravity(&file, now, |_| true), AntigravityStatus::Available {..}));
        std::fs::remove_dir_all(dir).unwrap();
    }


    fn read_account_fixture(status: crate::antigravity::t3_readonly::Status, quotas_json: serde_json::Value, last_good_at: Option<&str>) -> crate::antigravity::t3_readonly::T3AntigravityAccount {
        let quotas = serde_json::from_value(quotas_json).unwrap();
        crate::antigravity::t3_readonly::T3AntigravityAccount {
            instance_id: "antigravity_main".into(), display_name: "A7".into(), tag: None, accent_color: None, email: None, tier: None,
            status, token_expires_at: None, message: None, checked_at: "2026-12-01T00:00:00Z".into(),
            last_good_at: last_good_at.map(str::to_string), managed: false, quotas,
        }
    }

    fn near(value: Option<f64>, want: f64) -> bool { value.is_some_and(|v| (v - want).abs() < 1e-9) }

    fn model_quotas() -> serde_json::Value {
        let window = |left: f64, reset: &str| serde_json::json!({"remaining_fraction": left, "reset_time": reset});
        serde_json::json!({
            "gemini-3-flash": {"remaining_fraction": 0.1, "reset_time": "2026-12-03T07:14:22Z", "updated_at": "x",
                "five_hour": window(0.88, "2026-12-01T05:00:00Z"), "weekly": window(0.14, "2026-12-03T07:14:22Z")},
            "gemini-3.1-flash-image": {"remaining_fraction": 1.0, "reset_time": null, "updated_at": "x"},
            "claude-opus-5-5-high": {"remaining_fraction": 1.0, "reset_time": null, "updated_at": "x",
                "five_hour": window(1.0, "2026-12-01T05:00:00Z"), "weekly": window(1.0, "2026-12-03T07:14:22Z")}
        })
    }

    #[test]
    fn independent_reading_becomes_gemini_and_shared_windows() {
        let account = from_independent(&read_account_fixture(crate::antigravity::t3_readonly::Status::Ok, model_quotas(), None), 0);
        let v = serde_json::to_value(&account).unwrap();
        assert_eq!(v["label"], "main");
        assert_eq!(v["auth"], "authenticated");
        assert_eq!(v["state"], "available");
        let ids: Vec<_> = v["windows"].as_array().unwrap().iter().map(|w| w["id"].as_str().unwrap().to_string()).collect();
        assert_eq!(ids, vec!["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
        assert!(near(v["windows"][0]["left"].as_f64(), 88.0));
        assert!(v["windows"].as_array().unwrap().iter().all(|w| valid_antigravity_window(&serde_json::from_value(w.clone()).unwrap())));
        // An exhausted Gemini pool is a limit; an exhausted shared pool alone is not.
        let mut exhausted = model_quotas();
        exhausted["gemini-3-flash"]["five_hour"]["remaining_fraction"] = serde_json::json!(0.0);
        let limited = from_independent(&read_account_fixture(crate::antigravity::t3_readonly::Status::Ok, exhausted, None), 0);
        assert!(matches!(limited.state, AntigravityState::Limited));
    }

    #[test]
    fn expired_login_shows_last_known_bars_marked_stale() {
        let read = crate::antigravity::t3_readonly::Status::TokenExpired;
        let before_reset = chrono::DateTime::parse_from_rfc3339("2026-12-01T01:00:00Z").unwrap().timestamp_millis();
        let account = from_independent(&read_account_fixture(read, model_quotas(), Some("2026-12-01T00:00:00Z")), before_reset);
        let v = serde_json::to_value(&account).unwrap();
        assert_eq!(v["reason"], "token_expired");
        assert_eq!(v["windows"][0]["left"], serde_json::Value::Null);
        assert!(near(v["windows"][0]["lastKnownLeft"].as_f64(), 88.0));
        // Once the old 5h window has reset, its last-known value is not shown as current.
        let after_reset = chrono::DateTime::parse_from_rfc3339("2026-12-01T06:00:00Z").unwrap().timestamp_millis();
        let later = from_independent(&read_account_fixture(read, model_quotas(), Some("2026-12-01T00:00:00Z")), after_reset);
        let v = serde_json::to_value(&later).unwrap();
        assert!(v["windows"][0].get("lastKnownLeft").is_none());
        assert!(near(v["windows"][1]["lastKnownLeft"].as_f64(), 14.0));
        // No reading ever: no bars, nothing invented.
        let none = from_independent(&read_account_fixture(read, serde_json::json!({}), None), after_reset);
        assert!(none.windows.is_empty());
    }

    #[test]
    fn independent_reading_replaces_a_stale_broker_entry_but_not_a_fresh_one() {
        let now = chrono::Utc::now();
        let stale_broker = |at: Option<i64>, left: Option<f64>| serde_json::from_value::<AntigravityAccount>(serde_json::json!({
            "instanceId": "antigravity_main", "label": "main", "enabled": true, "auth": "authenticated", "at": at,
            "state": "available", "checkAfter": null, "reason": null,
            "windows": [{"id":"gemini-5h","kind":"session","group":"gemini","scope":"group","modelIds":[],"left":left,"resetAt":null,"awaitingRefresh":false}]
        })).unwrap();
        let independent = || vec![from_independent(&read_account_fixture(crate::antigravity::t3_readonly::Status::Ok, model_quotas(), None), now.timestamp_millis())];
        let unavailable = || AntigravityStatus::Unavailable { reason: "Broker connection unverified" };
        let fresh = |s: AntigravityStatus| match s { AntigravityStatus::Available { accounts, .. } => accounts, _ => panic!("expected accounts") };
        // Broker unavailable: independent accounts alone make the status available.
        assert_eq!(fresh(merge_antigravity(unavailable(), independent(), now)).len(), 1);
        // No independent accounts and no broker: still unavailable, with the broker's reason.
        assert!(matches!(merge_antigravity(unavailable(), Vec::new(), now), AntigravityStatus::Unavailable { reason: "Broker connection unverified" }));
        // A fresh broker sample is kept (left 42), a stale or empty one is replaced (left 88).
        let broker = |a| AntigravityStatus::Available { generated_at: now, accounts: vec![a] };
        let kept = fresh(merge_antigravity(broker(stale_broker(Some(now.timestamp_millis()), Some(42.0))), independent(), now));
        assert_eq!(kept[0].windows[0].left, Some(42.0));
        let replaced = fresh(merge_antigravity(broker(stale_broker(None, None)), independent(), now));
        assert!(near(replaced[0].windows[0].left, 88.0));
        // A 3p-only broker sample (missing Gemini windows) must not shadow fresh independent Gemini limits.
        let mut shared_only = stale_broker(Some(now.timestamp_millis()), Some(100.0));
        shared_only.windows[0].id = "3p-5h".into();
        shared_only.windows[0].group = AntigravityGroup::Shared;
        let merged_shared = fresh(merge_antigravity(broker(shared_only), independent(), now));
        assert!(near(merged_shared[0].windows[0].left, 88.0));
    }
}
