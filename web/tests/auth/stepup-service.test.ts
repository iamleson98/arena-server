import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/lib/server/auth/crypto.ts';
import { isStepUpFresh } from '../../src/lib/server/auth/roles.ts';
import { resolveSession, rotateSession } from '../../src/lib/server/auth/sessions.ts';
import { beginEnrol, completeEnrol, peekEnrol } from '../../src/lib/server/auth/stepup/enrol.ts';
import { openTotpSecret } from '../../src/lib/server/auth/stepup/secret-box.ts';
import {
	LOCKOUT_MS,
	MAX_FAILURES,
	consumeEnrolCode,
	formatEnrolCode,
	issueEnrolCode,
	normalizeEnrolCode
} from '../../src/lib/server/auth/stepup/store.ts';
import { base32Decode } from '../../src/lib/server/auth/stepup/base32.ts';
import { hotp, stepAt } from '../../src/lib/server/auth/stepup/totp.ts';
import { verifyFreshCode, verifyStepUp } from '../../src/lib/server/auth/stepup/verify.ts';
import { auditAdminAuth } from '../../src/lib/server/auth/stepup/audit.ts';
import {
	LOCKOUT_WINDOW_MS,
	MAX_LOCKOUTS,
	PERMANENT_LOCK,
	lockoutSummary
} from '../../src/lib/server/auth/stepup/lockouts.ts';
import { sealTotpSecret } from '../../src/lib/server/auth/stepup/secret-box.ts';
import type { Db } from '../../src/lib/server/db/connection.ts';
import { adminEnrolCode, adminTotp, session } from '../../src/lib/server/db/schema.ts';
import { memoryDb, seedUser } from './harness.ts';
import {
	HOUR,
	KEY,
	MINUTE,
	SECRET,
	STEP_UP_MS,
	T0,
	adminSession,
	auditActions,
	auditRows,
	codeAt,
	enrolAdmin,
	sessionRow
} from './stepup-fixture.ts';

const ADMINS: ReadonlySet<string> = new Set(['boss', 'admin1']);
const EMAIL = 'boss@example.org';

let db: Db;
beforeEach(() => {
	db = memoryDb();
});

const verify = (
	sessionId: string,
	code: string,
	now: number,
	overrides: Partial<Parameters<typeof verifyStepUp>[1]> = {}
) =>
	verifyStepUp(db, {
		lichessId: 'boss',
		sessionId,
		code,
		accessEmail: EMAIL,
		now,
		key: KEY,
		verifiedForMs: STEP_UP_MS,
		...overrides
	});

const totp = () => db.select().from(adminTotp).where(eq(adminTotp.userId, 'boss')).get();

