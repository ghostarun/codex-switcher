//! Read-only diagnostic of the exact status reader used by the native widget.
#[path = "../src/claude_accounts.rs"]
mod claude_accounts;
#[path = "../src/claude_t3.rs"]
mod claude_t3;
fn main() {
    println!("{}", serde_json::to_string(&claude_t3::get_claude_t3_status()).unwrap());
}
