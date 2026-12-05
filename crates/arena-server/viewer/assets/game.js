// Watch a live game over the guest socket, and replay a finished one.

import { loadInto } from './api.js';
import { BoardView } from './board.js';
import { applyUci, boardAfter, positions, splitMoves } from './chess.js';
import { h, replace } from './dom.js';
import { formatNumber, t } from './i18n.js';
import { WatchSocket } from './socket.js';

/** "Trắng thắng · chiếu hết". */
export function resultText(res, st) {
  const head =
    res === '1-0'
      ? t('result.whiteWins')
      : res === '0-1'
        ? t('result.blackWins')
        : res === '1/2-1/2'
          ? t('result.draw')
          : t('result.none');
  return st && st !== 'started' ? `${head} · ${t(`status.${st}`)}` : head;
}

function signed(n) {
  return n > 0 ? `+${formatNumber(n)}` : n < 0 ? `−${formatNumber(-n)}` : '±0';
}

/** The clocks after `ply` plies from the archived per-ply clocks (`clk[i]` = mover after ply i). */
function clockAt(game, ply) {
  const clock = { w: game.init, b: game.init, run: null, ts: null };
  const clk = Array.isArray(game.clk) ? game.clk : [];
  for (let i = 0; i < ply && i < clk.length; i++) clock[i % 2 === 0 ? 'w' : 'b'] = clk[i];
  return clock;
}

function backLink() {
  return h('a', { class: 'back', href: '#/', text: `← ${t('nav.live')}` });
}

// ---- replay -------------------------------------------------------------------------------

function buildReplay(game, keep) {
  const moves = splitMoves(game.moves);
  const all = positions(moves);
  let ply = moves.length;
  const go = (next) => {
    ply = Math.max(0, Math.min(moves.length, next));
    view.setPosition(all[ply], ply > 0 ? moves[ply - 1] : null);
    view.setClock(clockAt(game, ply));
    view.setMoves(moves, ply, go);
  };
  const nav = (action) =>
    go({ first: 0, prev: ply - 1, next: ply + 1, last: moves.length }[action]);
  const view = new BoardView({ nav });
  const rating = game.rating?.state === 'applied' ? game.rating : null;
  view.setPlayers({
    w: { name: game.wn, rating: rating?.w?.before },
    b: { name: game.bn, rating: rating?.b?.before },
  });
  view.setResult(resultText(game.res, game.st));
  if (rating) {
    const change = `${game.wn ?? t('board.white')} ${signed(rating.w.delta)} · ${game.bn ?? t('board.black')} ${signed(rating.b.delta)}`;
    view.extra.append(h('p', { class: 'meta', text: t('replay.rating', { change }) }));
  }
  view.extra.append(h('p', { class: 'meta hint', text: t('replay.keys') }));
  go(ply);

  const onKey = (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.target.closest?.('input, textarea, select')) {
      return;
    }
    const action = { ArrowLeft: 'prev', ArrowRight: 'next', Home: 'first', End: 'last' }[event.key];
    if (!action) return;
    event.preventDefault();
    nav(action);
  };
  document.addEventListener('keydown', onKey);
  keep.cleanup = () => {
    document.removeEventListener('keydown', onKey);
    view.destroy();
  };
  return view.el;
}

/** Replays `/pub/v1/games/{id}` inside `root`; returns the cleanup. */
export function replayView(root, id, heading = 'replay.title') {
  const body = h('div');
  replace(root, backLink(), h('h1', { text: t(heading) }), body);
  const keep = { cleanup: null };
  const stop = loadInto(body, {
    url: `/pub/v1/games/${encodeURIComponent(id)}`,
    render: (game) => {
      keep.cleanup?.();
      return buildReplay(game, keep);
    },
  });
  return () => {
    stop();
    keep.cleanup?.();
  };
}

// ---- live ---------------------------------------------------------------------------------

