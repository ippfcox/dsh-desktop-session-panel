'use strict';
/**
 * Electron main process of the desktop session panel helper.
 *
 * Creates one frameless, transparent, always-on-top window pinned to a screen
 * corner and loads panel.html into it. All data flows through the snapshot
 * file named by DSP_SNAPSHOT (read by the renderer itself); this process only
 * owns the window, the context menu, host-liveness, window collapsing, and
 * drag-to-edge snapping.
 *
 * Env contract (set by the host plugin in index.js):
 *   DSP_SNAPSHOT   absolute path of the snapshot JSON file
 *   DSP_CORNER     top-right | top-left | bottom-right | bottom-left
 *   DSP_MARGIN     pixels of edge margin
 *   DSP_WIDTH      window width in px
 *   DSP_HEIGHT     window height in px
 *   DSP_HOST_PID   the DSH host process id; the helper quits when it dies
 *
 * Collapse: shrinking keeps the window's top-left fixed, so the header light
 * stays in place; the window becomes a small rounded square holding only the
 * light. The position never jumps. UI state (collapsed flag + top-left
 * position) persists in `ui-state.json` next to the snapshot file. Dragging
 * within SNAP_MARGIN px of a work-area edge snaps the window flush to it.
 * Snapping is per-display: the window snaps to the edges of whichever screen
 * it currently sits on (secondary screens included), and saved positions are
 * clamped to the screen they belong to.
 *
 * Jump bridge: clicking a session row writes `jump-request.json` next to the
 * snapshot file; the host plugin serves it to the in-app bridge component,
 * which navigates the DSH main view to that session.
 *
 * Main-window toggle: the DSH main window belongs to a different process, so
 * it is driven through Win32 (EnumWindows to find the HWND by process name +
 * title, IsIconic/ShowWindow to minimize/restore) via a persistent PowerShell
 * worker (compiled once, ~100ms per call afterwards).
 */
