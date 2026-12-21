//! Delegate subscription authentication to the installed official Claude CLI.
use std::{process::Stdio, sync::OnceLock, time::Duration};
use tokio::process::Command;
use tauri::Emitter;

fn login_command(root: &std::path::Path) -> Result<Command, String> {
    let home = dirs::home_dir().ok_or("Home directory unavailable")?;
    #[cfg(windows)]
    let bin = {
        let local = home.join(".local/bin/claude.exe");
        let winget = home.join("AppData/Local/Microsoft/WinGet/Links/claude.exe");
        if local.is_file() { local } else if winget.is_file() { winget } else { "claude".into() }
    };
    #[cfg(not(windows))]
    let bin = {
        let local = home.join(".local/bin/claude");
        if local.is_file() { local } else { "claude".into() }
    };
    let mut command = Command::new(bin);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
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

/// What a finished sign-in means for this slot.
#[derive(Debug, PartialEq)]
enum Verdict {
    Keep(Option<String>),
    /// The new login belongs to another slot: put this slot's previous login back.
    Revert(String),
}

/// `others` = (slot label, email) of every other slot. Emails compare case-insensitively.
fn judge(label: &str, new: Option<&str>, before: Option<&str>, others: &[(String, String)]) -> Verdict {
    let Some(new) = new else {
        return Verdict::Keep(Some(format!("Signed in, but Claude did not confirm which account {label} now uses. Check the email on its card.")));
    };
    if let Some((other, _)) = others.iter().find(|(_, e)| e.eq_ignore_ascii_case(new)) {
        return Verdict::Revert(format!("That sign-in was {new}, which {other} already uses. {label} was not changed and keeps its previous login. Sign in with a different Claude account."));
    }
    match before {
        Some(b) if !b.eq_ignore_ascii_case(new) =>
            Verdict::Keep(Some(format!("{label} changed from {b} to {new}. If that was not intended, sign {b} back in here."))),
        _ => Verdict::Keep(None),
    }
}

async fn restore(path: &std::path::Path, bytes: Option<Vec<u8>>) {
    match bytes {
        Some(b) => {
            if tokio::fs::write(path, b).await.is_ok() {
                #[cfg(unix)] {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).await;
                }
            }
        }
        None => { let _ = tokio::fs::remove_file(path).await; }
    }
}

/// Signs a slot in. Returns a notice for the card when the slot now holds a different account than before.
/// Refuses (and restores the old login) when the new login is already used by another slot.
#[tauri::command]
pub async fn start_claude_login(app: tauri::AppHandle, account_id: Option<String>) -> Result<Option<String>, String> {
    static LOGIN: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    let _guard = LOGIN.get_or_init(|| tokio::sync::Mutex::new(())).try_lock()
        .map_err(|_| "Claude sign-in is already open. Finish it in your browser.".to_string())?;
    let root = crate::claude_accounts::config_dir(account_id.as_deref().unwrap_or("default"))?;
    crate::claude_accounts::prepare_login_dir(&root)?;
    let id = account_id.as_deref().unwrap_or("default");
    let label = crate::claude_accounts::label_for(id);
    let (creds, meta) = (tokio::fs::read(root.join(".credentials.json")).await.ok(), tokio::fs::read(root.join(".claude.json")).await.ok());
    let before = crate::claude_usage::email_for_root(&root).await;
    run_login(login_command(&root)?, Duration::from_secs(600)).await?;
    let mut others = Vec::new();
    for other in crate::claude_accounts::ids().into_iter().filter(|o| o != id) {
        if let Some(email) = crate::claude_usage::email_for_root(&crate::claude_accounts::config_dir(&other)?).await {
            others.push((crate::claude_accounts::label_for(&other), email));
        }
    }
    let now = crate::claude_usage::email_for_root(&root).await;
    let verdict = judge(&label, now.as_deref(), before.as_deref(), &others);
    if let Verdict::Revert(message) = &verdict {
        restore(&root.join(".credentials.json"), creds).await;
        restore(&root.join(".claude.json"), meta).await;
        let _ = app.emit("claude-accounts-updated", ());
        return Err(message.clone());
    }
    let _ = app.emit("claude-accounts-updated", ());
    match verdict { Verdict::Keep(notice) => Ok(notice), Verdict::Revert(_) => unreachable!() }
}

#[cfg(test)]
mod judge_tests {
    use super::*;
    fn others() -> Vec<(String, String)> { vec![("Account 3".into(), "T007@gmail.com".into())] }
    #[test]
    fn a_login_already_used_by_another_slot_is_reverted() {
        let v = judge("Account 1", Some("t007@gmail.com"), Some("ic45485@x.ac.in"), &others());
        assert!(matches!(&v, Verdict::Revert(m) if m.contains("Account 3") && m.contains("keeps its previous login")));
    }
    #[test]
    fn switching_a_slot_to_a_new_account_warns_but_keeps_it() {
        let v = judge("Account 1", Some("new@x.com"), Some("ic45485@x.ac.in"), &others());
        assert!(matches!(&v, Verdict::Keep(Some(m)) if m.contains("changed from ic45485@x.ac.in to new@x.com")));
    }
    #[test]
    fn renewing_the_same_account_or_first_login_is_silent() {
        assert_eq!(judge("Account 1", Some("A@x.com"), Some("a@x.com"), &others()), Verdict::Keep(None));
        assert_eq!(judge("Account 5", Some("new@x.com"), None, &others()), Verdict::Keep(None));
    }
    #[test]
    fn an_unconfirmed_login_is_kept_with_a_notice() {
        assert!(matches!(judge("Account 2", None, Some("a@x.com"), &others()), Verdict::Keep(Some(_))));
    }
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
