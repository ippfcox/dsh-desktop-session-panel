/**
 * Client half: registers one section in the Session panel (the official slot
 * route, `conversation.session.panel.section`) showing the same session facts
 * the desktop window shows, fetched from this bundle's host route.
 *
 * The section renders nothing when there is nothing to show, which is also how
 * the panel hides the section title.
 */
window.__ModuleLoader__.load({
  id: 'dsh-desktop-session-panel',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useState } = React;

    const isZh =
      typeof navigator !== 'undefined' && typeof navigator.language === 'string' && navigator.language.startsWith('zh');

    const ROUTE_BASE = '/api/desktop-session-panel';
    const ROUTE = ROUTE_BASE + '/snapshot';

    // --- jump/current bridge ------------------------------------------------
    // Invisible always-mounted component. It executes jump requests written by
    // the desktop panel window (row click -> helper -> host file -> this poll)
    // by navigating the main view, and reports which session the main view is
    // currently showing so the desktop panel can highlight that row.
    let bridgeCtx = null;
    let sessionsSvc = null;

    function Bridge() {
      useEffect(() => {
        let alive = true;
        let lastJumpId = '';
        let lastReported; // undefined = never reported yet
        let lastTheme; // undefined = never probed yet
        const post = async (path, payload) => {
          try {
            await fetch(ROUTE_BASE + path, {
              method: 'POST',
              credentials: 'include',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            });
          } catch {
            /* host unreachable; the next tick retries */
          }
        };
        // Resolve the DSH UI theme from the live DOM: attribute/class markers
        // first, then the luminance of the first opaque background we find
        // (works regardless of how the theme is applied to the shell).
        // null = unknown; the desktop panel then follows the system scheme.
        const probeTheme = () => {
          try {
            const el = document.documentElement;
            const attr = el.getAttribute('data-theme') || el.getAttribute('data-color-scheme');
            if (attr === 'light' || attr === 'dark') return attr;
            const cls = ` ${el.className || ''} ${document.body?.className || ''} `;
            if (/\blight\b/.test(cls)) return 'light';
            if (/\bdark\b/.test(cls)) return 'dark';
            for (const node of [el, document.body, document.querySelector('#root, #app, main')]) {
              if (!node) continue;
              const m = (getComputedStyle(node).backgroundColor || '').match(/[\d.]+/g);
              if (!m || m.length < 3) continue;
              const nums = m.map(Number);
              if (nums.length > 3 && nums[3] < 0.5) continue;
              return 0.299 * nums[0] + 0.587 * nums[1] + 0.114 * nums[2] > 128 ? 'light' : 'dark';
            }
          } catch {
            /* unknown */
          }
          return null;
        };
        const navigate = (sessionId) => {
          try {
            const ws = bridgeCtx?.get?.('uiWorkspace') ?? bridgeCtx?.uiWorkspace;
            ws?.openSession?.(String(sessionId));
          } catch {
            /* navigation unavailable in this build */
          }
        };
        const tick = async () => {
          if (!alive) return;
          // 1. jump requests from the desktop window.
          try {
            const res = await fetch(ROUTE_BASE + '/bridge', { credentials: 'include' });
            if (res.ok) {
              const json = await res.json();
              const jump = json?.jump;
              if (jump?.id && jump.id !== lastJumpId) {
                lastJumpId = jump.id;
                navigate(jump.sessionId);
                post('/jump-consume', { id: jump.id });
              }
            }
          } catch {
            /* host unreachable */
          }
          // 2. report the session currently open in the main view, plus the
          //    DSH UI theme so the desktop panel can follow it.
          try {
            const entry = Object.entries(sessionsSvc?.list?.getSnapshot?.()?.byId ?? {})
              .find(([, row]) => (row?.retainedBy?.mainView ?? 0) > 0);
            const id = entry?.[0] ?? '';
            const theme = probeTheme();
            if (id !== lastReported || theme !== lastTheme) {
              lastReported = id;
              lastTheme = theme;
              post('/current', { sessionId: id, theme });
            }
          } catch {
            /* sessions store unavailable */
          }
        };
        tick();
        const timer = setInterval(tick, 1500);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, []);
      return null;
    }

    const STATUS_COLOR = {
      blocked: '#d29922',
      running: '#2f81f7',
      failed: '#f85149',
      working: '#a371f7',
    };
    const STATUS_LABEL_ZH = { blocked: '等待中', running: '运行中', failed: '失败', working: '后台' };
    const STATUS_LABEL_EN = { blocked: 'waiting', running: 'running', failed: 'failed', working: 'background' };

    function DesktopPanelSection() {
      const [snapshot, setSnapshot] = useState(null);

      useEffect(() => {
        let alive = true;
        const load = async () => {
          try {
            const response = await fetch(ROUTE, { credentials: 'include' });
            if (!response.ok) throw new Error(String(response.status));
            const json = await response.json();
            if (alive) setSnapshot(json);
          } catch {
            if (alive) setSnapshot(null);
          }
        };
        load();
        const timer = setInterval(load, 5000);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, []);

      const sessions = snapshot && Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
      // Nothing to show: render nothing so the panel hides this section's title too.
      if (!sessions.length) return null;

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 2, padding: '2px 0' } },
        sessions.map((session) => {
          const status = STATUS_COLOR[session.status] ? session.status : 'idle';
          const questions = Array.isArray(session.pendingQuestions) ? session.pendingQuestions : [];
          const tip = [session.title, session.cwd, session.detail, session.preview].filter(Boolean);
          let trailing = null;
          if (status === 'blocked') {
            trailing = h(
              'span',
              {
                'data-row-part': 'trailing',
                style: { fontSize: 11, color: STATUS_COLOR.blocked, fontWeight: 600, flex: 'none' },
              },
              String(session.detail).startsWith('审批')
                ? isZh ? '待审批' : 'approval'
                : questions.length > 1
                  ? (isZh ? '等待回答 ×' : 'waiting ×') + questions.length
                  : isZh ? '等待回答' : 'waiting',
            );
          } else if (status !== 'idle') {
            trailing = h('span', {
              'data-row-part': 'trailing',
              style: { fontSize: 11, color: STATUS_COLOR[status], flex: 'none' },
            }, isZh ? STATUS_LABEL_ZH[status] : STATUS_LABEL_EN[status]);
          }
          return h(
            'div',
            {
              key: session.id,
              'data-session-panel-row': '',
              title: tip.join('\n'),
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '3px 4px',
                borderRadius: 6,
                fontSize: 12,
                lineHeight: 1.4,
              },
            },
            h('span', {
              'aria-hidden': true,
              style: {
                width: 8,
                height: 8,
                borderRadius: '50%',
                flex: 'none',
                background: STATUS_COLOR[status] || 'rgba(128, 128, 128, 0.5)',
              },
            }),
            h(
              'span',
              {
                'data-row-part': 'content',
                style: {
                  flex: 1,
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                },
              },
              session.title || session.id,
              session.kind === 'sub' ? h('span', { style: { fontSize: 10, opacity: 0.6 } }, isZh ? '（子）' : ' (sub)') : null,
            ),
            trailing,
          );
        }),
      );
    }

    return {
      inject: ['slots', 'sessions'],
      apply(ctx) {
        bridgeCtx = ctx;
        sessionsSvc = ctx.sessions;
        ctx.slots.inject('conversation.session.panel.section', () =>
          ctx.slots.register(
            {
              name: 'conversation.session.panel.section',
              id: 'desktop-panel',
              order: 150,
              label: () => (isZh ? '桌面面板' : 'Desktop panel'),
            },
            DesktopPanelSection,
          ),
        );
        // The bridge rides the shell overlay so it stays mounted (and the jump
        // channel alive) whether or not the session panel is open.
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register(
            {
              name: 'shell.overlay',
              id: 'desktop-panel-bridge',
              order: 95,
              label: () => (isZh ? '桌面面板桥接' : 'Desktop panel bridge'),
            },
            Bridge,
          ),
        );
      },
    };
  },
});
