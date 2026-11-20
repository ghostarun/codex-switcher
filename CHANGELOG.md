# Changelog

T3 Account Switcher is Tarun's T3 helper: it switches Codex and Claude accounts, runs the local
proxy, and shows what the T3 account broker is doing. It started as a fork of
[codex-switcher](https://github.com/VallierDev/codex-switcher) 0.7.15 (11 Sep 2026); this file
covers our changes only. Dates are IST.

## 0.8.0 (20 Nov 2026)

- Renamed to **T3 Account Switcher** in the window title, dock and app grid entry, tray, widget,
  notifications and Settings → About. The binary, launcher and `~/.codex-switcher` data folder keep
  their old names, so accounts and logins are untouched.
- The widget says why it has no broker data: "Broker waiting for T3", "Broker not running",
  "Broker stalled" or "Broker status unreadable", instead of a bare "Broker off".
- Starting the app from the dock or app grid while it is running brings back a closed (hidden)
  window. It goes through a named pipe, because WebKitGTK uses SIGUSR1 itself and the signal crashed
  the app.
- Each Claude account carries a short coloured tag (e.g. MR green, RT red) on its card and in the
  widget, edited from the card's menu.
- Any number of Claude accounts, added and removed from the cards (8 in use).
- **T3 broker tab** on the Accounts page: broker state, the account rotation in the order the broker
  will use it (rank, tier, next, running threads, accounts out and when they're back), upcoming
  scheduled resumes, and recent moves. Threads that need a click in T3 are folded into one line.
- **Broker controls** in that tab: start, stop and restart the broker; pause or resume automatic
  moves; per account "Normal", "Use last" or "Skip" (never move a thread there); and a button for the
  broker's own recovery page for threads that need a click. Stop, pause and restart ask first.
- Changelog shown in Settings → About.

## 0.7.17 local (Oct–Nov 2026)

### Accounts page
- Card view replaces the old table view; every table action now lives on the cards: switch,
  refresh, re-login, delete, expiry, priming and widget identity.
- Manual reset credits ("🔄 N") on Codex cards, and Claude usage-credit state on Claude cards.
- Weekly limits count in the Codex and Claude pools; accounts out for the week are flagged with
  when they come back.
- T3 threads tab: which T3 thread is on which Claude account.
- Live Claude plan and tier read from the account instead of the login file.
- A Claude sign-in that duplicates another slot is refused and the old login restored; auth
  overrides are flagged.

### Widget
- Compact quota widget with provider stripes, email names and an "out" list sorted by return time.
- Optional T3 broker integration: active and next account, last move, smart slot selection.

### Proxy, priming and two-PC
- Drain-first, reset-aware account selection.
- 5-hour window priming by rolling-reset signature, on one PC only; peer takeover decided by
  contact.
- Two-PC pairing (Legion and ThinkStation) with incumbent-first account activity.
- Exact IST reset times; local Claude usage shown below Codex accounts.
- `codexswitcher` CLI: usage, active account and live limits.

### Desktop
- English UI throughout (upstream is Chinese).
- Native Linux icon and dock launcher; one running copy, started outside T3's session scope.
