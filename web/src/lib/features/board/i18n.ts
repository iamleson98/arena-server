// The portal's words for the board and the game views (the board itself takes them as a prop).
import { isEndStatus, isErrorCode } from '#lib/arena-client/index.js';
import type { I18n, TranslationKey } from '#lib/i18n/index.js';
import type { BoardLabels } from './labels.ts';

type T = I18n['t'];

export function boardLabels(t: T): BoardLabels {
	return {
		board: t('play.board.label'),
		piece: (piece) => t(`play.piece.${piece.color}${piece.type}` as TranslationKey),
		selected: t('play.board.selected'),
		destination: t('play.board.destination'),
		lastMove: t('play.board.lastMove'),
		check: t('play.board.check'),
		premove: t('play.board.premove'),
		promotionTitle: t('play.promotion.title'),
		promotionPiece: (piece) => t(`play.promotion.${piece}`),
		cancel: t('play.cancel')
	};
}

/** "White wins · checkmate". */
export function resultText(t: T, res: string, st: string | null): string {
	const head =
		res === '1-0'
			? t('play.result.whiteWins')
			: res === '0-1'
				? t('play.result.blackWins')
				: res === '1/2-1/2'
					? t('play.result.draw')
					: t('play.result.none');
	if (st === null || !isEndStatus(st)) return head;
	return t('play.result.withStatus', { result: head, status: t(`play.status.${st}`) });
}

/** The localised text of an `err` code (PROTOCOL §3). */
export function errorText(t: T, code: string): string {
	return isErrorCode(code) ? t(`play.err.${code}`) : t('play.err.unknown', { code });
}

/** Rating category of a time control in seconds (PROTOCOL §7: by `t + 40 * i`). */
export function perfOf(initSeconds: number, incSeconds: number): TranslationKey {
	const estimate = initSeconds + 40 * incSeconds;
	if (estimate < 30) return 'play.perf.ultrabullet';
	if (estimate < 180) return 'play.perf.bullet';
	if (estimate < 480) return 'play.perf.blitz';
	if (estimate < 1500) return 'play.perf.rapid';
	return 'play.perf.classical';
}

/** "+8", "−8", "±0". */
export function signed(n: number): string {
	const r = Math.round(n);
	return r > 0 ? `+${r}` : r < 0 ? `−${-r}` : '±0';
}
