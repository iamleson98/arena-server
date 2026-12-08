import { timingSafeEqual } from 'node:crypto';
import { AuthConfigError, type Env } from '../config.ts';

/** A step-up counts for 5 minutes: the default and the ceiling (ARCHITECTURE section 7). */
export const DEFAULT_STEPUP_MINUTES = 5;
export const MAX_STEPUP_MINUTES = 5;
const STRICT_BASE64_KEY = /^[A-Za-z0-9+/]{43}=$/;

/** How long a successful step-up counts (`ADMIN_STEPUP_MINUTES`, default and at most 5). */
export function stepUpMs(env: Env = process.env): number {
	const raw = env.ADMIN_STEPUP_MINUTES?.trim();
	if (!raw) return DEFAULT_STEPUP_MINUTES * 60_000;
	const minutes = Number(raw);
	if (!/^\d+$/.test(raw) || minutes < 1 || minutes > MAX_STEPUP_MINUTES) {
		throw new AuthConfigError(
			`ADMIN_STEPUP_MINUTES must be a whole number from 1 to ${MAX_STEPUP_MINUTES}`
		);
	}
	return minutes * 60_000;
}

const decodeKey = (raw: string | undefined): Buffer | null => {
	const text = raw?.trim() ?? '';
	if (!STRICT_BASE64_KEY.test(text)) return null;
	const key = Buffer.from(text, 'base64');
	return key.length === 32 ? key : null;
};

export type AdminSecretKeys = { current: Buffer; previous?: Buffer };

/**
 * The AES-256-GCM key that seals TOTP secrets: 32 random bytes, base64, in `ADMIN_SECRET_KEY`.
 * It must not be the organizer token key (one leaked key must not open both), and like that
 * one it stays out of backups, so a copy of the database alone cannot yield a TOTP secret.
 * During a rotation `ADMIN_SECRET_KEY_PREVIOUS` is the old key: secrets are opened with either
 * and re-sealed with the current one on the next successful step-up (DECISIONS D-32). The
 * errors never echo a value.
 */
export function adminSecretKeys(env: Env = process.env): AdminSecretKeys {
	const current = decodeKey(env.ADMIN_SECRET_KEY);
	if (!current)
		throw new AuthConfigError('ADMIN_SECRET_KEY must be 32 random bytes, base64 encoded');
	const organizer = decodeKey(env.ORGANIZER_TOKEN_KEY);
	if (organizer && timingSafeEqual(current, organizer)) {
		throw new AuthConfigError('ADMIN_SECRET_KEY must differ from ORGANIZER_TOKEN_KEY');
	}
	if (!env.ADMIN_SECRET_KEY_PREVIOUS?.trim()) return { current };
	const previous = decodeKey(env.ADMIN_SECRET_KEY_PREVIOUS);
	if (!previous) {
		throw new AuthConfigError(
			'ADMIN_SECRET_KEY_PREVIOUS must be 32 random bytes, base64 encoded'
		);
	}
	if (timingSafeEqual(previous, current)) {
		throw new AuthConfigError('ADMIN_SECRET_KEY_PREVIOUS must differ from ADMIN_SECRET_KEY');
	}
	if (organizer && timingSafeEqual(previous, organizer)) {
		throw new AuthConfigError('ADMIN_SECRET_KEY_PREVIOUS must differ from ORGANIZER_TOKEN_KEY');
	}
	return { current, previous };
}

/** The current key alone (a script that only seals, such as the demo seed). */
export const adminSecretKey = (env: Env = process.env): Buffer => adminSecretKeys(env).current;
