/**
 * Host half of the desktop session panel bundle.
 *
 * Collects live session facts (title, working directory, running state, last
 * activity) and publishes them two ways:
 *   1. an HTTP route (`/dsh-desktop-session-panel/snapshot`) the in-app Session
 *      panel section fetches, and
 *   2. a snapshot file the desktop helper window reads.
 *
 * The desktop helper is a separate Electron process (the DSH host itself runs
 * as plain Node even inside the Desktop app, so it cannot create OS windows).
 * The helper is reused-from `~/.dsh/electron` when present (dsh-pet downloads
 * it there); otherwise this plugin degrades gracefully and keeps serving the
 * in-app section.
 *
 * Config lives in `~/.dsh/dsh-desktop-session-panel/config.json`:
 *   enabled (bool), corner ("top-right"|"top-left"|"bottom-right"|"bottom-left"),
 *   margin, width, height, refreshMs, maxSessions, electronPath.
 * Geometry changes restart the helper on the next tick; the snapshot file is
 * watched by the helper, so data updates need no restart.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = dirname(fileURLToPath(import.meta.url));
const ROUTE_SEGMENT = '/dsh-desktop-session-panel';
const HELPER_MAIN = join(PACKAGE_ROOT, 'runtime', 'helper-main.js');
const STALE_AFTER_MS = 15_000;
const MAX_RESTART_FAILURES = 8;
const STABLE_RUN_MS = 180_000;

export const inject = ['sessions', 'sessionTitle', 'workingDirectory', 'sessionProjections'];

function dshHome() {
  const home = process.env.USERPROFILE || process.env.HOME || homedir();
  return process.env.DSH_HOME || join(home, '.dsh');
}

function defaultElectronExe() {
  const dir = join(dshHome(), 'electron');
  if (process.platform === 'win32') return join(dir, 'electron.exe');
  if (process.platform === 'darwin') return join(dir, 'Electron.app', 'Contents', 'MacOS', 'Electron');
  return join(dir, 'electron');
}

const DEFAULTS = Object.freeze({
  enabled: true,
  corner: 'top-right',
  margin: 24,
  width: 320,
  height: 340,
  refreshMs: 2000,
  maxSessions: 12,
  electronPath: '',
});

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function apply(ctx) {
  const dataDir = join(dshHome(), 'dsh-desktop-session-panel');
  mkdirSync(dataDir, { recursive: true });
  const snapshotPath = join(dataDir, 'snapshot.json');
  const configPath = join(dataDir, 'config.json');

  const info = (message) => ctx.logger?.info?.(`[desktop-session-panel] ${message}`);
  const warn = (message) => ctx.logger?.warn?.(`[desktop-session-panel] ${message}`);

  const isDesktopHost = Boolean(process.versions.electron);

  const readConfig = () => {
    try {
      const raw = JSON.parse(readFileSync(configPath, 'utf8'));
      const merged = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
      return {
        enabled: merged.enabled !== false,
        corner: ['top-right', 'top-left', 'bottom-right', 'bottom-left'].includes(merged.corner)
          ? merged.corner
          : DEFAULTS.corner,
        margin: clampNumber(merged.margin, 0, 400, DEFAULTS.margin),
        width: clampNumber(merged.width, 220, 800, DEFAULTS.width),
        height: clampNumber(merged.height, 140, 900, DEFAULTS.height),
        refreshMs: clampNumber(merged.refreshMs, 1000, 60_000, DEFAULTS.refreshMs),
        maxSessions: clampNumber(merged.maxSessions, 1, 50, DEFAULTS.maxSessions),
        electronPath: typeof merged.electronPath === 'string' ? merged.electronPath : '',
      };
    } catch {
      return { ...DEFAULTS };
    }
  };

  // --- session facts -------------------------------------------------------

  /** Last committed event time per session, fed by the session/event listener. */
  const lastEventTime = new Map();
  /**
   * Turn-run state per session, driven by durable turn events: `turn/start`
   * marks running, `turn/end` clears it. Default false: a live agent existing
   * is NOT "running" (agents persist while idle), and events seen before this
   * plugin activated are missed until the session's next turn — an
   * under-report we accept instead of the old over-report.
   */
  const turnRunning = new Map();
  /**
   * Questions awaiting the user's answer per session, tracked from durable
   * tool events: an `ask_user_question` `tool/call` opens an entry, its
   * `tool/result` closes it. The `userQuestions` projection only folds timed
   * calls, so this covers the blocking legacy schema too.
   */
  const pendingQuestions = new Map();
  ctx.on('session/event', (session, event) => {
    const time = typeof event?.time === 'number' ? event.time : Date.now();
    lastEventTime.set(session.id, time);
    if (event?.type === 'turn/start') turnRunning.set(session.id, true);
    else if (event?.type === 'turn/end') turnRunning.set(session.id, false);
    else if (event?.type === 'tool/call') {
      const data = event.data;
      if (data?.name === 'ask_user_question') {
        let args = data.arguments;
        if (typeof args === 'string') {
          try {
            args = JSON.parse(args);
          } catch {
            args = null;
          }
        }
        const items = args && Array.isArray(args.questions) ? args.questions : [];
        const list = items
          .map((q) => ({
            callId: typeof data.callId === 'string' ? data.callId : '',
            header: typeof q?.header === 'string' ? q.header : '',
            question: typeof q?.question === 'string' ? q.question : '',
          }))
          .filter((q) => q.question);
        if (list.length) pendingQuestions.set(session.id, list);
      }
    } else if (event?.type === 'tool/result') {
      const callId = event.data?.message?.toolCallId;
      const list = pendingQuestions.get(session.id);
      if (list && typeof callId === 'string') {
        const next = list.filter((q) => q.callId !== callId);
        if (next.length) pendingQuestions.set(session.id, next);
        else pendingQuestions.delete(session.id);
      }
    }
  });

  const readTitle = (session) => {
    try {
      const snapshot = ctx.sessionTitle.get(session);
      if (typeof snapshot === 'string') return snapshot;
      if (snapshot && typeof snapshot === 'object') {
        for (const key of ['title', 'text', 'value']) {
          if (typeof snapshot[key] === 'string' && snapshot[key]) return snapshot[key];
        }
      }
    } catch {
      /* fall through to the fallback below */
    }
    return '';
  };

  const readCwd = (session) => {
    try {
      const cwd = ctx.workingDirectory.get(session);
      return typeof cwd === 'string' ? cwd : '';
    } catch {
      return '';
    }
  };

  const buildSnapshotJson = () => {
    const sessions = [];
    for (const session of ctx.sessions.list()) {
      const cwd = readCwd(session);
      let title = readTitle(session);
      if (!title) {
        // Fallback: last path segment of the working directory, else a short id.
        title = cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() || cwd : String(session.id).slice(0, 8);
      }
      const running = turnRunning.get(session.id) === true;
      const questions = (pendingQuestions.get(session.id) ?? []).map((q) => ({
        header: q.header,
        question: q.question.length > 160 ? q.question.slice(0, 160) + '…' : q.question,
      }));
      // Curated per-session details from the projection registry (one read per
      // session per tick; keys we render, not the whole fold).
      let pv = {};
      try {
        const read = ctx.sessionProjections.getProjections(session, [
          'modelSelection',
          'contextPressure',
          'sessionStats',
          'permissions',
          'sessionListMetadata',
          'tokenUsage',
          'todos',
          'goal',
          'plan',
        ]);
        pv = read && typeof read === 'object' && read.values ? read.values : {};
      } catch {
        /* projections unavailable: the row still renders its basics */
      }
      const pressure = pv.contextPressure;
      const contextPercent =
        pressure && Number(pressure.contextWindow) > 0
          ? Math.round((Number(pressure.pressureTokens) / Number(pressure.contextWindow)) * 100)
          : null;
      let todos = null;
      const todoItems = pv.todos && Array.isArray(pv.todos.items) ? pv.todos.items : null;
      if (todoItems && todoItems.length) {
        const done = todoItems.filter((t) => {
          const st = typeof t?.status === 'string' ? t.status.toLowerCase() : '';
          return st === 'completed' || st === 'done';
        }).length;
        todos = { done, total: todoItems.length };
      }
      let goal = null;
      if (typeof pv.goal === 'string') goal = pv.goal;
      else if (pv.goal && typeof pv.goal === 'object') {
        goal = typeof pv.goal.title === 'string' ? pv.goal.title : typeof pv.goal.text === 'string' ? pv.goal.text : null;
      }
      sessions.push({
        id: String(session.id),
        title,
        cwd,
        running,
        pendingQuestions: questions,
        updatedAt: lastEventTime.get(session.id) ?? null,
        model: pv.modelSelection?.lastUsed?.model ?? null,
        contextPercent,
        turns: typeof pv.sessionStats?.turns === 'number' ? pv.sessionStats.turns : null,
        permissions: typeof pv.permissions?.currentValue === 'string' ? pv.permissions.currentValue : null,
        lastPromptAt:
          typeof pv.sessionListMetadata?.lastPromptAt === 'number' ? pv.sessionListMetadata.lastPromptAt : null,
        tokenUsage:
          pv.tokenUsage && typeof pv.tokenUsage === 'object'
            ? {
                input: Number(pv.tokenUsage.uncachedInputTokens) || 0,
                output: Number(pv.tokenUsage.outputTokens) || 0,
                cacheRead: Number(pv.tokenUsage.cacheReadTokens) || 0,
              }
            : null,
        todos,
        goal,
        planActive: Boolean(pv.plan?.active),
      });
    }
    sessions.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    const snapshot = {
      updatedAt: Date.now(),
      staleAfterMs: STALE_AFTER_MS,
      host: { pid: process.pid, desktop: isDesktopHost },
      sessions: sessions.slice(0, readConfig().maxSessions),
    };
    return JSON.stringify(snapshot);
  };

  let lastSnapshotJson = '';
  const writeSnapshotIfChanged = () => {
    const json = buildSnapshotJson();
    if (json === lastSnapshotJson) return;
    lastSnapshotJson = json;
    const tmp = `${snapshotPath}.tmp`;
    writeFileSync(tmp, json, 'utf8');
    renameSync(tmp, snapshotPath);
  };

  // --- HTTP route for the in-app Session panel section ----------------------

  // webServer is optional: compositions without it keep the plugin active
  // (the desktop window does not need it); the route simply never registers.
  ctx.inject(['webServer'], () => {
    ctx.effect(
      () =>
        ctx.webServer.register({
          kind: 'exact',
          path: `${ROUTE_SEGMENT}/snapshot`,
          handler: (req, res) => {
            try {
              const json = buildSnapshotJson();
              res.writeHead(200, {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
              });
              res.end(json);
            } catch (e) {
              warn(`snapshot route failed: ${e instanceof Error ? e.message : String(e)}`);
              if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
              res.end('{"sessions":[]}');
            }
          },
        }),
      'desktop-session-panel: snapshot route',
    );
  });

  // --- desktop helper lifecycle --------------------------------------------

  let child;
  let generation = 0;
  let stopping = false;
  let restartTimer;
  let failures = 0;
  let lastStartAt = 0;
  let geometry = '';
  let electronWarned = false;

  const resolveElectron = () => {
    const cfg = readConfig();
    const candidates = [cfg.electronPath, process.env.DSH_DESKTOP_PANEL_ELECTRON_PATH, defaultElectronExe()];
    return candidates.find((p) => typeof p === 'string' && p.length > 0 && existsSync(p));
  };

  const currentGeometry = (cfg) =>
    `${cfg.enabled}|${cfg.corner}|${cfg.margin}|${cfg.width}|${cfg.height}`;

  const killHelper = () => {
    generation += 1;
    const dead = child;
    child = undefined;
    if (dead) {
      try {
        dead.kill();
      } catch {
        /* already gone */
      }
    }
  };

  const spawnHelper = () => {
    if (stopping || child) return;
    const cfg = readConfig();
    if (!cfg.enabled) return;
    const electron = resolveElectron();
    if (!electron) {
      if (!electronWarned) {
        electronWarned = true;
        warn(
          `Electron runtime not found (looked in config electronPath, DSH_DESKTOP_PANEL_ELECTRON_PATH, ` +
            `${defaultElectronExe()}); the desktop window stays off until one exists`,
        );
      }
      return;
    }
    electronWarned = false;
    const env = {
      ...process.env,
      DSP_SNAPSHOT: snapshotPath,
      DSP_CORNER: String(cfg.corner),
      DSP_MARGIN: String(cfg.margin),
      DSP_WIDTH: String(cfg.width),
      DSP_HEIGHT: String(cfg.height),
      DSP_HOST_PID: String(process.pid),
    };
    // The DSH Desktop host may itself run under ELECTRON_RUN_AS_NODE; passing it
    // through would start the helper as plain Node and crash it. Delete the key
    // (setting it to '' aborts Electron outright).
    delete env.ELECTRON_RUN_AS_NODE;
    const gen = generation;
    try {
      child = spawn(electron, [HELPER_MAIN], {
        cwd: dshHome(),
        windowsHide: true,
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (e) {
      warn(`helper spawn failed: ${e instanceof Error ? e.message : String(e)}`);
      child = undefined;
      return;
    }
    lastStartAt = Date.now();
    geometry = currentGeometry(cfg);
    info(`desktop helper started (pid=${child.pid ?? '?'}, electron=${electron})`);
    child.once('error', (e) => warn(`helper error: ${e instanceof Error ? e.message : String(e)}`));
    child.once('exit', (code) => {
      if (gen !== generation || stopping) return; // replaced intentionally or torn down
      child = undefined;
      if (Date.now() - lastStartAt > STABLE_RUN_MS) failures = 0;
      failures += 1;
      if (failures > MAX_RESTART_FAILURES) {
        warn(`helper crashed ${failures} consecutive times; circuit breaker tripped, no more restarts`);
        return;
      }
      const delay = Math.min(30_000, 750 * 2 ** (failures - 1));
      warn(`helper exited (code=${code}); restarting in ${delay}ms (attempt ${failures})`);
      restartTimer = setTimeout(() => {
        restartTimer = undefined;
        spawnHelper();
      }, delay);
      restartTimer.unref?.();
    });
  };

  const restartHelper = () => {
    killHelper();
    const gen = generation;
    const timer = setTimeout(() => {
      if (gen === generation && !stopping) spawnHelper();
    }, 400);
    timer.unref?.();
  };

  // --- tick loop -------------------------------------------------------------

  let tickTimer;
  const tick = () => {
    tickTimer = undefined;
    try {
      writeSnapshotIfChanged();
      if (isDesktopHost) {
        const cfg = readConfig();
        if (!cfg.enabled) {
          if (child) killHelper();
        } else if (currentGeometry(cfg) !== geometry) {
          info('config changed; restarting the desktop helper to apply geometry');
          restartHelper();
        } else if (!child && !restartTimer) {
          spawnHelper();
        }
      }
    } catch (e) {
      warn(`tick failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    tickTimer = setTimeout(tick, readConfig().refreshMs);
    tickTimer.unref?.();
  };

  ctx.effect(() => {
    tick();
    return () => {
      stopping = true;
      generation += 1;
      if (tickTimer) clearTimeout(tickTimer);
      if (restartTimer) clearTimeout(restartTimer);
      killHelper();
    };
  }, 'desktop-session-panel: lifecycle');

  if (!isDesktopHost) {
    info('not running inside the DSH Desktop app; the desktop window stays off (the in-app section still works)');
  }
}