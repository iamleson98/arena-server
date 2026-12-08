import pino from 'pino';

/** The `redact` option of the logger, exported so tests exercise the real thing. */
export const LOG_REDACT: { paths: string[]; remove: boolean } = {
	paths: [
		'*.token',
		'*.cookie',
		'*.authorization',
		'*.ip',
		'*.query',
		'*.ticket',
		'*.dh',
		'*.deviceId',
		'*.dev_id',
		// the same fields at the top level of a log object (`*.` matches one level down only)
		'token',
		'ticket',
		'dh',
		'deviceId',
		'dev_id',
		'req.headers'
	],
	remove: true
};

/**
 * JSON structured logger. Callers log the route pattern (never the raw path: it can carry an
 * invitation code), never a query string, cookie, token, authorization header or raw IP.
 * `redact` is a second line of defence.
 */
export const logger = pino({
	level: process.env.LOG_LEVEL ?? 'info',
	base: { service: 'arena-web' },
	timestamp: pino.stdTimeFunctions.isoTime,
	redact: LOG_REDACT
});

export type RequestLog = {
	requestId: string;
	method: string;
	route: string;
	status: number;
	durationMs: number;
};
