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
 * UI state (collapsed flag + last expanded/collapsed position) persists in
 * `ui-state.json` next to the snapshot file, so the window reopens the way
 * the user left it. Dragging the window within SNAP_MARGIN px of a work-area
 * edge snaps it flush to that edge (or corner) after the drag settles.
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
const COLLAPSED_SIZE = 36;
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

/** Where the collapsed circle sits: the screen-corner region the window lives in. */
function collapseAnchor(b, area) {
  const cx = b.x + b.width / 2;
  const cy = b.y + b.height / 2;
  return {
    x: cx >= area.x + area.width / 2
      ? area.x + area.width - COLLAPSED_SIZE - MARGIN
      : area.x + MARGIN,
    y: cy >= area.y + area.height / 2
      ? area.y + area.height - COLLAPSED_SIZE - MARGIN
      : area.y + MARGIN,
  };
}

function initialBounds() {
  const st = readState();
  const area = workArea();
  if (collapsed) {
    let pos = null;
    if (Number.isFinite(Number(st.cx)) && Number.isFinite(Number(st.cy))) {
      pos = { x: Number(st.cx), y: Number(st.cy) };
    } else {
      pos = cornerPosition(COLLAPSED_SIZE, COLLAPSED_SIZE);
    }
    return clampBounds({ ...pos, width: COLLAPSED_SIZE, height: COLLAPSED_SIZE }, area);
  }
  let pos = null;
  if (Number.isFinite(Number(st.ex)) && Number.isFinite(Number(st.ey))) {
    const candidate = { x: Number(st.ex), y: Number(st.ey), width: WIDTH, height: HEIGHT };
    // Accept the saved position only while it still fits fully on screen.
    const areaRight = area.x + area.width;
    const areaBottom = area.y + area.height;
    if (
      candidate.x >= area.x - 4 && candidate.y >= area.y - 4 &&
      candidate.x + WIDTH <= areaRight + 4 && candidate.y + HEIGHT <= areaBottom + 4
    ) {
      pos = candidate;
    }
  }
  if (!pos) pos = cornerPosition(WIDTH, HEIGHT);
  return clampBounds(pos, area);
}

app.whenReady().then(() => {
  collapsed = readState().collapsed === true;
  const bounds = initialBounds();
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
  // persist the final position so the window reopens where it was left.
  win.on('moved', () => {
    if (moveTimer) clearTimeout(moveTimer);
    moveTimer = setTimeout(() => {
      moveTimer = null;
      if (!win || win.isDestroyed()) return;
      const area = workArea();
      const b = win.getBounds();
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
      if (collapsed) writeState({ cx: snapX, cy: snapY });
      else writeState({ ex: snapX, ey: snapY });
    }, 250);
  });

  ipcMain.on('panel:toggle-topmost', () => toggleTopmost());
  ipcMain.on('panel:quit', () => app.quit());
  ipcMain.on('panel:set-collapsed', (_event, want) => {
    if (!win || win.isDestroyed()) return;
    const next = Boolean(want);
    if (next === collapsed) return;
    collapsed = next;
    const area = workArea();
    if (next) {
      const anchor = collapseAnchor(win.getBounds(), area);
      writeState({ collapsed: true, cx: anchor.x, cy: anchor.y });
      win.setBounds({ x: anchor.x, y: anchor.y, width: COLLAPSED_SIZE, height: COLLAPSED_SIZE }, true);
    } else {
      const st = readState();
      let pos = null;
      if (Number.isFinite(Number(st.ex)) && Number.isFinite(Number(st.ey))) {
        pos = clampBounds({ x: Number(st.ex), y: Number(st.ey), width: WIDTH, height: HEIGHT }, area);
      } else {
        pos = cornerPosition(WIDTH, HEIGHT);
      }
      win.setBounds({ ...pos, width: WIDTH, height: HEIGHT }, true);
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