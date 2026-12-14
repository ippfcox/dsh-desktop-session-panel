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

    const ROUTE = '/dsh-desktop-session-panel/snapshot';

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
          const questions = Array.isArray(session.pendingQuestions) ? session.pendingQuestions : [];
          const asking = questions.length > 0;
          return h(
            'div',
            {
              key: session.id,
              'data-session-panel-row': '',
              title: [session.title, session.cwd, asking ? questions.map((q) => q.question).join('\n') : '']
                .filter(Boolean)
                .join('\n'),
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
                background: asking
                  ? '#d29922'
                  : session.running
                    ? '#2f81f7'
                    : 'rgba(128, 128, 128, 0.5)',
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
            ),
            asking
              ? h(
                  'span',
                  {
                    'data-row-part': 'trailing',
                    style: { fontSize: 11, color: '#d29922', fontWeight: 600, flex: 'none' },
                  },
                  questions.length > 1
                    ? (isZh ? '等待回答 ×' : 'waiting ×') + questions.length
                    : isZh
                      ? '等待回答'
                      : 'waiting',
                )
              : session.running
                ? h('span', {
                    'data-row-part': 'trailing',
                    style: { fontSize: 11, opacity: 0.6, flex: 'none' },
                  }, isZh ? '运行中' : 'running')
                : null,
          );
        }),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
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
      },
    };
  },
});