/** Watches game `id` inside `root`; returns the cleanup. */
export function watchView(root, id) {
  const view = new BoardView();
  const badge = h('span', { class: 'badge live', text: t('watch.live') });
  const spec = h('span', { class: 'meta' });
  const replayLink = h('a', { class: 'btn', href: `#/game/${id}`, hidden: true, text: t('watch.replay') });
  replace(root, backLink(), h('div', { class: 'watch-head' }, badge, spec), view.el);
  view.extra.append(replayLink);
  view.setStatus(t('watch.connecting'));

  const g = {
    v: null,
    moves: [],
    sans: [],
    board: null,
    players: { w: null, b: null },
    clock: null,
    ended: false,
    resyncing: false,
  };
  let cleanup = null;

  const showMoves = () => {
    view.setMoves(g.moves.map((u, i) => g.sans[i] ?? u), g.moves.length);
  };

  const finish = (st, res, c) => {
    g.ended = true;
    view.setClock({ w: c?.w ?? g.clock?.w ?? 0, b: c?.b ?? g.clock?.b ?? 0, run: null, ts: null });
    view.setResult(resultText(res, st));
    view.setStatus('');
    badge.textContent = t('watch.finished');
    badge.classList.remove('live');
    replayLink.hidden = false;
    socket.stop();
  };

  const resync = () => {
    if (g.resyncing) return;
    g.resyncing = true;
    socket.send('resync', { g: id, v: g.v ?? 0 });
  };

  /** True when the event `v` is the next one; asks for a resync on a gap. */
  const inOrder = (v) => {
    if (g.v === null || !Number.isInteger(v) || v <= g.v) return false;
    if (v > g.v + 1) {
      resync();
      return false;
    }
    g.v = v;
    return true;
  };

  const onFrame = (type, d) => {
    if (d?.g !== id) return;
    switch (type) {
      case 'full': {
        g.v = d.v;
        g.resyncing = false;
        g.moves = splitMoves(d.moves);
        g.sans = [];
        try {
          g.board = boardAfter(g.moves);
        } catch {
          g.board = null;
        }
        g.players = {
          w: { name: d.w?.u, rating: d.w?.r, on: Boolean(d.w?.on) },
          b: { name: d.b?.u, rating: d.b?.r, on: Boolean(d.b?.on) },
        };
        view.setPlayers(g.players);
        if (g.board) view.setPosition(g.board, g.moves.at(-1));
        showMoves();
        spec.textContent = Number.isFinite(d.spec) ? t('watch.spectators', { n: formatNumber(d.spec) }) : '';
        g.clock = { w: d.c?.w, b: d.c?.b, run: d.c?.run ?? null, ts: d.c?.ts };
        if (d.st && d.st !== 'started') finish(d.st, d.res, d.c);
        else {
          view.setStatus('');
          view.setClock(g.clock);
        }
        break;
      }
      case 'move': {
        if (!inOrder(d.v)) return;
        try {
          g.board = applyUci(g.board, d.u);
        } catch {
          g.v -= 1;
          resync();
          return;
        }
        g.moves.push(d.u);
        g.sans[g.moves.length - 1] = d.s;
        const toMove = g.moves.length % 2 === 0 ? 'w' : 'b';
        g.clock = { w: d.c?.w, b: d.c?.b, run: g.moves.length >= 2 ? toMove : null, ts: d.ts };
        view.setPosition(g.board, d.u);
        view.setClock(g.clock);
        showMoves();
        break;
      }
      case 'offer':
        inOrder(d.v);
        break;
      case 'clock':
        if (g.v === null || g.ended) return;
        g.clock = { w: d.c?.w, b: d.c?.b, run: d.run ?? null, ts: d.ts };
        view.setClock(g.clock);
        break;
      case 'presence':
        if (g.v === null) return;
        g.players.w = { ...g.players.w, on: Boolean(d.w) };
        g.players.b = { ...g.players.b, on: Boolean(d.b) };
        view.setPlayers(g.players);
        break;
      case 'end':
        if (d.arch) finish(d.st, d.res, d.c);
        else if (inOrder(d.v)) finish(d.st, d.res, d.c);
        break;
      default:
        break;
    }
  };

  const onError = (code) => {
    if (code === 'gone') {
      socket.stop();
      view.destroy();
      cleanup = replayView(root, id, 'watch.finished');
    } else if (code === 'private') {
      socket.stop();
      view.setStatus('');
      view.setResult(t('watch.private'));
    } else if (code === 'capacity' || code === 'busy') {
      view.setStatus(t(code === 'capacity' ? 'watch.capacity' : 'watch.busy'));
      socket.resubscribeLater();
    }
  };

  const socket = new WatchSocket(id, {
    frame: onFrame,
    error: onError,
    connecting: () => view.setStatus(t('watch.connecting')),
    waiting: (ms) => view.setStatus(t('watch.reconnecting', { s: Math.ceil(ms / 1000) })),
  });
  socket.start();

  return () => {
    socket.stop();
    view.destroy();
    cleanup?.();
  };
}