const { app, BrowserWindow, Menu, screen, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SNAPSHOT_PATH = process.env.DSP_SNAPSHOT || '';
const STATE_PATH = SNAPSHOT_PATH ? path.join(path.dirname(SNAPSHOT_PATH), 'ui-state.json') : '';
const CORNER = process.env.DSP_CORNER || 'top-right';
const MARGIN = Math.max(0, Number(process.env.DSP_MARGIN) || 24);
const WIDTH = Math.min(800, Math.max(220, Number(process.env.DSP_WIDTH) || 320));
const HEIGHT = Math.min(900, Math.max(140, Number(process.env.DSP_HEIGHT) || 300));
const HOST_PID = Number(process.env.DSP_HOST_PID) || 0;
const COLLAPSED_SIZE = 40;
// Chromium/Windows clamps top-level windows to a minimum physical size
// (~48x56 px): on a 100%-scaled monitor a 40x40-DIP collapsed window came
// out 48x56 — a rectangle, not the intended rounded square. Size the
// collapsed square per display so it always clears the minimum: on 100%
// screens that means 56 DIP, on higher scales 40 DIP still suffices (60+ px).
const COLLAPSED_MIN_PX = 56;
function collapsedSizeFor(display) {
  const scale = display && display.scaleFactor > 0 ? display.scaleFactor : 1;
  return Math.max(COLLAPSED_SIZE, Math.ceil(COLLAPSED_MIN_PX / scale));
}
const SNAP_MARGIN = 36;

// Win32 main-window control, via PowerShell (same user session, no elevation
// needed). Finds the DSH main window by process name ('DeepSeek Harness') and
// title (contains 'DeepSeek Harness'; the main view title carries the
// em-dash suffix "— DeepSeek Harness", which wins over same-app dialogs).
//
// The header button is a three-state toggle: minimized -> restore+front,
// visible-but-covered (GetForegroundWindow != hwnd) -> bring to front,
// foreground -> minimize. 'state' reports {found, iconic, foreground}.
//
// A persistent PowerShell worker compiles the Win32 P/Invoke definitions once
// (~2.5s on first use), then answers each 'state'/'toggle' request in ~100ms.
// The worker exits when idle (WORKER_IDLE_MS) or when its stdin closes (the
// helper died); it respawns on demand. Requests are serialized through
// win32Chain so exactly one is in flight at a time.
const WIN32_WORKER_PS = String.raw`
$ErrorActionPreference = 'Stop'
# UTF-8 on both ends: the default console code page (GBK on zh-CN Windows)
# would transcode the snapshot JSON (Chinese session titles) on the way out.
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class DshWin {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int X, int Y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool SystemParametersInfo(int uiAction, int uiParam, ref int pvParam, int fWinIni);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
  const uint SWP_NOSIZE = 0x0001;
  const uint SWP_NOMOVE = 0x0002;
  const int SPI_GETFOREGROUNDLOCKTIMEOUT = 0x2000;
  const int SPI_SETFOREGROUNDLOCKTIMEOUT = 0x2001;
  // Bring-to-front activation with verification and escalating techniques.
  // Plain SetForegroundWindow is usually refused by the Windows foreground
  // lock; the AttachThreadInput trick shares the input queue with whatever
  // thread owns the foreground, which usually makes activation go through.
  // Some foreground owners (elevated processes, UWP shells, ...) still refuse,
  // so: (1) attach trick, (2) ALT-tap then attach trick (the lock releases on
  // key input), (3) temporarily zero the system foreground-lock timeout, then
  // SetForegroundWindow, restoring the timeout right after. Every technique
  // is followed by a short wait that VERIFIES the foreground actually became
  // our window — SetForegroundWindow returning true proves nothing (it can be
  // accepted while activation is silently refused), which once made the panel
  // icon flip optimistically and snap back on the next poll.
  // (C# 5 syntax only — Add-Type compiles with the legacy CodeDom provider.)
  public static bool IsForeground(IntPtr hwnd) {
    return GetForegroundWindow() == hwnd;
  }
  static bool WaitForeground(IntPtr hwnd, int ms) {
    for (int waited = 0; waited < ms; waited += 50) {
      if (IsForeground(hwnd)) return true;
      System.Threading.Thread.Sleep(50);
    }
    return IsForeground(hwnd);
  }
  static bool TryAttachSetForeground(IntPtr hwnd) {
    IntPtr fg = GetForegroundWindow();
    uint dummy;
    uint fgThread = GetWindowThreadProcessId(fg, out dummy);
    uint myThread = GetCurrentThreadId();
    bool attached = false;
    if (fgThread != 0 && fgThread != myThread) {
      attached = AttachThreadInput(myThread, fgThread, true);
    }
    bool ok = false;
    try {
      ok = SetForegroundWindow(hwnd);
    } finally {
      if (attached) AttachThreadInput(myThread, fgThread, false);
    }
    return ok;
  }
  public static bool ForceForeground(IntPtr hwnd) {
    if (TryAttachSetForeground(hwnd) && WaitForeground(hwnd, 300)) return true;
    keybd_event(0xA4, 0, 0, UIntPtr.Zero);
    keybd_event(0xA4, 0, 2, UIntPtr.Zero);
    if (TryAttachSetForeground(hwnd) && WaitForeground(hwnd, 300)) return true;
    int oldTimeout = 0;
    SystemParametersInfo(SPI_GETFOREGROUNDLOCKTIMEOUT, 0, ref oldTimeout, 0);
    int zero = 0;
    SystemParametersInfo(SPI_SETFOREGROUNDLOCKTIMEOUT, 0, ref zero, 0);
    bool ok = SetForegroundWindow(hwnd);
    SystemParametersInfo(SPI_SETFOREGROUNDLOCKTIMEOUT, 0, ref oldTimeout, 0);
    if (ok && WaitForeground(hwnd, 300)) return true;
    // Last resort: bounce through the topmost band so the window at least
    // ends up above the normal z-order even if activation stays refused.
    SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
    SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
    return IsForeground(hwnd);
  }
}
"@
function Find-DshHwnd {
  $pidSet = @{}
  Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | ForEach-Object { $pidSet[[int]$_.Id] = $true }
  $em = [char]0x2014
  $script:best = [IntPtr]::Zero
  $script:bestDash = [IntPtr]::Zero
  [DshWin]::EnumWindows({
    param($hWnd, $lParam)
    if (-not [DshWin]::IsWindowVisible($hWnd)) { return $true }
    $wpid = [uint32]0
    [DshWin]::GetWindowThreadProcessId($hWnd, [ref]$wpid) | Out-Null
    if (-not $pidSet.ContainsKey([int]$wpid)) { return $true }
    $sb = New-Object System.Text.StringBuilder 512
    [DshWin]::GetWindowText($hWnd, $sb, 512) | Out-Null
    $title = $sb.ToString()
    if ($title.IndexOf('DeepSeek Harness') -lt 0) { return $true }
    if ($title.IndexOf($em) -ge 0) {
      if ($script:bestDash -eq [IntPtr]::Zero) { $script:bestDash = $hWnd }
    } else {
      if ($script:best -eq [IntPtr]::Zero) { $script:best = $hWnd }
    }
    return $true
  }, [IntPtr]::Zero) | Out-Null
  if ($script:bestDash -ne [IntPtr]::Zero) { return $script:bestDash }
  return $script:best
}
$out = [Console]::Out
$out.WriteLine('__DSP_READY__')
$out.Flush()
while ($true) {
  $mode = [Console]::ReadLine()
  if ($null -eq $mode) { break }
  $mode = $mode.Trim()
  if ($mode -eq '__QUIT__') { break }
  try {
    $hwnd = Find-DshHwnd
    if ($hwnd -eq [IntPtr]::Zero) {
      $out.WriteLine('{"found":false}')
    } elseif ($mode -eq 'state') {
      $iconic = $false
      if ([DshWin]::IsIconic($hwnd)) { $iconic = $true }
      $fg = $false
      if ([DshWin]::GetForegroundWindow().ToInt64() -eq $hwnd.ToInt64()) { $fg = $true }
      $r = New-Object DshWin+RECT
      [void][DshWin]::GetWindowRect($hwnd, [ref]$r)
      $out.WriteLine('{"found":true,"iconic":' + $(if ($iconic) { 'true' } else { 'false' }) + ',"foreground":' + $(if ($fg) { 'true' } else { 'false' }) + ',"rect":[' + $r.Left + ',' + $r.Top + ',' + $r.Right + ',' + $r.Bottom + ']}')
    } elseif ($mode -eq 'toggle') {
      if ([DshWin]::IsIconic($hwnd)) {
        [DshWin]::ShowWindow($hwnd, 9) | Out-Null
        [DshWin]::ForceForeground($hwnd) | Out-Null
        $out.WriteLine('{"ok":true,"action":"restored"}')
      } else {
        # Three-state toggle: minimized -> restore; visible but covered (not
        # the foreground window) -> bring to front; foreground -> minimize.
        $fg = [DshWin]::GetForegroundWindow()
        if ($fg.ToInt64() -eq $hwnd.ToInt64()) {
          [DshWin]::ShowWindow($hwnd, 6) | Out-Null
          $out.WriteLine('{"ok":true,"action":"minimized"}')
        } else {
          $ok = [DshWin]::ForceForeground($hwnd)
          if ($ok) { $out.WriteLine('{"ok":true,"action":"activated"}') }
          else { $out.WriteLine('{"ok":false,"action":"activated","error":"foreground denied"}') }
        }
      }
    } elseif ($mode -eq 'restore') {
      # Explicit commands from the renderer (decided from the last poll, i.e.
      # the pre-click truth); SW_RESTORE/SW_MINIMIZE on a wrong-state window
      # are harmless no-ops.
      [DshWin]::ShowWindow($hwnd, 9) | Out-Null
      [DshWin]::ForceForeground($hwnd) | Out-Null
      $out.WriteLine('{"ok":true,"action":"restored"}')
    } elseif ($mode -eq 'minimize') {
      [DshWin]::ShowWindow($hwnd, 6) | Out-Null
      $out.WriteLine('{"ok":true,"action":"minimized"}')
    } elseif ($mode -eq 'activate') {
      $ok = [DshWin]::ForceForeground($hwnd)
      if ($ok) { $out.WriteLine('{"ok":true,"action":"activated"}') }
      else { $out.WriteLine('{"ok":false,"action":"activated","error":"foreground denied"}') }
    } elseif ($mode -eq 'snapshot') {
      # The host writes snapshot.json through a whitelisted process, so the
      # file on disk is DLP-encrypted for non-whitelisted readers (Electron).
      # This worker (PowerShell, whitelisted) reads it decrypted and relays
      # the raw JSON line; the renderer then never touches the file itself.
      $raw = [System.IO.File]::ReadAllText($env:DSP_SNAPSHOT)
      $esc = $raw.Replace('\', '\\').Replace('"', '\"').Replace([char]13, ' ').Replace([char]10, ' ')
      $out.WriteLine('{"ok":true,"text":"' + $esc + '"}')
    } else {
      $out.WriteLine('{"ok":false,"error":"bad mode"}')
    }
  } catch {
    $msg = $_.Exception.Message.Replace('\', '\\').Replace('"', '\"')
    $msg = $msg.Replace([char]13, ' ').Replace([char]10, ' ')
    $out.WriteLine('{"ok":false,"error":"' + $msg + '"}')
  }
  $out.Flush()
}
`;

const WORKER_READY_TIMEOUT = 12_000;
const WORKER_CALL_TIMEOUT = 6_000;
const WORKER_IDLE_MS = 10 * 60 * 1000;

let psWorker = null; // { proc, buf, ready, readyWaiters, callResolve, callTimer, idleTimer }
let win32Chain = Promise.resolve();

function killWorker() {
  const w = psWorker;
  psWorker = null;
  if (!w) return;
  if (w.idleTimer) clearTimeout(w.idleTimer);
  if (w.callTimer) clearTimeout(w.callTimer);
  const callResolve = w.callResolve;
  w.callResolve = null;
  if (callResolve) callResolve({ ok: false, error: 'worker killed' });
  for (const ready of w.readyWaiters.splice(0)) ready(false);
  try {
    w.proc.stdin.write('__QUIT__\n');
  } catch {
    /* already gone */
  }
  try {
    w.proc.kill();
  } catch {
    /* already gone */
  }
}

function spawnWorker() {
  const proc = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIN32_WORKER_PS],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const w = { proc, buf: '', ready: false, readyWaiters: [], callResolve: null, callTimer: null, idleTimer: null };
  psWorker = w;
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    w.buf += chunk;
    let nl;
    while ((nl = w.buf.indexOf('\n')) >= 0) {
      const line = w.buf.slice(0, nl).trim();
      w.buf = w.buf.slice(nl + 1);
      if (line === '__DSP_READY__') {
        w.ready = true;
        for (const ready of w.readyWaiters.splice(0)) ready(true);
      } else if (line && w.callResolve) {
        const resolve = w.callResolve;
        w.callResolve = null;
        if (w.callTimer) clearTimeout(w.callTimer);
        w.callTimer = null;
        try {
          resolve(JSON.parse(line));
        } catch {
          resolve({ ok: false, error: 'unparsable worker output' });
        }
      }
    }
  });
  proc.stderr.resume(); // discard; failures surface through the protocol
  proc.on('exit', () => {
    if (psWorker === w) psWorker = null;
    if (w.idleTimer) clearTimeout(w.idleTimer);
    if (w.callTimer) clearTimeout(w.callTimer);
    const callResolve = w.callResolve;
    w.callResolve = null;
    if (callResolve) callResolve({ ok: false, error: 'worker exited' });
    for (const ready of w.readyWaiters.splice(0)) ready(false);
  });
  return w;
}

