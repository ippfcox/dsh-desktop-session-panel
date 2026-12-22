# dsh-desktop-session-panel

[中文](./README.zh-CN.md) | **English**

DeepSeek Harness desktop session panel plugin: keeps an **always-on-top mini window** in a screen corner showing the live status of every session — visible even while the DSH main window is minimized — and registers a "Desktop panel" section in the in-app session panel.

![Expanded panel](./docs/screenshots/expanded.png)
![Collapsed panel](./docs/screenshots/collapsed.png)

*The screenshots above use fictional demo data.*

## Features

- **Desktop always-on-top mini window**: frameless, transparent background, fixed to a screen corner, no taskbar entry; auto-restarts with backoff on crash, hot-reloads on config changes.
- **Five-state session status**: waiting for answer/approval (amber) > running (blue) > failed (red) > background task (purple) > idle (gray) — approvals and questions are tracked precisely through the cordis waterfall (`approval/request`, `user-questions/request`), errors come from `agent/error` / `api-session/error`, background tasks come from the jobs service; errors clear automatically once a running session recovers.
- **Live progress preview**: listens to `agent/assistant-stream` frames and shows the tail window of thinking/answer directly under the session row (blue highlight while running, at most 3 lines); sessions already running before plugin activation are seeded once from the tail of their session log.
- **Overall status light** (round button left of the window title): aggregates all sessions by urgency — host unreachable (red) > failed (red) > waiting for answer/approval (amber) > running (blue) > background task (purple) > all idle (green); hovering shows a summary.
- **Click the status light to collapse/expand**: when collapsed the window shrinks toward the top-left corner (position kept) into a small rounded window holding only the status light; click again to restore; position and collapsed state are remembered (`ui-state.json`) and survive restarts. The collapsed square's side length is computed from the scale factor of the display the window sits on (on 100%-scale monitors Chromium clamps top-level windows to a ~48×56 physical-pixel minimum, so a fixed 40 DIP gets clamped into a rectangle), keeping it a square on any display.
- **Drag-to-snap**: dragging the window near a screen edge (within 36px) auto-snaps to that edge/corner; releasing snaps it and remembers the position; **multi-monitor aware** — snapping uses the monitor the window currently sits on, and position memory is restored per monitor.
- **One-click main window management**: when expanded, a main-window button sits at the right of the title bar and tri-states on the main window's actual state — **minimized** → click restores and raises it; **visible but covered by other windows** → click raises it to the front; **in foreground** → click minimizes it. Icon and hover hint follow the state (down arrow = minimize, layered windows = raise, up arrow = restore); **while expanded the window state is polled every 2 seconds** (`GetForegroundWindow` decides foreground), so the icon also syncs after taskbar/Alt+Tab switches; **click commands are dispatched from the last polled state** (real-time foreground detection at click moment is distorted because the click itself can steal activation, and transient windows such as IME candidates briefly hold foreground), and the panel window is `focusable: false` so it never steals your focus; raising uses a three-tier escalation and **verifies that foreground actually switched** (AttachThreadInput trick → ALT keypress + trick → temporarily zeroing the system foreground-lock timeout): `SetForegroundWindow` returning true does not mean activation succeeded (it can be silently denied), on failed verification it escalates to the next tier, and if all tiers fail it reports honestly (the icon never flips on its own and a re-poll follows immediately); everything is cross-process Win32 (EnumWindows locate + IsIconic/ShowWindow/SetWindowPos) with a resident PowerShell worker pre-compiling P/Invoke (~1.6s first time, ~100ms per click afterwards, auto-exits after 10 minutes idle).
- **Task duration**: every row shows the duration of its most recent task ⏱️ (the clock pauses between turns and restarts on the next human input).
- **Session info** (one row per session): title (subagents carry a "sub" tag), full working directory; info line: model · context-usage ring + percentage (amber warning at ≥80%) · turn count · task duration · todo progress.
- **Hover tooltip**: permission mode, token usage (input/output/cache-read), last prompt time, goal, plan state, full current progress, and more.
- **Active sessions pinned on top**: running/waiting sessions stay at the top, parallel tasks keep a stable order by start time; the refresh cadence speeds up automatically (1s) while tasks are active.
- **Right-click menu**: unpin/restore pin, quit the panel.
- **Click to jump**: clicking any session row switches the DSH main window to that session (desktop window → host file bridge → in-app bridge component → `uiWorkspace.openSession`).
- **Current-session highlight**: the session currently open in the main window is highlighted in the desktop panel with a bright blue left bar (reported back by the in-app bridge component).
- **In-app section**: the session panel (icon in the session title bar) shows the same data under Environment (five-state status dots).

## Data flow

The host plugin listens to session events and periodically writes a snapshot atomically to `~/.dsh/dsh-desktop-session-panel/snapshot.json`; the desktop helper (a separate Electron process) reads that file directly to render — no network port involved.

## Installation (DeepSeek Harness Desktop)

1. Prerequisite: an Electron runtime on the machine. Resolution order by default: `electronPath` in `config.json` → environment variable `DSH_DESKTOP_PANEL_ELECTRON_PATH` → `~/.dsh/electron/` (`electron.exe` on Windows).
2. In Desktop's plugin management choose "install from local directory" and point it at this directory.
3. Enable the plugin `desktop-session-panel`.

## Configuration

Config file `~/.dsh/dsh-desktop-session-panel/config.json` (defaults apply when absent):

| Key | Default | Description |
|---|---|---|
| `enabled` | `true` | Whether to launch the desktop window |
| `corner` | `top-right` | Screen corner: `top-right` / `top-left` / `bottom-right` / `bottom-left` |
| `margin` | `24` | Pixels from the screen edge |
| `width` / `height` | `320` / `340` | Window size |
| `refreshMs` | `2000` | Snapshot refresh period |
| `maxSessions` | `12` | Maximum number of sessions shown |
| `electronPath` | — | Path to the Electron executable |

## Known limitations

- The "running / waiting" states are based on events observed after plugin activation; states pending before activation become accurate only at the next event.
- Always-on-top and frameless behavior may not work under Linux Wayland.
- After Desktop version upgrades, behavior may change and need follow-up adjustments.

## Development docs

Architecture and implementation details: [docs/DETAIL.md](docs/DETAIL.md) (Chinese).

## License

[MIT](LICENSE)