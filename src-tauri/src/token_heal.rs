//! Automatic token renewal for idle ChatGPT accounts.
//!
//! Quota checks never renew tokens (see `allow_local_refresh_for_quota`), and the
//! keepalive scheduler only runs when "Background refresh" is on. With it off, an
//! account that stops being current keeps its access token until it expires
//! (about 10 days) and then fails every quota check with 401/403.
//!
//! This loop renews only tokens that are expired or close to expiry, so it does
//! not rotate refresh tokens more often than necessary. It marks an account as
//! needing a sign-in only when renewal cannot work any more:
//! - OpenAI says the refresh token is logged out, invalid or revoked, or
//! - OpenAI says it was already used and nothing in this process rotated it in the
//!   meantime (`refresh_access_token_locked_fresh` has already retried with the newest
//!   token this process saw, and ~/.codex/auth.json has no newer one for this login).

use crate::account::{Account, AccountStore};
use crate::oauth;
use crate::scheduler::{is_logged_out_error, is_reused_error, is_revoked_error};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::Emitter;
use tokio::time::Duration;

/// Renew when the access token has less than this left.
const RENEW_BEFORE_SECS: i64 = 6 * 3600;
const TICK_SECS: u64 = 10 * 60;
const FIRST_TICK_SECS: u64 = 90;
/// Wait this long after a temporary failure before trying the same account again.
const RETRY_AFTER_SECS: i64 = 30 * 60;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", content = "detail", rename_all = "snake_case")]
pub enum HealOutcome {
    Renewed,
    NeedsLogin(String),
    Retry(String),
    Skipped(String),
}

#[derive(Debug, PartialEq, Eq)]
enum Failure {
    LoggedOut,
    Revoked,
    Temporary,
}

fn classify_failure(reason: &str, refresh_token_unchanged: bool) -> Failure {
    if is_logged_out_error(reason) {
        Failure::LoggedOut
    } else if is_revoked_error(reason) {
        Failure::Revoked
    } else if is_reused_error(reason) && refresh_token_unchanged {
        Failure::LoggedOut
    } else {
        Failure::Temporary
    }
}

fn stored_refresh_token(account: &Account) -> Option<String> {
    account
        .refresh_token
        .clone()
        .or_else(|| AccountStore::extract_refresh_token(&account.auth_json))
}

/// True when this idle account's access token is missing, expired or about to expire.
fn wants_renewal(account: &Account, current: Option<&str>, ttl_secs: Option<i64>) -> bool {
    account.is_openai_account()
        && current != Some(account.id.as_str())
        && !account.is_session_anchor
        && !account.is_banned
        && !account.is_logged_out
        && !account.is_token_invalid
        && stored_refresh_token(account).is_some()
        && ttl_secs.map(|ttl| ttl <= RENEW_BEFORE_SECS).unwrap_or(true)
}

fn local_refresh_allowed(store: &AccountStore) -> bool {
    !matches!(store.settings.remote_mode.as_str(), "client" | "solo")
}

/// If ~/.codex/auth.json holds this same login with a different refresh token (Codex
/// rotated it while the account was current), copy it into the store.
fn adopt_codex_auth(store: &Arc<Mutex<AccountStore>>, id: &str) -> bool {
    let Ok(disk) = AccountStore::read_codex_auth() else { return false };
    let Ok(mut s) = store.lock() else { return false };
    let Some(account) = s.accounts.get(id) else { return false };
    let disk_rt = AccountStore::extract_refresh_token(&disk);
    if disk_rt.is_none()
        || disk_rt == stored_refresh_token(account)
        || !AccountStore::auth_identity_matches(&account.auth_json, &disk)
    {
        return false;
    }
    let adopted = s.sync_account_from_auth_json(id, disk);
    if adopted {
        let _ = s.save();
        println!("[TokenHeal] Adopted a newer login for {} from ~/.codex/auth.json", id);
    }
    adopted
}

/// Try to renew one idle account's token. Never touches the current account
/// (Codex and the proxy own its refresh token).
pub async fn heal_account(store: &Arc<Mutex<AccountStore>>, id: &str) -> HealOutcome {
    let before = {
        let Ok(s) = store.lock() else { return HealOutcome::Retry("store lock poisoned".into()) };
        if !local_refresh_allowed(&s) {
            return HealOutcome::Skipped("the remote server owns token refresh in this mode".into());
        }
        if s.current.as_deref() == Some(id) {
            return HealOutcome::Skipped("current account; Codex renews it".into());
        }
        match s.accounts.get(id) {
            None => return HealOutcome::Skipped("account not found".into()),
            Some(a) if !a.is_openai_account() => return HealOutcome::Skipped("not a ChatGPT account".into()),
            Some(a) if a.is_session_anchor => return HealOutcome::Skipped("phone anchor renews it".into()),
            Some(a) => stored_refresh_token(a),
        }
    };
    if !adopt_codex_auth(store, id) && before.is_none() {
        return mark_failure(store, id, Failure::LoggedOut, "No refresh token is stored for this account.".into());
    }
    let before = store.lock().ok().and_then(|s| s.accounts.get(id).and_then(stored_refresh_token));

    let mut result = oauth::refresh_access_token_locked_fresh(store, id).await;
    if matches!(&result, Err(e) if is_reused_error(e)) && adopt_codex_auth(store, id) {
        result = oauth::refresh_access_token_locked_fresh(store, id).await;
    }

    match result {
        Ok(_) => {
            // refresh_access_token_locked_fresh already wrote the new tokens.
            if let Ok(mut s) = store.lock() {
                s.mark_keepalive_attempt_success(id);
                let _ = s.save();
            }
            println!("[TokenHeal] Renewed token for {}", id);
            HealOutcome::Renewed
        }
        Err(reason) => {
            let unchanged = store
                .lock()
                .ok()
                .and_then(|s| s.accounts.get(id).map(stored_refresh_token))
                .map(|now| now == before)
                .unwrap_or(false);
            mark_failure(store, id, classify_failure(&reason, unchanged), reason)
        }
    }
}

