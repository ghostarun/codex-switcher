//! Read-only Antigravity limits for accounts that live in T3 (provider instances
//! whose driver is `antigravity`, such as A7 and AR). Works with T3's Antigravity
//! support switched off: it never talks to T3, only to Google.
//!
//! What it does:
//! - lists the enabled `antigravity` instances in `~/.t3/userdata/settings.json`;
//! - reads each instance's own `antigravity-oauth-token` file (its folder is the
//!   SHA-256 of the instance id);
//! - uses that access token for Google's `loadCodeAssist` (tier + project),
//!   `fetchAvailableModels` and `retrieveUserQuotaSummary` via `quota::fetch_model_quotas`.
//!
//! What it never does: write any T3 file, or onboard an account. Google does not
//! rotate these refresh tokens, so when the access token in T3's file has expired
//! (only the Antigravity process renews it there, about hourly, and only while it
//! runs) the Switcher renews it itself, in memory, with the file's refresh token
//! and the Antigravity OAuth client (see `OAuthClientConfig::from_environment`).
//! Without that client, or if Google rejects the refresh, the instance reports
//! `token_expired` until it signs in again in T3. The Switcher keeps the last good
//! reading of each instance in its own `~/.codex-switcher/antigravity-last-known.json`,
//! so an expired login still shows its last known bars, marked stale.
use super::quota::{self, ModelQuota};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

const TOKEN_FILE_CAP: u64 = 64 * 1024;
const CACHE_TTL: Duration = Duration::from_secs(60);
/// Treat a token this close to expiry as expired, so a call never fails midway.
const EXPIRY_MARGIN_SECS: i64 = 30;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Ok,
    TokenExpired,
    NoToken,
    Error,
}

