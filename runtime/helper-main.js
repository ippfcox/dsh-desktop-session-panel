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
 */
const { app, BrowserWindow, Menu, screen, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const SNAPSHOT_PATH = process.env.DSP_SNAPSHOT || '';
const STATE_PATH = SNAPSHOT_PATH ? path.join(path.dirname(SNAPSHOT_PATH), 'ui-state.json') : '';
const CORNER = process.env.DSP_CORNER || 'top-right';
const MARGIN = Math.max(0, Number(process.env.DSP_MARGIN) || 24);
const WIDTH = Math.min(800, Math.max(220, Number(process.env.DSP_WIDTH) || 320));
const HEIGHT = Math.min(900, Math.max(140, Number(process.env.DSP_HEIGHT) || 300));
const HOST_PID = Number(process.env.DSP_HOST_PID) || 0;
const COLLAPSED_SIZE = 40;
const SNAP_MARGIN = 36;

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
  const w = isCollapsed ? COLLAPSED_SIZE : WIDTH;
  const h = isCollapsed ? COLLAPSED_SIZE : HEIGHT;
  const saved = savedPosition();
  if (saved) {
    // Clamp to the screen the saved position belongs to (may be secondary).
    const area = displayFor({ x: saved.x, y: saved.y, width: 1, height: 1 }).workArea;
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
    webPreferences: {
      // Local, trusted content only (our own panel.html, no remote URLs);
      // nodeIntegration lets the renderer read the snapshot file directly.
      nodeIntegration: true,
      contextIsolation: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.loadFile(path.join(__dirname, 'panel.html'));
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
      const b = win.getBounds();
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
      if (snapX !== b.x || snapY !== b.y) {
        win.setBounds({ x: snapX, y: snapY, width: b.width, height: b.height }, false);
      }
      writeState({ x: snapX, y: snapY });
    }, 250);
  });

  ipcMain.on('panel:toggle-topmost', () => toggleTopmost());
  ipcMain.on('panel:quit', () => app.quit());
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
    const w = next ? COLLAPSED_SIZE : WIDTH;
    const h = next ? COLLAPSED_SIZE : HEIGHT;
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