describe('step-up verification', () => {
	it('accepts a valid code, rotates the session and audits the success', () => {
		enrolAdmin(db);
		const old = adminSession(db);
		const now = T0 + 5 * MINUTE;
		const result = verify(old.id, codeAt(now), now);
		if (!result.ok) throw new Error(result.reason);

		expect(result.verifiedUntil).toBe(now + STEP_UP_MS);
		// the old row is gone, so the token that was stolen before the step-up is worth nothing
		expect(sessionRow(db, old.id)).toBeUndefined();
		expect(
			resolveSession(db, old.token, ADMINS, now, { slide: true, adminPath: true })
		).toEqual({
			status: 'invalid'
		});
		const fresh = resolveSession(db, result.session.token, ADMINS, now, {
			slide: true,
			adminPath: true
		});
		if (fresh.status !== 'valid') throw new Error('the rotated session must be valid');
		expect(fresh.session.adminVerifiedUntil).toBe(now + STEP_UP_MS);
		expect(isStepUpFresh(fresh.session, now)).toBe(true);
		expect(result.session.token).not.toBe(old.token);

		expect(totp()).toMatchObject({ lastStep: stepAt(now), failedCount: 0, lockedUntil: null });
		const [row] = auditRows(db);
		expect(row).toMatchObject({
			actor: 'boss',
			action: 'admin.stepup.success',
			target: 'boss',
			payload: { accessEmail: EMAIL, verifiedUntil: now + STEP_UP_MS }
		});
	});

	it('does not extend the session: creation time and absolute expiry carry over', () => {
		enrolAdmin(db);
		const old = adminSession(db);
		const before = sessionRow(db, old.id);
		const now = T0 + 30 * MINUTE;
		const result = verify(old.id, codeAt(now), now);
		if (!result.ok) throw new Error(result.reason);
		const after = sessionRow(db, sha256Hex(result.session.token));
		expect(after).toMatchObject({
			createdAt: before?.createdAt,
			expiresAt: before?.expiresAt,
			userAgent: 'ua',
			userId: 'boss'
		});
		expect(after?.lastSeenAt).toBe(now);
		expect(result.session.maxAgeSeconds).toBe((8 * HOUR - 30 * MINUTE) / 1000);
	});

	it('caps the step-up at the absolute expiry of the session', () => {
		enrolAdmin(db);
		const old = adminSession(db);
		const now = T0 + 8 * HOUR - 3 * MINUTE;
		const result = verify(old.id, codeAt(now), now);
		if (!result.ok) throw new Error(result.reason);
		expect(result.verifiedUntil).toBe(T0 + 8 * HOUR);
	});

	it('lets the step-up lapse on schedule, and the 1 h idle and 8 h absolute limits still hold', () => {
		enrolAdmin(db);
		const old = adminSession(db);
		const now = T0 + 5 * MINUTE;
		const result = verify(old.id, codeAt(now), now);
		if (!result.ok) throw new Error(result.reason);
		const read = (at: number, adminPath = true) =>
			resolveSession(db, result.session.token, ADMINS, at, { slide: true, adminPath });

		const stillValid = read(now + STEP_UP_MS - 1);
		if (stillValid.status !== 'valid') throw new Error('valid');
		expect(isStepUpFresh(stillValid.session, now + STEP_UP_MS - 1)).toBe(true);
		const lapsed = read(now + STEP_UP_MS);
		if (lapsed.status !== 'valid') throw new Error('the session itself is still live');
		expect(isStepUpFresh(lapsed.session, now + STEP_UP_MS)).toBe(false);

		// only /admin/** requests count as activity: 61 minutes of public browsing ends it
		expect(read(now + STEP_UP_MS + 61 * MINUTE, false).status).toBe('invalid');
	});

	it('ends a stepped-up session at 8 hours even with constant /admin activity', () => {
		enrolAdmin(db);
		const first = adminSession(db);
		let token = first.token;
		let at = T0;
		for (let i = 0; i < 20; i += 1) {
			at += 30 * MINUTE;
			const live = resolveSession(db, token, ADMINS, at, { slide: true, adminPath: true });
			if (at >= T0 + 8 * HOUR) {
				expect(live.status).toBe('invalid');
				return;
			}
			if (live.status !== 'valid') throw new Error(`ended early at ${at - T0}`);
			const result = verify(live.session.id, codeAt(at), at);
			if (!result.ok) throw new Error(result.reason);
			token = result.session.token;
		}
		throw new Error('the 8 hour limit never applied');
	});

	it('refuses a wrong code, counts it and audits it', () => {
		enrolAdmin(db);
		const { id } = adminSession(db);
		const now = T0 + MINUTE;
		expect(verify(id, '000000', now)).toEqual({ ok: false, reason: 'invalid_code' });
		expect(totp()?.failedCount).toBe(1);
		expect(sessionRow(db, id)).toBeDefined();
		expect(auditRows(db)[0]).toMatchObject({
			action: 'admin.stepup.failure',
			payload: { reason: 'wrong_code', attempts: 1, accessEmail: EMAIL }
		});
	});

	it('blocks replay: a code that was accepted works once', () => {
		enrolAdmin(db);
		const first = adminSession(db);
		const now = T0 + MINUTE;
		const code = codeAt(now);
		const ok = verify(first.id, code, now);
		if (!ok.ok) throw new Error(ok.reason);
		// the same code on the new session, and the one from the previous step
		const again = verify(sha256Hex(ok.session.token), code, now + 1000);
		expect(again).toEqual({ ok: false, reason: 'invalid_code' });
		const older = verify(sha256Hex(ok.session.token), hotp(SECRET, stepAt(now) - 1), now);
		expect(older).toEqual({ ok: false, reason: 'invalid_code' });
		expect(auditRows(db).map((row) => row.payload)).toEqual([
			expect.objectContaining({ verifiedUntil: expect.any(Number) }),
			expect.objectContaining({ reason: 'replay' }),
			expect.objectContaining({ reason: 'replay' })
		]);
		// the next step's code is fine
		const next = verify(sha256Hex(ok.session.token), codeAt(now + 30_000), now + 30_000);
		expect(next.ok).toBe(true);
	});

	it('accepts one step of clock drift either way and nothing wider', () => {
		enrolAdmin(db);
		const { id } = adminSession(db);
		const now = T0 + MINUTE;
		expect(verify(id, hotp(SECRET, stepAt(now) + 2), now).ok).toBe(false);
		expect(verify(id, hotp(SECRET, stepAt(now) - 2), now).ok).toBe(false);
		expect(verify(id, hotp(SECRET, stepAt(now) - 1), now).ok).toBe(true);
	});

	it('locks the account after 5 wrong codes for 15 minutes, ends the session that tried, then lets it try again', () => {
		enrolAdmin(db);
		const { id } = adminSession(db);
		for (let i = 1; i < MAX_FAILURES; i += 1) {
			expect(verify(id, '000000', T0 + i * 1000)).toEqual({
				ok: false,
				reason: 'invalid_code'
			});
		}
		expect(sessionRow(db, id)).toBeDefined();
		const locking = T0 + 10_000;
		expect(verify(id, '000000', locking)).toEqual({
			ok: false,
			reason: 'locked',
			retryAfterSeconds: LOCKOUT_MS / 1000,
			sessionRevoked: true
		});
		expect(totp()).toMatchObject({ failedCount: 0, lockedUntil: locking + LOCKOUT_MS });
		// the session that guessed the codes is gone, in the same transaction
		expect(sessionRow(db, id)).toBeUndefined();

		// even the right code is refused while locked (on a new sign-in), and nothing is counted
		const during = locking + 5 * MINUTE;
		const second = adminSession(db, 'boss', during);
		expect(verify(second.id, codeAt(during), during)).toEqual({
			ok: false,
			reason: 'locked',
			retryAfterSeconds: 600
		});
		expect(totp()?.failedCount).toBe(0);
		expect(sessionRow(db, second.id)).toBeDefined();
		const nearly = locking + LOCKOUT_MS - 1;
		expect(verify(second.id, codeAt(nearly), nearly).ok).toBe(false);

		const after = locking + LOCKOUT_MS;
		expect(verify(second.id, codeAt(after), after).ok).toBe(true);
		expect(totp()).toMatchObject({ failedCount: 0, lockedUntil: null });
		expect(auditActions(db)).toEqual([
			...Array<string>(MAX_FAILURES - 1).fill('admin.stepup.failure'),
			'admin.stepup.lockout',
			'admin.stepup.blocked',
			'admin.stepup.blocked',
			'admin.stepup.success'
		]);
		expect(auditRows(db)[MAX_FAILURES - 1]?.payload).toMatchObject({
			sessionRevoked: true,
			lockoutsIn24h: 1,
			lockedUntil: locking + LOCKOUT_MS
		});
	});

	const lockOut = (at: number) => {
		const { id } = adminSession(db, 'boss', at);
		let result;
		for (let i = 0; i < MAX_FAILURES; i += 1) result = verify(id, '000000', at + i);
		return result;
	};

	it('keeps the account locked until `portal admin reset` after 3 lockouts in 24 hours', () => {
		enrolAdmin(db);
		expect(lockOut(T0)).toMatchObject({ reason: 'locked', retryAfterSeconds: 900 });
		expect(lockOut(T0 + HOUR)).toMatchObject({ reason: 'locked', retryAfterSeconds: 900 });
		const third = lockOut(T0 + 2 * HOUR);
		expect(third).toEqual({
			ok: false,
			reason: 'locked',
			permanent: true,
			sessionRevoked: true
		});
		expect(totp()?.lockedUntil).toBe(PERMANENT_LOCK);
		expect(auditRows(db).at(-1)?.payload).toMatchObject({
			permanent: true,
			lockoutsIn24h: MAX_LOCKOUTS
		});

		// no waiting it out, and the right code does not help
		const later = T0 + 3 * 24 * HOUR;
		const { id } = adminSession(db, 'boss', later);
		expect(verify(id, codeAt(later), later)).toEqual({
			ok: false,
			reason: 'locked',
			permanent: true
		});

		// a reset (the CLI deletes the TOTP row and audits it) is a fresh start
		db.delete(adminTotp).run();
		auditAdminAuth(db, { at: later, actor: 'cli:ops', action: 'admin.reset', target: 'boss' });
		enrolAdmin(db, 'boss', later);
		expect(lockOut(later + MINUTE)).toMatchObject({ reason: 'locked', retryAfterSeconds: 900 });
	});

	it('does not count lockouts older than 24 hours', () => {
		enrolAdmin(db);
		lockOut(T0);
		lockOut(T0 + HOUR);
		db.update(adminTotp).set({ lockedUntil: null }).run();
		const result = lockOut(T0 + LOCKOUT_WINDOW_MS + 2 * MINUTE);
		expect(result).toMatchObject({ reason: 'locked', retryAfterSeconds: 900 });
		expect(result).not.toHaveProperty('permanent');
	});

	it('summarises lockouts for the daily mail and the console', () => {
		enrolAdmin(db);
		enrolAdmin(db, 'admin1');
		lockOut(T0);
		lockOut(T0 + HOUR);
		lockOut(T0 + 2 * HOUR);
		const summary = lockoutSummary(db, T0 - 1);
		expect(summary).toEqual({
			since: T0 - 1,
			total: 3,
			accounts: [
				{ lichessId: 'boss', lockouts: 3, lastAt: T0 + 2 * HOUR + 4, permanent: true }
			]
		});
		expect(lockoutSummary(db, T0 + 3 * HOUR)).toEqual({
			since: T0 + 3 * HOUR,
			total: 0,
			accounts: []
		});
		expect(JSON.stringify(summary)).not.toMatch(/secret|code|token/i);
	});

	it('resets the failure counter on success', () => {
		enrolAdmin(db);
		const { id } = adminSession(db);
		for (let i = 0; i < MAX_FAILURES - 1; i += 1) verify(id, '000000', T0 + i);
		const now = T0 + MINUTE;
		const ok = verify(id, codeAt(now), now);
		if (!ok.ok) throw new Error(ok.reason);
		expect(totp()?.failedCount).toBe(0);
		// four more wrong codes do not lock: the counter started over
		for (let i = 0; i < MAX_FAILURES - 1; i += 1) {
			expect(verify(sha256Hex(ok.session.token), '000000', now + i).ok).toBe(false);
		}
		expect(totp()?.lockedUntil).toBeNull();
	});

	it('refuses an account that is not enrolled, and a session that is gone, with an audit row each', () => {
		seedUser(db, 'boss');
		const { id } = adminSession(db);
		expect(verify(id, '123456', T0)).toEqual({ ok: false, reason: 'not_enrolled' });
		enrolAdmin(db, 'other');
		expect(
			verifyStepUp(db, {
				lichessId: 'other',
				sessionId: id,
				code: codeAt(T0),
				accessEmail: null,
				now: T0,
				key: KEY,
				verifiedForMs: STEP_UP_MS
			})
		).toEqual({ ok: false, reason: 'session_gone' }); // someone else's session
		expect(verify('f'.repeat(64), '123456', T0)).toEqual({ ok: false, reason: 'not_enrolled' });
		expect(auditActions(db)).toEqual([
			'admin.stepup.refused',
			'admin.stepup.refused',
			'admin.stepup.refused'
		]);
		expect(totp()).toBeUndefined();
	});

	it('does not count a failure when the stored secret cannot be opened (wrong key)', () => {
		enrolAdmin(db);
		const { id } = adminSession(db);
		const result = verify(id, codeAt(T0), T0, { key: Buffer.alloc(32, 9) });
		expect(result).toEqual({ ok: false, reason: 'unavailable' });
		expect(totp()?.failedCount).toBe(0);
		expect(sessionRow(db, id)).toBeDefined();
		expect(auditRows(db)).toHaveLength(1);
		expect(auditRows(db)[0]).toMatchObject({
			action: 'admin.stepup.refused',
			payload: { reason: 'unavailable' }
		});
	});

	it('rolls everything back when the session cannot be rotated', () => {
		enrolAdmin(db);
		const { id } = adminSession(db);
		const now = T0 + MINUTE;
		// an expired session row: the code is right, but there is nothing to rotate
		db.update(session).set({ expiresAt: now }).where(eq(session.id, id)).run();
		expect(verify(id, codeAt(now), now)).toEqual({ ok: false, reason: 'session_gone' });
		expect(totp()?.lastStep).toBe(0);
	});

	it('never writes a code, a secret or a token into the audit log', () => {
		enrolAdmin(db);
		const { id, token } = adminSession(db);
		const now = T0 + MINUTE;
		const code = codeAt(now);
		verify(id, '000000', now);
		const ok = verify(id, code, now + 1);
		if (!ok.ok) throw new Error(ok.reason);
		const dump = JSON.stringify(
			auditRows(db).map(({ actor, action, target, payload }) => [
				actor,
				action,
				target,
				payload
			])
		);
		for (const secret of [code, SECRET.toString(), token, id, ok.session.token]) {
			expect(dump).not.toContain(secret);
		}
	});
});