#[derive(Debug, Clone, Serialize)]
pub struct T3AntigravityAccount {
    pub instance_id: String,
    pub display_name: String,
    pub tag: Option<String>,
    pub accent_color: Option<String>,
    pub email: Option<String>,
    pub tier: Option<String>,
    pub status: Status,
    pub token_expires_at: Option<String>,
    pub message: Option<String>,
    pub checked_at: String,
    /// When `quotas` was last read successfully. Set only for a stale reading
    /// carried over from the Switcher's own last-known file.
    pub last_good_at: Option<String>,
    pub managed: bool,
    pub quotas: HashMap<String, ModelQuota>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AntigravityTag {
    pub tag: String,
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredAntigravityAccount {
    pub id: String,
    pub label: String,
    pub email: String,
    pub access_token: String,
    pub refresh_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expiry: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub added_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AddedAntigravitySummary {
    pub instance_id: String,
    pub label: String,
    pub email: String,
    pub tag: Option<String>,
    pub color: Option<String>,
    pub updated_existing: bool,
}

#[derive(Debug, Clone, PartialEq)]
struct Instance {
    id: String,
    display_name: String,
    accent_color: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
struct Token {
    access_token: String,
    refresh_token: Option<String>,
    expiry: Option<DateTime<Utc>>,
    email: Option<String>,
}

fn read_instances(settings: &Value) -> Vec<Instance> {
    let Some(map) = settings.get("providerInstances").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut out: Vec<Instance> = map
        .iter()
        .filter(|(_, value)| {
            value.get("driver").and_then(Value::as_str) == Some("antigravity")
                && value.get("enabled").and_then(Value::as_bool) != Some(false)
        })
        .map(|(id, value)| Instance {
            id: id.clone(),
            display_name: value
                .get("displayName")
                .and_then(Value::as_str)
                .filter(|name| !name.trim().is_empty())
                .unwrap_or(id)
                .to_string(),
            accent_color: value
                .get("accentColor")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
        })
        .collect();
    out.sort_by(|a, b| a.display_name.cmp(&b.display_name).then(a.id.cmp(&b.id)));
    out
}

/// `<userdata>/providers/antigravity/<sha256(instance id)>`.
fn instance_dir(userdata: &Path, instance_id: &str) -> PathBuf {
    let digest = Sha256::digest(instance_id.as_bytes());
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    userdata.join("providers").join("antigravity").join(hex)
}

fn parse_token(raw: &Value) -> Option<Token> {
    let token = raw.get("token")?;
    let access_token = token
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?
        .to_string();
    let refresh_token = token
        .get("refresh_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned);
    let expiry = token
        .get("expiry")
        .and_then(Value::as_str)
        .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
        .map(|value| value.with_timezone(&Utc));
    let email = raw
        .get("id_token_email")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    Some(Token {
        access_token,
        refresh_token,
        expiry,
        email,
    })
}

/// A token with no recorded expiry is tried anyway; Google's 401 settles it.
fn token_expired(token: &Token, now: DateTime<Utc>) -> bool {
    token
        .expiry
        .is_some_and(|expiry| expiry <= now + chrono::Duration::seconds(EXPIRY_MARGIN_SECS))
}

fn is_auth_error(message: &str) -> bool {
    message.contains("HTTP 401") || message.contains("HTTP 403")
}

fn base_account(instance: &Instance, now: DateTime<Utc>) -> T3AntigravityAccount {
    T3AntigravityAccount {
        instance_id: instance.id.clone(),
        display_name: instance.display_name.clone(),
        tag: None,
        accent_color: instance.accent_color.clone(),
        email: None,
        tier: None,
        status: Status::Error,
        token_expires_at: None,
        message: None,
        checked_at: now.to_rfc3339(),
        last_good_at: None,
        managed: false,
        quotas: HashMap::new(),
    }
}

/// `loadCodeAssist` only: tier and project id. Unlike `oauth::fetch_project_id`
/// it never falls back to onboarding the user.
async fn load_code_assist(
    client: &reqwest::Client,
    access_token: &str,
) -> Result<(String, &'static str), String> {
    let response = client
        .post(super::native::LOAD_CODE_ASSIST_URL)
        .bearer_auth(access_token)
        .header(
            "user-agent",
            super::native::request_user_agent(client).await,
        )
        .json(&serde_json::json!({"metadata":{"ideType":"ANTIGRAVITY"}}))
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|error| format!("Google request failed: {error}"))?;
    let status = response.status();
    let body: Value = response.json().await.map_err(|error| error.to_string())?;
    if !status.is_success() {
        return Err(format!("Google request failed with HTTP {status}"));
    }
    let project = super::oauth::extract_project_id(&body).ok_or_else(|| {
        "Google returned no Antigravity project for this login. This view is read-only and does not onboard accounts.".to_string()
    })?;
    Ok((project, quota::parse_subscription_tier(&body)))
}

/// Access tokens the Switcher renewed itself, per instance. Memory only: T3's
/// files are never written, and a restart simply renews again.
static REFRESHED: Mutex<Option<HashMap<String, (String, DateTime<Utc>)>>> = Mutex::new(None);

fn cached_refreshed(instance_id: &str, now: DateTime<Utc>) -> Option<String> {
    let guard = REFRESHED.lock().ok()?;
    let (access, expiry) = guard.as_ref()?.get(instance_id)?;
    (*expiry > now + chrono::Duration::seconds(EXPIRY_MARGIN_SECS)).then(|| access.clone())
}

async fn renew_access_token(
    client: &reqwest::Client,
    instance_id: &str,
    refresh_token: Option<&str>,
    now: DateTime<Utc>,
) -> Result<String, String> {
    let refresh_token = refresh_token.ok_or_else(|| "its login file has no refresh token".to_string())?;
    let config = super::oauth::OAuthClientConfig::from_environment();
    let response = super::oauth::refresh_access_token(client, &config, refresh_token).await?;
    let expiry = now + chrono::Duration::seconds(response.expires_in.max(60));
    if let Ok(mut guard) = REFRESHED.lock() {
        guard
            .get_or_insert_with(HashMap::new)
            .insert(instance_id.to_string(), (response.access_token.clone(), expiry));
    }
    Ok(response.access_token)
}

/// Tier, project and per-model limits with one access token.
async fn fetch_with_token(
    client: &reqwest::Client,
    access_token: &str,
) -> Result<(&'static str, HashMap<String, ModelQuota>), String> {
    let (project, tier) = load_code_assist(client, access_token).await?;
    let quotas = quota::fetch_model_quotas(client, access_token, &project).await?;
    Ok((tier, quotas))
}

fn read_t3_token(userdata: &Path, instance_id: &str) -> Result<Token, &'static str> {
    let path = instance_dir(userdata, instance_id)
        .join("antigravity-acp")
        .join("antigravity-oauth-token");
    let too_large = std::fs::metadata(&path).is_ok_and(|meta| meta.len() > TOKEN_FILE_CAP);
    let raw = if too_large {
        None
    } else {
        std::fs::read_to_string(&path).ok()
    };
    let Some(raw) = raw else {
        return Err("No Antigravity login found for this T3 instance.");
    };
    serde_json::from_str::<Value>(&raw)
        .ok()
        .as_ref()
        .and_then(parse_token)
        .ok_or("The Antigravity login file for this instance is unreadable.")
}

fn token_from_stored(entry: &StoredAntigravityAccount) -> Token {
    Token {
        access_token: entry.access_token.clone(),
        refresh_token: (!entry.refresh_token.trim().is_empty()).then(|| entry.refresh_token.clone()),
        expiry: entry
            .expiry
            .as_deref()
            .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
            .map(|value| value.with_timezone(&Utc)),
        email: Some(entry.email.clone()),
    }
}

async fn read_account_with_token(
    client: &reqwest::Client,
    instance: &Instance,
    token: &Token,
    now: DateTime<Utc>,
    managed: bool,
) -> T3AntigravityAccount {
    let mut account = base_account(instance, now);
    account.managed = managed;
    account.email = token.email.clone();
    account.token_expires_at = token.expiry.map(|expiry| expiry.to_rfc3339());
    let expired_hint = |detail: &str| {
        if managed {
            format!("Google login expired and the Switcher could not renew it ({detail}). Re-sign in from this card's menu.")
        } else {
            format!("Google login expired and the Switcher could not renew it ({detail}). Re-sign in from this card or in T3.")
        }
    };
    let mut access = token.access_token.clone();
    let mut renewed = false;
    if token_expired(token, now) {
        if let Some(cached) = cached_refreshed(&instance.id, now) {
            access = cached;
        } else {
            match renew_access_token(client, &instance.id, token.refresh_token.as_deref(), now).await {
                Ok(fresh) => {
                    access = fresh;
                    renewed = true;
                }
                Err(error) => {
                    account.status = Status::TokenExpired;
                    account.message = Some(expired_hint(&error));
                    return account;
                }
            }
        }
    }
    let mut result = fetch_with_token(client, &access).await;
    if !renewed && matches!(&result, Err(error) if is_auth_error(error)) {
        match renew_access_token(client, &instance.id, token.refresh_token.as_deref(), now).await {
            Ok(fresh) => result = fetch_with_token(client, &fresh).await,
            Err(error) => {
                account.status = Status::TokenExpired;
                account.message = Some(expired_hint(&error));
                return account;
            }
        }
    }
    match result {
        Ok((tier, quotas)) => {
            account.tier = Some(tier.to_string());
            account.status = Status::Ok;
            account.quotas = quotas;
        }
        Err(error) if is_auth_error(&error) => {
            account.status = Status::TokenExpired;
            account.message = Some(expired_hint(&error));
        }
        Err(error) => account.message = Some(error),
    }
    account
}

async fn read_account(
    client: &reqwest::Client,
    instance: &Instance,
    userdata: &Path,
    stored_override: Option<&StoredAntigravityAccount>,
    now: DateTime<Utc>,
) -> T3AntigravityAccount {
    match read_t3_token(userdata, &instance.id) {
        Ok(t3_token) => {
            let primary = read_account_with_token(client, instance, &t3_token, now, false).await;
            if primary.status == Status::Ok {
                return primary;
            }
            if let Some(stored) = stored_override {
                let fallback =
                    read_account_with_token(client, instance, &token_from_stored(stored), now, false)
                        .await;
                if fallback.status == Status::Ok {
                    return fallback;
                }
            }
            primary
        }
        Err(reason) => {
            if let Some(stored) = stored_override {
                return read_account_with_token(
                    client,
                    instance,
                    &token_from_stored(stored),
                    now,
                    false,
                )
                .await;
            }
            let mut account = base_account(instance, now);
            account.status = Status::NoToken;
            account.message = Some(reason.into());
            account
        }
    }
}

type Cache = Option<(Instant, Vec<T3AntigravityAccount>)>;
static CACHE: Mutex<Cache> = Mutex::new(None);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Reading {
    checked_at: String,
    tier: Option<String>,
    quotas: HashMap<String, ModelQuota>,
}
type Store = HashMap<String, Reading>;

fn load_store(path: &Path) -> Store {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_json_atomic<T: Serialize>(path: &Path, value: &T) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    // A unique temp name per call: the dashboard and widget poll together, and
    // a shared name lets one rename the file away under the other's feet.
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let temp = path.with_extension(format!(
        "json.{}.{}.tmp",
        std::process::id(),
        SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    std::fs::write(&temp, serde_json::to_vec_pretty(value)?)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::rename(temp, path)
}

fn save_store(path: &Path, store: &Store) -> std::io::Result<()> {
    save_json_atomic(path, store)
}

fn stored_accounts_path(home: &Path) -> PathBuf {
    home.join(".codex-switcher").join("antigravity-accounts.json")
}

fn tags_path(home: &Path) -> PathBuf {
    home.join(".codex-switcher").join("antigravity-tags.json")
}

fn clean_tag(tag: &str, color: &str) -> Result<AntigravityTag, String> {
    let tag = tag.trim().to_ascii_uppercase();
    if tag.is_empty() || tag.len() > 3 || !tag.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err("Use 1 to 3 letters or digits for the tag".into());
    }
    let color = color.trim().to_ascii_lowercase();
    if color.len() != 7
        || !color.starts_with('#')
        || !color[1..].bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err("Use a colour like #06b6d4".into());
    }
    Ok(AntigravityTag { tag, color })
}

fn valid_instance_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn load_tags(path: &Path) -> BTreeMap<String, AntigravityTag> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<BTreeMap<String, AntigravityTag>>(&raw).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|(id, t)| valid_instance_id(id) && clean_tag(&t.tag, &t.color).is_ok())
        .collect()
}

fn load_stored_accounts(path: &Path) -> Vec<StoredAntigravityAccount> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Vec<StoredAntigravityAccount>>(&raw).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| valid_instance_id(&entry.id) && !entry.refresh_token.trim().is_empty())
        .collect()
}

