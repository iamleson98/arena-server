import { isHttpError } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import {
	buildAuthUser,
	hasPermission,
	requireAdmin,
	requireUser,
	type AuthSession
} from '../../src/lib/server/auth/roles.ts';
import { adminIds } from '../../src/lib/server/auth/config.ts';

const NOW = 1_800_000_000_000;
const ADMINS = adminIds({ ADMIN_LICHESS_IDS: ' Boss ,admin1,,' });

const player = buildAuthUser({ lichessId: 'magnus', username: 'Magnus', title: null }, ADMINS);
const admin = buildAuthUser({ lichessId: 'boss', username: 'Boss', title: null }, ADMINS);
const sessionOf = (adminVerifiedUntil: number | null): AuthSession => ({
	id: 'hash',
	userId: 'x',
	createdAt: NOW,
	expiresAt: NOW + 1,
	adminVerifiedUntil
});

/** The refusal an auth guard throws: `{ status, code }`. */
function refusal(run: () => unknown): { status: number; code?: string } {
	try {
		run();
	} catch (thrown) {
		if (isHttpError(thrown)) return { status: thrown.status, code: thrown.body.code };
		throw thrown;
	}
	throw new Error('expected the guard to refuse');
}

describe('roles and permissions', () => {
	it('gives everyone the player role and only allow-listed ids admin', () => {
		expect(adminIds({ ADMIN_LICHESS_IDS: ' Boss ,admin1,,' })).toEqual(
			new Set(['boss', 'admin1'])
		);
		expect(player.roles).toEqual(['player']);
		expect(admin.roles).toEqual(['player', 'admin']);
		expect(hasPermission(player, 'season:join')).toBe(true);
		expect(hasPermission(player, 'admin:access')).toBe(false);
		expect(hasPermission(admin, 'admin:access')).toBe(true);
		expect(hasPermission(admin, 'season:join')).toBe(true);
	});

	it('has no admins when the allow-list is empty', () => {
		const nobody = buildAuthUser(
			{ lichessId: 'boss', username: 'Boss', title: null },
			adminIds({ ADMIN_LICHESS_IDS: '' })
		);
		expect(hasPermission(nobody, 'admin:access')).toBe(false);
	});
});

describe('requireUser and requireAdmin', () => {
	it('refuses an anonymous caller with 401', () => {
		const locals = { user: null, session: null };
		expect(refusal(() => requireUser({ locals }))).toEqual({
			status: 401,
			code: 'unauthenticated'
		});
		expect(refusal(() => requireAdmin({ locals }, { stepUp: false }))).toEqual({
			status: 401,
			code: 'unauthenticated'
		});
	});

	it('refuses a player with 403', () => {
		const locals = { user: player, session: sessionOf(null) };
		expect(refusal(() => requireAdmin({ locals }, { stepUp: false }))).toEqual({
			status: 403,
			code: 'forbidden'
		});
	});

	it('lets an allow-listed admin read without a step-up', () => {
		const locals = { user: admin, session: sessionOf(null) };
		expect(requireAdmin({ locals }, { stepUp: false })).toBe(admin);
	});

	it('refuses every admin mutation: no step-up exists yet, so none is ever recorded', () => {
		const locals = { user: admin, session: sessionOf(null) };
		expect(refusal(() => requireAdmin({ locals }, { stepUp: true }, NOW))).toEqual({
			status: 403,
			code: 'step_up_required'
		});
	});

	it('refuses an expired step-up and honours a fresh one (the step-up slice writes it)', () => {
		const stale = { user: admin, session: sessionOf(NOW - 1) };
		expect(refusal(() => requireAdmin({ locals: stale }, { stepUp: true }, NOW)).code).toBe(
			'step_up_required'
		);
		const fresh = { user: admin, session: sessionOf(NOW + 60_000) };
		expect(requireAdmin({ locals: fresh }, { stepUp: true }, NOW)).toBe(admin);
	});

	it('never grants admin to a non-allow-listed user, whatever their step-up says', () => {
		const locals = { user: player, session: sessionOf(NOW + 60_000) };
		expect(refusal(() => requireAdmin({ locals }, { stepUp: true }, NOW)).code).toBe(
			'forbidden'
		);
	});
});