describe('rotateSession', () => {
	it('returns null for an unknown or expired session and drops the step-up without verifiedForMs', () => {
		enrolAdmin(db);
		const { id } = adminSession(db);
		expect(rotateSession(db, 'f'.repeat(64), T0)).toBeNull();
		expect(rotateSession(db, id, T0 + 8 * HOUR)).toBeNull();
		db.update(session)
			.set({ adminVerifiedUntil: T0 + HOUR })
			.where(eq(session.id, id))
			.run();
		const rotated = rotateSession(db, id, T0 + MINUTE);
		expect(rotated?.adminVerifiedUntil).toBeNull();
		expect(db.select().from(session).all()).toHaveLength(1);
	});
});

describe('enrolment codes', () => {
	beforeEach(() => {
		seedUser(db, 'boss');
		seedUser(db, 'admin1');
	});

	const issue = (id = 'boss', now = T0) =>
		issueEnrolCode(db, { lichessId: id, actor: 'cli:ops', now });

	it('issues a 160-bit code and stores only its hash', () => {
		const { code, expiresAt } = issue();
		expect(code).toMatch(/^[A-Z2-7]{32}$/);
		expect(expiresAt).toBe(T0 + 15 * MINUTE);
		const rows = db.select().from(adminEnrolCode).all();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ userId: 'boss', codeHash: sha256Hex(code), usedAt: null });
		expect(JSON.stringify(rows)).not.toContain(code);
		expect(JSON.stringify(auditRows(db))).not.toContain(code);
		expect(auditRows(db)[0]).toMatchObject({
			actor: 'cli:ops',
			action: 'admin.enrol.code_issued',
			target: 'boss'
		});
		expect(issue().code).not.toBe(code);
	});

	it('accepts the code as typed: case, spaces and dashes do not matter', () => {
		const { code } = issue();
		const pretty = formatEnrolCode(code);
		expect(pretty).toMatch(/^([A-Z2-7]{4}-){7}[A-Z2-7]{4}$/);
		expect(normalizeEnrolCode(pretty.toLowerCase().replace(/-/g, ' '))).toBe(code);
		expect(normalizeEnrolCode(code.slice(1))).toBeNull();
		expect(normalizeEnrolCode(`${code}A`)).toBeNull();
		expect(normalizeEnrolCode(`${code.slice(0, 31)}1`)).toBeNull();
	});

	it('spends a code once: the second use fails, even at the same instant', () => {
		const { code } = issue();
		expect(consumeEnrolCode(db, { lichessId: 'boss', code, now: T0 + 1 })).toMatchObject({
			ok: true
		});
		expect(consumeEnrolCode(db, { lichessId: 'boss', code, now: T0 + 1 })).toEqual({
			ok: false,
			reason: 'used'
		});
		expect(db.select().from(adminEnrolCode).get()?.usedAt).toBe(T0 + 1);
	});

	it('expires after 15 minutes, to the millisecond', () => {
		const { code } = issue();
		expect(consumeEnrolCode(db, { lichessId: 'boss', code, now: T0 + 15 * MINUTE })).toEqual({
			ok: false,
			reason: 'expired'
		});
		expect(
			consumeEnrolCode(db, { lichessId: 'boss', code, now: T0 + 15 * MINUTE - 1 })
		).toMatchObject({ ok: true });
	});

	it('is bound to the account it was issued for and is not spent by someone else', () => {
		const { code } = issue('boss');
		expect(consumeEnrolCode(db, { lichessId: 'admin1', code, now: T0 })).toEqual({
			ok: false,
			reason: 'wrong_user'
		});
		expect(db.select().from(adminEnrolCode).get()?.usedAt).toBeNull();
		expect(consumeEnrolCode(db, { lichessId: 'boss', code, now: T0 })).toMatchObject({
			ok: true
		});
	});

	it('rejects unknown and malformed codes', () => {
		issue();
		expect(consumeEnrolCode(db, { lichessId: 'boss', code: 'A'.repeat(32), now: T0 })).toEqual({
			ok: false,
			reason: 'unknown'
		});
		expect(consumeEnrolCode(db, { lichessId: 'boss', code: 'nope', now: T0 })).toEqual({
			ok: false,
			reason: 'malformed'
		});
	});

	it('invalidates the earlier unused code of the same account when a new one is issued', () => {
		const first = issue('boss');
		const other = issue('admin1');
		const second = issue('boss', T0 + 1000);
		expect(
			consumeEnrolCode(db, { lichessId: 'boss', code: first.code, now: T0 + 2000 })
		).toEqual({
			ok: false,
			reason: 'unknown'
		});
		expect(
			consumeEnrolCode(db, { lichessId: 'boss', code: second.code, now: T0 + 2000 }).ok
		).toBe(true);
		expect(
			consumeEnrolCode(db, { lichessId: 'admin1', code: other.code, now: T0 + 2000 }).ok
		).toBe(true);
	});
});

