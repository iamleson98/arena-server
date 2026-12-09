// Typed failures of the arena REST client. Every message names the path template
// (`/api/v1/users/{user}/rating/{perf}`), never a filled-in path, a query or the key: these
// messages end up in `sync_run.error` and in the logs.

/** Arena's stable error codes (`docs/PROTOCOL.md` §6); anything else is `unknown`. */
export const ARENA_ERROR_CODES = [
	'bad-id',
	'bad-user',
	'bad-limit',
	'bad-cursor',
	'bad-query',
	'bad-perf',
	'bad-body',
	'bad-until',
	'unauthorized',
	'not-found',
	'rate-limited',
	'busy',
	'warming',
	'full',
	'not-stored',
	'internal'
] as const;
export type ArenaErrorCode = (typeof ARENA_ERROR_CODES)[number] | 'unknown';

export function arenaErrorCode(code: unknown): ArenaErrorCode {
	return (ARENA_ERROR_CODES as readonly unknown[]).includes(code)
		? (code as ArenaErrorCode)
		: 'unknown';
}

/** Base class: `template` is the path template of the call that failed. */
export class ArenaError extends Error {
	readonly template: string;
	constructor(template: string, message: string, options?: ErrorOptions) {
		super(`arena ${template}: ${message}`, options);
		this.name = new.target.name;
		this.template = template;
	}
}

/** Arena answered with an error status. */
export class ArenaApiError extends ArenaError {
	readonly status: number;
	readonly code: ArenaErrorCode;
	constructor(template: string, status: number, code: ArenaErrorCode) {
		super(template, `${status} ${code}`);
		this.status = status;
		this.code = code;
	}
}

/** No answer within the per-call timeout. */
export class ArenaTimeoutError extends ArenaError {
	constructor(template: string, timeoutMs: number) {
		super(template, `no answer within ${timeoutMs} ms`);
	}
}

/** The connection failed (refused, reset, DNS); `reason` is the system error code only. */
export class ArenaNetworkError extends ArenaError {
	constructor(template: string, reason: string, options?: ErrorOptions) {
		super(template, `network error (${reason})`, options);
	}
}

/** The caller gave up (shutdown, job budget) before the call finished. */
export class ArenaAbortedError extends ArenaError {
	constructor(template: string) {
		super(template, 'aborted');
	}
}

/** A 2xx answer that cannot be used: not JSON, or not a page the job can trust. */
export class ArenaProtocolError extends ArenaError {}

/** A 2xx JSON answer that does not match the documented schema (or names another item). */
export class ArenaSchemaError extends ArenaProtocolError {}

/** `ARENA_API_URL` or `ARENA_API_KEY_FILE` is missing or unusable. */
export class ArenaConfigError extends Error {
	constructor(message: string) {
		super(`arena API config: ${message}`);
		this.name = 'ArenaConfigError';
	}
}
