import { logger } from '../http/logger.ts';
import {
	GATE_OFF_MAX_MS,
	accessEmails,
	accessGateSettings,
	isProductionLike
} from './access/settings.ts';
import { mailSettings } from '../mail/config.ts';
import {
	AuthConfigError,
	adminIds,
	deployment,
	googleClient,
	maxPendingStates,
	type Env
} from './config.ts';
import { adminSecretKeys, stepUpMs } from './stepup/config.ts';
import { ticketKeys } from '../ticket/keys.ts';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
const REQUIRED_ADDRESS_HEADER = 'cf-connecting-ip';

/**
 * Refuses to start a production-like process (NODE_ENV=production, or an https ORIGIN) that
 * is not the supported shape of DECISIONS D-21: listening on loopback only, the client address
 * taken from `CF-Connecting-IP`, no `X-Forwarded-For` depth, ORIGIN already in normalised form.
 * Anything else lets a client spoof its address (rate limits, bans) or reach the app directly.
 * Account mail needs SMTP (`MAIL_TRANSPORT=smtp`); Google sign-in, when `GOOGLE_CLIENT_ID` is
 * set, needs its secret file and the exact redirect URL. The admin console needs its own secrets as well: `ADMIN_SECRET_KEY` (seals TOTP secrets), a
 * valid `ADMIN_STEPUP_MINUTES` (at most 5), and the Cloudflare Access settings (`ACCESS_AUD`,
 * `ACCESS_TEAM_DOMAIN`). `ADMIN_ACCESS_GATE=off` is refused in production; the only way to run
 * without that second gate is `ADMIN_ACCESS_GATE_OFF_UNTIL` (at most 24 h ahead), which logs a
 * warning here and an audit row at boot. Play needs the arena ticket keys (`ARENA_TICKET_KID`,
 * `ARENA_TICKET_KEY_FILE`, `DEVICE_HASH_KEY_FILE`, files of mode 0600).
 */
export function assertStartup(env: Env = process.env, now: number = Date.now()): void {
	if (!isProductionLike(env)) return;
	const problems: string[] = [];
	const check = (run: () => unknown) => {
		try {
			run();
		} catch (error) {
			if (!(error instanceof AuthConfigError)) throw error;
			problems.push(error.message);
		}
	};
	if (!LOOPBACK_HOSTS.has((env.HOST ?? '').trim().toLowerCase())) {
		problems.push('HOST must be a loopback address (cloudflared is the only way in)');
	}
	if ((env.ADDRESS_HEADER ?? '').trim().toLowerCase() !== REQUIRED_ADDRESS_HEADER) {
		problems.push('ADDRESS_HEADER must be CF-Connecting-IP');
	}
	if (env.XFF_DEPTH?.trim()) problems.push('XFF_DEPTH must be unset');
	check(() => {
		if (env.ORIGIN !== deployment(env).origin) {
			problems.push(
				'ORIGIN must be the bare origin (scheme and host, no path or trailing slash)'
			);
		}
		maxPendingStates(env);
		googleClient(env);
		adminIds(env);
	});
	check(() => mailSettings(env));
	check(() => adminSecretKeys(env));
	check(() => stepUpMs(env));
	check(() => ticketKeys(env));
	check(() => {
		const access = accessGateSettings(env, now);
		if (access.mode === 'off' && access.reason === 'temporary') {
			if (access.until - now > GATE_OFF_MAX_MS) {
				throw new AuthConfigError(
					'ADMIN_ACCESS_GATE_OFF_UNTIL may be at most 24 hours ahead'
				);
			}
			logger.warn(
				{ until: new Date(access.until).toISOString() },
				'ADMIN_ACCESS_GATE_OFF_UNTIL: /admin/** has NO Cloudflare Access gate until then; a stolen session cookie is the only barrier before the step-up'
			);
		}
		if (access.mode === 'on') accessEmails(env, adminIds(env));
	});
	if (problems.length > 0) throw new AuthConfigError(`refusing to start: ${problems.join('; ')}`);
}
