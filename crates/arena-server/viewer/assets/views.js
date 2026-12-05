// Fetch-backed views: live games, leaderboard, seasons and season standings.

import { loadInto } from './api.js';
import { h, replace } from './dom.js';
import { formatDate, formatNumber, t } from './i18n.js';
import { formatControl, serverNow } from './time.js';

export const PERFS = ['ultrabullet', 'bullet', 'blitz', 'rapid', 'classical'];
const LIVE_REFRESH_MS = 10000;
const STANDINGS_LIMIT = 500;

function rating(r) {
  return Number.isFinite(r) ? String(Math.round(r)) : '–';
}

function table(columns, rows) {
  return h(
    'div',
    { class: 'table-wrap' },
    h(
      'table',
      {},
      h('thead', {}, h('tr', {}, columns.map(([key, cls]) => h('th', { scope: 'col', class: cls, text: t(key) })))),
      h('tbody', {}, rows),
    ),
  );
}

function playerName(p) {
  return p?.name || p?.u || '?';
}

// ---- live ---------------------------------------------------------------------------------

function liveCard(game) {
  const white = playerName(game.w);
  const black = playerName(game.b);
  const age = Math.round((game.last_move_age_ms ?? 0) / 1000);
  return h(
    'li',
    {},
    h(
      'a',
      { class: 'card live-card', href: `#/watch/${game.id}`, 'aria-label': t('live.watch', { white, black }) },
      h(
        'span',
        { class: 'pair' },
        h('span', { class: 'side w' }, h('span', { class: 'name', text: white }), h('span', { class: 'rating', text: rating(game.w?.r) })),
        h('span', { class: 'side b' }, h('span', { class: 'name', text: black }), h('span', { class: 'rating', text: rating(game.b?.r) })),
      ),
      h(
        'span',
        { class: 'meta' },
        `${formatControl(game.init, game.inc)} · ${t('live.plies', { n: formatNumber(game.ply ?? 0) })} · ${t('live.lastMove', { s: formatNumber(age) })}`,
      ),
    ),
  );
}

export function liveView(root) {
  const body = h('div');
  replace(root, h('h1', { text: t('live.title') }), body);
  return loadInto(body, {
    url: '/pub/v1/live',
    refreshMs: LIVE_REFRESH_MS,
    isEmpty: (d) => !d.games?.length,
    emptyText: t('live.empty'),
    render: (d) => h('ul', { class: 'cards' }, d.games.map(liveCard)),
  });
}

// ---- leaderboard --------------------------------------------------------------------------

function perfTabs(active) {
  return h(
    'nav',
    { class: 'tabs', 'aria-label': t('lb.perfs') },
    PERFS.map((perf) =>
      h('a', { href: `#/leaderboard/${perf}`, 'aria-current': perf === active ? 'page' : null, text: t(`perf.${perf}`) }),
    ),
  );
}

export function leaderboardView(root, perf) {
  const body = h('div');
  replace(
    root,
    h('h1', { text: t('lb.title') }),
    perfTabs(perf),
    body,
  );
  return loadInto(body, {
    url: `/pub/v1/leaderboard/${perf}`,
    isEmpty: (d) => !d.players?.length,
    emptyText: t('lb.empty'),
    render: (d) => [
      Number.isFinite(d.min_games) ? h('p', { class: 'meta', text: t('lb.rule', { n: d.min_games }) }) : null,
      table(
        [['col.rank', 'num'], ['col.player', ''], ['col.rating', 'num'], ['col.rd', 'num'], ['col.games', 'num']],
        d.players.map((p) =>
          h(
            'tr',
            {},
            h('td', { class: 'num', text: formatNumber(p.rank) }),
            h('td', { text: playerName(p) }),
            h('td', { class: 'num strong', text: rating(p.r) }),
            h('td', { class: 'num', text: rating(p.rd) }),
            h('td', { class: 'num', text: formatNumber(p.games ?? 0) }),
          ),
        ),
      ),
    ],
  });
}

// ---- seasons ------------------------------------------------------------------------------

