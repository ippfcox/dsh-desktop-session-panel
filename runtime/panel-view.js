'use strict';
const fs = require('node:fs');
const nodePath = require('node:path');
const { ipcRenderer } = require('electron');

const SNAPSHOT_PATH = process.env.DSP_SNAPSHOT || '';
const STATE_PATH = SNAPSHOT_PATH ? nodePath.join(nodePath.dirname(SNAPSHOT_PATH), 'ui-state.json') : '';

// Theme: follow the DSH UI theme reported in the snapshot; fall back to the
// system scheme when the bridge has not reported (web GUI closed, stale, etc.).
let snapshotTheme = null;
const applyTheme = () => {
  const t =
    snapshotTheme === 'light' || snapshotTheme === 'dark'
      ? snapshotTheme
      : window.matchMedia('(prefers-color-scheme: light)').matches
        ? 'light'
        : 'dark';
  document.documentElement.classList.toggle('light', t === 'light');
};
window.matchMedia('(prefers-color-scheme: light)').addEventListener?.('change', applyTheme);
const listEl = document.getElementById('list');
const countEl = document.getElementById('count');
const balancesEl = document.getElementById('balances');
const lightEl = document.getElementById('light');
const staleHintEl = document.getElementById('stale-hint');

document.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  ipcRenderer.send('panel:context-menu');
});

