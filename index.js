/**
 * Host half of the desktop session panel bundle.
 *
 * Collects live session facts (title, working directory, status, live preview,
 * task timing) and publishes them two ways:
 *   1. an HTTP route (`/api/desktop-session-panel/snapshot`) the in-app Session
 *      panel section fetches, and
 *   2. a snapshot file the desktop helper window reads.
 *
 * Status model (learned from dsh-session-board, by courtesy):
 *   blocked  — an approval or user question is waiting (observe-only waterfall
 *              wrappers around `approval/request` and `user-questions/request`)
 *   running  — a live agent whose status is 'running' (agent registry) or a
 *              turn observed open via durable `turn/start` events
 *   failed   — the last observed `agent/error` / `api-session/error`, until
 *              the session runs again
 *   working  — the turn ended but background jobs owned by the session run on
 *   idle     — everything else
 *
 * Live preview: `agent/assistant-stream` (process-local streaming frames) is
 * folded into per-session reasoning/answer text; durable events (assistant/
 * user messages, tool calls/results) feed an activity tail. Running sessions
 * that were already active when the plugin loaded get their preview seeded
 * once from the tail of their own log (`sessionQuery`).
 *
 * The desktop helper is a separate Electron process (the DSH host itself runs
 * as plain Node even inside the Desktop app, so it cannot create OS windows).
 * The helper is reused from `~/.dsh/electron` when present (dsh-pet downloads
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
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = dirname(fileURLToPath(import.meta.url));
// connection.fetch routes must live under `/api/` (validated by the
// connection service: `endpointFromPath("/api", path)`).
const ROUTE_SEGMENT = '/api/desktop-session-panel';
const HELPER_MAIN = join(PACKAGE_ROOT, 'runtime', 'helper-main.js');
const STALE_AFTER_MS = 15_000;
const MAX_RESTART_FAILURES = 8;
const STABLE_RUN_MS = 180_000;
const PREVIEW_CAP = 400;
const ACTIVE_TICK_MS = 1000;

export const inject = ['sessions', 'sessionTitle', 'workingDirectory', 'sessionProjections', 'agents', 'sessionQuery', 'connection'];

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
  balanceRefreshMs: 60_000,
  balances: [],
});

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function safe(fn, fallback) {
  try {
    const v = fn();
    return v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

// Semantic text from message content blocks (text + reasoning; tool-call blocks are skipped).
const blocksText = (content) =>
  Array.isArray(content)
    ? content
        .map((b) =>
          b && typeof b === 'object'
            ? String(b.type === 'text' ? (b.text ?? '') : b.type === 'reasoning' ? (b.text ?? b.summary ?? '') : '')
            : '',
        )
        .filter(Boolean)
        .join(' ')
    : '';

// Tail window: strip emphasis markers, keep line breaks, cap to the newest chars.
const tailText = (value, cap) => {
  const text = String(value ?? '').replaceAll('**', '').replace(/\r/g, '').trim();
  return text ? text.slice(-cap) : '';
};

// Text-only content of an assistant message: the answer/summary, reasoning excluded.
const answerText = (content) =>
  Array.isArray(content)
    ? content.map((b) => (b?.type === 'text' ? String(b.text ?? '') : '')).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
    : '';

const latestTime = (...values) => {
  const latest = Math.max(0, ...values.map((value) => Number(value) || 0));
  return latest || null;
};

export function apply(ctx) {
  const dataDir = join(dshHome(), 'dsh-desktop-session-panel');
  mkdirSync(dataDir, { recursive: true });
  const snapshotPath = join(dataDir, 'snapshot.json');
  const configPath = join(dataDir, 'config.json');
  const jumpRequestPath = join(dataDir, 'jump-request.json');

  // Session currently open in the DSH main view, reported by the in-app bridge
  // component; surfaced in the snapshot so the desktop panel can highlight it.
  let currentSessionId = '';

  // DSH UI theme ('light' | 'dark') reported by the in-app bridge component;
  // surfaced in the snapshot so the desktop panel can follow it. Kept only
  // while fresh: the bridge stops reporting when the web GUI goes away and
  // the panel then falls back to the system scheme.
  let currentTheme = null;
  let currentThemeAt = 0;

  // Death-cause recorder: every lifecycle decision lands on disk next to the
  // snapshot, so a disappearance (e.g. after a profile hot-reload) can be
  // diagnosed after the fact instead of being lost with the log pipe.
  const lifecyclePath = join(dataDir, 'panel-lifecycle.jsonl');
  const logLifecycle = (ev, extra) => {
    try {
      appendFileSync(lifecyclePath, JSON.stringify({ ts: Date.now(), ev, ...(extra || {}) }) + '\n');
      if (statSync(lifecyclePath).size > 256 * 1024) {
        const lines = readFileSync(lifecyclePath, 'utf8').split('\n').filter(Boolean);
        writeFileSync(lifecyclePath, lines.slice(-400).join('\n') + '\n');
      }
    } catch {
      /* diagnostics must never break the plugin */
    }
  };

  // Route registration must never take the whole plugin down on a double
  // register (profile hot-reload re-applies plugins); log and degrade instead.
  const regRoute = (route) => {
    try {
      return ctx.connection.fetch.register(route);
    } catch (e) {
      logLifecycle('route-error', { path: route?.path ?? null, message: e instanceof Error ? e.message : String(e) });
      return undefined;
    }
  };

  const info = (message) => ctx.logger?.info?.(`[desktop-session-panel] ${message}`);
  const warn = (message) => ctx.logger?.warn?.(`[desktop-session-panel] ${message}`);

  const isDesktopHost = Boolean(process.versions.electron);

  // First thing after all helpers above exist: prove apply() actually ran.
  logLifecycle('apply', { desktop: isDesktopHost, pid: process.pid });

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
        balanceRefreshMs: clampNumber(merged.balanceRefreshMs, 15_000, 300_000, DEFAULTS.balanceRefreshMs),
        // Per-platform balance sources (New API / One API gateways). Local
        // providers simply have no entry, so they show no balance. The
        // access token is a credential: it lives only in this config file
        // and is never logged.
        balances: Array.isArray(merged.balances)
          ? merged.balances
              .filter((b) => b && typeof b.baseURL === 'string' && /^https?:\/\//.test(b.baseURL) && typeof b.accessToken === 'string' && b.accessToken.length > 0)
              .map((b) => ({
                id: typeof b.id === 'string' && b.id ? b.id : b.baseURL.replace(/\/+$/, ''),
                label: typeof b.label === 'string' && b.label ? b.label : (typeof b.id === 'string' && b.id ? b.id : '余额'),
                // Adapter kind; only 'newapi' is implemented so far, others
                // are kept in config but skipped at poll time.
                type: typeof b.type === 'string' && b.type ? b.type : 'newapi',
                baseURL: b.baseURL.replace(/\/+$/, ''),
                accessToken: b.accessToken,
                userId: b.userId != null && String(b.userId).trim() !== '' ? String(b.userId) : '',
                quotaPerUnit: Number.isFinite(Number(b.quotaPerUnit)) && Number(b.quotaPerUnit) > 0 ? Number(b.quotaPerUnit) : 500_000,
              }))
          : [],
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
   * marks running, `turn/end` clears it. Complements the live agent status:
   * turn events cover sessions already running when the plugin activated.
   */
  const turnRunning = new Map();
  /**
   * Questions awaiting the user's answer per session, tracked from durable
   * tool events: an `ask_user_question` `tool/call` opens an entry, its
   * `tool/result` closes it. The `userQuestions` projection only folds timed
   * calls, so this covers the blocking legacy schema too.
   */
  const pendingQuestions = new Map();
  /** sessionId -> { count, detail } for pending approvals / questions (waterfall). */
  const blocked = new Map();
  /** sessionId -> { message, at } for the last observed error. */
  const errors = new Map();
  /** sessionId -> { kind, text, at } for the newest meaningful event (live preview). */
  const activity = new Map();
  /** sessionId -> accumulated reasoning for the current assistant attempt. */
  const reasoning = new Map();
  /** sessionId -> latest assistant answer/summary (thinking excluded). */
  const answers = new Map();
  /** sessionId -> latest task timing, reset on each human prompt. */
  const taskTimes = new Map();
  /** Sessions whose log-tail preview seed has been queued (cleared on new prompts). */
  const seedQueued = new Set();
  let seedQueue = Promise.resolve();

  // Observe-only waterfall wrappers: the session is "blocked" while next() is
  // in flight. These are the canonical blocked signals — they cover approvals
  // and questions alike, whatever schema the question tool used.
  const sessionIdOf = (request) => request?.agent?.session?.id ?? request?.agent?.id ?? request?.sessionId;
  const trackBlocked = (request, detail) => {
    const sessionId = sessionIdOf(request);
    if (!sessionId) return () => {};
    const key = String(sessionId);
    const entry = blocked.get(key) ?? { count: 0, detail: '' };
    entry.count += 1;
    entry.detail = String(detail).slice(0, 120);
    blocked.set(key, entry);
    return () => {
      const e = blocked.get(key);
      if (!e) return;
      e.count -= 1;
      if (e.count <= 0) blocked.delete(key);
    };
  };

  ctx.effect(() => ctx.on('approval/request', (request, next) => {
    const settle = trackBlocked(request, `审批: ${String(request?.toolName ?? 'tool')}`);
    return Promise.resolve(next()).finally(settle);
  }), 'desktop-session-panel: approvals');

  ctx.effect(() => ctx.on('user-questions/request', (request, next) => {
    const q = request?.request?.questions?.[0]?.question ?? request?.questions?.[0]?.question ?? '提问';
    const settle = trackBlocked(request, `等待回答: ${String(q)}`);
    return Promise.resolve(next()).finally(settle);
  }), 'desktop-session-panel: questions');

  ctx.effect(() => ctx.on('agent/error', (payload) => {
    const id = payload?.agent?.session?.id ?? payload?.agent?.id;
    if (id) {
      errors.set(String(id), {
        message: String(payload?.error?.message ?? payload?.error ?? 'error').slice(0, 160),
        at: Date.now(),
      });
    }
  }), 'desktop-session-panel: agent errors');

  ctx.effect(() => ctx.on('api-session/error', (sessionId, message) => {
    if (sessionId) {
      errors.set(String(sessionId), { message: String(message ?? 'error').slice(0, 160), at: Date.now() });
    }
  }), 'desktop-session-panel: session errors');

  // Live activity: the newest meaningful event per session, so the panel can
  // preview what a running task is doing without reading its log.
  function activityOf(event) {
    if (event?.type === 'assistant/message') {
      const text = blocksText(event.data?.message?.content);
      return text ? { kind: 'assistant', text } : null;
    }
    if (event?.type === 'user/message') {
      const text = blocksText(event.data?.content);
      return text ? { kind: 'user', text } : null;
    }
    if (event?.type === 'tool/call') {
      const args = typeof event.data?.arguments === 'string'
        ? event.data.arguments
        : safe(() => JSON.stringify(event.data?.arguments ?? ''), '');
      return { kind: 'tool', text: `${String(event.data?.name ?? 'tool')} ${args}` };
    }
    if (event?.type === 'tool/result') {
      const msg = event.data?.message;
      const text = blocksText(msg?.content);
      return { kind: 'tool', text: `${msg?.isError ? '❌' : '✅'} ${text || '工具完成'}` };
    }
    return null;
  }

  function noteEvent(sessionId, event) {
    const id = String(sessionId);
    if (event?.type === 'user/message' || event?.type === 'llm/retry') {
      reasoning.delete(id);
      answers.delete(id);
      seedQueued.delete(id);
    }
    if (event?.type === 'assistant/message') {
      const answer = answerText(event.data?.message?.content);
      if (answer) answers.set(id, { key: '', text: answer, at: Date.now() });
    }
    if (event?.type === 'user/message' && event.data?.source?.kind !== 'runtime-context') {
      // Runtime-context injections are appended as user/message at the start of
      // every turn attempt — they are not new human prompts and must not reset
      // the task timer.
      taskTimes.set(id, { startedAt: Date.now(), endedAt: null, ran: false });
    }
    const entry = activityOf(event);
    if (entry) {
      activity.set(id, {
        kind: entry.kind,
        text: entry.text.replace(/\s+/g, ' ').trim().slice(0, 140),
        at: Date.now(),
      });
    }
  }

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
    try {
      noteEvent(session.id, event);
    } catch {
      // observation only; never disturb the session append path
    }
  });

  // Streaming frames (process-local, not durable): accumulate the reasoning and
  // the answer text of the current assistant attempt for the live preview.
  function noteAssistantStream(payload) {
    const id = payload?.agent?.session?.id ?? payload?.agent?.id;
    const frame = payload?.frame;
    if (!id) return;
    if (frame?.type === 'start') {
      reasoning.delete(String(id));
      answers.delete(String(id));
      return;
    }
    const chunk = frame?.type === 'chunk' ? frame.chunk : null;
    if (!chunk?.text) return;
    const store = chunk.type === 'reasoning-delta' ? reasoning
      : chunk.type === 'text-delta' ? answers : null;
    if (!store) return;
    const key = String(frame.attemptId ?? '');
    const previous = store.get(String(id));
    const text = (previous?.key === key ? previous.text : '') + String(chunk.text);
    store.set(String(id), { key, text, at: Date.now() });
  }

  ctx.effect(() => ctx.on('agent/assistant-stream', (payload) => {
    try {
      noteAssistantStream(payload);
    } catch {
      /* preview is best-effort */
    }
  }, { global: true }), 'desktop-session-panel: live stream');

  // Safety net: a session already running before this plugin loaded has no
  // cached preview, so seed it from the tail of its own log once.
  function queueSeedActivity(sessionId) {
    const key = String(sessionId);
    seedQueued.add(key);
    seedQueue = seedQueue
      .then(async () => {
        try {
          const records = await ctx.sessionQuery.listEvents(key);
          const lastSeq = records?.at?.(-1)?.seq;
          if (lastSeq == null) return;
          const { events } = await ctx.sessionQuery.readEvent({ sessionId: key, seq: lastSeq, before: 20, after: 0 });
          for (let i = events.length - 1; i >= 0; i--) {
            if (activityOf(events[i])) {
              noteEvent(key, events[i]);
              return;
            }
          }
        } catch {
          /* a session without readable history simply shows no preview */
        }
      })
      .catch(() => {});
  }

  // Newest stream wins; tool/user activity shows only while it is the latest progress.
  function previewParts(id) {
    const think = reasoning.get(id);
    const answer = answers.get(id);
    const act = activity.get(id);
    const stream = (think?.at ?? 0) >= (answer?.at ?? 0) ? think : answer;
    const parts = [];
    if (stream?.text) parts.push(tailText(stream.text, PREVIEW_CAP));
    if (act && act.kind !== 'assistant' && act.at > (stream?.at ?? 0)) parts.push(act.text);
    return parts.filter(Boolean);
  }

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

  /** Running background jobs per owning session (optional jobs service). */
  function jobsByOwner() {
    const map = new Map();
    safe(() => {
      for (const job of ctx.get('jobs')?.list?.() ?? []) {
        if (job?.status !== 'running' && job?.status !== 'stopping') continue;
        const owner = String(job.owner ?? '');
        if (!owner) continue;
        if (!map.has(owner)) map.set(owner, []);
        map.get(owner).push(String(job.label ?? job.kind ?? job.id).slice(0, 80));
      }
      return true;
    }, false);
    return map;
  }

  /** Live agent running state, pulled fresh every tick. */
  function liveAgents() {
    const live = new Map();
    const agents = safe(() => ctx.agents.list(), []) ?? [];
    for (const a of agents) {
      const id = a?.id ?? a?.session?.id;
      if (id) live.set(String(id), a?.status === 'running');
    }
    return live;
  }

  let lastNonIdleCount = 0;

  const buildSnapshotJson = () => {
    const now = Date.now();
    const live = liveAgents();
    const jobs = jobsByOwner();
    const sessions = [];
    for (const session of ctx.sessions.list()) {
      const id = String(session.id);
      const cwd = readCwd(session);
      let title = readTitle(session);
      if (!title) {
        // Fallback: last path segment of the working directory, else a short id.
        title = cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() || cwd : id.slice(0, 8);
      }
      const agentLive = live.get(id);
      const running = agentLive === true || turnRunning.get(id) === true;
      // Main vs subagent: the session header carries the delegation depth
      // (0 = top-level session, >0 = spawned by an agent tool). `ctx.agents.roots()`
      // is not available on this host, and the depth is the durable signal.
      const depth = typeof session.header?.delegationDepth === 'number' ? session.header.delegationDepth : 0;
      const kind = depth > 0 ? 'sub' : 'main';
      const questions = (pendingQuestions.get(id) ?? []).map((q) => ({
        header: q.header,
        question: q.question.length > 160 ? q.question.slice(0, 160) + '…' : q.question,
      }));
      if (running && !activity.has(id) && !seedQueued.has(id)) queueSeedActivity(id);

      // Status (board's precedence): blocked > running > failed > working > idle.
      const blockedEntry = blocked.get(id);
      const bgJobs = jobs.get(id) ?? [];
      let status = 'idle';
      if (blockedEntry && blockedEntry.count > 0) status = 'blocked';
      else if (running) status = 'running';
      else if (errors.has(id)) status = 'failed';
      else if (bgJobs.length > 0) status = 'working';
      if (status === 'running' || status === 'blocked') errors.delete(id); // it recovered

      // Task timing: reset on human prompts; keep counting through pauses;
      // freeze once the task settles.
      let timing = taskTimes.get(id);
      if (!timing && running) {
        timing = { startedAt: now, endedAt: null, ran: true };
        taskTimes.set(id, timing);
      }
      if (timing) {
        if (running) {
          timing.ran = true;
          timing.endedAt = null; // resumed after a pause (e.g. sub-agent wait) — keep counting
        } else if (timing.ran && timing.endedAt == null) {
          timing.endedAt = now;
        }
      }

      const act = activity.get(id);
      const updatedAt = latestTime(
        lastEventTime.get(id),
        act?.at,
        timing?.startedAt,
        timing?.endedAt,
        reasoning.get(id)?.at,
        answers.get(id)?.at,
      );
      const parts = (status === 'running' || status === 'blocked') ? previewParts(id) : [];
      const preview = (status === 'running' || status === 'blocked')
        ? (parts.join('\n') || act?.text || '')
        : status === 'working'
          ? `后台任务: ${bgJobs.join('、')}`
          : '';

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
        id,
        title,
        cwd,
        kind,
        status,
        running: status === 'running',
        detail: status === 'blocked' ? (blockedEntry?.detail ?? '')
          : status === 'failed' ? (errors.get(id)?.message ?? '')
          : '',
        preview,
        previewKind: act?.kind ?? '',
        pendingQuestions: questions,
        updatedAt,
        sortAt: updatedAt ?? (status !== 'idle' ? now : null),
        taskStartedAt: timing?.startedAt ?? null,
        taskEndedAt: timing?.endedAt ?? null,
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

    // Live sessions (running / blocked) stay pinned on top; the live tier orders
    // by task start time so parallel tasks keep their positions instead of
    // reshuffling on every progress tick; everything else by last activity.
    const liveFirst = (r) => (r.status === 'running' || r.status === 'blocked' ? 0 : 1);
    sessions.sort((a, b) =>
      liveFirst(a) - liveFirst(b)
      || (b.taskStartedAt ?? b.sortAt ?? 0) - (a.taskStartedAt ?? a.sortAt ?? 0)
      || (b.sortAt ?? 0) - (a.sortAt ?? 0),
    );

    // Drop cached state of sessions that are no longer tracked.
    const liveIds = new Set(sessions.map((s) => s.id));
    for (const map of [activity, reasoning, answers, taskTimes, turnRunning, pendingQuestions, errors]) {
      for (const id of map.keys()) if (!liveIds.has(id)) map.delete(id);
    }
    for (const id of seedQueued) if (!liveIds.has(id)) seedQueued.delete(id);

    lastNonIdleCount = sessions.filter((s) => s.status !== 'idle').length;
    const snapshot = {
      v: 2,
      updatedAt: Date.now(),
      staleAfterMs: STALE_AFTER_MS,
      host: { pid: process.pid, desktop: isDesktopHost },
      // Session open in the DSH main view (reported by the in-app bridge);
      // only kept while that session is still tracked.
      currentSessionId: currentSessionId && liveIds.has(currentSessionId) ? currentSessionId : null,
      // DSH UI theme for the desktop panel to follow; null when the bridge has
      // not reported recently (the panel then falls back to the system scheme).
      theme: Date.now() - currentThemeAt < 5 * 60_000 ? currentTheme : null,
      // Per-provider balances (New API gateways only); local providers absent.
      balances: balancesState,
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

  // Routes go through `connection.fetch` — the registry the Desktop app's HTTP
  // server actually serves (the same mechanism dsh-session-board uses). The
  // `webServer` service is not part of the Desktop composition, so routes
  // registered there would silently never appear.
  {
    ctx.effect(
      () =>
        regRoute({
          path: `${ROUTE_SEGMENT}/snapshot`,
          methods: ['GET'],
          fetch: () => {
            try {
              return new Response(buildSnapshotJson(), {
                headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
              });
            } catch (e) {
              warn(`snapshot route failed: ${e instanceof Error ? e.message : String(e)}`);
              return new Response('{"sessions":[]}', { status: 500, headers: { 'content-type': 'application/json' } });
            }
          },
        }),
      'desktop-session-panel: snapshot route',
    );

    // Bridge routes: the desktop helper writes jump requests to a file; the
    // in-app bridge component polls `/bridge`, navigates the main view, and
    // consumes the request. `/current` carries the main view's session back
    // so the desktop panel can highlight the row being viewed.
    ctx.effect(
      () =>
        regRoute({
          path: `${ROUTE_SEGMENT}/bridge`,
          methods: ['GET'],
          fetch: () => {
            let jump = null;
            try {
              const raw = JSON.parse(readFileSync(jumpRequestPath, 'utf8'));
              if (raw && typeof raw.sessionId === 'string' && raw.sessionId) {
                jump = { id: String(raw.id ?? ''), sessionId: raw.sessionId };
              }
            } catch {
              /* no pending jump */
            }
            return Response.json({ jump, current: currentSessionId || null });
          },
        }),
      'desktop-session-panel: bridge route',
    );

    ctx.effect(
      () =>
        regRoute({
          path: `${ROUTE_SEGMENT}/jump-consume`,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async (request) => {
            let body = {};
            try {
              body = await request.json();
            } catch {
              /* treat as empty */
            }
            try {
              const raw = JSON.parse(readFileSync(jumpRequestPath, 'utf8'));
              if (String(raw?.id ?? '') === String(body?.id ?? '')) unlinkSync(jumpRequestPath);
            } catch {
              /* already consumed or replaced by a newer request */
            }
            return Response.json({ ok: true });
          },
        }),
      'desktop-session-panel: jump-consume route',
    );

    ctx.effect(
      () =>
        regRoute({
          path: `${ROUTE_SEGMENT}/current`,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async (request) => {
            let body = {};
            try {
              body = await request.json();
            } catch {
              /* treat as empty */
            }
            currentSessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
            const theme = body?.theme === 'light' || body?.theme === 'dark' ? body.theme : null;
            if (theme) {
              currentTheme = theme;
              currentThemeAt = Date.now();
            }
            return Response.json({ ok: true });
          },
        }),
      'desktop-session-panel: current route',
    );
  }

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

  const killHelper = (reason) => {
    generation += 1;
    const dead = child;
    child = undefined;
    logLifecycle('kill-helper', { reason: reason || 'unspecified', hadChild: Boolean(dead) });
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
    let stderrTail = '';
    try {
      child = spawn(electron, [HELPER_MAIN], {
        cwd: dshHome(),
        windowsHide: true,
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (e) {
      logLifecycle('spawn-error', { message: e instanceof Error ? e.message : String(e) });
      warn(`helper spawn failed: ${e instanceof Error ? e.message : String(e)}`);
      child = undefined;
      return;
    }
    // The stderr pipe has no other consumer; keep the tail so an exit reason
    // is not lost when the helper dies.
    child.stderr?.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-4000);
    });
    lastStartAt = Date.now();
    geometry = currentGeometry(cfg);
    logLifecycle('spawn', { pid: child.pid ?? null, electron });
    info(`desktop helper started (pid=${child.pid ?? '?'}, electron=${electron})`);
    child.once('error', (e) => {
      logLifecycle('spawn-error', { message: e instanceof Error ? e.message : String(e) });
      warn(`helper error: ${e instanceof Error ? e.message : String(e)}`);
    });
    child.once('exit', (code, signal) => {
      logLifecycle('exit', {
        code: code ?? null,
        signal: signal ?? null,
        intentional: gen !== generation || stopping,
        stderrTail: stderrTail.slice(-2000),
      });
      if (gen !== generation || stopping) return; // replaced intentionally or torn down
      child = undefined;
      if (Date.now() - lastStartAt > STABLE_RUN_MS) failures = 0;
      failures += 1;
      if (failures > MAX_RESTART_FAILURES) {
        logLifecycle('breaker-tripped', { failures });
        warn(`helper crashed ${failures} consecutive times; circuit breaker tripped, no more restarts`);
        return;
      }
      const delay = Math.min(30_000, 750 * 2 ** (failures - 1));
      logLifecycle('restart-scheduled', { delay, failures });
      warn(`helper exited (code=${code}); restarting in ${delay}ms (attempt ${failures})`);
      restartTimer = setTimeout(() => {
        restartTimer = undefined;
        spawnHelper();
      }, delay);
      restartTimer.unref?.();
    });
  };

  const restartHelper = () => {
    killHelper('restart');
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
          if (child) killHelper('disabled');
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
    // Adaptive cadence: stream previews deserve a faster tick while anything
    // is active; idle sessions wait the full refresh interval.
    const cfg = readConfig();
    const delay = lastNonIdleCount > 0 ? Math.min(cfg.refreshMs, ACTIVE_TICK_MS) : cfg.refreshMs;
    tickTimer = setTimeout(tick, delay);
    tickTimer.unref?.();
  };

  // --- provider balances (New API / One API gateways) -----------------------

  // Latest balance per configured provider, injected into the snapshot.
  // Providers without an entry (local models) simply never appear.
  let balancesState = [];

  const pollBalances = async () => {
    const cfg = readConfig();
    if (!cfg.balances.length) {
      if (balancesState.length) balancesState = [];
      return;
    }
    const next = [];
    for (const b of cfg.balances) {
      const entry = { id: b.id, label: b.label, ok: false, remainingUsd: null, usedUsd: null };
      if (b.type !== 'newapi') {
        entry.error = 'unsupported type: ' + b.type;
        next.push(entry);
        continue;
      }
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8_000);
        const headers = { authorization: `Bearer ${b.accessToken}`, accept: 'application/json' };
        if (b.userId) headers['new-api-user'] = b.userId;
        const res = await fetch(`${b.baseURL}/api/user/self`, { headers, signal: ctrl.signal });
        clearTimeout(timer);
        if (!res.ok) {
          entry.error = `HTTP ${res.status}`;
        } else {
          const json = await res.json();
          const data = json && typeof json === 'object' && 'data' in json ? json.data : json;
          if (data && Number.isFinite(Number(data.quota))) {
            entry.ok = true;
            entry.remainingUsd = Number(data.quota) / b.quotaPerUnit;
            if (Number.isFinite(Number(data.used_quota))) entry.usedUsd = Number(data.used_quota) / b.quotaPerUnit;
          } else {
            entry.error = 'unexpected response';
          }
        }
      } catch (e) {
        entry.error = e instanceof Error ? e.message : String(e);
      }
      next.push(entry);
    }
    balancesState = next;
  };

  let balanceTimer;
  const pollBalancesLoop = () => {
    pollBalances().catch(() => {});
    balanceTimer = setTimeout(pollBalancesLoop, readConfig().balanceRefreshMs);
    balanceTimer.unref?.();
  };

  ctx.effect(() => {
    tick();
    pollBalancesLoop();
    return () => {
      stopping = true;
      generation += 1;
      if (tickTimer) clearTimeout(tickTimer);
      if (restartTimer) clearTimeout(restartTimer);
      if (balanceTimer) clearTimeout(balanceTimer);
      killHelper('teardown');
    };
  }, 'desktop-session-panel: lifecycle');

  if (!isDesktopHost) {
    info('not running inside the DSH Desktop app; the desktop window stays off (the in-app section still works)');
  }
}