fn mark_failure(store: &Arc<Mutex<AccountStore>>, id: &str, failure: Failure, reason: String) -> HealOutcome {
    if let Ok(mut s) = store.lock() {
        s.mark_keepalive_attempt_failed(id, reason.clone());
        if let Some(account) = s.accounts.get_mut(id) {
            match failure {
                Failure::LoggedOut => account.is_logged_out = true,
                Failure::Revoked => account.is_token_invalid = true,
                Failure::Temporary => {}
            }
        }
        let _ = s.save();
    }
    println!("[TokenHeal] Could not renew {} ({:?}): {}", id, failure, reason);
    match failure {
        Failure::Temporary => HealOutcome::Retry(reason),
        _ => HealOutcome::NeedsLogin(reason),
    }
}

/// Keep the current account's stored login in step with ~/.codex/auth.json, so a
/// refresh token Codex rotated is not lost when the account stops being current.
/// The keepalive scheduler does this too, but only when Background refresh is on.
fn sync_current_from_codex(store: &Arc<Mutex<AccountStore>>) -> bool {
    let Ok(disk) = AccountStore::read_codex_auth() else { return false };
    let Ok(mut s) = store.lock() else { return false };
    if s.session_anchor_id().is_some() {
        return false;
    }
    let Some(id) = s.current.clone() else { return false };
    let Some(local) = s.accounts.get(&id).map(|a| a.auth_json.clone()) else { return false };
    if local == disk || !AccountStore::auth_identity_matches(&local, &disk) {
        return false;
    }
    let synced = s.sync_account_from_auth_json(&id, disk);
    if synced {
        let _ = s.save();
    }
    synced
}

#[derive(Serialize, Clone)]
struct RefreshFailedPayload {
    account_name: String,
    reason: String,
}

pub fn start(store: Arc<Mutex<AccountStore>>, app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(FIRST_TICK_SECS)).await;
        let mut last_try: HashMap<String, i64> = HashMap::new();
        loop {
            let now = chrono::Utc::now().timestamp();
            let mut changed = false;
            let targets: Vec<(String, String)> = match store.lock() {
                Ok(s) if local_refresh_allowed(&s) => {
                    let current = s.current.as_deref();
                    s.accounts
                        .values()
                        .filter(|a| wants_renewal(a, current, crate::account::access_token_ttl_secs(&a.auth_json)))
                        .filter(|a| !s.is_secondary_uid_duplicate(&a.id))
                        .filter(|a| last_try.get(&a.id).map(|t| now - t >= RETRY_AFTER_SECS).unwrap_or(true))
                        .map(|a| (a.id.clone(), a.name.clone()))
                        .collect()
                }
                _ => Vec::new(),
            };
            if store.lock().map(|s| local_refresh_allowed(&s)).unwrap_or(false) {
                changed |= sync_current_from_codex(&store);
            }
            for (id, name) in targets {
                last_try.insert(id.clone(), now);
                match heal_account(&store, &id).await {
                    HealOutcome::Renewed => changed = true,
                    HealOutcome::NeedsLogin(reason) => {
                        changed = true;
                        let _ = app.emit("token-refresh-failed", RefreshFailedPayload { account_name: name, reason });
                    }
                    HealOutcome::Retry(_) => changed = true,
                    HealOutcome::Skipped(_) => {}
                }
            }
            if changed {
                let _ = app.emit("accounts-updated", ());
            }
            tokio::time::sleep(Duration::from_secs(TICK_SECS)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account(id: &str) -> Account {
        serde_json::from_value(serde_json::json!({
            "id": id, "name": format!("{id}@example.com"),
            "auth_json": {"tokens": {"account_id": id, "access_token": "eyJ-test", "refresh_token": "rt-1"}},
            "refresh_token": "rt-1", "created_at": "2026-01-01T00:00:00Z", "last_used": null, "notes": null
        }))
        .unwrap()
    }

    #[test]
    fn reuse_is_final_only_when_nothing_rotated_the_token() {
        let reused = r#"{"error":{"code":"refresh_token_reused"}}"#;
        assert_eq!(classify_failure(reused, true), Failure::LoggedOut);
        assert_eq!(classify_failure(reused, false), Failure::Temporary);
    }

    #[test]
    fn network_errors_stay_temporary_and_invalid_tokens_need_login() {
        assert_eq!(classify_failure("error sending request: timed out", true), Failure::Temporary);
        assert_eq!(classify_failure(r#"{"code":"invalid_refresh_token"}"#, true), Failure::LoggedOut);
    }

    #[test]
    fn renews_only_idle_accounts_near_expiry() {
        let a = account("a");
        assert!(wants_renewal(&a, Some("b"), Some(-10)));
        assert!(wants_renewal(&a, Some("b"), Some(RENEW_BEFORE_SECS)));
        assert!(!wants_renewal(&a, Some("b"), Some(RENEW_BEFORE_SECS + 60)));
        assert!(!wants_renewal(&a, Some("a"), Some(-10)), "current account is Codex's");
        let mut out = account("a");
        out.is_logged_out = true;
        assert!(!wants_renewal(&out, Some("b"), Some(-10)), "already needs a sign-in");
    }
}
