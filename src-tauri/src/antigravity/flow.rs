use super::oauth::{self, AntigravityCredential, OAuthClientConfig};
use base64::{engine::general_purpose, Engine as _};
use rand::{rng, RngCore};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter};
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::time::{Duration, Instant};
use url::Url;

const CALLBACK_PORT: u16 = 51_121;
const CALLBACK_PATH: &str = "/oauth-callback";

struct PendingLogin {
    redirect_uri: String,
    state: String,
}

static PENDING_LOGIN: OnceLock<Mutex<Option<PendingLogin>>> = OnceLock::new();
static CALLBACK_TASK: OnceLock<Mutex<Option<tokio::task::JoinHandle<()>>>> = OnceLock::new();

fn pending_login() -> &'static Mutex<Option<PendingLogin>> {
    PENDING_LOGIN.get_or_init(|| Mutex::new(None))
}

fn callback_task() -> &'static Mutex<Option<tokio::task::JoinHandle<()>>> {
    CALLBACK_TASK.get_or_init(|| Mutex::new(None))
}

fn generate_state() -> String {
    let mut bytes = [0u8; 32];
    rng().fill_bytes(&mut bytes);
    general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

#[tauri::command]
pub async fn start_antigravity_oauth_login(
    app_handle: AppHandle,
    open_browser: Option<bool>,
) -> Result<String, String> {
    if let Ok(mut slot) = callback_task().lock() {
        if let Some(task) = slot.take() {
            task.abort();
        }
    }
    tokio::time::sleep(Duration::from_millis(100)).await;

    let listener = TcpListener::bind(("127.0.0.1", CALLBACK_PORT))
        .await
        .map_err(|e| format!("Failed to bind the Antigravity OAuth callback port {CALLBACK_PORT}: {e}"))?;
    let redirect_uri = format!("http://localhost:{CALLBACK_PORT}{CALLBACK_PATH}");
    let state = generate_state();
    let config = OAuthClientConfig::from_environment();
    let auth_url = oauth::build_authorize_url(&config, &redirect_uri, &state)?;

    *pending_login().lock().map_err(|_| "Login flow state lock is unavailable")? =
        Some(PendingLogin {
            redirect_uri,
            state: state.clone(),
        });

    let app = app_handle.clone();
    let handle = tokio::spawn(async move {
        handle_callback(listener, app, state).await;
    });
    if let Ok(mut slot) = callback_task().lock() {
        *slot = Some(handle);
    }

    if open_browser.unwrap_or(true) {
        let _ = app_handle.opener().open_url(&auth_url, None::<String>);
    }
    Ok(auth_url)
}

async fn handle_callback(listener: TcpListener, app_handle: AppHandle, expected_state: String) {
    let deadline = Instant::now() + Duration::from_secs(300);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return;
        }
        let accepted = match tokio::time::timeout(remaining, listener.accept()).await {
            Ok(Ok(value)) => value,
            Ok(Err(_)) => continue,
            Err(_) => return,
        };
        let (mut socket, _) = accepted;
        let mut buffer = [0u8; 8192];
        let Ok(size) = socket.read(&mut buffer).await else {
            continue;
        };
        let request = String::from_utf8_lossy(&buffer[..size]);
        if let Some(code) = extract_code(&request, &expected_state) {
            let response = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<h1>Google authorization successful</h1><p>You can close this window and return to T3 Account Switcher.</p>";
            let _ = socket.write_all(response.as_bytes()).await;
            let _ = app_handle.emit("antigravity-oauth-callback-received", code);
            return;
        }
        let _ = socket
            .write_all(b"HTTP/1.1 400 Bad Request\r\n\r\nInvalid OAuth callback")
            .await;
    }
}

fn extract_code(request: &str, expected_state: &str) -> Option<String> {
    let request_target = request.lines().next()?.split_whitespace().nth(1)?;
    let url = Url::parse(&format!("http://localhost{request_target}")).ok()?;
    if url.path() != CALLBACK_PATH {
        return None;
    }
    let query: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
    (query.get("state")?.as_str() == expected_state).then(|| query.get("code").cloned())?
}