function readUiState() {
  if (!STATE_PATH) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

/* --- collapse toggle ---------------------------------------------------- */

let isCollapsed = readUiState().collapsed === true;
function applyCollapsed(value, notifyMain) {
  isCollapsed = value;
  document.body.classList.toggle('collapsed', value);
  if (notifyMain) ipcRenderer.send('panel:set-collapsed', value);
  updateLight();
  if (!value) startMainwinPoll(); // keep the icon honest while expanded
  else stopMainwinPoll();
}
lightEl.addEventListener('click', () => applyCollapsed(!isCollapsed, true));

/* --- main-window minimize/restore toggle --------------------------------- */

const mainwinBtn = document.getElementById('mainwin');

// Three-state icon/tooltip: minimized (restore), visible-but-covered (bring
// to front), foreground (minimize). The 2s poll below keeps this in sync with
// whatever the window manager actually did.
function applyMainwinState(iconic, foreground) {
  const minimized = iconic === true;
  const covered = !minimized && foreground === false;
  mainwinBtn.classList.toggle('minimized', minimized);
  mainwinBtn.classList.toggle('covered', covered);
  mainwinBtn.title = minimized ? '显示主窗口' : (covered ? '将主窗口置前' : '最小化主窗口');
}

async function refreshMainwinState() {
  try {
    const st = await ipcRenderer.invoke('mainwin:state');
    if (st && st.found === true) {
      mainwinBtn.style.display = '';
      mainwinKnown = { iconic: st.iconic === true, foreground: st.foreground === true };
      applyMainwinState(mainwinKnown.iconic, mainwinKnown.foreground);
    } else {
      mainwinBtn.style.display = 'none';
    }
  } catch {
    mainwinBtn.style.display = 'none';
  }
}
// Last polled state, used to decide the click command (see below).
let mainwinKnown = null;
mainwinBtn.addEventListener('click', async () => {
  // Decide from the last poll (the pre-click truth), NOT from live foreground:
  // the click itself can steal activation, and transient windows (IME
  // candidates) hold the foreground briefly — either makes a live check lie
  // and would send the wrong command (e.g. "bring to front" instead of
  // "minimize" while the user is typing in the main window).
  let cmd = 'toggle'; // no poll data yet: let the worker infer
  if (mainwinKnown) {
    if (mainwinKnown.iconic) cmd = 'restore';
    else if (mainwinKnown.foreground) cmd = 'minimize';
    else cmd = 'activate';
  }
  try {
    const r = await ipcRenderer.invoke('mainwin:toggle', cmd);
    if (r && r.ok) {
      const minimized = r.action === 'minimized';
      applyMainwinState(minimized, !minimized);
      mainwinKnown = { iconic: minimized, foreground: !minimized };
    } else if (r && r.action === 'activated') {
      // Activation was refused by the foreground lock: keep the icon
      // truthful and re-poll immediately instead of flipping optimistically
      // and snapping back on the next poll.
      refreshMainwinState();
    }
  } catch {
    /* helper busy; the next click retries */
  }
});

// Poll the live main-window state while expanded: the window can be
// minimized/restored by other means (taskbar, Win+D, …) and the icon must
// not lie. A poll is a ~30ms worker round-trip; it stops while collapsed.
const MAINWIN_POLL_MS = 2000;
let mainwinPollTimer = null;
function startMainwinPoll() {
  if (mainwinPollTimer) return;
  refreshMainwinState();
  mainwinPollTimer = setInterval(refreshMainwinState, MAINWIN_POLL_MS);
}
function stopMainwinPoll() {
  if (mainwinPollTimer) {
    clearInterval(mainwinPollTimer);
    mainwinPollTimer = null;
  }
}
if (!isCollapsed) startMainwinPoll();

// The main process already sized the window from ui-state.json at startup;
// just mirror the class here.
document.body.classList.toggle('collapsed', isCollapsed);

/* --- rendering ----------------------------------------------------------- */

function relativeTime(ts) {
  if (!ts) return '';
  const diff = Math.max(0, Date.now() - ts);
  const s = Math.floor(diff / 1000);
  if (s < 10) return '刚刚';
  if (s < 60) return s + ' 秒前';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' 分钟前';
  const h = Math.floor(m / 60);
  if (h < 24) return h + ' 小时前';
  return Math.floor(h / 24) + ' 天前';
}

function durationText(start, end) {
  if (!start) return '';
  const secs = Math.max(0, Math.floor(((end || Date.now()) - start) / 1000));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
}

const STATUS_TEXT = {
  blocked: '等待中',
  running: '运行中',
  failed: '失败',
  working: '后台',
};

let lastCounts = { blocked: 0, running: 0, failed: 0, working: 0 };

/** Urgency order: stale host > failed > blocked > running > working > idle. */
function overallState(sessions, stale) {
  if (stale) return 'stale';
  const counts = { blocked: 0, running: 0, failed: 0, working: 0 };
  for (const s of sessions) {
    if (counts[s.status] !== undefined) counts[s.status]++;
  }
  lastCounts = counts;
  if (counts.failed) return 'failed';
  if (counts.blocked) return 'asking';
  if (counts.running) return 'running';
  if (counts.working) return 'working';
  return 'idle';
}

function updateLight() {
  const state = lastOverall || 'idle';
  lightEl.className = state;
  const action = isCollapsed ? '展开' : '收起';
  let text;
  if (state === 'stale') text = '宿主未响应 · 点击' + action;
  else if (state === 'failed') text = lastCounts.failed + ' 个会话失败 · 点击' + action;
  else if (state === 'asking') text = lastCounts.blocked + ' 个会话等待回答/审批 · 点击' + action;
  else if (state === 'running') text = lastCounts.running + ' 个会话运行中 · 点击' + action;
  else if (state === 'working') text = lastCounts.working + ' 个会话有后台任务 · 点击' + action;
  else text = '全部空闲 · 点击' + action;
  lightEl.title = text;
}

function ctxBar(percent) {
  const pct = Math.max(0, Math.min(100, Number(percent) || 0));
  return { pct, warn: pct >= 80 };
}

let lastOverall = null;

function renderBalances(snapshot) {
  const list = snapshot && Array.isArray(snapshot.balances) ? snapshot.balances : [];
  balancesEl.textContent = '';
  for (const b of list) {
    const row = document.createElement('div');
    const top = document.createElement('div');
    top.className = 'bal-top';
    const label = document.createElement('span');
    label.className = 'bal-label';
    label.textContent = b.label;
    const amount = document.createElement('span');
    amount.className = 'bal-amount';
    top.appendChild(label);
    top.appendChild(amount);
    const sub = document.createElement('div');
    sub.className = 'bal-sub';
    if (b.ok && typeof b.remainingUsd === 'number') {
      row.className = 'bal-row' + (b.remainingUsd < 1 ? ' crit' : b.remainingUsd < 5 ? ' low' : '');
      amount.textContent = '$' + b.remainingUsd.toFixed(2);
      const usedText = document.createElement('span');
      usedText.textContent = typeof b.usedUsd === 'number' ? '已用 $' + b.usedUsd.toFixed(2) : '';
      sub.appendChild(usedText);
      if (typeof b.usedUsd === 'number' && b.remainingUsd + b.usedUsd > 0) {
        const bar = document.createElement('div');
        bar.className = 'bal-bar';
        const fill = document.createElement('i');
        fill.style.width = Math.min(100, (b.usedUsd / (b.remainingUsd + b.usedUsd)) * 100).toFixed(1) + '%';
        bar.appendChild(fill);
        row.appendChild(top);
        row.appendChild(sub);
        row.appendChild(bar);
      } else {
        row.appendChild(top);
        row.appendChild(sub);
      }
    } else {
      row.className = 'bal-row err';
      amount.textContent = '查询失败';
      const errText = document.createElement('span');
      errText.textContent = b.error ? String(b.error).slice(0, 24) : '';
      sub.appendChild(errText);
      row.appendChild(top);
      row.appendChild(sub);
    }
    balancesEl.appendChild(row);
  }
}

function render(snapshot) {
  const sessions = (snapshot && Array.isArray(snapshot.sessions)) ? snapshot.sessions : [];
  renderBalances(snapshot);
  const active = sessions.filter((s) => (STATUS_TEXT[s.status] ? s.status : 'idle') !== 'idle').length;
  countEl.textContent = sessions.length ? active + ' 活跃 / ' + sessions.length : '';
  const currentId = (snapshot && typeof snapshot.currentSessionId === 'string') ? snapshot.currentSessionId : '';

  const staleAfter = snapshot && typeof snapshot.staleAfterMs === 'number' ? snapshot.staleAfterMs : 15000;
  const age = snapshot && snapshot.updatedAt ? Date.now() - snapshot.updatedAt : Infinity;
  const stale = age > staleAfter;
  staleHintEl.style.display = stale ? 'block' : 'none';
  lastOverall = overallState(sessions, stale);
  updateLight();

  listEl.textContent = '';
  if (!sessions.length) {
    const empty = document.createElement('div');
    empty.id = 'empty';
    const title = document.createElement('div');
    title.className = 'empty-title';
    title.textContent = snapshot ? '暂无会话' : '无法连接宿主';
    const sub = document.createElement('div');
    sub.className = 'empty-sub';
    sub.textContent = snapshot ? '新会话出现时会自动显示' : '请确认 DSH 正在运行';
    empty.appendChild(title);
    empty.appendChild(sub);
    listEl.appendChild(empty);
    return;
  }
  for (const s of sessions) {
    const status = STATUS_TEXT[s.status] ? s.status : 'idle';
    const row = document.createElement('div');
    row.className = 'row ' + status;
    if (currentId && s.id === currentId) row.classList.add('current');
    row.addEventListener('click', () => {
      if (s.id) ipcRenderer.send('panel:jump', s.id);
    });

    // Rich tooltip: everything about this session in one hover.
    const tip = [s.title + (s.kind === 'sub' ? '（子代理）' : '')];
    if (s.cwd) tip.push('目录: ' + s.cwd);
    if (s.permissions) tip.push('权限: ' + s.permissions);
    if (s.model) tip.push('模型: ' + s.model);
    if (typeof s.contextPercent === 'number') tip.push('上下文: ' + s.contextPercent + '%');
    if (typeof s.turns === 'number') tip.push('回合: ' + s.turns);
    if (s.tokenUsage) {
      tip.push('Tokens 入/出/缓存读: ' + s.tokenUsage.input + ' / ' + s.tokenUsage.output + ' / ' + s.tokenUsage.cacheRead);
    }
    if (s.lastPromptAt) tip.push('上次提问: ' + relativeTime(s.lastPromptAt));
    const dur = durationText(s.taskStartedAt, s.taskEndedAt);
    if (dur) tip.push('最近任务耗时: ' + dur);
    if (s.goal) tip.push('目标: ' + s.goal);
    if (s.planActive) tip.push('计划执行中');
    if (s.todos) tip.push('待办: ' + s.todos.done + '/' + s.todos.total);
    if (s.detail) tip.push(s.detail);
    if (s.preview) tip.push('进展:\n' + s.preview);
    tip.push('点击跳转到该会话');
    row.title = tip.join('\n');

    const line1 = document.createElement('div');
    line1.className = 'line1';
    const dot = document.createElement('span');
    dot.className = 'dot';
    const main = document.createElement('div');
    main.className = 'main';
    const name = document.createElement('div');
    name.className = 'name';
    const nameText = document.createElement('span');
    nameText.className = 'text';
    nameText.textContent = s.title || s.id;
    name.appendChild(nameText);
    if (s.kind === 'sub') {
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = '子';
      name.appendChild(tag);
    }
    main.appendChild(name);

    // Second line: pending question / error / working directory.
    if (status === 'blocked' && s.detail) {
      const sub = document.createElement('div');
      sub.className = 'sub detail asking';
      sub.textContent = s.detail;
      main.appendChild(sub);
    } else if (status === 'failed' && s.detail) {
      const sub = document.createElement('div');
      sub.className = 'sub detail failed';
      sub.textContent = s.detail;
      main.appendChild(sub);
    } else if (s.cwd) {
      const sub = document.createElement('div');
      sub.className = 'sub';
      sub.textContent = s.cwd;
      main.appendChild(sub);
    }

    // Meta line: model · context ring% · turns · duration · todos.
    const metaParts = [];
    if (s.model) metaParts.push({ text: s.model });
    if (typeof s.contextPercent === 'number') {
      metaParts.push({ ctx: ctxBar(s.contextPercent), text: '上下文 ' + s.contextPercent + '%' });
    }
    if (typeof s.turns === 'number') metaParts.push({ text: s.turns + ' 回合', lowPri: true });
    if (dur) metaParts.push({ text: '⏱️ ' + dur });
    if (s.todos) metaParts.push({ text: '待办 ' + s.todos.done + '/' + s.todos.total, lowPri: true });
    if (metaParts.length) {
      const meta = document.createElement('div');
      meta.className = 'meta';
      metaParts.forEach((part, index) => {
        if (index > 0) meta.appendChild(document.createTextNode('·'));
        if (part.ctx !== undefined) {
          const holder = document.createElement('span');
          holder.className = 'ctx' + (part.ctx.warn ? ' warn' : '');
          const bar = document.createElement('span');
          bar.className = 'ctx-bar';
          const fill = document.createElement('i');
          fill.style.width = part.ctx.pct + '%';
          bar.appendChild(fill);
          const label = document.createElement('span');
          label.textContent = part.text;
          holder.appendChild(bar);
          holder.appendChild(label);
          meta.appendChild(holder);
        } else {
          const span = document.createElement('span');
          span.textContent = part.text;
          if (part.warn) span.className = 'warn';
          meta.appendChild(span);
        }
      });
      main.appendChild(meta);
    }

    line1.appendChild(dot);
    line1.appendChild(main);
    const time = document.createElement('span');
    time.className = 'time' + (status === 'blocked' || status === 'failed' ? ' ' + status : '');
    if (status === 'blocked') {
      const qs = Array.isArray(s.pendingQuestions) ? s.pendingQuestions : [];
      time.textContent = qs.length > 1 ? '等待回答 ×' + qs.length : (s.detail.startsWith('审批') ? '待审批' : '等待回答');
    } else {
      time.textContent = STATUS_TEXT[status] || relativeTime(s.updatedAt);
    }
    line1.appendChild(time);
    row.appendChild(line1);

    // Live preview (running / blocked / working): newest progress tail.
    if (s.preview) {
      const preview = document.createElement('div');
      preview.className = 'preview' + (status === 'running' ? ' live' : '');
      preview.textContent = s.preview;
      row.appendChild(preview);
    }
    listEl.appendChild(row);
  }
}

let lastRenderedJson = '';
async function loadSnapshot() {
  // Read through the main process -> whitelisted PowerShell worker: the host
  // writes snapshot.json encrypted for non-whitelisted readers (Electron), so
  // a direct fs read here yields ciphertext and JSON.parse throws. The fs
  // path stays only as a fallback (e.g. test snapshots written by tools).
  let text = '';
  try {
    const res = await ipcRenderer.invoke('snapshot:read');
    if (res && res.ok === true && typeof res.text === 'string') text = res.text;
  } catch {
    /* worker busy; fall through to the fs fallback */
  }
  if (!text) {
    try {
      text = fs.readFileSync(SNAPSHOT_PATH, 'utf8');
    } catch {
      lastRenderedJson = '';
      snapshotTheme = null;
      applyTheme();
      render(null);
      return;
    }
  }
  let snapshot;
  try {
    lastRenderedJson = text;
    snapshot = JSON.parse(text);
  } catch {
    lastRenderedJson = '';
    snapshotTheme = null;
    applyTheme();
    render(null);
    return;
  }
  snapshotTheme = typeof snapshot.theme === 'string' ? snapshot.theme : null;
  applyTheme();
  render(snapshot);
}

updateLight();
applyTheme();
if (!SNAPSHOT_PATH) {
  render(null);
} else {
  loadSnapshot();
  // Poll through the worker; the old fs.watchFile path cannot see through
  // the DLP-encrypted snapshot file either.
  setInterval(loadSnapshot, 1000);
}