describe('enrolment', () => {
	const ISSUER = 'Chess Arena';
	let code: string;
	beforeEach(() => {
		seedUser(db, 'boss');
		code = issueEnrolCode(db, { lichessId: 'boss', actor: 'cli:ops', now: T0 }).code;
	});

	const begin = (now = T0 + MINUTE, who = 'boss', given = code) =>
		beginEnrol(db, {
			lichessId: who,
			code: given,
			accessEmail: EMAIL,
			now,
			key: KEY,
			issuer: ISSUER
		});
	const complete = (
		pending: string,
		sessionId: string,
		submitted: string,
		now: number,
		who = 'boss'
	) =>
		completeEnrol(db, {
			lichessId: who,
			pending,
			code: submitted,
			accessEmail: EMAIL,
			now,
			key: KEY,
			sessionId,
			verifiedForMs: STEP_UP_MS
		});

	it('shows the secret once and stores nothing until the first code is proven', () => {
		const started = begin();
		if (!started.ok) throw new Error(started.reason);
		expect(started.secretBase32).toMatch(/^[A-Z2-7]{32}$/);
		expect(started.otpauthUri).toContain(`secret=${started.secretBase32}`);
		expect(started.otpauthUri.startsWith('otpauth://totp/Chess%20Arena:boss?')).toBe(true);
		expect(db.select().from(adminTotp).all()).toEqual([]);
		// the pending blob does not contain the secret in the clear
		expect(started.pending).not.toContain(started.secretBase32);
		expect(auditActions(db)).toEqual(['admin.enrol.code_issued', 'admin.enrol.begin']);
	});

	it('completes with a valid first code: sealed row, replay blocked, session rotated and stepped up', () => {
		const started = begin();
		if (!started.ok) throw new Error(started.reason);
		const { id } = adminSession(db);
		const secret = base32Decode(started.secretBase32)!;
		const now = T0 + 2 * MINUTE;
		const done = complete(started.pending, id, hotp(secret, stepAt(now)), now);
		if (!done.ok) throw new Error(done.reason);

		const row = db.select().from(adminTotp).get();
		expect(row).toMatchObject({
			userId: 'boss',
			lastStep: stepAt(now),
			failedCount: 0,
			enrolledAt: now
		});
		expect(openTotpSecret(row!.secretEnc, KEY, 'boss')?.equals(secret)).toBe(true);
		expect(row!.secretEnc).not.toContain(started.secretBase32);
		expect(sessionRow(db, id)).toBeUndefined();
		expect(done.session.adminVerifiedUntil).toBe(now + STEP_UP_MS);
		expect(auditActions(db)).toEqual([
			'admin.enrol.code_issued',
			'admin.enrol.begin',
			'admin.enrol.complete'
		]);

		// the first code cannot be replayed as a step-up
		const replay = verify(sha256Hex(done.session.token), hotp(secret, stepAt(now)), now + 1000);
		expect(replay).toEqual({ ok: false, reason: 'invalid_code' });
	});

	it('keeps the enrolment pending after a wrong first code and can show the secret again', () => {
		const started = begin();
		if (!started.ok) throw new Error(started.reason);
		const { id } = adminSession(db);
		const wrong = complete(started.pending, id, '000000', T0 + MINUTE);
		expect(wrong).toEqual({ ok: false, reason: 'invalid_code' });
		expect(db.select().from(adminTotp).all()).toEqual([]);
		expect(auditActions(db).at(-1)).toBe('admin.enrol.failure');
		const again = peekEnrol({
			lichessId: 'boss',
			accessEmail: null,
			now: T0 + MINUTE,
			key: KEY,
			pending: started.pending,
			issuer: ISSUER
		});
		expect(again?.secretBase32).toBe(started.secretBase32);
		const secret = base32Decode(started.secretBase32)!;
		expect(
			complete(started.pending, id, hotp(secret, stepAt(T0 + MINUTE)), T0 + MINUTE).ok
		).toBe(true);
	});

	it('refuses the CLI code a second time, for another account, and after it expired', () => {
		expect(begin().ok).toBe(true);
		expect(begin()).toEqual({ ok: false, reason: 'invalid_code' });
		const fresh = issueEnrolCode(db, { lichessId: 'boss', actor: 'cli:ops', now: T0 }).code;
		seedUser(db, 'admin1');
		expect(begin(T0 + MINUTE, 'admin1', fresh)).toEqual({ ok: false, reason: 'invalid_code' });
		expect(begin(T0 + 15 * MINUTE, 'boss', fresh)).toEqual({
			ok: false,
			reason: 'invalid_code'
		});
		const reasons = auditRows(db)
			.filter((row) => row.action === 'admin.enrol.refused')
			.map((row) => (row.payload as { reason: string }).reason);
		expect(reasons).toEqual(['used', 'wrong_user', 'expired']);
	});

	it('cannot be started or finished for an account that already has a TOTP', () => {
		enrolAdmin(db, 'boss');
		expect(begin()).toEqual({ ok: false, reason: 'already_enrolled' });
		// the unused code was not burnt by the refusal
		expect(db.select().from(adminEnrolCode).get()?.usedAt).toBeNull();
	});

	it("rejects a pending blob that is expired, damaged, another account's, or cancelled by a reset", () => {
		const started = begin();
		if (!started.ok) throw new Error(started.reason);
		const { id } = adminSession(db);
		const secret = base32Decode(started.secretBase32)!;
		const right = (at: number) => hotp(secret, stepAt(at));

		expect(complete(started.pending, id, right(T0 + 16 * MINUTE), T0 + 16 * MINUTE)).toEqual({
			ok: false,
			reason: 'expired'
		});
		const damaged = Buffer.from(started.pending, 'base64url');
		damaged[20] ^= 1;
		expect(
			complete(damaged.toString('base64url'), id, right(T0 + MINUTE), T0 + MINUTE).ok
		).toBe(false);
		seedUser(db, 'admin1');
		const other = adminSession(db, 'admin1');
		expect(
			complete(started.pending, other.id, right(T0 + MINUTE), T0 + MINUTE, 'admin1')
		).toEqual({ ok: false, reason: 'expired' });

		// a reset removes every enrolment code of the account: the pending enrolment dies with them
		db.delete(adminEnrolCode).where(eq(adminEnrolCode.userId, 'boss')).run();
		expect(complete(started.pending, id, right(T0 + MINUTE), T0 + MINUTE)).toEqual({
			ok: false,
			reason: 'expired'
		});
		expect(db.select().from(adminTotp).all()).toEqual([]);
	});

	it('cancels an older pending enrolment as soon as a newer code is used', () => {
		const first = begin();
		if (!first.ok) throw new Error(first.reason);
		const second = issueEnrolCode(db, {
			lichessId: 'boss',
			actor: 'cli:ops',
			now: T0 + 1000
		}).code;
		const newer = begin(T0 + 2000, 'boss', second);
		if (!newer.ok) throw new Error(newer.reason);
		// begin(B) removed every other code row of the account, the spent one of A included
		expect(db.select().from(adminEnrolCode).all()).toHaveLength(1);

		const { id } = adminSession(db);
		const now = T0 + 3000;
		const firstCode = hotp(base32Decode(first.secretBase32)!, stepAt(now));
		expect(complete(first.pending, id, firstCode, now)).toEqual({
			ok: false,
			reason: 'expired'
		});
		expect(auditRows(db).at(-1)).toMatchObject({
			action: 'admin.enrol.failure',
			payload: { reason: 'cancelled' }
		});
		expect(db.select().from(adminTotp).all()).toEqual([]);
		const newerCode = hotp(base32Decode(newer.secretBase32)!, stepAt(now));
		expect(complete(newer.pending, id, newerCode, now).ok).toBe(true);
	});

	it('never puts the code, the secret or the blob into the audit log', () => {
		const started = begin();
		if (!started.ok) throw new Error(started.reason);
		const { id } = adminSession(db);
		const secret = base32Decode(started.secretBase32)!;
		complete(started.pending, id, '000000', T0 + MINUTE);
		complete(started.pending, id, hotp(secret, stepAt(T0 + MINUTE)), T0 + MINUTE);
		const dump = JSON.stringify(auditRows(db));
		for (const hidden of [
			code,
			started.secretBase32,
			started.pending,
			secret.toString('hex')
		]) {
			expect(dump).not.toContain(hidden);
		}
	});

	const verify = (sessionId: string, submitted: string, now: number) =>
		verifyStepUp(db, {
			lichessId: 'boss',
			sessionId,
			code: submitted,
			accessEmail: null,
			now,
			key: KEY,
			verifiedForMs: STEP_UP_MS
		});
});

