import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyUci,
  boardAfter,
  initialBoard,
  parseUci,
  positions,
  splitMoves,
  square,
  squareName,
} from '../assets/chess.js';

function at(board, name) {
  return board[square(name)];
}

function place(pieces) {
  const board = new Array(64).fill(null);
  for (const [name, piece] of Object.entries(pieces)) board[square(name)] = piece;
  return board;
}

test('squares round-trip', () => {
  assert.equal(square('a1'), 0);
  assert.equal(square('h8'), 63);
  assert.equal(squareName(28), 'e4');
  assert.throws(() => square('i1'));
  assert.throws(() => square('a9'));
});

test('initial board', () => {
  const b = initialBoard();
  assert.equal(at(b, 'e1'), 'K');
  assert.equal(at(b, 'd8'), 'q');
  assert.equal(at(b, 'h2'), 'P');
  assert.equal(at(b, 'e4'), null);
  assert.equal(b.filter((p) => p !== null).length, 32);
});

test('a plain move does not mutate its input', () => {
  const b = initialBoard();
  const n = applyUci(b, 'e2e4');
  assert.equal(at(b, 'e2'), 'P');
  assert.equal(at(n, 'e2'), null);
  assert.equal(at(n, 'e4'), 'P');
});

test('white castles king side', () => {
  const n = applyUci(place({ e1: 'K', h1: 'R', a1: 'R' }), 'e1g1');
  assert.equal(at(n, 'g1'), 'K');
  assert.equal(at(n, 'f1'), 'R');
  assert.equal(at(n, 'h1'), null);
  assert.equal(at(n, 'e1'), null);
  assert.equal(at(n, 'a1'), 'R');
});

test('white castles queen side', () => {
  const n = applyUci(place({ e1: 'K', h1: 'R', a1: 'R' }), 'e1c1');
  assert.equal(at(n, 'c1'), 'K');
  assert.equal(at(n, 'd1'), 'R');
  assert.equal(at(n, 'a1'), null);
  assert.equal(at(n, 'h1'), 'R');
});

test('black castles king side', () => {
  const n = applyUci(place({ e8: 'k', h8: 'r', a8: 'r' }), 'e8g8');
  assert.equal(at(n, 'g8'), 'k');
  assert.equal(at(n, 'f8'), 'r');
  assert.equal(at(n, 'h8'), null);
  assert.equal(at(n, 'a8'), 'r');
});

test('black castles queen side', () => {
  const n = applyUci(place({ e8: 'k', h8: 'r', a8: 'r' }), 'e8c8');
  assert.equal(at(n, 'c8'), 'k');
  assert.equal(at(n, 'd8'), 'r');
  assert.equal(at(n, 'a8'), null);
  assert.equal(at(n, 'h8'), 'r');
});

test('a one-file king step is not castling', () => {
  const n = applyUci(place({ e1: 'K', h1: 'R' }), 'e1f1');
  assert.equal(at(n, 'f1'), 'K');
  assert.equal(at(n, 'h1'), 'R');
});

test('white captures en passant', () => {
  const b = boardAfter(splitMoves('e2e4 a7a6 e4e5 d7d5'));
  const n = applyUci(b, 'e5d6');
  assert.equal(at(n, 'd6'), 'P');
  assert.equal(at(n, 'd5'), null);
  assert.equal(at(n, 'e5'), null);
});

test('black captures en passant', () => {
  const b = boardAfter(splitMoves('a2a3 d7d5 a3a4 d5d4 e2e4'));
  const n = applyUci(b, 'd4e3');
  assert.equal(at(n, 'e3'), 'p');
  assert.equal(at(n, 'e4'), null);
  assert.equal(at(n, 'd4'), null);
});

test('an ordinary pawn capture removes only the captured piece', () => {
  const n = applyUci(place({ e4: 'P', d5: 'p', d4: 'n' }), 'e4d5');
  assert.equal(at(n, 'd5'), 'P');
  assert.equal(at(n, 'd4'), 'n');
});

test('promotion for both colours, with and without capture', () => {
  const w = applyUci(place({ e7: 'P', d8: 'r' }), 'e7d8q');
  assert.equal(at(w, 'd8'), 'Q');
  assert.equal(at(w, 'e7'), null);
  const b = applyUci(place({ b2: 'p' }), 'b2b1n');
  assert.equal(at(b, 'b1'), 'n');
  assert.equal(at(b, 'b2'), null);
});

test('malformed moves are refused', () => {
  assert.throws(() => parseUci('e2e'));
  assert.throws(() => parseUci('e7e8k'));
  assert.throws(() => applyUci(initialBoard(), 'e4e5'));
});

test('rebuild from a move list', () => {
  const moves = splitMoves(' e2e4 e7e5  g1f3 b8c6 f1c4 g8f6 e1g1 ');
  assert.equal(moves.length, 7);
  const all = positions(moves);
  assert.equal(all.length, 8);
  assert.deepEqual(all[0], initialBoard());
  const last = all[7];
  assert.deepEqual(last, boardAfter(moves));
  assert.equal(at(last, 'g1'), 'K');
  assert.equal(at(last, 'f1'), 'R');
  assert.equal(at(last, 'c4'), 'B');
  assert.equal(at(last, 'f3'), 'N');
  assert.equal(at(last, 'c6'), 'n');
  assert.equal(at(last, 'f6'), 'n');
  assert.equal(at(all[2], 'e5'), 'p');
  assert.deepEqual(splitMoves(undefined), []);
});
