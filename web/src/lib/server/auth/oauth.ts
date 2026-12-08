import { and, count, eq, gt, inArray, isNull, lte } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/connection.ts';
import { oauthState, user } from '../db/schema.ts';
import { logger } from '../http/logger.ts';
import { Lane } from '../lichess/lane.ts';
import { UserProfile } from '../lichess/schemas.ts';
import { requestProfileRecheck } from '../sync/jobs/userProfiles.ts';
import { LICHESS_ID, type OAuthSettings } from './config.ts';
import { openSecret, pkceChallenge, randomToken, sealSecret, sha256Hex } from './crypto.ts';
import { UpstreamError, lichessRequest } from './lichess-http.ts';
import { safeReturnTo } from './return-to.ts';
import { createSession, revokeAllSessions, type Conn } from './sessions.ts';

/** A pending sign-in lives this long and works once. */
export const OAUTH_STATE_TTL_MS = 10 * 60_000;
/** Expired `oauth_state` rows removed per sign-in start: bounded work, never a table scan. */
export const PURGE_BATCH = 500;
/** Sign-ins talking to Lichess at once, process-wide: more are refused, not queued. */
export const MAX_IN_FLIGHT = 2;

/** What the error page can say; chosen from a fixed list, never from request data. */
export const AUTH_FAILURES = [
	'invalid_request',
	'state_invalid',
	'access_denied',
	'lichess_unavailable',
	'account_refused',
	'not_configured'
] as const;
export type AuthFailure = (typeof AUTH_FAILURES)[number];

const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
const CODE = /^[\w.~-]{1,512}$/;

const TokenResponse = z.object({ access_token: z.string().min(1) });

let inFlight = 0;

const lichessHeaders = (settings: OAuthSettings, extra: Record<string, string> = {}) => ({
	accept: 'application/json',
	...(settings.userAgent ? { 'user-agent': settings.userAgent } : {}),
	...extra
});

/**
 * Starts a sign-in: stores a hashed `state` row (10 minute TTL, single use) whose PKCE verifier
 * is sealed under a secret that only the browser cookie holds, and returns the Lichess
 * authorize URL plus that cookie secret (`binder`). Returns `null` when too many sign-ins are
 * pending (`settings.maxPendingStates`). Expired rows are purged in batches of `PURGE_BATCH`
 * through the `expires_at` index.
 */
export function beginLogin(
	conn: Conn,
	settings: OAuthSettings,
	input: { returnTo: unknown; now: number }
): { authorizeUrl: string; binder: string } | null {
	conn.delete(oauthState)
		.where(
			inArray(
				oauthState.state,
				conn
					.select({ state: oauthState.state })
					.from(oauthState)
					.where(lte(oauthState.expiresAt, input.now))
					.limit(PURGE_BATCH)
			)
		)
		.run();
	const pending =
		conn
			.select({ rows: count() })
			.from(oauthState)
			.where(gt(oauthState.expiresAt, input.now))
			.get()?.rows ?? 0;
	if (pending >= settings.maxPendingStates) return null;

	const state = randomToken(32);
	const verifier = randomToken(32);
	const binder = randomToken(32);
	const stateHash = sha256Hex(state);
	conn.insert(oauthState)
		.values({
			state: stateHash,
			verifier: sealSecret(verifier, binder, stateHash),
			redirectTo: safeReturnTo(input.returnTo),
			createdAt: input.now,
			expiresAt: input.now + OAUTH_STATE_TTL_MS
		})
		.run();
	const url = new URL('/oauth', settings.lichessBase);
	url.search = new URLSearchParams({
		response_type: 'code',
		client_id: settings.clientId,
		redirect_uri: settings.redirectUri,
		code_challenge_method: 'S256',
		code_challenge: pkceChallenge(verifier),
		state
	}).toString();
	return { authorizeUrl: url.toString(), binder };
}

/**
 * Consumes a pending sign-in. A well-formed state with a live row is burned (marked used, the
 * sealed verifier scrubbed) by one conditional UPDATE before the browser binding is checked, so
 * it works at most once and a callback from the wrong browser ends that sign-in for good. The
 * binding itself is the cookie secret opening the sealed verifier.
 */
function claimState(
	conn: Conn,
	state: string,
	binder: string | null,
	now: number
): { verifier: string; redirectTo: string } | null {
	const stateHash = sha256Hex(state);
	const row = conn.select().from(oauthState).where(eq(oauthState.state, stateHash)).get();
	if (!row || row.usedAt !== null || row.expiresAt <= now) return null;
	const claimed = conn
		.update(oauthState)
		.set({ usedAt: now, verifier: '' })
		.where(and(eq(oauthState.state, stateHash), isNull(oauthState.usedAt)))
		.run();
	if (claimed.changes !== 1) return null;
	const verifier = openSecret(row.verifier, binder ?? '', stateHash);
	return verifier === null ? null : { verifier, redirectTo: row.redirectTo };
}

async function exchangeCode(
	fetchImpl: typeof fetch,
	settings: OAuthSettings,
	code: string,
	verifier: string
): Promise<string> {
	const body = new URLSearchParams({
		grant_type: 'authorization_code',
		code,
		code_verifier: verifier,
		redirect_uri: settings.redirectUri,
		client_id: settings.clientId
	}).toString();
	const json = await lichessRequest(fetchImpl, `${settings.lichessBase}/api/token`, {
		method: 'POST',
		headers: lichessHeaders(settings, { 'content-type': 'application/x-www-form-urlencoded' }),
		body
	});
	const parsed = TokenResponse.safeParse(json);
	if (!parsed.success) throw new UpstreamError('parse');
	return parsed.data.access_token;
}

