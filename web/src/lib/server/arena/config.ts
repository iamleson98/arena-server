import { readFileSync, statSync } from 'node:fs';
import { isProductionLike } from '../auth/access/settings.ts';
import { ArenaConfigError } from './errors.ts';

/** Where the REST API is and the bearer key; the key never leaves this process's memory. */
export interface ArenaApiConfig {
	/** Origin plus an optional path prefix, without a trailing slash. */
	baseUrl: string;
	key: string;
}

/** Arena's own rule for the key (`api.key_file`, PROTOCOL §6): at least 32 characters. */
const MIN_KEY_LENGTH = 32;

/** `localhost`, any `127.0.0.0/8` address or `::1`: plain HTTP stays on the machine. */
export function isLoopbackHost(hostname: string): boolean {
	if (hostname === 'localhost' || hostname === '[::1]') return true;
	const octets = hostname.split('.');
	return (
		octets.length === 4 &&
		octets[0] === '127' &&
		octets.every((o) => /^\d{1,3}$/.test(o) && Number(o) <= 255)
	);
}

/** Checks `ARENA_API_URL`: http only on loopback, otherwise https; no credentials or query. */
export function parseArenaApiUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new ArenaConfigError('ARENA_API_URL is not a URL');
	}
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
		throw new ArenaConfigError('ARENA_API_URL must be https, or http on a loopback address');
	}
	if (url.username || url.password || url.search || url.hash) {
		throw new ArenaConfigError(
			'ARENA_API_URL must not carry credentials, a query or a fragment'
		);
	}
	return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** How the key file is read; tests pass their own. */
export interface KeyFileReader {
	read(file: string): string;
	/** The file's permission bits (`stat.mode`). */
	mode(file: string): number;
}

const fsReader: KeyFileReader = {
	read: (file) => readFileSync(file, 'utf8'),
	mode: (file) => statSync(file).mode
};

/**
 * Reads the key file once: trimmed, at least 32 visible ASCII characters (a header value). In
 * production a file open to group or others is refused, like the ticket keys (chmod 600).
 */
export function readArenaApiKey(file: string, files: KeyFileReader, production: boolean): string {
	let text: string;
	let mode: number;
	try {
		mode = files.mode(file);
		text = files.read(file);
	} catch {
		throw new ArenaConfigError('ARENA_API_KEY_FILE cannot be read');
	}
	if (production && (mode & 0o077) !== 0) {
		throw new ArenaConfigError(
			'ARENA_API_KEY_FILE must not be open to group or others (chmod 600)'
		);
	}
	const key = text.trim();
	if (key.length < MIN_KEY_LENGTH || !/^[\x21-\x7e]+$/.test(key)) {
		throw new ArenaConfigError(
			`the key in ARENA_API_KEY_FILE must be at least ${MIN_KEY_LENGTH} visible ASCII characters`
		);
	}
	return key;
}

/** The REST API settings from the environment; throws `ArenaConfigError` when unusable. */
export function readArenaApiConfig(
	env: NodeJS.ProcessEnv = process.env,
	files: KeyFileReader = fsReader
): ArenaApiConfig {
	const url = env.ARENA_API_URL;
	const keyFile = env.ARENA_API_KEY_FILE;
	if (!url || !keyFile) {
		throw new ArenaConfigError('set ARENA_API_URL and ARENA_API_KEY_FILE');
	}
	return {
		baseUrl: parseArenaApiUrl(url),
		key: readArenaApiKey(keyFile, files, isProductionLike(env))
	};
}
