# Codex Switcher — modified source, transfer package

Development snapshot of the locally modified Codex Switcher (Tauri 2 / Rust + React),
taken 2026-10-04 on the original PC (user `light-tarun`, Ubuntu 26.04 x86_64).
This is a **source archive for further development, not an installer.**

## Read in this order

1. `LOCAL-MODIFICATIONS.md` — what was changed relative to upstream, file by file, and why.
2. `DEVELOPMENT.md` — prerequisites, build / run / test, where code lives, recipes, gotchas.
3. `local-env/` — the original launcher script and desktop entry, for reference.
4. `patches/local-modifications.patch` — the same changes as one `git diff`
   against upstream commit `f64a44a`.

## Extract and start

```bash
tar -xf codex-switcher-dev-source-0.7.15-local.tar.xz
cd codex-switcher
git status --short          # local modifications show as uncommitted: expected
npm ci
npm run build && (cd src-tauri && cargo build --release)
```

Prerequisites and the full command table are in `DEVELOPMENT.md`. Needs network on the first build.

## What the archive contains

- The complete working tree **including `.git`** (upstream history up to `f64a44a`, remote
  `origin = github.com/VallierDev/codex-switcher`), so `git diff` shows every local change.
- New, uncommitted source files: `src/components/QuotaOverlay.{tsx,css}`, `src/utils/englishQuotaText.ts`.
- The three docs above, `local-env/`, and `patches/`.

## What it deliberately does NOT contain

| Left out | Why / what to do |
|---|---|
| `~/.codex-switcher/` (accounts, tokens, history, logs) | Live credentials. The new machine starts clean; log in to your accounts there. |
| `~/.codex/auth.json`, `config.toml` | Per-machine Codex state, edited by the app. |
| `src-tauri/target/` (14 GB), `node_modules/` (195 MB), `dist/` | Rebuildable: `npm ci`, `npm run build`, `cargo build --release`. |
| `graphify-out/` | Unrelated knowledge-graph cache (16 MB); regenerate if you use graphify. |
| Compiled binaries | Build from source; the original machine's binary SHA-256 was `20885594896be7a7…`. |

Secret scan of the shipped tree: only obvious test fixtures (`"refresh_token":"rt"`, `test-st`, etc.) —
no real tokens or keys.

## Verified before packaging (original machine)

- `npx tsc --noEmit` passes.
- `vite build` output is byte-identical to the shipped `dist/`.
- `cargo build --release --offline` succeeds and yields a binary byte-identical to the one installed.
- `patches/local-modifications.patch` applies cleanly to a pristine export of upstream `f64a44a`.
- Not run: `cargo test`, `npx tauri dev`, `npx tauri build`.

## Pitfalls to know up front

- `~/.codex/config.toml`: when the proxy is on, the app sets a top-level `openai_base_url` pointing at
  `127.0.0.1:18080`. Don't run this against your real Codex setup until you've backed that file up.
- Test with a throwaway `HOME` (see `DEVELOPMENT.md`) to avoid touching real accounts.
- Prefer committing everything to a local branch before changing anything (`DEVELOPMENT.md`, "Housekeeping").

## Automatic quota-window priming

Priming is built into Switcher's quota worker, with automatic defaults for subscription accounts (explicit per-account opt-outs remain respected). Enabled accounts are checked every minute while this PC owns priming. In paired mode the primary owns it; the secondary takes over after 15 minutes without primary contact. Client/solo installations defer to their server.

Accounts ends with a priming watchdog monitor: local heartbeat, ownership/standby state, account settings, last results, and the latest 100 persisted events. Events are stored in `~/.codex-switcher/priming-monitor.json`. Primary-PC events remain on the primary; a secondary heartbeat does not prove the primary's worker is healthy.

Only a completed Responses stream counts as a successful prime. Duplicate markers are saved before sending. Storage failures cancel the request and restore the marker so storage can be retried. Expired access tokens are renewed automatically where this PC owns credentials. After ambiguous network/stream failures the worker checks quota before retrying a still-idle window after cooldown; it does not blindly replay requests. Revoked credentials require re-login. The supervisor restarts a stopped quota worker after 30 seconds; cancellation also stops its child worker.

Claude subscription priming is enabled by default (`claude_priming_enabled`) and can be disabled in Settings. A dedicated one-minute worker checks both local Claude profiles independently of the paired Codex owner, then uses the official local Claude CLI with an OAuth-only environment, Haiku, no tools/MCP/hooks, no saved conversation, and a 90-second timeout. It never primes an active 5-hour window or a depleted weekly allowance. Attempts are persisted before sending and limited to one per 5-hour interval, including uncertain failures. Each profile has its own attempt reservation, success/error state, reset deadline and monitor row. Duplicate subscriptions are primed once. Local Claude profiles are managed on the PC holding their credentials; Codex two-PC standby does not disable them. Remote client/solo modes still defer.


## Two Claude subscription accounts

Accounts shows separate Claude Account 1 and Account 2 cards, each with Sign in / Re-login, usage, and T3 setup. Account 1 retains the local Claude configuration (`CLAUDE_CONFIG_DIR`, otherwise `~/.claude`). Account 2 uses `~/.codex-switcher/claude-accounts/secondary`, created with owner-only access at sign-in. The official CLI handles both browser logins; credentials never enter the WebView. Choose the second identity in the browser and verify the email on its card. Usage caches and account metadata are scoped to the configuration folder; the quota widget keeps both profile rows visible, refreshes after login and retains last-known limits with a stale label on transient failures. Both local profiles have independent automatic priming, including separate persisted cooldowns.

For T3 Code, create a Claude provider per account and set each provider's Home path to the folder shown under its card. A provider name alone does not select a different login. The T3 automatic handoff switch writes an owner-only `~/.codex-switcher/claude-handoff.json` manifest. The paired T3 integration checks usage every minute and hands idle threads to the other account when the 5-hour allowance reaches 10% remaining. It requires fresh quota, different signed-in identities, the same model, and more than 10% available on the destination; depleted weekly quota disqualifies it. Running turns, queued work, pending approvals and background tasks are left in place. T3 creates any missing signed-in provider through its settings service, performs its normal context handoff, and continues quota-stopped work once; completed work waits for the next prompt. An atomic idle/run/selection check rejects raced switches. Both low or unknown accounts cause a pause. Disabling the switch stops future automatic handoffs. The updated T3 server must be loaded on the same machine as these profiles.

Claude T3 account status: the main Claude cards and quota widget show **Current in T3** for accounts assigned to unsettled threads, and **Active in T3** when a turn is running. T3 publishes an expiring summary; a stopped/unpatched T3 instance never leaves a permanent active badge. Restart T3 after installing the handoff build.
