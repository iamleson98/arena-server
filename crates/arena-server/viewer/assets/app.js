// Entry point: language, header and the hash router.

import { h, replace } from './dom.js';
import { currentLang, loadLang, pickLang, t } from './i18n.js';
import { replayView, watchView } from './game.js';
import { PERFS, leaderboardView, liveView, seasonsView, standingsView } from './views.js';

const GAME_ID = /^[0-9A-Za-z]{8}$/;
const SEASON_ID = /^[\w.-]{1,64}$/;

const view = document.getElementById('view');
const nav = document.getElementById('nav');
const brand = document.getElementById('brand');
const langButton = document.getElementById('lang');
let cleanup = null;

function route() {
  const parts = location.hash.replace(/^#\/?/, '').split('/');
  const [name, arg] = parts;
  if (name === 'watch' && GAME_ID.test(arg ?? '')) return { section: 'live', show: (root) => watchView(root, arg) };
  if (name === 'game' && GAME_ID.test(arg ?? '')) return { section: 'live', show: (root) => replayView(root, arg) };
  if (name === 'leaderboard') {
    const perf = PERFS.includes(arg) ? arg : 'blitz';
    return { section: 'leaderboard', show: (root) => leaderboardView(root, perf) };
  }
  if (name === 'seasons') return { section: 'seasons', show: seasonsView };
  if (name === 'season' && SEASON_ID.test(arg ?? '')) {
    return { section: 'seasons', show: (root) => standingsView(root, arg) };
  }
  return { section: 'live', show: liveView };
}

function drawHeader(section) {
  brand.textContent = t('app.title');
  document.title = t('app.title');
  nav.setAttribute('aria-label', t('nav.label'));
  replace(
    nav,
    [
      ['live', '#/', 'nav.live'],
      ['leaderboard', '#/leaderboard/blitz', 'nav.leaderboard'],
      ['seasons', '#/seasons', 'nav.seasons'],
    ].map(([key, href, label]) =>
      h('a', { href, 'aria-current': key === section ? 'page' : null, text: t(label) }),
    ),
  );
  langButton.textContent = t('lang.switch');
  langButton.lang = currentLang() === 'vi' ? 'en' : 'vi';
  langButton.title = t('lang.switchLabel');
}

function render() {
  cleanup?.();
  cleanup = null;
  const { section, show } = route();
  drawHeader(section);
  cleanup = show(view);
  view.focus({ preventScroll: true });
}

async function switchLang() {
  const next = currentLang() === 'vi' ? 'en' : 'vi';
  await loadLang(next);
  const url = new URL(location.href);
  url.searchParams.set('lang', next);
  history.replaceState(null, '', url);
  render();
}

async function main() {
  try {
    await loadLang(pickLang());
  } catch {
    await loadLang('vi');
  }
  langButton.addEventListener('click', () => {
    switchLang().catch(() => render());
  });
  window.addEventListener('hashchange', render);
  render();
}

main();
