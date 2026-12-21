//! Read-only Claude Code subscription usage. Credentials never reach the WebView.
use serde::{Serialize, Deserialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    sync::OnceLock,
    collections::HashMap,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Window {
    pub label: String,
    pub used_percent: f64,
    pub resets_at: Option<String>,
    pub weekly_allowance_percent: Option<f64>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Usage {
    pub session_known: bool,
    pub session_reset_at: Option<String>,
    pub session_used_percent: Option<f64>,
    pub weekly_available: bool,
    pub account: String,
    pub plan: String,
    pub rate_limit_tier: Option<String>,
    pub windows: Vec<Window>,
    pub updated_at: String,
    /// Usage credits ("extra usage"): paid usage that continues past the plan limits.
    /// Claude has no manual window reset; this is the only way past a limit before it resets.
    /// None = Anthropic did not report it (older saved readings too).
    #[serde(default)]
    pub credits: Option<Credits>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Credits {
    /// Turned on for this subscription; usage continues after a limit is hit.
    pub enabled: bool,
    /// Turned on before but the spending cap for this period has been reached.
    pub spend_limit_reached: bool,
    /// Switched off by the account holder (as opposed to never offered).
    pub user_disabled: bool,
}

fn credits(body: &Value) -> Option<Credits> {
    let extra = body.get("extra_usage").filter(|v| v.is_object())?;
    Some(Credits {
        enabled: extra["is_enabled"] == Value::Bool(true),
        spend_limit_reached: extra["spend_limit_reached"] == Value::Bool(true),
        user_disabled: extra["user_disabled"] == Value::Bool(true),
    })
}
type Cache = (Vec<u8>, Instant, Result<Usage, String>);

/// Last successful reading per profile, kept on disk so limits stay visible
/// across restarts while Anthropic rate-limits the usage endpoint.
fn last_usage_path(root: &Path) -> Option<PathBuf> {
    let key = Sha256::digest(root.to_string_lossy().as_bytes())[..6].iter().map(|b| format!("{b:02x}")).collect::<String>();
    Some(dirs::home_dir()?.join(".codex-switcher/claude-usage-last").join(format!("{key}.json")))
}

fn save_last_usage(root: &Path, usage: &Usage) {
    let Some(path) = last_usage_path(root) else { return; };
    if let Some(dir) = path.parent() { let _ = std::fs::create_dir_all(dir); }
    if let Ok(raw) = serde_json::to_vec(usage) { let _ = std::fs::write(path, raw); }
}

#[tauri::command]
pub async fn get_last_claude_usage(account_id: Option<String>) -> Result<Option<Usage>, String> {
    let root = crate::claude_accounts::config_dir(account_id.as_deref().unwrap_or("default"))?;
    Ok(last_usage_path(&root)
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|raw| serde_json::from_slice(&raw).ok()))
}

/// While Anthropic says "retry after", do not ask again, even when forced.
static RETRY_UNTIL: OnceLock<std::sync::Mutex<HashMap<PathBuf, Instant>>> = OnceLock::new();

/// Live plan for one login. The login file keeps the plan and tier from sign-in time, so a seat
/// change (for example Max 5x back to a standard Team seat) never reaches it until a re-login.
#[derive(Clone, Debug, PartialEq)]
struct Profile {
    plan: String,
    tier: Option<String>,
    /// Who the token really belongs to. `.claude.json` is only a copy written at sign-in time.
    email: Option<String>,
}

fn profile_from(body: &Value) -> Option<Profile> {
    let org = body.get("organization").filter(|v| v.is_object())?;
    let kind = org["organization_type"].as_str().filter(|s| !s.is_empty())?;
    Some(Profile {
        plan: kind.strip_prefix("claude_").unwrap_or(kind).to_string(),
        tier: org["rate_limit_tier"].as_str().filter(|s| !s.is_empty()).map(String::from),
        email: body.pointer("/account/email").and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from),
    })
}

type ProfileCache = std::sync::Mutex<HashMap<PathBuf, (Instant, String, Option<Profile>)>>;
static PROFILES: OnceLock<ProfileCache> = OnceLock::new();

/// One profile call per login per hour (ten minutes after a failure). Any failure means the
/// caller keeps the plan from the login file.
async fn live_profile(root: &Path, token: &str) -> Option<Profile> {
    let cache = PROFILES.get_or_init(Default::default);
    // A re-login replaces the token, so the cached answer belongs to the token it was read with.
    let tail: String = token.chars().rev().take(16).collect();
    if let Some((at, seen, cached)) = cache.lock().ok().and_then(|m| m.get(root).cloned()) {
        if seen != tail { /* different login: read it again */ } else {
        let ttl = if cached.is_some() { 3600 } else { 600 };
        if at.elapsed() < Duration::from_secs(ttl) { return cached; }
        }
    }
    let fetched = async {
        let response = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build().ok()?
            .get("https://api.anthropic.com/api/oauth/profile")
            .bearer_auth(token)
            .header("anthropic-beta", "oauth-2025-04-20")
            .header("User-Agent", "claude-code/2.0")
            .send().await.ok()?;
        if !response.status().is_success() { return None; }
        profile_from(&response.json::<Value>().await.ok()?)
    }.await;
    if let Ok(mut m) = cache.lock() { m.insert(root.to_path_buf(), (Instant::now(), tail, fetched.clone())); }
    fetched
}

fn windows(body: &Value) -> Vec<Window> {
    let mut result = Vec::new();
    // Current usage responses describe model scopes explicitly. Do not infer a
    // Fable allowance from plan names or internal legacy bucket codenames.
    if let Some(limits) = body["limits"].as_array() {
        for (index, limit) in limits.iter().enumerate() {
            let Some(used) = limit["percent"].as_f64().filter(|p| p.is_finite() && *p >= 0.0) else { continue; };
            let label = match limit["kind"].as_str().unwrap_or("") {
                "session" => "Session · 5 hours".into(),
                "weekly_all" => "Weekly · all models".into(),
                "weekly_scoped" => {
                    let model = limit.pointer("/scope/model/display_name").and_then(Value::as_str);
                    let surface = limit.pointer("/scope/surface/display_name").and_then(Value::as_str);
                    format!("Weekly · {}", model.or(surface).unwrap_or("Scoped usage"))
                }
                other => other.replace('_', " "),
            };
            let allowance = body["weekly_scoped_shares"].as_array().and_then(|shares| shares.iter()
                .find(|share| share["limit_index"].as_u64() == Some(index as u64)))
                .and_then(|share| share["allowance_percent_of_weekly"].as_f64())
                .filter(|p| p.is_finite() && *p >= 0.0);
            result.push(Window { label, used_percent: used,
                resets_at: limit["resets_at"].as_str().map(String::from),
                weekly_allowance_percent: allowance });
        }
    }
    let has_structured_limits = !result.is_empty();
    for (key, label) in [
        ("five_hour", "Session · 5 hours"), ("seven_day", "Weekly · all models"),
        ("seven_day_opus", "Weekly · Opus"), ("seven_day_sonnet", "Weekly · Sonnet"),
        ("seven_day_fable", "Weekly · Fable"), ("seven_day_oauth_apps", "Weekly · OAuth apps"),
        ("extra_usage", "Usage credits"),
    ] {
        if key != "extra_usage" && has_structured_limits { continue; }
        let w = &body[key];
        if key == "extra_usage" && w["is_enabled"] != Value::Bool(true) { continue; }
        let Some(used_percent) = w["utilization"].as_f64().filter(|p| p.is_finite() && *p >= 0.0) else { continue; };
        result.push(Window { label: label.into(), used_percent,
            resets_at: w["resets_at"].as_str().map(String::from), weekly_allowance_percent: None });
    }
    result
}

/// Who a slot's login really belongs to (live profile first, then the saved copy). None = unknown.
pub async fn email_for_root(root: &Path) -> Option<String> {
    let raw = tokio::fs::read(root.join(".credentials.json")).await.ok()?;
    let auth: Value = serde_json::from_slice(&raw).ok()?;
    let token = auth["claudeAiOauth"]["accessToken"].as_str().filter(|s| !s.is_empty())?;
    if let Some(email) = live_profile(root, token).await.and_then(|p| p.email) { return Some(email); }
    let saved = tokio::fs::read(root.join(".claude.json")).await.ok()?;
    serde_json::from_slice::<Value>(&saved).ok()?.pointer("/oauthAccount/emailAddress").and_then(Value::as_str).map(String::from)
}

async fn account_name(root: &Path, default_root: &Path, home: &Path) -> String {
    let metadata = tokio::fs::read(root.join(".claude.json")).await.ok().or(
        if root == default_root { tokio::fs::read(home.join(".claude.json")).await.ok() }
        else { None }
    );
    metadata.and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
        .and_then(|v| v.pointer("/oauthAccount/emailAddress").and_then(Value::as_str).map(String::from))
        .unwrap_or_else(|| "Local Claude Code account".into())
}

#[tauri::command]
pub async fn get_claude_usage(force: bool, account_id: Option<String>) -> Result<Usage, String> {
    let root = crate::claude_accounts::config_dir(account_id.as_deref().unwrap_or("default"))?;
    usage_for_root(force, &root).await
}

pub async fn usage_for_root(force: bool, root: &Path) -> Result<Usage, String> {
    let home = dirs::home_dir().ok_or("Home directory unavailable")?;
    let raw = tokio::fs::read(root.join(".credentials.json"))
        .await
        .map_err(|_| "No local Claude Code login. Click Sign in to connect your Claude subscription.")?;
    let auth: Value =
        serde_json::from_slice(&raw).map_err(|_| "Cannot read Claude Code login data")?;
    let oauth = &auth["claudeAiOauth"];
    let token = oauth["accessToken"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("No Claude subscription login. Click Sign in to connect your Claude subscription.")?;
    if oauth["expiresAt"]
        .as_i64()
        .is_some_and(|ms| ms <= chrono::Utc::now().timestamp_millis())
    {
        // An expired access token with a live refresh token is not a dead login: claude_renew renews it within minutes.
        return Err(if crate::claude_renew::renewable(root) {
            "Claude access token expired; the Switcher renews it automatically within 10 minutes. Showing last known.".into()
        } else {
            "Claude login expired. Click Sign in / Re-login to renew it.".into()
        });
    }
    // Cache successes and failures; serialize requests to avoid duplicate mounts/polling.
    static CACHE: OnceLock<tokio::sync::Mutex<HashMap<PathBuf, Cache>>> = OnceLock::new();
    let mut cache = CACHE
        .get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
        .lock()
        .await;
    let fingerprint = Sha256::digest(token.as_bytes()).to_vec();
    let blocked = RETRY_UNTIL.get_or_init(Default::default).lock().ok()
        .and_then(|m| m.get(root).copied()).is_some_and(|until| until > Instant::now());
    if blocked {
        if let Some((_, _, result)) = cache.get(root) { return result.clone(); }
    }
    if let Some((key, fetched, result)) = cache.get(root) {
        if key == &fingerprint
            && fetched.elapsed() < Duration::from_secs(if force { 30 } else { 300 })
        {
            return result.clone();
        }
    }
    let result = async {
        let response = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| "Cannot create usage client")?
            .get("https://api.anthropic.com/api/oauth/usage")
            .bearer_auth(token)
            .header("anthropic-beta", "oauth-2025-04-20")
            .header("User-Agent", "claude-code/2.0")
            .send()
            .await
            .map_err(|_| "Claude usage is temporarily unreachable")?;
        if !response.status().is_success() {
            // No inference-request fallback when rate-limited: the last saved reading stays
            // visible (get_last_claude_usage), and T3 treats unknown quota as such.
            let retry_after = response.headers().get("retry-after")
                .and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<u64>().ok())
                .map(|secs| secs.clamp(30, 3600));
            return Err(match response.status().as_u16() {
                401 | 403 => "Claude login needs renewal. Click Sign in / Re-login to renew it.".into(),
                429 => match retry_after {
                    Some(secs) => {
                        if let Ok(mut m) = RETRY_UNTIL.get_or_init(Default::default).lock() {
                            m.insert(root.to_path_buf(), Instant::now() + Duration::from_secs(secs));
                        }
                        let at = chrono::Local::now() + chrono::Duration::seconds(secs as i64);
                        format!("Claude usage is rate limited until {}.", at.format("%H:%M"))
                    }
                    None => "Claude usage is rate limited. Wait a few minutes before refreshing.".into(),
                },
                code => format!("Claude usage unavailable (HTTP {code})"),
            });
        }
        let body: Value = response
            .json()
            .await
            .map_err(|_| "Claude returned invalid usage data")?;
        let windows = windows(&body);
        if windows.is_empty() {
            return Err("Claude has not supplied quota data for this login".into());
        }
        let profile = live_profile(root, token).await;
        // The live profile names the token's real owner; the saved copy can be stale or wrong.
        let account = match profile.as_ref().and_then(|p| p.email.clone()) {
            Some(email) => email,
            None => account_name(root, &crate::claude_accounts::config_dir("default")?, &home).await,
        };
        let session = body["limits"].as_array().and_then(|v|v.iter().find(|w|w["kind"]=="session"));
        let weekly = body["limits"].as_array().and_then(|v|v.iter().find(|w|w["kind"]=="weekly_all"));
        let usage = Usage {
            session_known: session.is_some() || body.get("five_hour").is_some(),
            session_reset_at: session.map(|v|&v["resets_at"]).unwrap_or(&body["five_hour"]["resets_at"]).as_str().map(String::from),
            session_used_percent: session.map(|v|&v["percent"]).unwrap_or(&body["five_hour"]["utilization"]).as_f64(),
            weekly_available: weekly.map(|v|&v["percent"]).unwrap_or(&body["seven_day"]["utilization"]).as_f64().is_some_and(|p|p.is_finite() && (0.0..100.0).contains(&p)),
            account,
            plan: profile.as_ref().map(|p| p.plan.clone()).unwrap_or_else(|| {
                oauth["subscriptionType"].as_str().unwrap_or("subscription").into()
            }),
            rate_limit_tier: match &profile {
                Some(p) if p.tier.is_some() => p.tier.clone(),
                _ => oauth["rateLimitTier"].as_str().map(String::from),
            },
            windows,
            updated_at: chrono::Utc::now().to_rfc3339(),
            credits: credits(&body),
        };
        save_last_usage(root, &usage);
        Ok(usage)
    }
    .await;
    cache.insert(root.to_path_buf(), (fingerprint, Instant::now(), result.clone()));
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profile_plan_and_tier_come_from_the_live_organization() {
        // Real shape for a standard Team seat whose login file still said "max 5x".
        let team = serde_json::json!({"organization": {"organization_type": "claude_team", "rate_limit_tier": "default_raven"}});
        assert_eq!(profile_from(&team), Some(Profile { plan: "team".into(), tier: Some("default_raven".into()), email: None }));
        let owned = serde_json::json!({"account": {"email": "real@example.com"}, "organization": {"organization_type": "claude_team"}});
        assert_eq!(profile_from(&owned).unwrap().email.as_deref(), Some("real@example.com"));
        let max = serde_json::json!({"organization": {"organization_type": "claude_max", "rate_limit_tier": "default_claude_max_5x"}});
        assert_eq!(profile_from(&max).unwrap().tier.as_deref(), Some("default_claude_max_5x"));
        let no_tier = serde_json::json!({"organization": {"organization_type": "claude_pro"}});
        assert_eq!(profile_from(&no_tier), Some(Profile { plan: "pro".into(), tier: None, email: None }));
        // Anything unusable must fall back to the login file, never invent a plan.
        assert_eq!(profile_from(&serde_json::json!({})), None);
        assert_eq!(profile_from(&serde_json::json!({"organization": null})), None);
        assert_eq!(profile_from(&serde_json::json!({"organization": {"organization_type": ""}})), None);
    }

    #[test]
    fn credits_state_comes_only_from_reported_extra_usage() {
        assert_eq!(credits(&serde_json::json!({})), None);
        assert_eq!(credits(&serde_json::json!({"extra_usage": null})), None);
        assert_eq!(credits(&serde_json::json!({"extra_usage": {"is_enabled": false, "user_disabled": true, "spend_limit_reached": false}})),
            Some(Credits { enabled: false, spend_limit_reached: false, user_disabled: true }));
        assert_eq!(credits(&serde_json::json!({"extra_usage": {"is_enabled": true, "spend_limit_reached": true}})),
            Some(Credits { enabled: true, spend_limit_reached: true, user_disabled: false }));
        // Readings saved before this field existed still load.
        let old: Usage = serde_json::from_value(serde_json::json!({"account":"a","plan":"pro","rate_limit_tier":null,"windows":[],"updated_at":"now","session_known":true,"session_reset_at":null,"session_used_percent":0,"weekly_available":true})).unwrap();
        assert_eq!(old.credits, None);
    }
    #[tokio::test]
    async fn secondary_metadata_never_falls_back_to_primary_identity() {
        let home = std::env::temp_dir().join(format!("switcher-metadata-{}", uuid::Uuid::new_v4()));
        let primary = home.join(".claude");
        let secondary = home.join("secondary");
        std::fs::create_dir_all(&secondary).unwrap();
        std::fs::write(home.join(".claude.json"), r#"{"oauthAccount":{"emailAddress":"primary@example.com"}}"#).unwrap();
        assert_eq!(account_name(&primary, &primary, &home).await, "primary@example.com");
        assert_eq!(account_name(&secondary, &primary, &home).await, "Local Claude Code account");
        std::fs::write(secondary.join(".claude.json"), r#"{"oauthAccount":{"emailAddress":"secondary@example.com"}}"#).unwrap();
        assert_eq!(account_name(&secondary, &primary, &home).await, "secondary@example.com");
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn scoped_fable_uses_reported_allowance_and_zero_usage() {
        let w = windows(&serde_json::json!({
            "limits": [
                {"kind":"session","percent":8},
                {"kind":"weekly_scoped","percent":0,"scope":{"model":{"display_name":"Fable"}}}
            ],
            "weekly_scoped_shares":[{"limit_index":1,"allowance_percent_of_weekly":50}],
            "five_hour":{"utilization":8}
        }));
        assert_eq!(w.len(), 2);
        assert_eq!(w[1].label, "Weekly · Fable");
        assert_eq!(w[1].used_percent, 0.0);
        assert_eq!(w[1].weekly_allowance_percent, Some(50.0));
    }

    #[test]
    fn quotas_preserve_zero_and_overage_without_inventing_missing_windows() {
        let w = windows(
            &serde_json::json!({"five_hour":{"utilization":0,"resets_at":"2026-10-08T12:00:00Z"},"seven_day":{"utilization":112},"seven_day_opus":null,"seven_day_sonnet":{"utilization":null},"extra_usage":{"is_enabled":false,"utilization":20}}),
        );
        assert_eq!(w.len(), 2);
        assert_eq!(w[0].used_percent, 0.0);
        assert!(w[0].resets_at.is_some());
        assert_eq!(w[1].used_percent, 112.0);
        assert!(windows(&serde_json::json!({"five_hour":{"utilization":-1}})).is_empty());
    }
}
