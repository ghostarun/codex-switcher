//! Delegate subscription authentication to the installed official Claude CLI.
use std::{process::Stdio, sync::OnceLock, time::Duration};
use tokio::process::Command;
use tauri::Emitter;

fn login_command(root: &std::path::Path) -> Result<Command, String> {
    let home = dirs::home_dir().ok_or("Home directory unavailable")?;
    let local = home.join(".local/bin/claude");
    let mut command = Command::new(if local.is_file() { local } else { "claude".into() });
    command.args(["auth", "login", "--claudeai"]).current_dir(home)
        .env("CLAUDE_CONFIG_DIR", root);
    // Use the same CLAUDE_CONFIG_DIR as the usage reader, but do not let API
    // credentials, provider overrides or AppImage libraries affect login/browser launch.
    for key in ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
        "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
        "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
        "CLAUDECODE", "LD_LIBRARY_PATH", "LD_PRELOAD", "APPDIR", "APPIMAGE",
        "GTK_DATA_PREFIX", "GTK_EXE_PREFIX", "GSETTINGS_SCHEMA_DIR",
        "GDK_PIXBUF_MODULE_FILE", "GTK_IM_MODULE_FILE", "GIO_MODULE_DIR"] {
        command.env_remove(key);
    }
    Ok(command)
}

async fn run_login(mut command: Command, timeout: Duration) -> Result<(), String> {
    // OAuth URLs and credentials stay outside the WebView and application logs.
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
    let mut child = command.spawn().map_err(|_| "Could not start Claude Code. Install the Claude CLI and try again.".to_string())?;
    match tokio::time::timeout(timeout, child.wait()).await {
        Ok(Ok(status)) if status.success() => Ok(()),
        Ok(_) => Err("Claude sign-in did not finish. Try again. For terminal sign-in, set CLAUDE_CONFIG_DIR to this account's Home path and run `claude auth login --claudeai`.".into()),
        Err(_) => {
            let _ = child.kill().await;
            Err("Claude sign-in timed out after 10 minutes. Try again when you are ready to finish in the browser.".into())
        }
    }
}

#[tauri::command]
pub async fn start_claude_login(app: tauri::AppHandle, account_id: Option<String>) -> Result<(), String> {
    static LOGIN: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    let _guard = LOGIN.get_or_init(|| tokio::sync::Mutex::new(())).try_lock()
        .map_err(|_| "Claude sign-in is already open. Finish it in your browser.".to_string())?;
    let root = crate::claude_accounts::config_dir(account_id.as_deref().unwrap_or("default"))?;
    crate::claude_accounts::prepare_login_dir(&root)?;
    run_login(login_command(&root)?, Duration::from_secs(600)).await?;
    let _ = app.emit("claude-accounts-updated", ());
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn login_reports_completion_and_hides_cli_failure_output() {
        let mut success = Command::new("sh");
        success.args(["-c", "exit 0"]);
        assert!(run_login(success, Duration::from_secs(1)).await.is_ok());
        let mut failure = Command::new("sh");
        failure.args(["-c", "echo secret-auth-code >&2; exit 1"]);
        let error = run_login(failure, Duration::from_secs(1)).await.unwrap_err();
        assert!(error.contains("did not finish"));
        assert!(!error.contains("secret-auth-code"));
    }

    #[tokio::test]
    async fn abandoned_login_is_stopped_and_can_be_retried() {
        let mut command = Command::new("sleep");
        command.arg("30");
        assert!(run_login(command, Duration::from_millis(10)).await.unwrap_err().contains("timed out"));
    }

    #[test]
    fn subscription_login_preserves_config_location_and_removes_overrides() {
        let root = std::path::Path::new("/example/second-account");
        let command = login_command(root).unwrap();
        let command = command.as_std();
        assert_eq!(command.get_args().collect::<Vec<_>>(), ["auth", "login", "--claudeai"]);
        let removed: Vec<_> = command.get_envs().filter(|(_, v)| v.is_none()).map(|(k, _)| k).collect();
        assert!(removed.contains(&std::ffi::OsStr::new("CLAUDE_CODE_OAUTH_TOKEN")));
        assert!(removed.contains(&std::ffi::OsStr::new("ANTHROPIC_API_KEY")));
        assert!(!removed.contains(&std::ffi::OsStr::new("CLAUDE_CONFIG_DIR")));
        assert!(command.get_envs().any(|(key, value)| key == "CLAUDE_CONFIG_DIR" && value == Some(root.as_os_str())));
    }
}