function seasonState(s) {
  if (s.final) return t('season.final');
  const now = serverNow() ?? Date.now();
  if (now < s.start_ms) return t('season.upcoming');
  if (now < s.end_ms) return t('season.running');
  return t('season.ended');
}

export function seasonsView(root) {
  const body = h('div');
  replace(root, h('h1', { text: t('season.title') }), body);
  return loadInto(body, {
    url: '/pub/v1/seasons',
    isEmpty: (d) => !d.seasons?.length,
    emptyText: t('season.empty'),
    render: (d) =>
      h(
        'ul',
        { class: 'cards' },
        d.seasons.map((s) =>
          h(
            'li',
            {},
            h(
              'a',
              { class: 'card', href: `#/season/${encodeURIComponent(s.id)}`, 'aria-label': t('season.open', { name: s.name ?? s.id }) },
              h('span', { class: 'name strong', text: s.name ?? s.id }),
              h(
                'span',
                { class: 'meta' },
                `${t(`perf.${s.perf}`)} · ${t('season.dates', { start: formatDate(s.start_ms), end: formatDate(s.end_ms) })} · ${seasonState(s)}`,
              ),
            ),
          ),
        ),
      ),
  });
}

function standings(d) {
  const season = d.season ?? d;
  const rules = d.rules ?? {};
  const eligible = d.eligible ?? [];
  const progress = d.progress ?? [];
  const parts = [
    h('h2', { text: season.name ?? season.id ?? '' }),
    h(
      'p',
      { class: 'meta' },
      `${t(`perf.${season.perf}`)} · ${t('season.dates', { start: formatDate(season.start_ms), end: formatDate(season.end_ms) })} · ${seasonState({ ...season, final: d.final })}`,
    ),
  ];
  if (rules.min_games !== undefined) {
    parts.push(
      h('p', {
        class: 'meta',
        text: t('season.rules', {
          games: rules.min_games,
          opponents: rules.min_opponents,
          rd: rules.max_rd,
          days: rules.active_days,
        }),
      }),
    );
  }
  parts.push(h('h3', { text: t('season.eligible') }));
  parts.push(
    eligible.length === 0
      ? h('p', { class: 'notice empty', text: t('season.eligibleEmpty') })
      : table(
          [['col.rank', 'num'], ['col.player', ''], ['col.rating', 'num'], ['col.rd', 'num'], ['col.games', 'num'], ['col.opponents', 'num']],
          eligible.map((p) =>
            h(
              'tr',
              {},
              h('td', { class: 'num', text: formatNumber(p.rank) }),
              h('td', { text: playerName(p) }),
              h('td', { class: 'num strong', text: rating(p.r) }),
              h('td', { class: 'num', text: rating(p.rd) }),
              h('td', { class: 'num', text: formatNumber(p.games ?? 0) }),
              h('td', { class: 'num', text: formatNumber(p.opponents ?? 0) }),
            ),
          ),
        ),
  );
  parts.push(h('h3', { text: t('season.progress') }));
  parts.push(
    progress.length === 0
      ? h('p', { class: 'notice empty', text: t('season.progressEmpty') })
      : table(
          [['col.player', ''], ['col.rating', 'num'], ['col.rd', 'num'], ['col.progress', '']],
          progress.map((p) => {
            const done = t('season.progressValue', {
              games: formatNumber(p.games ?? 0),
              minGames: formatNumber(rules.min_games ?? 0),
              opponents: formatNumber(p.opponents ?? 0),
              minOpponents: formatNumber(rules.min_opponents ?? 0),
            });
            return h(
              'tr',
              {},
              h('td', { text: playerName(p) }),
              h('td', { class: 'num', text: rating(p.r) }),
              h('td', { class: 'num', text: rating(p.rd) }),
              h('td', { text: p.active === false ? `${done} · ${t('season.inactive')}` : done }),
            );
          }),
        ),
  );
  return h('div', {}, parts);
}

export function standingsView(root, id) {
  const body = h('div');
  replace(root, h('a', { class: 'back', href: '#/seasons', text: `← ${t('season.back')}` }), body);
  return loadInto(body, {
    url: `/pub/v1/seasons/${encodeURIComponent(id)}/standings?limit=${STANDINGS_LIMIT}`,
    render: standings,
  });
}