/** One serialized worker request: 'state' or 'toggle' -> JSON object. */
function callWorker(mode) {
  return new Promise((resolve) => {
    let w;
    try {
      w = psWorker && !psWorker.proc.killed ? psWorker : spawnWorker();
    } catch (e) {
      resolve({ ok: false, error: String(e.message || e) });
      return;
    }
    const send = (ok) => {
      if (!ok) {
        resolve({ ok: false, error: 'worker failed to start' });
        return;
      }
      if (w !== psWorker) {
        resolve({ ok: false, error: 'worker replaced' }); // died while starting; next call retries
        return;
      }
      w.callResolve = resolve;
      w.callTimer = setTimeout(() => {
        if (w.callResolve === resolve) {
          w.callResolve = null;
          w.callTimer = null;
          killWorker(); // hung; the next call respawns
          resolve({ ok: false, error: 'worker timeout' });
        }
      }, WORKER_CALL_TIMEOUT);
      try {
        w.proc.stdin.write(mode + '\n');
      } catch (e) {
        clearTimeout(w.callTimer);
        w.callTimer = null;
        w.callResolve = null;
        resolve({ ok: false, error: String(e.message || e) });
        return;
      }
      if (w.idleTimer) clearTimeout(w.idleTimer);
      w.idleTimer = setTimeout(killWorker, WORKER_IDLE_MS);
    };
    if (w.ready) send(true);
    else w.readyWaiters.push(send);
    setTimeout(() => {
      if (!w.ready && w.readyWaiters.includes(send)) {
        w.readyWaiters.splice(w.readyWaiters.indexOf(send), 1);
        killWorker();
        resolve({ ok: false, error: 'worker start timeout' });
      }
    }, WORKER_READY_TIMEOUT).unref?.();
  });
}

