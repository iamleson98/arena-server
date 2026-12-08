import { error, type RequestEvent } from '@sveltejs/kit';
import { db } from '../../db/index.ts';
import { AuthConfigError, deployment } from '../config.ts';
import { cookieOptions } from '../cookies.ts';
import { clientKey } from '../ip.ts';
import { GLOBAL, takeAll, type RateLimiter } from '../rate-limit.ts';
import { logConfigFailure } from '../route.ts';
import { requireAdmin } from '../roles.ts';
import type { RotatedSession } from '../sessions.ts';
import { FRESH_CODE_FIELD } from '../../../admin-paths.ts';
import { adminSecretKeys, stepUpMs, type AdminSecretKeys } from './config.ts';
import { beginEnrol, completeEnrol, peekEnrol, type EnrolStarted } from './enrol.ts';
import { stepUpLimits } from './limits.ts';
import { stepUpLanding } from './redirect.ts';
import { verifyFreshCode, verifyStepUp } from './verify.ts';

/** What a step-up or enrolment page can tell the person; picked from this list, never request data. */
export type StepUpCode =
	| 'code_required'
	| 'invalid_code'
	| 'locked'
	| 'rate_limited'
	| 'not_enrolled'
	| 'already_enrolled'
	| 'expired'
	| 'session_gone'
	| 'unavailable'
	| 'bad_request';

export type StepUpFailure = {
	ok: false;
	status: number;
	code: StepUpCode;
	retryAfterSeconds?: number;
	/** Only `portal admin reset` unlocks the account. */
	permanent?: boolean;
};

type AdminEvent = Pick<RequestEvent, 'locals' | 'cookies' | 'getClientAddress'>;
type FreshCodeEvent = AdminEvent & Pick<RequestEvent, 'route'>;

const STATUS: Record<StepUpCode, number> = {
	code_required: 400,
	invalid_code: 400,
	bad_request: 400,
	session_gone: 401,
	already_enrolled: 409,
	not_enrolled: 409,
	expired: 410,
	locked: 429,
	rate_limited: 429,
	unavailable: 503
};

const failure = (
	code: StepUpCode,
	more: { retryAfterSeconds?: number; permanent?: boolean } = {}
): StepUpFailure => ({
	ok: false,
	status: STATUS[code],
	code,
	...(more.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: more.retryAfterSeconds }),
	...(more.permanent ? { permanent: true } : {})
});

type Context = {
	lichessId: string;
	sessionId: string;
	accessEmail: string | null;
	now: number;
	key: Buffer;
	previousKey?: Buffer;
	verifiedForMs: number;
	setSession: (rotated: RotatedSession) => void;
	/** The attempt locked the account and ended the session: forget the cookie too. */
	dropSession: () => void;
};

/**
 * Shared prologue of the three POST actions: the caller is an admin (no step-up needed, that is
 * what is being earned), the deployment is configured, the client address is known and the rate
 * limits (address, account, route) have a token left. A failure is returned, never thrown.
 */
function prepare(
	event: AdminEvent,
	limiters: { ip: RateLimiter; user: RateLimiter; global: RateLimiter },
	now: number
): Context | StepUpFailure {
	const user = requireAdmin(event, { stepUp: false }, now);
	const session = event.locals.session;
	if (!session) return failure('session_gone');
	let config: ReturnType<typeof deployment>;
	let keys: AdminSecretKeys;
	let verifiedForMs: number;
	try {
		config = deployment();
		keys = adminSecretKeys();
		verifiedForMs = stepUpMs();
	} catch (cause) {
		if (!(cause instanceof AuthConfigError)) throw cause;
		logConfigFailure(event.locals.requestId, cause);
		return failure('unavailable');
	}
	const caller = clientKey(event, config.secureCookies);
	if (caller === null) return failure('bad_request');
	const limit = takeAll(
		[
			[limiters.ip, caller],
			[limiters.user, user.lichessId],
			[limiters.global, GLOBAL]
		],
		now
	);
	if (!limit.ok) return failure('rate_limited', { retryAfterSeconds: limit.retryAfterSeconds });
	return {
		lichessId: user.lichessId,
		sessionId: session.id,
		accessEmail: event.locals.accessEmail,
		now,
		key: keys.current,
		previousKey: keys.previous,
		verifiedForMs,
		dropSession: () => event.cookies.delete(config.cookieNames.session, cookieOptions(config)),
		// the cookie is re-set only here: the rotated session has a new token, same absolute limit
		setSession: (rotated) =>
			event.cookies.set(
				config.cookieNames.session,
				rotated.token,
				cookieOptions(config, rotated.maxAgeSeconds)
			)
	};
}

const isFailure = (value: Context | StepUpFailure): value is StepUpFailure => 'ok' in value;