/** A Lichess account: the id is the lowercase username and has the shape of a Lichess id. */
async function readAccount(
	fetchImpl: typeof fetch,
	settings: OAuthSettings,
	token: string
): Promise<UserProfile> {
	const json = await lichessRequest(fetchImpl, `${settings.lichessBase}/api/account`, {
		method: 'GET',
		headers: lichessHeaders(settings, { authorization: `Bearer ${token}` })
	});
	const parsed = UserProfile.safeParse(json);
	if (!parsed.success) throw new UpstreamError('parse');
	const id = parsed.data.id.toLowerCase();
	if (!LICHESS_ID.test(id) || parsed.data.username.toLowerCase() !== id) {
		throw new UpstreamError('parse');
	}
	return { ...parsed.data, id };
}

/** Revokes the player token (`DELETE /api/token`); a failure is logged without the token. */
async function revokeToken(
	fetchImpl: typeof fetch,
	settings: OAuthSettings,
	token: string
): Promise<void> {
	try {
		await lichessRequest(fetchImpl, `${settings.lichessBase}/api/token`, {
			method: 'DELETE',
			headers: lichessHeaders(settings, { authorization: `Bearer ${token}` })
		});
	} catch (error) {
		reportUpstream(error, 'could not revoke the player token');
	}
}

/** Logs a failed Lichess call (kind and status only) and feeds a 429 into the lane's pause. */
function reportUpstream(error: unknown, message: string): void {
	const kind = error instanceof UpstreamError ? error.kind : 'unknown';
	const status = error instanceof UpstreamError ? error.status : undefined;
	logger.warn({ kind, status }, message);
	if (error instanceof UpstreamError && status === 429) {
		Lane.current?.reportRateLimited(error.retryAfterMs);
	}
}

/** True while sign-in calls to Lichess are not allowed (the lane is paused after a 429). */
export const lichessPaused = (): boolean => Lane.current?.isPaused() ?? false;

export type LoginInput = {
	code: string | null;
	state: string | null;
	/** Lichess's `error` query parameter (the player pressed "deny", say). */
	error: string | null;
	/** The `__Host-oauth` cookie value. */
	binder: string | null;
	userAgent: string | null;
	now: number;
};

export type LoginResult =
	| { ok: true; token: string; maxAgeSeconds: number; redirectTo: string }
	| { ok: false; reason: AuthFailure };

const refuse = (reason: AuthFailure): LoginResult => ({ ok: false, reason });

/**
 * Finishes a sign-in: verifies the state and browser binding, trades the code for a token,
 * reads `/api/account`, revokes the token right away (whatever the read did), and opens a
 * session. Login never writes `disabled` or `tos_violation`: an account that Lichess shows as
 * flagged, or that is already flagged here, is refused, its sessions are revoked and a profile
 * re-check is queued, so only the sync job (with its flag report and recompute) changes flags.
 * At most `MAX_IN_FLIGHT` sign-ins talk to Lichess at once and none while the lane is paused.
 */
export async function completeLogin(
	db: Db,
	settings: OAuthSettings,
	admins: ReadonlySet<string>,
	input: LoginInput,
	fetchImpl: typeof fetch
): Promise<LoginResult> {
	if (input.error !== null) {
		return refuse(input.error === 'access_denied' ? 'access_denied' : 'invalid_request');
	}
	const { code, state, now } = input;
	if (code === null || state === null || !CODE.test(code) || !OPAQUE.test(state)) {
		return refuse('invalid_request');
	}
	if (inFlight >= MAX_IN_FLIGHT || lichessPaused()) return refuse('lichess_unavailable');

	inFlight += 1;
	try {
		const claim = claimState(db, state, input.binder, now);
		if (claim === null) return refuse('state_invalid');

		let account: UserProfile;
		try {
			const token = await exchangeCode(fetchImpl, settings, code, claim.verifier);
			try {
				account = await readAccount(fetchImpl, settings, token);
			} finally {
				await revokeToken(fetchImpl, settings, token);
			}
		} catch (error) {
			reportUpstream(error, 'lichess sign-in call failed');
			return refuse('lichess_unavailable');
		}

		const opened = db.transaction((tx) => {
			const known = tx
				.select({ disabled: user.disabled, tosViolation: user.tosViolation })
				.from(user)
				.where(eq(user.lichessId, account.id))
				.get();
			if (
				account.disabled === true ||
				account.tosViolation === true ||
				known?.disabled ||
				known?.tosViolation
			) {
				if (known) {
					revokeAllSessions(tx, account.id);
					requestProfileRecheck(tx, account.id, now);
				}
				return null;
			}
			tx.insert(user)
				.values({
					lichessId: account.id,
					username: account.username,
					title: account.title ?? null,
					createdAtLichess: account.createdAt ?? null,
					createdAt: now
				})
				.onConflictDoUpdate({
					target: user.lichessId,
					set: {
						username: account.username,
						title: account.title ?? null,
						...(account.createdAt === undefined
							? {}
							: { createdAtLichess: account.createdAt })
					}
				})
				.run();
			return createSession(tx, {
				userId: account.id,
				admin: admins.has(account.id),
				userAgent: input.userAgent,
				now
			});
		});
		if (opened === null) return refuse('account_refused');
		return {
			ok: true,
			token: opened.token,
			maxAgeSeconds: opened.maxAgeSeconds,
			redirectTo: claim.redirectTo
		};
	} finally {
		inFlight -= 1;
	}
}