fn make_instance_id(email: &str, existing_ids: &HashSet<String>) -> String {
    let local = email.split('@').next().unwrap_or(email);
    let mut slug = String::new();
    let mut prev_sep = false;
    for ch in local.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_sep = false;
        } else if !slug.is_empty() && !prev_sep {
            slug.push('_');
            prev_sep = true;
        }
        if slug.len() >= 24 {
            break;
        }
    }
    let slug = slug.trim_matches('_');
    let base = if slug.is_empty() { "account" } else { slug };
    let candidate = format!("antigravity_{base}");
    if !existing_ids.contains(&candidate) {
        return candidate;
    }
    for n in 2..=99 {
        let next = format!("antigravity_{base}_{n}");
        if !existing_ids.contains(&next) {
            return next;
        }
    }
    format!("antigravity_{base}_{}", Utc::now().timestamp() % 10000)
}

pub fn clear_cache(instance_id: Option<&str>) {
    if let Ok(mut cache) = CACHE.lock() {
        *cache = None;
    }
    if let Some(id) = instance_id {
        if let Ok(mut guard) = REFRESHED.lock() {
            if let Some(map) = guard.as_mut() {
                map.remove(id);
            }
        }
    }
}

fn apply_tag_override(
    account: &mut T3AntigravityAccount,
    tags: &BTreeMap<String, AntigravityTag>,
) {
    if let Some(saved) = tags.get(&account.instance_id) {
        account.tag = Some(saved.tag.clone());
        account.accent_color = Some(saved.color.clone());
    }
}

