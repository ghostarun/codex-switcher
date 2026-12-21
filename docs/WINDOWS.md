# T3 Account Switcher on Windows 10/11

This branch (`windows-11`) builds and runs on any Windows 10/11 PC. It contains no machine-specific
paths, accounts or secrets.

## Install from the installer

1. Run `T3 Account Switcher_<version>_x64-setup.exe`. It installs for the current user under
   `%LOCALAPPDATA%\T3 Account Switcher` and adds a Start menu entry. Windows 11 already has the WebView2
   runtime. On older systems the installer downloads it.
2. The installer is not code-signed, so SmartScreen may warn on first run. Choose **More info → Run anyway**.

## What the app needs on the PC

| For | Needs |
|-----|-------|
| Claude cards, priming and automatic login renewal | Claude Code CLI: `winget install Anthropic.ClaudeCode` or the official installer (`%USERPROFILE%\.local\bin\claude.exe`). Sign in to each slot from the app (**Sign in / Re-login**). |
| Antigravity (Google) quota cards and token renewal | Your own Google OAuth client: `%USERPROFILE%\.codex-switcher\antigravity-oauth-client.json` with `{"client_id": "...", "client_secret": "..."}`, or the environment variables `CODEX_SWITCHER_ANTIGRAVITY_CLIENT_ID` / `CODEX_SWITCHER_ANTIGRAVITY_CLIENT_SECRET`. Without it, Antigravity cards show the last reading and do not renew. |
| Codex / ChatGPT accounts | Nothing extra. |
| Two-PC mode (optional) | Tailscale (`C:\Program Files\Tailscale\tailscale.exe` or `tailscale` on PATH). |
| Broker controls (optional) | A scheduled task named `T3AccountBroker` that runs the account broker. Without it, the broker tab shows the broker as stopped. |

Claude Code renews a login's 8-hour access token only while it runs for that slot. When nothing has used a
slot for a while, the app now renews it in the background through `claude auth status` (every 10 minutes,
15 minutes before expiry) as long as the slot's refresh token is still valid. If the refresh token has
expired, the card asks you to sign in again.

## Start with Windows (optional)

Create a per-user scheduled task that runs at logon:

```powershell
$exe = "$env:LOCALAPPDATA\T3 Account Switcher\codex-switcher.exe"
schtasks /Create /TN T3AccountSwitcher /SC ONLOGON /RL LIMITED /TR "`"$exe`"" /F
```

## Build from source

Requirements:

- Node.js 20 or later (with npm)
- Rust stable with **either** toolchain:
  - MSVC (`rustup default stable-x86_64-pc-windows-msvc`), plus Visual Studio Build Tools with
    "Desktop development with C++". This is the usual choice.
  - GNU (`rustup default stable-x86_64-pc-windows-gnu`, for example through scoop). The build script ships
    `WebView2Loader.dll` with the app, because GNU builds load it at startup.

Build the exe and the installer:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\windows\build-installer.ps1
# with unit tests for one area:
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\windows\build-installer.ps1 -Test -TestFilter claude_
```

The script prints the paths and SHA-256 hashes of `codex-switcher.exe` and the setup.exe. It:

- resolves junctions and symbolic links in the project path first, because Vite refuses to build from a
  linked path;
- honours `CARGO_TARGET_DIR`;
- refuses to build while `CODEX_SWITCHER_ANTIGRAVITY_CLIENT_*` is set, because those values would be
  compiled into the exe. Pass `-AllowEmbeddedOAuthClient` only for a private build.
