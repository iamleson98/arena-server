// The board view shared by live watching and replay: player bars with clocks, an 8x8 grid,
// controls, the result banner and the move list.

import { parseUci } from './chess.js';
import { h, replace, svg } from './dom.js';
import { t } from './i18n.js';
import { formatClock, remainingMs } from './time.js';

const SPRITE = '/assets/pieces.svg';
const TICK_MS = 100;
const LOW_MS = 20_000;

function pieceNode(piece) {
  const id = (piece === piece.toUpperCase() ? 'w' : 'b') + piece.toUpperCase();
  const icon = svg('svg', { class: 'piece', viewBox: '0 0 100 100', 'aria-hidden': 'true' });
  icon.append(svg('use', { href: `${SPRITE}#${id}` }));
  return icon;
}

function playerBar() {
  const dot = h('span', { class: 'presence', hidden: true });
  const name = h('span', { class: 'name' });
  const rating = h('span', { class: 'rating' });
  const clock = h('span', { class: 'clock', role: 'timer' });
  const el = h('div', { class: 'player' }, dot, name, rating, clock);
  return { el, dot, name, rating, clock };
}

export class BoardView {
  /** `nav` adds first/prev/next/last buttons calling `nav(action)`. */
  constructor({ nav = null } = {}) {
    this.flipped = false;
    this.board = null;
    this.last = null;
    this.players = { w: null, b: null };
    this.clock = null;
    this.timer = null;
    this.bars = [playerBar(), playerBar()];
    this.grid = h('div', { class: 'board', role: 'img' });
    this.status = h('p', { class: 'status', role: 'status' });
    this.result = h('p', { class: 'result', 'aria-live': 'polite' });
    this.moves = h('ol', { class: 'moves', 'aria-label': t('board.moves') });
    this.extra = h('div', { class: 'extra' });

    const controls = h('div', { class: 'controls' });
    if (nav) {
      for (const [action, label, glyph] of [
        ['first', 'board.first', '⏮'],
        ['prev', 'board.prev', '◀'],
        ['next', 'board.next', '▶'],
        ['last', 'board.last', '⏭'],
      ]) {
        controls.append(
          h('button', {
            type: 'button',
            class: 'btn icon',
            'aria-label': t(label),
            title: t(label),
            onclick: () => nav(action),
            text: glyph,
          }),
        );
      }
    }
    controls.append(
      h('button', {
        type: 'button',
        class: 'btn icon',
        'aria-label': t('board.flip'),
        title: t('board.flip'),
        onclick: () => this.flip(),
        text: '⇅',
      }),
    );

    this.el = h(
      'section',
      { class: 'game' },
      h('div', { class: 'board-col' }, this.bars[0].el, this.grid, this.bars[1].el, controls),
      h(
        'div',
        { class: 'side-col' },
        this.status,
        this.result,
        this.extra,
        h('h2', { class: 'moves-title', text: t('board.moves') }),
        this.moves,
      ),
    );
  }

  flip() {
    this.flipped = !this.flipped;
    this.drawBoard();
    this.drawPlayers();
    this.drawClocks();
  }

  /** `players.w`/`players.b`: `{ name, rating, on }` (`on` undefined hides the presence dot). */
  setPlayers(players) {
    this.players = players;
    this.drawPlayers();
  }

  setPosition(board, lastUci) {
    this.board = board;
    this.last = lastUci ?? null;
    this.drawBoard();
  }

  /** `clock`: `{ w, b, run, ts }` in centiseconds, or null to hide the clocks. */
  setClock(clock) {
    this.clock = clock;
    clearInterval(this.timer);
    this.timer = null;
    if (clock?.run) this.timer = setInterval(() => this.drawClocks(), TICK_MS);
    this.drawClocks();
  }

  setStatus(text) {
    this.status.textContent = text ?? '';
  }

