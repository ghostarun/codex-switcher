//! Keep idle Claude logins renewed through the official CLI (21 Dec 2026).
//!
//! The Switcher only reads each slot's `.credentials.json`. Claude Code renews the 8-hour access token itself, but only
//! when it runs for that slot. On a PC where nothing uses a slot for a while (T3 is installed but the agents run on
//! another PC) every card showed "Claude login expired" although every refresh token was valid for weeks.
//!
//! Every TICK this runs `claude auth status --json` for a slot whose access token is expired or within RENEW_BEFORE of
//! expiry, still has a refresh token (not past `refreshTokenExpiresAt`) and no `loginEnded` marker. That command makes the
//! CLI renew and write the file back itself (verified 21 Dec 2026 on 2.1.353 with a throwaway copy), so the Switcher never
//! handles the refresh token, and the CLI's own file locking covers T3's Claude sessions on the same PC. Nothing is sent to
//! a model and no quota window is started. A slot that did not renew waits RETRY_AFTER before the next try. Only the
//! fields below are read; no token value is logged.
use std::{collections::HashMap, path::Path, sync::{Mutex, OnceLock}};

const TICK_SECS: u64 = 10 * 60;
const FIRST_TICK_SECS: u64 = 90;
const RENEW_BEFORE_MS: i64 = 15 * 60_000;
const RETRY_AFTER_SECS: i64 = 30 * 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Need { Fresh, Renew, Dead, NoLogin }

/// What a slot's login needs now, from `expiresAt`, `refreshToken`, `refreshTokenExpiresAt` and `loginEnded` only.
pub fn need(raw: &[u8], now_ms: i64) -> Need {
    let Ok(v) = serde_json::from_slice::<serde_json::Value>(raw) else { return Need::NoLogin };
    let o = &v["claudeAiOauth"];
    if o["accessToken"].as_str().is_none_or(str::is_empty) { return Need::NoLogin; }
    if !o["loginEnded"].is_null() && o["loginEnded"] != false { return Need::Dead; }
    if o["expiresAt"].as_i64().is_some_and(|ms| ms - now_ms > RENEW_BEFORE_MS) { return Need::Fresh; }
    let refresh = o["refreshToken"].as_str().is_some_and(|s| !s.is_empty());
    let refresh_alive = o["refreshTokenExpiresAt"].as_i64().is_none_or(|ms| ms > now_ms);
    if refresh && refresh_alive { Need::Renew } else { Need::Dead }
}

/// True when the slot holds a usable refresh token, so an expired access token is renewable (for the card's wording).
pub fn renewable(root: &Path) -> bool {
    std::fs::read(root.join(".credentials.json")).map(|raw| matches!(need(&raw, chrono::Utc::now().timestamp_millis()), Need::Renew | Need::Fresh)).unwrap_or(false)
}

fn status_command(binary: &Path, root: &Path, cwd: &Path) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(binary);
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW: no console flash every 10 minutes
    command.current_dir(cwd).kill_on_drop(true).args(["auth", "status", "--json"])
        .env("CLAUDE_CONFIG_DIR", root).env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
    // The CLI must use the slot's own saved login, never a token or key from this process.
    for key in ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDECODE"] { command.env_remove(key); }
    command
}

fn retry_until() -> &'static Mutex<HashMap<String, i64>> { static M: OnceLock<Mutex<HashMap<String, i64>>> = OnceLock::new(); M.get_or_init(Default::default) }

