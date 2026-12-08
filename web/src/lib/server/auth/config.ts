import { readFileSync } from 'node:fs';

/** The environment is wrong for sign-in; callers answer 503 and never echo the detail. */
export class AuthConfigError extends Error {
	override readonly name = 'AuthConfigError';
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const DEFAULT_MAX_PENDING_STATES = 20_000;
/** A user id as written in the environment: a positive integer without leading zeros. */
const USER_ID = /^[1-9]\d{0,15}$/;

export type Env = Readonly<Record<string, string | undefined>>;

export type Deployment = {
	/** `ORIGIN` normalised (scheme, host, port; no path, no trailing slash). */
	origin: string;
	secureCookies: boolean;
	/**
	 * `oauth` binds a pending Google sign-in to the browser; `signup` holds a Google sign-up;
	 * `knownDevice` marks a browser that signed in to an account before (`known-device.ts`).
	 */
	cookieNames: { session: string; oauth: string; signup: string; knownDevice: string };
};

/**
 * Cookie mode. Production: `__Host-` cookies over https (Secure, Path=/, no Domain). The
 * insecure dev mode (`AUTH_INSECURE_DEV_COOKIES=true`) uses separate non-Secure names and is
 * refused when `NODE_ENV=production` or when ORIGIN is not plain-http loopback, so it cannot
 * be left on by accident behind cloudflared.
 */
export function deployment(env: Env = process.env): Deployment {
	let url: URL;
	try {
		url = new URL(env.ORIGIN ?? '');
	} catch {
		throw new AuthConfigError('ORIGIN must be an absolute URL');
	}
	if (env.AUTH_INSECURE_DEV_COOKIES === 'true') {
		if (env.NODE_ENV === 'production') {
			throw new AuthConfigError('AUTH_INSECURE_DEV_COOKIES is refused in production');
		}
		if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname)) {
			throw new AuthConfigError('AUTH_INSECURE_DEV_COOKIES needs an http loopback ORIGIN');
		}
		return {
			origin: url.origin,
			secureCookies: false,
			cookieNames: {
				session: 'dev-session',
				oauth: 'dev-oauth',
				signup: 'dev-signup',
				knownDevice: 'dev-known-device'
			}
		};
	}
	if (url.protocol !== 'https:') throw new AuthConfigError('ORIGIN must be https');
	return {
		origin: url.origin,
		secureCookies: true,
		cookieNames: {
			session: '__Host-session',
			oauth: '__Host-oauth',
			signup: '__Host-signup',
			knownDevice: '__Host-known-device'
		}
	};
}

/**
 * The origin state-changing requests must come from: the normalised `ORIGIN`, never the raw
 * string; the request's own origin only when ORIGIN is unset (plain dev server).
 */
export function allowedOrigin(env: Env, requestOrigin: string): string {
	try {
		return new URL(env.ORIGIN ?? '').origin;
	} catch {
		return requestOrigin;
	}
}

/** Parses a positive user id (`1..2^53-1`), or `null`. */
export function parseUserId(raw: string): number | null {
	if (!USER_ID.test(raw)) return null;
	const id = Number(raw);
	return Number.isSafeInteger(id) ? id : null;
}

/**
 * User ids allowed to hold admin permissions (`ADMIN_USER_IDS`, comma separated). An entry that
 * is not a user id is an error, never silently skipped.
 */
export function adminIds(env: Env = process.env): ReadonlySet<number> {
	const ids = new Set<number>();
	for (const entry of (env.ADMIN_USER_IDS ?? '').split(',')) {
		const raw = entry.trim();
		if (!raw) continue;
		const id = parseUserId(raw);
		if (id === null) throw new AuthConfigError('ADMIN_USER_IDS has an invalid entry');
		ids.add(id);
	}
	return ids;
}

/** How many unexpired `oauth_state` rows may exist before sign-ins are refused. */
export function maxPendingStates(env: Env = process.env): number {
	const raw = env.AUTH_MAX_PENDING_STATES?.trim();
	const value = raw ? Number(raw) : DEFAULT_MAX_PENDING_STATES;
	if (!Number.isInteger(value) || value < 1) {
		throw new AuthConfigError('AUTH_MAX_PENDING_STATES must be a positive integer');
	}
	return value;
}

/** An OpenID Connect client: the provider's endpoints and our registration with it. */
export type OidcClient = {
	provider: 'google';
	/** Accepted `iss` values. */
	issuers: readonly string[];
	authorizationEndpoint: string;
	tokenEndpoint: string;
	jwksUri: string;
	clientId: string;
	clientSecret: string;
	redirectUri: string;
};

/** Google's endpoints (its discovery document); pinned, so no discovery request is made. */
export const GOOGLE_PROVIDER = {
	provider: 'google',
	issuers: ['https://accounts.google.com', 'accounts.google.com'],
	authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
	tokenEndpoint: 'https://oauth2.googleapis.com/token',
	jwksUri: 'https://www.googleapis.com/oauth2/v3/certs'
} as const;

export const GOOGLE_CALLBACK_PATH = '/auth/google/callback';
const CLIENT_ID = /^[A-Za-z0-9._-]{1,200}$/;

/** Whether Google sign-in is offered (the full configuration is checked at startup). */
export const googleEnabled = (env: Env = process.env): boolean =>
	Boolean(env.GOOGLE_CLIENT_ID?.trim());

/**
 * Google sign-in, or `null` when `GOOGLE_CLIENT_ID` is unset (the button is then hidden).
 * `GOOGLE_CLIENT_SECRET_FILE` names a file holding the client secret (never the secret itself
 * in the environment); `GOOGLE_REDIRECT_URL` must be `${ORIGIN}/auth/google/callback`, exactly
 * as registered with Google. Errors never echo a value.
 */
export function googleClient(env: Env = process.env): OidcClient | null {
	const clientId = env.GOOGLE_CLIENT_ID?.trim();
	if (!clientId) return null;
	if (!CLIENT_ID.test(clientId)) throw new AuthConfigError('GOOGLE_CLIENT_ID is malformed');
	const { origin } = deployment(env);
	let redirect: URL;
	try {
		redirect = new URL(env.GOOGLE_REDIRECT_URL?.trim() ?? '');
	} catch {
		throw new AuthConfigError('GOOGLE_REDIRECT_URL must be an absolute URL');
	}
	if (
		redirect.origin !== origin ||
		redirect.pathname !== GOOGLE_CALLBACK_PATH ||
		redirect.search ||
		redirect.hash
	) {
		throw new AuthConfigError(`GOOGLE_REDIRECT_URL must be ORIGIN + ${GOOGLE_CALLBACK_PATH}`);
	}
	const secretFile = env.GOOGLE_CLIENT_SECRET_FILE?.trim();
	let clientSecret = '';
	try {
		clientSecret = secretFile ? readFileSync(secretFile, 'utf8').trim() : '';
	} catch {
		// reported below, without the file's contents
	}
	if (!clientSecret) {
		throw new AuthConfigError('GOOGLE_CLIENT_SECRET_FILE must name a readable, non-empty file');
	}
	return { ...GOOGLE_PROVIDER, clientId, clientSecret, redirectUri: redirect.href };
}