  setResult(text) {
    this.result.textContent = text ?? '';
    this.result.classList.toggle('shown', Boolean(text));
  }

  /**
   * `list`: the moves as text; `current`: the ply shown (1-based, 0 = start); `onSelect(ply)`
   * makes every move a button.
   */
  setMoves(list, current, onSelect = null) {
    if (list.length === 0) {
      replace(this.moves, h('li', { class: 'none', text: t('board.noMoves') }));
      return;
    }
    const rows = [];
    let active = null;
    for (let i = 0; i < list.length; i += 2) {
      const cells = [i, i + 1].filter((ply) => ply < list.length).map((ply) => {
        const isCurrent = ply + 1 === current;
        const attrs = { class: 'move', text: list[ply], 'aria-current': isCurrent ? 'true' : null };
        const cell = onSelect
          ? h('button', { ...attrs, type: 'button', onclick: () => onSelect(ply + 1) })
          : h('span', attrs);
        if (isCurrent) active = cell;
        return cell;
      });
      rows.push(h('li', {}, h('span', { class: 'num', text: `${i / 2 + 1}.` }), cells));
    }
    replace(this.moves, rows);
    if (active && this.moves.scrollHeight > this.moves.clientHeight) {
      this.moves.scrollTop = active.offsetTop - this.moves.clientHeight / 2;
    }
  }

  destroy() {
    clearInterval(this.timer);
    this.timer = null;
  }

  sides() {
    return this.flipped ? ['w', 'b'] : ['b', 'w'];
  }

  drawPlayers() {
    this.sides().forEach((side, i) => {
      const bar = this.bars[i];
      const p = this.players[side];
      bar.el.dataset.side = side;
      bar.name.textContent = p?.name || t(side === 'w' ? 'board.white' : 'board.black');
      bar.rating.textContent = Number.isFinite(p?.rating) ? String(Math.round(p.rating)) : '';
      bar.dot.hidden = p?.on === undefined;
      bar.dot.classList.toggle('on', p?.on === true);
      bar.dot.title = p?.on ? t('board.online') : t('board.away');
      bar.dot.setAttribute('aria-label', bar.dot.title);
      bar.dot.setAttribute('role', 'img');
    });
  }

  drawClocks() {
    this.sides().forEach((side, i) => {
      const bar = this.bars[i];
      if (!this.clock) {
        bar.clock.hidden = true;
        bar.el.classList.remove('active');
        return;
      }
      const ms = remainingMs(this.clock, side);
      const text = formatClock(ms);
      bar.clock.hidden = false;
      if (bar.clock.textContent !== text) bar.clock.textContent = text;
      bar.clock.setAttribute(
        'aria-label',
        t('board.clockOf', { side: t(side === 'w' ? 'board.white' : 'board.black') }),
      );
      bar.el.classList.toggle('active', this.clock.run === side);
      bar.clock.classList.toggle('low', ms < LOW_MS);
    });
  }

  drawBoard() {
    if (!this.board) return;
    let from = -1;
    let to = -1;
    if (this.last) {
      ({ from, to } = parseUci(this.last));
    }
    const cells = [];
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const rank = this.flipped ? row : 7 - row;
        const file = this.flipped ? 7 - col : col;
        const index = rank * 8 + file;
        const cls = ['sq', (rank + file) % 2 === 0 ? 'dark' : 'light'];
        if (index === from || index === to) cls.push('last');
        const cell = h('div', { class: cls.join(' ') });
        if (col === 0) cell.dataset.rank = String(rank + 1);
        if (row === 7) cell.dataset.file = String.fromCharCode(97 + file);
        const piece = this.board[index];
        if (piece) cell.append(pieceNode(piece));
        cells.push(cell);
      }
    }
    replace(this.grid, cells);
    this.grid.setAttribute(
      'aria-label',
      this.last ? `${t('board.label')}. ${t('board.lastMove', { move: this.last })}` : t('board.label'),
    );
  }
}