/// Remember each fresh reading; give an account whose login expired (or whose
/// request failed) its last good reading, still marked with its own status.
/// A missing login gets nothing. Returns true when the store changed.
fn reconcile(accounts: &mut [T3AntigravityAccount], store: &mut Store) -> bool {
    let mut changed = false;
    for account in accounts.iter_mut() {
        match account.status {
            Status::Ok if !account.quotas.is_empty() => {
                store.insert(
                    account.instance_id.clone(),
                    Reading {
                        checked_at: account.checked_at.clone(),
                        tier: account.tier.clone(),
                        quotas: account.quotas.clone(),
                    },
                );
                changed = true;
            }
            Status::TokenExpired | Status::Error => {
                if let Some(reading) = store.get(&account.instance_id) {
                    account.quotas = reading.quotas.clone();
                    account.last_good_at = Some(reading.checked_at.clone());
                    if account.tier.is_none() {
                        account.tier = reading.tier.clone();
                    }
                }
            }
            _ => {}
        }
    }
    changed
}

/// Limits for every enabled Antigravity instance in T3 plus any Switcher-added
/// Antigravity accounts. Cached for a minute so dashboard and widget polls do
/// not hammer Google; `force` skips the cache.
pub async fn read_t3_antigravity_limits(force: bool) -> Result<Vec<T3AntigravityAccount>, String> {
    if !force {
        if let Ok(cache) = CACHE.lock() {
            if let Some((at, accounts)) = cache.as_ref() {
                if at.elapsed() < CACHE_TTL {
                    return Ok(accounts.clone());
                }
            }
        }
    }
    let home = dirs::home_dir().ok_or_else(|| "Home directory unavailable".to_string())?;
    let userdata = home.join(".t3").join("userdata");
    let settings = std::fs::read_to_string(userdata.join("settings.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    let stored = load_stored_accounts(&stored_accounts_path(&home));
    let tags = load_tags(&tags_path(&home));
    let instances = settings.as_ref().map(read_instances).unwrap_or_default();
    if settings.is_none() && stored.is_empty() {
        return Err("T3 settings.json not found or unreadable".to_string());
    }
    let client = super::native::build_http_client()?;
    let now = Utc::now();
    let mut accounts = Vec::with_capacity(instances.len() + stored.len());
    let mut covered_ids = HashSet::new();
    let mut covered_emails = HashSet::new();
    for instance in &instances {
        let t3_email = read_t3_token(&userdata, &instance.id)
            .ok()
            .and_then(|tok| tok.email);
        let stored_override = stored.iter().find(|entry| {
            entry.id == instance.id
                || t3_email
                    .as_deref()
                    .is_some_and(|e| entry.email.eq_ignore_ascii_case(e))
        });
        let mut acc = read_account(&client, instance, &userdata, stored_override, now).await;
        apply_tag_override(&mut acc, &tags);
        covered_ids.insert(acc.instance_id.clone());
        if let Some(email) = acc.email.as_deref() {
            covered_emails.insert(email.to_ascii_lowercase());
        }
        if let Some(entry) = stored_override {
            covered_ids.insert(entry.id.clone());
            covered_emails.insert(entry.email.to_ascii_lowercase());
        }
        accounts.push(acc);
    }
    for entry in &stored {
        if covered_ids.contains(&entry.id)
            || covered_emails.contains(&entry.email.to_ascii_lowercase())
        {
            continue;
        }
        let instance = Instance {
            id: entry.id.clone(),
            display_name: entry.label.clone(),
            accent_color: None,
        };
        let mut acc =
            read_account_with_token(&client, &instance, &token_from_stored(entry), now, true).await;
        apply_tag_override(&mut acc, &tags);
        covered_ids.insert(acc.instance_id.clone());
        covered_emails.insert(entry.email.to_ascii_lowercase());
        accounts.push(acc);
    }
    let store_path = home.join(".codex-switcher").join("antigravity-last-known.json");
    let mut store = load_store(&store_path);
    if reconcile(&mut accounts, &mut store) {
        if let Err(error) = save_store(&store_path, &store) {
            eprintln!("[Antigravity] could not save last-known readings: {error}");
        }
    }
    if let Ok(mut cache) = CACHE.lock() {
        *cache = Some((Instant::now(), accounts.clone()));
    }
    Ok(accounts)
}

#[tauri::command]
pub async fn finalize_switcher_antigravity_login(
    app_handle: AppHandle,
    code: String,
    tag: Option<String>,
    color: Option<String>,
    target_instance_id: Option<String>,
) -> Result<AddedAntigravitySummary, String> {
    let cleaned_tag = match tag.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        Some(t) => Some(clean_tag(t, color.as_deref().unwrap_or("#06b6d4"))?),
        None => None,
    };
    if let Some(ref target) = target_instance_id {
        if !valid_instance_id(target) {
            return Err("Invalid Antigravity instance ID".into());
        }
    }
    let cred = super::flow::complete_oauth_login(code).await?;
    let home = dirs::home_dir().ok_or_else(|| "Home directory unavailable".to_string())?;
    let userdata = home.join(".t3").join("userdata");
    let t3_instances = std::fs::read_to_string(userdata.join("settings.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .map(|v| read_instances(&v))
        .unwrap_or_default();

    let path = stored_accounts_path(&home);
    let mut stored = load_stored_accounts(&path);

    let matched_t3_id = t3_instances.iter().find_map(|inst| {
        let email = read_t3_token(&userdata, &inst.id).ok()?.email?;
        email
            .eq_ignore_ascii_case(&cred.email)
            .then(|| inst.id.clone())
    });

    let existing_idx = target_instance_id
        .as_deref()
        .and_then(|tid| stored.iter().position(|e| e.id == tid))
        .or_else(|| {
            stored
                .iter()
                .position(|e| e.email.eq_ignore_ascii_case(&cred.email))
        })
        .or_else(|| {
            matched_t3_id
                .as_deref()
                .and_then(|tid| stored.iter().position(|e| e.id == tid))
        });

    let label = cred
        .email
        .split('@')
        .next()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&cred.email)
        .to_string();

    let (instance_id, updated_existing) = if let Some(idx) = existing_idx {
        let entry = &mut stored[idx];
        entry.email = cred.email.clone();
        entry.access_token = cred.access_token.clone();
        entry.refresh_token = cred.refresh_token.clone();
        entry.expiry = Some(cred.expires_at.to_rfc3339());
        entry.project_id = Some(cred.project_id.clone());
        (entry.id.clone(), true)
    } else {
        let mut all_ids: HashSet<String> = stored.iter().map(|e| e.id.clone()).collect();
        for inst in &t3_instances {
            all_ids.insert(inst.id.clone());
        }
        let id = target_instance_id
            .clone()
            .or(matched_t3_id.clone())
            .unwrap_or_else(|| make_instance_id(&cred.email, &all_ids));
        let updated = target_instance_id.is_some() || matched_t3_id.is_some();
        stored.push(StoredAntigravityAccount {
            id: id.clone(),
            label: label.clone(),
            email: cred.email.clone(),
            access_token: cred.access_token.clone(),
            refresh_token: cred.refresh_token.clone(),
            expiry: Some(cred.expires_at.to_rfc3339()),
            project_id: Some(cred.project_id.clone()),
            added_at: Utc::now().to_rfc3339(),
        });
        (id, updated)
    };

    save_json_atomic(&path, &stored)
        .map_err(|e| format!("Failed to save Antigravity account: {e}"))?;

    if let Some(ref slot_tag) = cleaned_tag {
        let tpath = tags_path(&home);
        let mut tags = load_tags(&tpath);
        tags.insert(instance_id.clone(), slot_tag.clone());
        save_json_atomic(&tpath, &tags)
            .map_err(|e| format!("Saved account, but failed to save tag: {e}"))?;
    }

    clear_cache(Some(&instance_id));
    let _ = app_handle.emit("antigravity-accounts-updated", &instance_id);
    Ok(AddedAntigravitySummary {
        instance_id,
        label,
        email: cred.email,
        tag: cleaned_tag.as_ref().map(|t| t.tag.clone()),
        color: cleaned_tag.map(|t| t.color),
        updated_existing,
    })
}

#[tauri::command]
pub fn remove_switcher_antigravity_account(
    app_handle: AppHandle,
    instance_id: String,
) -> Result<(), String> {
    if !valid_instance_id(&instance_id) {
        return Err("Invalid Antigravity instance ID".into());
    }
    let home = dirs::home_dir().ok_or_else(|| "Home directory unavailable".to_string())?;
    let path = stored_accounts_path(&home);
    let mut stored = load_stored_accounts(&path);
    let before = stored.len();
    stored.retain(|e| e.id != instance_id);
    if stored.len() == before {
        return Err("This Antigravity account is managed by T3 and cannot be removed here.".into());
    }
    save_json_atomic(&path, &stored)
        .map_err(|e| format!("Failed to update Antigravity accounts: {e}"))?;
    clear_cache(Some(&instance_id));
    let _ = app_handle.emit("antigravity-accounts-updated", &instance_id);
    Ok(())
}

#[tauri::command]
pub fn set_antigravity_account_tag(
    app_handle: AppHandle,
    instance_id: String,
    tag: String,
    color: String,
) -> Result<(), String> {
    if !valid_instance_id(&instance_id) {
        return Err("Invalid Antigravity instance ID".into());
    }
    let home = dirs::home_dir().ok_or_else(|| "Home directory unavailable".to_string())?;
    let tpath = tags_path(&home);
    let mut tags = load_tags(&tpath);
    if tag.trim().is_empty() {
        tags.remove(&instance_id);
    } else {
        tags.insert(instance_id.clone(), clean_tag(&tag, &color)?);
    }
    save_json_atomic(&tpath, &tags)
        .map_err(|e| format!("Failed to save Antigravity tag: {e}"))?;
    clear_cache(None);
    let _ = app_handle.emit("antigravity-accounts-updated", &instance_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_enabled_antigravity_instances_are_listed() {
        let settings = json!({"providerInstances":{
            "antigravity":{"driver":"antigravity","displayName":"Antigravity","enabled":false},
            "claudeAgent_x":{"driver":"claudeAgent","displayName":"X"},
            "antigravity_b":{"driver":"antigravity","displayName":"B","accentColor":"#06b6d4"},
            "antigravity_a":{"driver":"antigravity","displayName":"A","enabled":true},
            "antigravity_blank":{"driver":"antigravity","displayName":" "}
        }});
        let found = read_instances(&settings);
        let names: Vec<_> = found.iter().map(|i| i.display_name.as_str()).collect();
        assert_eq!(names, vec!["A", "B", "antigravity_blank"]);
        assert_eq!(found[1].accent_color.as_deref(), Some("#06b6d4"));
        assert!(read_instances(&json!({})).is_empty());
    }

    #[test]
    fn instance_folder_is_the_sha256_of_the_id() {
        // T3 names each instance folder by the SHA-256 of its id.
        let dir = instance_dir(Path::new("/u"), "antigravity_main");
        assert_eq!(
            dir,
            Path::new("/u/providers/antigravity/15cac008b8068ad46bd440ef00a56509a4f2e55ac8ea8674ee3d21c15f2a3d57")
        );
    }

    #[test]
    fn token_file_is_parsed_and_expiry_decides_without_a_network_call() {
        let raw = json!({"token":{"access_token":" tok ","refresh_token":"r","expiry":"2026-12-01T01:59:24.072938562+05:30"},"id_token_email":"a@b.c"});
        let token = parse_token(&raw).unwrap();
        assert_eq!(token.access_token, "tok");
        assert_eq!(token.refresh_token.as_deref(), Some("r"));
        assert_eq!(token.email.as_deref(), Some("a@b.c"));
        let expiry = token.expiry.unwrap();
        assert!(!token_expired(&token, expiry - chrono::Duration::seconds(60)));
        assert!(token_expired(&token, expiry - chrono::Duration::seconds(10)));
        assert!(token_expired(&token, expiry + chrono::Duration::seconds(1)));
        assert!(parse_token(&json!({"token":{"access_token":""}})).is_none());
        assert!(parse_token(&json!({})).is_none());
        let no_expiry = parse_token(&json!({"token":{"access_token":"t"}})).unwrap();
        assert!(!token_expired(&no_expiry, Utc::now()));
    }

    #[test]
    fn last_good_reading_is_kept_for_expired_logins_only() {
        let now = Utc::now();
        let instance = Instance {
            id: "i".into(),
            display_name: "A7".into(),
            accent_color: None,
        };
        let mut good = base_account(&instance, now);
        good.status = Status::Ok;
        good.quotas.insert("gemini-3-flash".into(), ModelQuota::default());
        let mut store = Store::new();
        assert!(reconcile(&mut [good.clone()], &mut store));
        assert_eq!(store["i"].quotas.len(), 1);

        // An expired login keeps its status and gains the old bars, marked with when they were read.
        let mut expired = base_account(&instance, now);
        expired.status = Status::TokenExpired;
        let mut list = vec![expired];
        assert!(!reconcile(&mut list, &mut store));
        assert_eq!(list[0].status, Status::TokenExpired);
        assert_eq!(list[0].quotas.len(), 1);
        assert_eq!(list[0].last_good_at.as_deref(), Some(good.checked_at.as_str()));

        // No login at all is not papered over with an old reading.
        let mut missing = base_account(&instance, now);
        missing.status = Status::NoToken;
        let mut list = vec![missing];
        reconcile(&mut list, &mut store);
        assert!(list[0].quotas.is_empty() && list[0].last_good_at.is_none());
        assert!(is_auth_error("Google request failed with HTTP 401 Unauthorized"));
        assert!(!is_auth_error("Google request failed with HTTP 500"));
    }

    #[test]
    fn last_known_file_round_trips() {
        let dir = std::env::temp_dir().join(format!("ag-last-known-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("antigravity-last-known.json");
        assert!(load_store(&path).is_empty());
        let mut store = Store::new();
        store.insert(
            "i".into(),
            Reading {
                checked_at: "2026-12-01T00:00:00Z".into(),
                tier: Some("plus".into()),
                quotas: HashMap::from([("gemini-3-flash".to_string(), ModelQuota::default())]),
            },
        );
        save_store(&path, &store).unwrap();
        assert_eq!(load_store(&path)["i"].tier.as_deref(), Some("plus"));
        std::fs::write(&path, "not json").unwrap();
        assert!(load_store(&path).is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn instance_id_slug_is_broker_compatible_and_unique() {
        let mut taken = HashSet::new();
        let a = make_instance_id("Jane.Doe+test@example.com", &taken);
        assert_eq!(a, "antigravity_jane_doe_test");
        taken.insert(a.clone());
        let b = make_instance_id("Jane.Doe+test@example.com", &taken);
        assert_eq!(b, "antigravity_jane_doe_test_2");
    }

    #[test]
    fn clean_tag_validates_format() {
        let ok = clean_tag(" a3 ", "#06B6D4").unwrap();
        assert_eq!(ok.tag, "A3");
        assert_eq!(ok.color, "#06b6d4");
        assert!(clean_tag("TOOLONG", "#06b6d4").is_err());
        assert!(clean_tag("A3", "cyan").is_err());
    }
}
