import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { adminGate } from '../../src/lib/server/auth/admin-gate.ts';
import { ADMIN_ROUTES, adminRouteKind } from '../../src/lib/server/auth/admin-routes.ts';
import { ADMIN, NOW } from './helpers.ts';

// The routes of the season console in the manifest (`server/auth/admin-routes.ts`): the review
// page, participants, appeals and flag reports show evidence behind a prize decision, the rest do not.
const EXPECTED: Record<string, 'open' | 'evidence'> = {
	'/admin/seasons': 'open',
	'/admin/seasons/new': 'open',
	'/admin/seasons/[id]': 'open',
	'/admin/participants': 'evidence',
	'/admin/tournaments': 'open',
	'/admin/review': 'open',
	'/admin/review/[seasonId]': 'evidence',
	'/admin/appeals': 'evidence',
	'/admin/flags': 'evidence'
};

const user = {
	id: ADMIN,
	displayName: 'Boss',
	emailVerified: true,
	roles: ['player', 'admin'] as ('player' | 'admin')[],
	permissions: ['admin:access'] as 'admin:access'[]
};
const session = (adminVerifiedUntil: number | null) => ({
	id: 'x',
	userId: ADMIN,
	createdAt: NOW,
	expiresAt: NOW + 8 * 3_600_000,
	adminVerifiedUntil
});

describe('the season console in the admin route manifest', () => {
	it.each(Object.entries(EXPECTED))('%s is %s', (id, kind) => {
		expect(ADMIN_ROUTES[id]).toBe(kind);
		expect(existsSync(path.join('src/routes', id, '+page.server.ts'))).toBe(true);
	});

	it.each(Object.entries(EXPECTED))('%s: a GET follows its kind', (id, kind) => {
		const request = {
			method: 'GET',
			pathname: id.replace(/\[\w+\]/g, 'x'),
			routeId: id,
			headers: { get: () => null }
		};
		const result = adminGate(request, { user, session: session(null) }, NOW);
		if (kind === 'open') expect(result).toBeNull();
		else expect(result?.status).toBe(403);
		expect(adminRouteKind(id)).toBe(kind);
	});

	it('every mutation of these routes needs a step-up', () => {
		for (const id of Object.keys(EXPECTED)) {
			const request = {
				method: 'POST',
				pathname: id.replace(/\[\w+\]/g, 'x'),
				routeId: id,
				headers: { get: () => null }
			};
			expect(adminGate(request, { user, session: session(null) }, NOW)?.status).toBe(403);
			expect(adminGate(request, { user, session: session(NOW + 60_000) }, NOW)).toBeNull();
		}
	});
});
