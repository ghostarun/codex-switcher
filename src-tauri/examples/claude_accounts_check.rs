//! Read-only diagnostics using the same quota reader as the desktop app.
#[path = "../src/claude_accounts.rs"]
mod claude_accounts;
#[path = "../src/claude_usage.rs"]
mod claude_usage;
#[tokio::main]
async fn main() {
    for id in claude_accounts::ids() {
        match claude_usage::get_claude_usage(true, Some(id.clone())).await {
            Ok(usage) => println!("{}", serde_json::json!({"id":id,"ok":true,"plan":usage.plan,
                "session_known":usage.session_known,"session_used_percent":usage.session_used_percent,
                "session_reset_at":usage.session_reset_at,"weekly_available":usage.weekly_available,
                "windows":usage.windows})),
            Err(error) => println!("{}", serde_json::json!({"id":id,"ok":false,"error":error})),
        }
    }
}
