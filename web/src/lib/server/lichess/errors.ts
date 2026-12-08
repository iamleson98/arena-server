export type LichessErrorKind =
	| 'http' // non-2xx answer (status set)
	| 'network' // connection failure, reset, truncated stream
	| 'timeout' // per-call or idle timeout
	| 'aborted' // shutdown or caller abort
	| 'parse' // response unusable (no valid line, wrong shape)
	| 'paused' // the lane is paused after a 429 (pausedUntil set)
	| 'auth'; // organizer token missing or rejected

/** Every failure of the Lichess client; jobs turn it into a `sync_run` row, pages never see it. */
export class LichessError extends Error {
	readonly kind: LichessErrorKind;
	readonly status?: number;
	readonly pausedUntil?: number;

	constructor(
		kind: LichessErrorKind,
		message: string,
		extra: { status?: number; pausedUntil?: number; cause?: unknown } = {}
	) {
		super(message, extra.cause === undefined ? undefined : { cause: extra.cause });
		this.name = 'LichessError';
		this.kind = kind;
		this.status = extra.status;
		this.pausedUntil = extra.pausedUntil;
	}
}

export const isLichessError = (error: unknown): error is LichessError =>
	error instanceof LichessError;