async fn renew_slot(id: &str) {
    let Ok(root) = crate::claude_accounts::config_dir(id) else { return };
    let file = root.join(".credentials.json");
    let Ok(raw) = tokio::fs::read(&file).await else { return };
    let now = chrono::Utc::now();
    if need(&raw, now.timestamp_millis()) != Need::Renew { return; }
    if retry_until().lock().ok().and_then(|m| m.get(id).copied()).is_some_and(|t| t > now.timestamp()) { return; }
    let label = format!("Claude {}", crate::claude_accounts::label_for(id));
    let Some(home) = dirs::home_dir() else { return };
    let cwd = home.join(".codex-switcher/claude-prime-work").join(id);
    if tokio::fs::create_dir_all(&cwd).await.is_err() { return; }
    let binary = crate::claude_priming::claude_binary(&home);
    let ran = tokio::time::timeout(std::time::Duration::from_secs(60), status_command(&binary, &root, &cwd).output()).await;
    let after = tokio::fs::read(&file).await.ok().map(|r| need(&r, chrono::Utc::now().timestamp_millis()));
    match (ran, after) {
        (_, Some(Need::Fresh)) => crate::priming_monitor::event(&label, "renewed", "Access token renewed by the Claude CLI (idle slot)."),
        (Ok(Ok(_)), Some(Need::Dead | Need::NoLogin)) => crate::priming_monitor::event(&label, "renew_failed", "The Claude CLI could not renew this login; it needs Sign in / Re-login."),
        (ran, _) => {
            if let Ok(mut m) = retry_until().lock() { m.insert(id.to_string(), now.timestamp() + RETRY_AFTER_SECS); }
            let why = match ran { Err(_) => "timed out", Ok(Err(_)) => "could not start the Claude CLI", Ok(Ok(_)) => "token unchanged" };
            crate::priming_monitor::event(&label, "renew_retry", &format!("Access token not renewed ({why}); trying again in 30 minutes."));
        }
    }
}

pub fn start(store: std::sync::Arc<std::sync::Mutex<crate::account::AccountStore>>, app: tauri::AppHandle) {
    use tauri::Emitter;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(FIRST_TICK_SECS)).await;
        loop {
            let owner = store.lock().ok().map(|s| crate::claude_priming::owns_local_profiles(&s.settings.remote_mode)).unwrap_or(false);
            if owner {
                for id in crate::claude_accounts::ids() { renew_slot(&id).await; }
                let _ = app.emit("claude-accounts-updated", ());
            }
            tokio::time::sleep(std::time::Duration::from_secs(TICK_SECS)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    const NOW: i64 = 1_800_000_000_000;
    fn creds(v: serde_json::Value) -> Vec<u8> { serde_json::to_vec(&serde_json::json!({ "claudeAiOauth": v })).unwrap() }
    #[test]
    fn renews_only_an_expiring_access_token_with_a_live_refresh_token() {
        assert_eq!(need(&creds(serde_json::json!({"accessToken":"a","refreshToken":"r","expiresAt": NOW + 3_600_000})), NOW), Need::Fresh);
        assert_eq!(need(&creds(serde_json::json!({"accessToken":"a","refreshToken":"r","expiresAt": NOW + 60_000})), NOW), Need::Renew, "within 15 min");
        assert_eq!(need(&creds(serde_json::json!({"accessToken":"a","refreshToken":"r","expiresAt": NOW - 1, "refreshTokenExpiresAt": NOW + 86_400_000})), NOW), Need::Renew);
        assert_eq!(need(&creds(serde_json::json!({"accessToken":"a","refreshToken":"r","expiresAt": NOW - 1, "refreshTokenExpiresAt": NOW - 1})), NOW), Need::Dead, "refresh token expired");
        assert_eq!(need(&creds(serde_json::json!({"accessToken":"a","expiresAt": NOW - 1})), NOW), Need::Dead, "no refresh token");
        assert_eq!(need(&creds(serde_json::json!({"accessToken":"a","refreshToken":"r","expiresAt": NOW - 1, "loginEnded": "time_limit"})), NOW), Need::Dead);
        assert_eq!(need(&creds(serde_json::json!({"accessToken":"","refreshToken":""})), NOW), Need::NoLogin, "the CLI clears both after a failed renewal");
        assert_eq!(need(b"not json", NOW), Need::NoLogin);
    }
    #[test]
    fn cli_uses_only_the_slot_login() {
        let cmd = status_command(Path::new("claude"), Path::new("/slot"), Path::new("/work"));
        let env: HashMap<_, _> = cmd.as_std().get_envs().collect();
        assert_eq!(env.get(std::ffi::OsStr::new("CLAUDE_CONFIG_DIR")), Some(&Some(std::ffi::OsStr::new("/slot"))));
        assert_eq!(env.get(std::ffi::OsStr::new("CLAUDE_CODE_OAUTH_TOKEN")), Some(&None));
        let args: Vec<_> = cmd.as_std().get_args().collect();
        assert_eq!(args, ["auth", "status", "--json"]);
    }
}