describe('ADMIN_SECRET_KEY rotation', () => {
	const OLD = Buffer.alloc(32, 5);

	it('opens a secret sealed with the previous key and re-seals it with the current one', () => {
		enrolAdmin(db);
		db.update(adminTotp)
			.set({ secretEnc: sealTotpSecret(SECRET, OLD, 'boss') })
			.run();
		const { id } = adminSession(db);
		const now = T0 + MINUTE;
		// without the previous key the secret cannot be opened
		expect(verify(id, codeAt(now), now)).toEqual({ ok: false, reason: 'unavailable' });
		const result = verify(id, codeAt(now), now, { previousKey: OLD });
		expect(result.ok).toBe(true);
		const stored = totp()!.secretEnc;
		expect(openTotpSecret(stored, KEY, 'boss')?.equals(SECRET)).toBe(true);
		expect(openTotpSecret(stored, OLD, 'boss')).toBeNull();
		expect(auditRows(db).at(-1)).toMatchObject({
			action: 'admin.stepup.success',
			payload: { resealed: true }
		});
		// the next step-up needs no previous key any more
		const next = T0 + 2 * MINUTE;
		const again = verify(
			sha256Hex((result as { session: { token: string } }).session.token),
			codeAt(next),
			next
		);
		expect(again.ok).toBe(true);
	});
});

