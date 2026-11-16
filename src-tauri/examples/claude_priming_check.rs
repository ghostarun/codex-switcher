//! Run normal due-only priming once, honoring the stored enable/mode settings.
//! This can send one minimal Haiku request per eligible profile; it never forces a reset.
use codex_switcher_lib::account;
#[path = "../src/claude_accounts.rs"]
mod claude_accounts;
#[path = "../src/claude_usage.rs"]
mod claude_usage;
#[path = "../src/priming_monitor.rs"]
mod priming_monitor;
#[path = "../src/claude_priming.rs"]
mod claude_priming;
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let home = dirs::home_dir().ok_or("Home unavailable")?;
    let data: serde_json::Value = serde_json::from_slice(&std::fs::read(home.join(".codex-switcher/accounts.json"))?)?;
    let settings = &data["settings"];
    let enabled = settings["claude_priming_enabled"].as_bool().unwrap_or(true);
    let mode = settings["remote_mode"].as_str().unwrap_or("off");
    claude_priming::check(enabled, claude_priming::owns_local_profiles(mode)).await;
    for state in claude_priming::snapshots() {
        println!("{}", serde_json::json!({"id":state.profile_id,"status":state.status,"enabled":state.enabled,
            "last_attempt_at":state.last_attempt_at,"last_success_at":state.last_success_at,
            "last_error":state.last_error,"reset_at":state.reset_at}));
    }
    Ok(())
}