/** `POST /admin/verify`: a code in, a rotated session with a fresh step-up out. */
export function attemptStepUp(
	event: AdminEvent,
	input: { code: string; returnTo: unknown },
	now: number = Date.now()
): { ok: true; location: string } | StepUpFailure {
	const context = prepare(
		event,
		{
			ip: stepUpLimits.verifyIp,
			user: stepUpLimits.verifyUser,
			global: stepUpLimits.verifyGlobal
		},
		now
	);
	if (isFailure(context)) return context;
	const result = verifyStepUp(db(), { ...context, code: input.code });
	if (!result.ok) {
		if (result.sessionRevoked) context.dropSession();
		return failure(result.reason, result);
	}
	context.setSession(result.session);
	return { ok: true, location: stepUpLanding(input.returnTo) };
}

/** `POST /admin/enrol` with the CLI code: the secret to show once, plus the sealed pending blob. */
export function attemptBeginEnrol(
	event: AdminEvent,
	input: { code: string; issuer: string },
	now: number = Date.now()
): ({ ok: true } & EnrolStarted) | StepUpFailure {
	const context = prepare(
		event,
		{
			ip: stepUpLimits.enrolIp,
			user: stepUpLimits.enrolUser,
			global: stepUpLimits.enrolGlobal
		},
		now
	);
	if (isFailure(context)) return context;
	const result = beginEnrol(db(), { ...context, code: input.code, issuer: input.issuer });
	return result.ok ? result : failure(result.reason);
}

/** `POST /admin/enrol` with the pending blob and the first code: stores the TOTP, rotates the session. */
export function attemptCompleteEnrol(
	event: AdminEvent,
	input: { pending: string; code: string; returnTo: unknown; issuer: string },
	now: number = Date.now()
): { ok: true; location: string } | (StepUpFailure & { started: EnrolStarted | null }) {
	const context = prepare(
		event,
		{
			ip: stepUpLimits.enrolIp,
			user: stepUpLimits.enrolUser,
			global: stepUpLimits.enrolGlobal
		},
		now
	);
	if (isFailure(context)) return { ...context, started: null };
	const result = completeEnrol(db(), { ...context, pending: input.pending, code: input.code });
	if (!result.ok) {
		// a wrong first code: the page shows the same secret again so the person can retry
		const started =
			result.reason === 'invalid_code'
				? peekEnrol({ ...context, pending: input.pending, issuer: input.issuer })
				: null;
		return { ...failure(result.reason), started };
	}
	context.setSession(result.session);
	return { ok: true, location: stepUpLanding(input.returnTo) };
}

const FRESH_CODE_MESSAGES: Record<StepUpCode, string> = {
	code_required: 'Enter your authenticator code to confirm this action',
	invalid_code: 'That code is wrong or already used',
	locked: 'Too many wrong codes: the account is locked',
	rate_limited: 'Too many attempts',
	not_enrolled: 'No authenticator is enrolled',
	already_enrolled: 'Already enrolled',
	expired: 'Expired',
	session_gone: 'Sign in again',
	unavailable: 'Verification is unavailable',
	bad_request: 'Bad request'
};

/**
 * For an irreversible prize action (finalise, publish the podium, disqualify, revoke a trophy):
 * on top of `requireAdmin({ stepUp: true })` the form must carry a CURRENT authenticator code in
 * the field `stepUpCode`, checked here, in the same action, with the step-up's counters, lockout
 * and replay block (the step is spent, so one code authorises one action). Nothing is rotated.
 * Call it first in the action, before any change; it throws (never returns a failure) so that an
 * enhanced form receives SvelteKit's `{type:'error'}` with a `code` the UI maps:
 * `code_required`, `invalid_code`, `locked`, `rate_limited`, `unavailable`. `purpose` names the
 * action in the audit row (default: the route id); the action's own audit row is still its own.
 */
export function requireFreshCode(
	event: FreshCodeEvent,
	form: FormData,
	purpose: string = event.route.id ?? 'unknown',
	now: number = Date.now()
): void {
	requireAdmin(event, { stepUp: true }, now);
	const raw = form.get(FRESH_CODE_FIELD);
	const code = typeof raw === 'string' ? raw.replace(/\s+/g, '') : '';
	const refuse = (failed: StepUpFailure): never =>
		error(failed.status, {
			message: FRESH_CODE_MESSAGES[failed.code],
			code: failed.code,
			...(failed.retryAfterSeconds === undefined
				? {}
				: { retryAfterSeconds: failed.retryAfterSeconds })
		});
	if (!/^\d{6}$/.test(code)) refuse(failure('code_required'));
	const context = prepare(
		event,
		{
			ip: stepUpLimits.verifyIp,
			user: stepUpLimits.verifyUser,
			global: stepUpLimits.verifyGlobal
		},
		now
	);
	if (isFailure(context)) refuse(context);
	const result = verifyFreshCode(db(), { ...(context as Context), code, purpose });
	if (!result.ok) {
		if (result.sessionRevoked) (context as Context).dropSession();
		refuse(failure(result.reason, result));
	}
}