describe('a fresh code for an irreversible action', () => {
	const fresh = (sessionId: string, code: string, now: number, purpose = 'season.finalise') =>
		verifyFreshCode(db, {
			lichessId: 'boss',
			sessionId,
			code,
			accessEmail: EMAIL,
			now,
			key: KEY,
			purpose
		});

	it('spends the step, rotates nothing and audits the purpose', () => {
		enrolAdmin(db);
		const { id } = adminSession(db);
		const now = T0 + MINUTE;
		expect(fresh(id, codeAt(now), now)).toEqual({ ok: true });
		expect(sessionRow(db, id)).toBeDefined(); // the same session, not rotated
		expect(totp()?.lastStep).toBe(stepAt(now));
		expect(auditRows(db)[0]).toMatchObject({
			action: 'admin.code.success',
			payload: { purpose: 'season.finalise', accessEmail: EMAIL }
		});
		// one code authorises one action; the next step's code does
		expect(fresh(id, codeAt(now), now + 1000)).toEqual({ ok: false, reason: 'invalid_code' });
		expect(fresh(id, codeAt(now + 30_000), now + 30_000)).toEqual({ ok: true });
	});

	it('shares the step-up counters: 5 wrong codes lock the account and end the session', () => {
		enrolAdmin(db);
		const { id } = adminSession(db);
		let last;
		for (let i = 0; i < MAX_FAILURES; i += 1) last = fresh(id, '000000', T0 + i);
		expect(last).toMatchObject({ ok: false, reason: 'locked', sessionRevoked: true });
		expect(sessionRow(db, id)).toBeUndefined();
		expect(totp()?.lockedUntil).toBe(T0 + 4 + LOCKOUT_MS);
	});
});