pub async fn complete_oauth_login(code: String) -> Result<AntigravityCredential, String> {
    let redirect_uri = take_pending_redirect_uri()?;
    let config = OAuthClientConfig::from_environment();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(45))
        .build()
        .map_err(|e| e.to_string())?;
    oauth::complete_credential(&client, &config, &code, &redirect_uri).await
}

#[tauri::command]
pub fn submit_antigravity_oauth_callback(
    app_handle: AppHandle,
    input: String,
) -> Result<(), String> {
    let expected_state = pending_login()
        .lock()
        .map_err(|_| "Login flow state lock is unavailable")?
        .as_ref()
        .map(|p| p.state.clone())
        .ok_or_else(|| "Start Google sign-in first before pasting a callback URL".to_string())?;
    let code = extract_code_from_callback_input(&input, &expected_state)?;
    if let Ok(mut slot) = callback_task().lock() {
        if let Some(task) = slot.take() {
            task.abort();
        }
    }
    app_handle
        .emit("antigravity-oauth-callback-received", code)
        .map_err(|e| format!("Failed to deliver callback code: {e}"))?;
    Ok(())
}

#[tauri::command]
pub fn cancel_antigravity_oauth_login() {
    if let Ok(mut slot) = callback_task().lock() {
        if let Some(task) = slot.take() {
            task.abort();
        }
    }
    if let Ok(mut slot) = pending_login().lock() {
        *slot = None;
    }
}

fn extract_code_from_callback_input(input: &str, expected_state: &str) -> Result<String, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("Paste the callback URL from your browser address bar".to_string());
    }
    let parsed = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        Url::parse(trimmed).map_err(|_| "Invalid callback URL".to_string())?
    } else {
        let query = trimmed.trim_start_matches('?');
        Url::parse(&format!("http://localhost{CALLBACK_PATH}?{query}"))
            .map_err(|_| "Invalid callback URL".to_string())?
    };
    let query: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
    if let Some(err) = query.get("error") {
        return Err(format!("Google returned an OAuth error: {err}"));
    }
    match query.get("state").map(String::as_str) {
        Some(state) if state == expected_state => {}
        _ => {
            return Err(
                "Callback state does not match the active sign-in session. Start Google sign-in again."
                    .to_string(),
            )
        }
    }
    query
        .get("code")
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty())
        .ok_or_else(|| "Callback URL does not contain an authorization code".to_string())
}

pub fn take_pending_redirect_uri() -> Result<String, String> {
    pending_login()
        .lock()
        .map_err(|_| "Login flow state lock is unavailable")?
        .take()
        .map(|pending| pending.redirect_uri)
        .ok_or_else(|| "The Antigravity login flow has expired or was not started".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn callback_requires_expected_path_and_state() {
        let request = "GET /oauth-callback?code=abc&state=s1 HTTP/1.1\r\nHost: localhost\r\n\r\n";
        assert_eq!(extract_code(request, "s1").as_deref(), Some("abc"));
        assert_eq!(extract_code(request, "s2"), None);
        assert_eq!(
            extract_code("GET /other?code=abc&state=s1 HTTP/1.1\r\n\r\n", "s1"),
            None
        );
    }

    #[test]
    fn manual_callback_extracts_code_and_checks_state() {
        assert_eq!(
            extract_code_from_callback_input(
                "http://localhost:51121/oauth-callback?state=s1&code=abc123&scope=x",
                "s1"
            )
            .unwrap(),
            "abc123"
        );
        assert!(extract_code_from_callback_input(
            "http://localhost:51121/oauth-callback?state=wrong&code=abc123",
            "s1"
        )
        .is_err());
        assert!(extract_code_from_callback_input(
            "http://localhost:51121/oauth-callback?error=access_denied",
            "s1"
        )
        .is_err());
    }
}