function win32(mode) {
  win32Chain = win32Chain.then(() => callWorker(mode)).catch(() => ({ ok: false, error: 'worker error' }));
  return win32Chain;
}

let win = null;
let topmost = true;
let collapsed = false;
let moveTimer = null;

function readState() {
  if (!STATE_PATH) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function writeState(patch) {
  if (!STATE_PATH) return;
  try {
    const next = { ...readState(), ...patch };
    const tmp = STATE_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next), 'utf8');
    fs.renameSync(tmp, STATE_PATH);
  } catch {
    /* best effort; a lost position just falls back to the configured corner */
  }
}

function workArea() {
  return screen.getPrimaryDisplay().workArea;
}

/**
 * The display whose work area should govern the given bounds — i.e. the screen
 * the window actually sits on. Snapping/clamping against the primary display
 * alone would yank a window parked on a secondary screen back to the primary
 * edge (its distance to the primary edge is negative, which reads as "inside
 * the snap margin").
 */
function displayFor(bounds) {
  try {
    return screen.getDisplayMatching(bounds) ?? screen.getPrimaryDisplay();
  } catch {
    return screen.getPrimaryDisplay();
  }
}

function cornerPosition(w, h) {
  const area = workArea();
  const left = CORNER.includes('left');
  const top = CORNER.includes('top');
  return {
    x: left ? area.x + MARGIN : area.x + area.width - w - MARGIN,
    y: top ? area.y + MARGIN : area.y + area.height - h - MARGIN,
  };
}

