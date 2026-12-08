/** The environment is wrong for sign-in; callers answer 503 and never echo the detail. */
export class AuthConfigError extends Error {
	override readonly name = 'AuthConfigError';
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const DEFAULT_MAX_PENDING_STATES = 20_000;
/** Lichess ids (lowercase usernames); also the shape every `ADMIN_LICHESS_IDS` entry must have. */
export const LICHESS_ID = /^[a-z0-9][a-z0-9_-]{1,29}$/;

export type Env = Readonly<Record<string, string | undefined>>;

export type Deployment = {
	/** `ORIGIN` normalised (scheme, host, port; no path, no trailing slash). */
	origin: string;
	secureCookies: boolean;
	cookieNames: { session: string; oauth: string };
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
			cookieNames: { session: 'dev-session', oauth: 'dev-oauth' }
		};
	}
	if (url.protocol !== 'https:') throw new AuthConfigError('ORIGIN must be https');
	return {
		origin: url.origin,
		secureCookies: true,
		cookieNames: { session: '__Host-session', oauth: '__Host-oauth' }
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

export type OAuthSettings = {
	clientId: string;
	/** Lichess base URL without a trailing slash. */
	lichessBase: string;
	redirectUri: string;
	/** `LICHESS_USER_AGENT`: Lichess asks clients to identify themselves. */
	userAgent?: string;
	/** Sign-ins are refused above this many unexpired `oauth_state` rows (`AUTH_MAX_PENDING_STATES`). */
	maxPendingStates: number;
};

/** `redirect_uri` is `${ORIGIN}/auth/callback` exactly; the Lichess host must be https. */
export function oauthSettings(env: Env = process.env): OAuthSettings {
	const { origin, secureCookies } = deployment(env);
	const clientId = env.LICHESS_CLIENT_ID?.trim();
	if (!clientId) throw new AuthConfigError('LICHESS_CLIENT_ID is not set');
	const base = (env.LICHESS_BASE_URL ?? 'https://lichess.org').replace(/\/+$/, '');
	if (secureCookies && !base.startsWith('https://')) {
		throw new AuthConfigError('LICHESS_BASE_URL must be https');
	}
	const rawMax = env.AUTH_MAX_PENDING_STATES?.trim();
	const maxPendingStates = rawMax ? Number(rawMax) : DEFAULT_MAX_PENDING_STATES;
	if (!Number.isInteger(maxPendingStates) || maxPendingStates < 1) {
		throw new AuthConfigError('AUTH_MAX_PENDING_STATES must be a positive integer');
	}
	return {
		clientId,
		lichessBase: base,
		redirectUri: `${origin}/auth/callback`,
		userAgent: env.LICHESS_USER_AGENT?.trim() || undefined,
		maxPendingStates
	};
}

/**
 * Lowercase Lichess ids allowed to hold admin permissions (`ADMIN_LICHESS_IDS`, comma
 * separated). An entry that is not a Lichess id is an error, never silently skipped.
 */
export function adminIds(env: Env = process.env): ReadonlySet<string> {
	const ids = (env.ADMIN_LICHESS_IDS ?? '')
		.split(',')
		.map((id) => id.trim().toLowerCase())
		.filter(Boolean);
	for (const id of ids) {
		if (!LICHESS_ID.test(id))
			throw new AuthConfigError('ADMIN_LICHESS_IDS has an invalid entry');
	}
	return new Set(ids);
}
