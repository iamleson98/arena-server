import { AuthConfigError, parseUserId, type Env } from '../config.ts';

export type AccessSettings =
	| { mode: 'off'; reason: 'explicit' | 'not-configured' }
	| { mode: 'off'; reason: 'temporary'; until: number }
	| { mode: 'on'; teamDomain: string; aud: string; allowServiceTokens: boolean };

/** A DNS name with at least two labels, no scheme, port or path (the Access team domain). */
const HOSTNAME =
	/^(?=.{4,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const AUDIENCE = /^[A-Za-z0-9._-]{8,256}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The longest window the Access gate may be switched off for (at start-up). */
export const GATE_OFF_MAX_MS = 24 * 3_600_000;

/** `NODE_ENV=production` or an https `ORIGIN`: the same test `assertStartup` applies. */
export const isProductionLike = (env: Env): boolean =>
	env.NODE_ENV === 'production' || /^https:/i.test(env.ORIGIN ?? '');

/**
 * The Cloudflare Access gate on `/admin/**` (ARCHITECTURE section 7, DECISIONS D-13 and D-31): an
 * independent second gate, so a stolen session cookie is not enough to reach the admin console.
 *
 * - `ACCESS_TEAM_DOMAIN` (`<team>.cloudflareaccess.com`) and `ACCESS_AUD` (the application's
 *   audience tag) both set: the gate is on, in any environment. A JWT without an `email` (a
 *   service token) is refused unless `ADMIN_ACCESS_ALLOW_SERVICE_TOKENS=true`.
 * - Production-like and neither set: a configuration error. `ADMIN_ACCESS_GATE=off` is refused in
 *   production; the one escape hatch is `ADMIN_ACCESS_GATE_OFF_UNTIL=<ISO time>`: off until then
 *   (at start-up the time may be at most 24 h ahead; an audit row is written at boot), and a
 *   time that has passed is an error, not a quiet return to "on".
 * - Otherwise (a dev server without the variables): off. `ADMIN_ACCESS_GATE=off` works there.
 * Only one of the two variables is always an error.
 */
export function accessGateSettings(
	env: Env = process.env,
	now: number = Date.now()
): AccessSettings {
	const production = isProductionLike(env);
	const switchValue = env.ADMIN_ACCESS_GATE?.trim().toLowerCase() ?? '';
	if (switchValue !== '' && switchValue !== 'off') {
		throw new AuthConfigError('ADMIN_ACCESS_GATE must be "off" or unset');
	}
	if (switchValue === 'off' && production) {
		throw new AuthConfigError(
			'ADMIN_ACCESS_GATE=off is refused in production (use ADMIN_ACCESS_GATE_OFF_UNTIL for a short window)'
		);
	}
	const serviceTokens = env.ADMIN_ACCESS_ALLOW_SERVICE_TOKENS?.trim().toLowerCase() ?? '';
	if (serviceTokens !== '' && serviceTokens !== 'true' && serviceTokens !== 'false') {
		throw new AuthConfigError('ADMIN_ACCESS_ALLOW_SERVICE_TOKENS must be "true" or "false"');
	}

	const untilRaw = env.ADMIN_ACCESS_GATE_OFF_UNTIL?.trim() ?? '';
	if (untilRaw !== '') {
		const until = ISO_TIME.test(untilRaw) ? Date.parse(untilRaw) : Number.NaN;
		if (Number.isNaN(until)) {
			throw new AuthConfigError(
				'ADMIN_ACCESS_GATE_OFF_UNTIL must be an ISO time such as 2026-11-18T18:00:00Z'
			);
		}
		if (until <= now) {
			throw new AuthConfigError('ADMIN_ACCESS_GATE_OFF_UNTIL has passed: remove it');
		}
		return { mode: 'off', reason: 'temporary', until };
	}
	if (switchValue === 'off') return { mode: 'off', reason: 'explicit' };

	const teamDomain = env.ACCESS_TEAM_DOMAIN?.trim().toLowerCase() ?? '';
	const aud = env.ACCESS_AUD?.trim() ?? '';
	if (teamDomain === '' && aud === '') {
		if (production) {
			throw new AuthConfigError(
				'ACCESS_AUD and ACCESS_TEAM_DOMAIN must be set (Cloudflare Access is the second gate on /admin/**)'
			);
		}
		return { mode: 'off', reason: 'not-configured' };
	}
	if (teamDomain === '' || aud === '') {
		throw new AuthConfigError('ACCESS_AUD and ACCESS_TEAM_DOMAIN must be set together');
	}
	if (!HOSTNAME.test(teamDomain)) {
		throw new AuthConfigError(
			'ACCESS_TEAM_DOMAIN must be a host name such as team.cloudflareaccess.com'
		);
	}
	if (!AUDIENCE.test(aud)) {
		throw new AuthConfigError('ACCESS_AUD is not an application audience tag');
	}
	return { mode: 'on', teamDomain, aud, allowServiceTokens: serviceTokens === 'true' };
}

/**
 * `ADMIN_ACCESS_EMAILS`: `userId=email` pairs, comma separated. When set (and the gate is on),
 * an admin must come through Cloudflare Access as that very email, so a second person with
 * Access to the application cannot use someone else's admin session. Every `ADMIN_USER_IDS`
 * entry must have one. `undefined` when unset.
 */
export function accessEmails(
	env: Env = process.env,
	admins: ReadonlySet<number>
): ReadonlyMap<number, string> | undefined {
	const raw = env.ADMIN_ACCESS_EMAILS?.trim() ?? '';
	if (raw === '') return undefined;
	const map = new Map<number, string>();
	for (const entry of raw.split(',')) {
		const [rawId, email, ...rest] = entry.split('=').map((part) => part.trim().toLowerCase());
		const id = rawId ? parseUserId(rawId) : null;
		if (id === null || !email || rest.length > 0 || !EMAIL.test(email)) {
			throw new AuthConfigError(
				'ADMIN_ACCESS_EMAILS has an invalid entry (expected userid=email)'
			);
		}
		if (map.has(id)) throw new AuthConfigError('ADMIN_ACCESS_EMAILS lists an id twice');
		if (!admins.has(id))
			throw new AuthConfigError('ADMIN_ACCESS_EMAILS lists an id that is not an admin');
		map.set(id, email);
	}
	const missing = [...admins].filter((id) => !map.has(id));
	if (missing.length > 0) {
		throw new AuthConfigError('ADMIN_ACCESS_EMAILS must list every ADMIN_USER_IDS entry');
	}
	return map;
}
