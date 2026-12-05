// Piece placement only: enough to draw a game from its UCI moves. The server checks legality.
// A board is an array of 64 squares, index = rank * 8 + file (a1 = 0, h8 = 63). A square holds
// null or a FEN letter: uppercase white ("K", "Q", "R", "B", "N", "P"), lowercase black.

const START_RANK = ['R', 'N', 'B', 'Q', 'K', 'B', 'N', 'R'];

/** The starting position. */
export function initialBoard() {
  const board = new Array(64).fill(null);
  for (let f = 0; f < 8; f++) {
    board[f] = START_RANK[f];
    board[8 + f] = 'P';
    board[48 + f] = 'p';
    board[56 + f] = START_RANK[f].toLowerCase();
  }
  return board;
}

/** "e4" -> 28; throws on anything else. */
export function square(name) {
  const f = name.charCodeAt(0) - 97;
  const r = name.charCodeAt(1) - 49;
  if (name.length !== 2 || f < 0 || f > 7 || r < 0 || r > 7) {
    throw new Error(`bad square ${name}`);
  }
  return r * 8 + f;
}

/** 28 -> "e4". */
export function squareName(index) {
  return String.fromCharCode(97 + (index % 8), 49 + Math.floor(index / 8));
}

/** Parses "e7e8q" into { from, to, promo }; throws on a malformed move. */
export function parseUci(uci) {
  if (typeof uci !== 'string' || (uci.length !== 4 && uci.length !== 5)) {
    throw new Error(`bad move ${uci}`);
  }
  const promo = uci.length === 5 ? uci[4] : null;
  if (promo !== null && !'qrbn'.includes(promo)) throw new Error(`bad promotion ${uci}`);
  return { from: square(uci.slice(0, 2)), to: square(uci.slice(2, 4)), promo };
}

/** Returns a new board with the UCI move applied (castling, en passant, promotion). */
export function applyUci(board, uci) {
  const { from, to, promo } = parseUci(uci);
  const piece = board[from];
  if (!piece) throw new Error(`no piece on ${uci.slice(0, 2)}`);
  const next = board.slice();
  const white = piece === piece.toUpperCase();
  const kind = piece.toUpperCase();
  const fileStep = (to % 8) - (from % 8);
  next[from] = null;
  if (kind === 'K' && Math.abs(fileStep) === 2) {
    const rank = from - (from % 8);
    const rookFrom = fileStep > 0 ? rank + 7 : rank;
    const rookTo = fileStep > 0 ? from + 1 : from - 1;
    next[rookTo] = next[rookFrom];
    next[rookFrom] = null;
  } else if (kind === 'P' && fileStep !== 0 && board[to] === null) {
    next[to + (white ? -8 : 8)] = null;
  }
  next[to] = promo ? (white ? promo.toUpperCase() : promo) : piece;
  return next;
}

/** Splits a space-separated move list ("e2e4 e7e5"), tolerating extra spaces. */
export function splitMoves(moves) {
  return typeof moves === 'string' ? moves.split(' ').filter((m) => m.length > 0) : [];
}

/** Every position of a game: index i is the board after i plies (0 = start). */
export function positions(moves) {
  const out = [initialBoard()];
  for (const uci of moves) out.push(applyUci(out[out.length - 1], uci));
  return out;
}

/** The board after every move of the list. */
export function boardAfter(moves) {
  let board = initialBoard();
  for (const uci of moves) board = applyUci(board, uci);
  return board;
}
