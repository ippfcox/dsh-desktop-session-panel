'use strict';
/**
 * Electron main process of the desktop session panel helper.
 *
 * Creates one frameless, transparent, always-on-top window pinned to a screen
 * corner and loads panel.html into it. All data flows through the snapshot
 * file named by DSP_SNAPSHOT (read by the renderer itself); this process only
 * owns the window, the context menu, and host-liveness.
 *
 * Env contract (set by the host plugin in index.js):
 *   DSP_SNAPSHOT   absolute path of the snapshot JSON file
 *   DSP_CORNER     top-right | top-left | bottom-right | bottom-left
 *   DSP_MARGIN     pixels of edge margin
 *   DSP_WIDTH      window width in px
 *   DSP_HEIGHT     window height in px
 *   DSP_HOST_PID   the DSH host process id; the helper quits when it dies
 */
const { app, BrowserWindow, Menu, screen, ipcMain } = require('electron');
const path = require('node:path');

const SNAPSHOT_PATH = process.env.DSP_SNAPSHOT || '';
const CORNER = process.env.DSP_CORNER || 'top-right';
const MARGIN = Math.max(0, Number(process.env.DSP_MARGIN) || 24);
const WIDTH = Math.min(800, Math.max(220, Number(process.env.DSP_WIDTH) || 320));
const HEIGHT = Math.min(900, Math.max(140, Number(process.env.DSP_HEIGHT) || 300));
const HOST_PID = Number(process.env.DSP_HOST_PID) || 0;

let win = null;
let topmost = true;

function windowPosition() {
  const area = screen.getPrimaryDisplay().workArea;
  const left = CORNER.includes('left');
  const top = CORNER.includes('top');
  return {
    x: left ? area.x + MARGIN : area.x + area.width - WIDTH - MARGIN,
    y: top ? area.y + MARGIN : area.y + area.height - HEIGHT - MARGIN,
  };
}

function toggleTopmost() {
  topmost = !topmost;
  if (win && !win.isDestroyed()) win.setAlwaysOnTop(topmost, 'screen-saver');
  return topmost;
}

app.whenReady().then(() => {
  const { x, y } = windowPosition();
  win = new BrowserWindow({
    x,
    y,
    width: WIDTH,
    height: HEIGHT,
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

  ipcMain.on('panel:toggle-topmost', () => toggleTopmost());
  ipcMain.on('panel:quit', () => app.quit());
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

app.on('window-all-closed', () => app.quit());