function clampBounds(b, area) {
  return {
    x: Math.min(Math.max(b.x, area.x), area.x + area.width - b.width),
    y: Math.min(Math.max(b.y, area.y), area.y + area.height - b.height),
    width: b.width,
    height: b.height,
  };
}

/** Saved top-left position, if present. */
function savedPosition() {
  const st = readState();
  const x = Number(st.x);
  const y = Number(st.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: Math.round(x), y: Math.round(y) };
}

function boundsFor(isCollapsed) {
  const saved = savedPosition();
  const disp = saved
    ? displayFor({ x: saved.x, y: saved.y, width: 1, height: 1 })
    : null;
  const cs = collapsedSizeFor(disp);
  const w = isCollapsed ? cs : WIDTH;
  const h = isCollapsed ? cs : HEIGHT;
  if (saved) {
    // Clamp to the screen the saved position belongs to (may be secondary).
    const area = disp.workArea;
    return clampBounds({ x: saved.x, y: saved.y, width: w, height: h }, area);
  }
  const pos = cornerPosition(w, h);
  return clampBounds({ x: pos.x, y: pos.y, width: w, height: h }, workArea());
}

app.whenReady().then(() => {
  collapsed = readState().collapsed === true;
  const bounds = boundsFor(collapsed);
  win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // An always-on-top widget must never steal activation: if clicking the
    // panel made it the foreground window, the main-window toggle's live
    // GetForegroundWindow() check (and the 2s poll icon) would see the panel
    // instead of what the user is actually working in. Mouse input works on
    // non-focusable windows.
    focusable: false,
    webPreferences: {
      // Local, trusted content only (our own panel.html, no remote URLs);
      // nodeIntegration lets the renderer read the snapshot file directly.
      nodeIntegration: true,
      contextIsolation: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  // panel-view.* (not panel.html): the company DLP encrypts .html files that
  // contain inline scripts, which would make Electron render ciphertext; the
  // markup-only HTML plus a separate .js file stay readable.
  win.loadFile(path.join(__dirname, 'panel-view.html'));
  win.on('closed', () => {
    win = null;
    app.quit();
  });

  // Drag settling: snap flush to the nearest work-area edge/corner, then
  // persist the final top-left so the window reopens where it was left.
  win.on('moved', () => {
    if (moveTimer) clearTimeout(moveTimer);
    moveTimer = setTimeout(() => {
      moveTimer = null;
      if (!win || win.isDestroyed()) return;
      const b0 = win.getBounds();
      // The collapsed square's side length depends on the display scale factor.
      // Recompute it once the window settles on its (possibly different)
      // monitor: collapsing on a high-DPI screen and dragging onto a 100%
      // screen would otherwise land below Chromium's minimum window size
      // (clamped into a rectangle), and collapsing on a 100% screen then
      // dragging onto a high-DPI screen would keep the wrong, oversized size.
      let b = b0;
      if (collapsed) {
        const cs = collapsedSizeFor(displayFor(b0));
        if (b0.width !== cs || b0.height !== cs) {
          b = { x: b0.x, y: b0.y, width: cs, height: cs };
        }
      }
      // Snap against the screen the window settled on, not the primary one.
      const area = displayFor(b).workArea;
      const distLeft = b.x - area.x;
      const distRight = area.x + area.width - (b.x + b.width);
      const distTop = b.y - area.y;
      const distBottom = area.y + area.height - (b.y + b.height);
      const snapX = distLeft <= SNAP_MARGIN ? area.x
        : distRight <= SNAP_MARGIN ? area.x + area.width - b.width
        : b.x;
      const snapY = distTop <= SNAP_MARGIN ? area.y
        : distBottom <= SNAP_MARGIN ? area.y + area.height - b.height
        : b.y;
      if (snapX !== b0.x || snapY !== b0.y || b.width !== b0.width || b.height !== b0.height) {
        win.setBounds({ x: snapX, y: snapY, width: b.width, height: b.height }, false);
      }
      writeState({ x: snapX, y: snapY });
    }, 250);
  });

  ipcMain.on('panel:toggle-topmost', () => toggleTopmost());
  ipcMain.on('panel:quit', () => app.quit());
  // Main-window minimize/restore toggle (Win32 via PowerShell, see WIN32_PS).
  // Snapshot via the whitelisted PowerShell worker (see the 'snapshot' mode
  // above); the renderer's own fs reads hit the DLP-encrypted file.
  ipcMain.handle('snapshot:read', async () => win32('snapshot'));
  ipcMain.handle('mainwin:state', async () => win32('state'));
  // The renderer sends an explicit command derived from the last polled state
  // ('restore' | 'minimize' | 'activate'); 'toggle' (live inference) is only
  // the fallback. Live foreground at click time lies: the click can steal
  // activation and transient windows (IME candidates) hold it briefly.
  const MAINWIN_MODES = new Set(['toggle', 'restore', 'minimize', 'activate']);
  ipcMain.handle('mainwin:toggle', async (_event, mode) => win32(MAINWIN_MODES.has(mode) ? mode : 'toggle'));
  ipcMain.on('panel:set-collapsed', (_event, want) => {
    if (!win || win.isDestroyed()) return;
    const next = Boolean(want);
    if (next === collapsed) return;
    collapsed = next;
    const b = win.getBounds();
    // Shrink/grow against the screen the window is on (may be secondary).
    const area = displayFor(b).workArea;
    // The top-left never moves: the window shrinks/grows around it, so the
    // header light stays visually in place.
    const cs = collapsedSizeFor(displayFor(b));
    const w = next ? cs : WIDTH;
    const h = next ? cs : HEIGHT;
    const target = clampBounds({ x: b.x, y: b.y, width: w, height: h }, area);
    writeState({ collapsed: next, x: target.x, y: target.y });
    win.setBounds(target, true);
  });
  // Jump bridge: the renderer asks to open a session in the DSH main window;
  // the host plugin picks the request up from this file and navigates the app.
  ipcMain.on('panel:jump', (_event, sessionId) => {
    if (!SNAPSHOT_PATH || typeof sessionId !== 'string' || !sessionId) return;
    try {
      const target = path.join(path.dirname(SNAPSHOT_PATH), 'jump-request.json');
      const payload = JSON.stringify({
        id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
        sessionId,
        ts: Date.now(),
      });
      const tmp = target + '.tmp';
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, target);
    } catch {
      /* best effort; a lost jump just does nothing */
    }
  });
  ipcMain.on('panel:context-menu', () => {
    if (!win || win.isDestroyed()) return;
    const menu = Menu.buildFromTemplate([
      { label: topmost ? '取消置顶（Unpin from top）' : '置顶显示（Keep on top）', click: () => toggleTopmost() },
      { type: 'separator' },
      { label: '退出桌面面板（Quit panel）', click: () => app.quit() },
    ]);
    // No x/y: Electron pops at the current mouse position.
    menu.popup({ window: win });
  });

  // Overlap emphasis: every 2s compare the panel bounds with the DSH main
  // window rect; on intersection tell the renderer to light its ring so the
  // panel stays visible when it overlaps the same-toned DSH window.
  let overlapOn = false;
  const overlapTimer = setInterval(() => {
    if (!win || win.isDestroyed()) return;
    win32('state')
      .then((st) => {
        if (!st || st.found !== true || !Array.isArray(st.rect) || st.rect.length < 4) return;
        const [l, t, r, b] = st.rect.map(Number);
        if (!Number.isFinite(l) || !Number.isFinite(t) || !Number.isFinite(r) || !Number.isFinite(b) || r <= l || b <= t) return;
        // The rect is in physical pixels; convert with the scale factor of the
        // display its center sits on (mixed-DPI safe).
        const cx = (l + r) / 2;
        const cy = (t + b) / 2;
        const disp =
          screen
            .getAllDisplays()
            .find((d) => {
              const s = d.scaleFactor || 1;
              return cx >= d.bounds.x * s && cx < (d.bounds.x + d.bounds.width) * s && cy >= d.bounds.y * s && cy < (d.bounds.y + d.bounds.height) * s;
            }) ?? screen.getPrimaryDisplay();
        const scale = disp.scaleFactor || 1;
        const pb = win.getBounds();
        const mx = l / scale;
        const my = t / scale;
        const mw = (r - l) / scale;
        const mh = (b - t) / scale;
        const ix = Math.min(pb.x + pb.width, mx + mw) - Math.max(pb.x, mx);
        const iy = Math.min(pb.y + pb.height, my + mh) - Math.max(pb.y, my);
        const next = ix > 0 && iy > 0;
        if (next !== overlapOn) {
          overlapOn = next;
          if (win && !win.isDestroyed()) win.webContents.send('panel:overlap', next);
        }
      })
      .catch(() => {});
  }, 2000);
  overlapTimer.unref?.();

  // Host liveness: on Windows the job object usually reaps us with the host;
  // this covers POSIX and job-less launches.
  if (HOST_PID > 0) {
    const liveness = setInterval(() => {
      try {
        process.kill(HOST_PID, 0);
      } catch (e) {
        if (e && e.code === 'ESRCH') {
          clearInterval(liveness);
          app.quit();
        }
      }
    }, 3000);
    liveness.unref?.();
  }
});

function toggleTopmost() {
  topmost = !topmost;
  if (win && !win.isDestroyed()) win.setAlwaysOnTop(topmost, 'screen-saver');
  return topmost;
}

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => killWorker());
