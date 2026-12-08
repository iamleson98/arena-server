import { isHttpError } from '@sveltejs/kit';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { STEP_UP_ROUTES } from '../../src/lib/server/auth/admin-routes.ts';
import { db } from '../../src/lib/server/db/index.ts';
import { ORIGIN, makeEvent } from '../auth/harness.ts';
import { auditActions, boot, freshCode, login, shutdown } from './helpers.ts';
import { act } from './helpers.ts';

// Every form action under src/routes/admin, found by globbing the route files, so a new one cannot
// be forgotten: called DIRECTLY (no hook in front of it), without a step-up it must answer 403
// `step_up_required` and leave no audit row. The irreversible ones also check the authenticator
// code themselves: a wrong code and a replayed code are refused.
const modules = import.meta.glob<{ actions?: Record<string, (event: never) => unknown> }>(
	'../../src/routes/admin/**/+page.server.ts',
	{ eager: true }
);

const routeId = (file: string): string =>
	file.replace('../../src/routes', '').replace('/+page.server.ts', '');

const actions = Object.entries(modules)
	.filter(([file]) => !STEP_UP_ROUTES.has(routeId(file)))
	.flatMap(([file, module]) =>
		Object.entries(module.actions ?? {}).map(([name, run]) => ({
			route: routeId(file),
			name,
			run
		}))
	);

beforeEach(boot);
afterEach(shutdown);

describe('every admin form action asks for the step-up itself', () => {
	it('finds the actions of the console', () => {
		expect(actions.length).toBeGreaterThan(30);
		const names = actions.map((a) => `${a.route}?/${a.name}`);
		expect(names).toEqual(
			expect.arrayContaining([
				'/admin/seasons/[id]?/createTournament',
				'/admin/participants?/disqualify',
				'/admin/review/[seasonId]?/finalise',
				'/admin/tournaments?/terminate',
				'/admin/sync?/accept'
			])
		);
	});

	it.each(actions.map((a) => [`${a.route}?/${a.name}`, a] as const))(
		'%s',
		async (_name, action) => {
			const audits = auditActions().length;
			const made = makeEvent({
				url: `${ORIGIN}${action.route}?/${action.name}`,
				route: action.route,
				method: 'POST',
				form: {},
				locals: {
					user: {
						lichessId: 'boss',
						username: 'boss',
						title: null,
						roles: ['player', 'admin'],
						permissions: ['admin:access']
					},
					session: {
						id: 's',
						userId: 'boss',
						createdAt: Date.now(),
						expiresAt: Date.now() + 3_600_000,
						adminVerifiedUntil: null
					}
				}
			});
			(made.event as unknown as { params: Record<string, string> }).params = {
				id: 'x',
				seasonId: 'x'
			};
			let thrown: unknown;
			try {
				await action.run(made.event as never);
			} catch (error) {
				thrown = error;
			}
			expect(isHttpError(thrown), 'it must throw SvelteKit’s error').toBe(true);
			expect(thrown).toMatchObject({ status: 403, body: { code: 'step_up_required' } });
			expect(auditActions()).toHaveLength(audits);
			expect(db().$client.prepare('select count(*) as n from audit_log').get()).toEqual({
				n: audits
			});
		}
	);
});

// the irreversible prize and Lichess actions, with a form that is valid but for the code
const IRREVERSIBLE = [
	{
		route: '/admin/participants',
		name: 'disqualify',
		form: { seasonId: 's', userId: 'ghost', reason: 'engine use' }
	},
	{
		route: '/admin/review/[seasonId]',
		name: 'revoke',
		params: { seasonId: 's' },
		form: { userId: 'ghost', reason: 'banned by Lichess' }
	},
	{
		route: '/admin/review/[seasonId]',
		name: 'award',
		params: { seasonId: 's' },
		form: { userId: 'ghost', rank: '1', reason: 'forfeit', shared: '' }
	},
	{
		route: '/admin/tournaments',
		name: 'terminate',
		form: { lichessId: 'abc', reason: 'wrong clock' }
	},
	{ route: '/admin/sync', name: 'accept', form: { tournamentId: 'x', reason: 'short count' } }
] as const;

describe('the irreversible actions check the authenticator code themselves', () => {
	it.each(IRREVERSIBLE.map((a) => [`${a.route}?/${a.name}`, a] as const))(
		'%s: a wrong code is refused, a code is spent once',
		async (_name, spec) => {
			const run = actions.find((a) => a.route === spec.route && a.name === spec.name)!.run;
			const send = (stepUpCode: string, token = login()) =>
				act(run, {
					route: spec.route,
					params: 'params' in spec ? { ...spec.params } : {},
					form: { ...spec.form, stepUpCode },
					token
				});
			const audits = () => auditActions().filter((a) => !a.startsWith('admin.')).length;
			const before = audits();
			expect(await send('000000')).toMatchObject({
				kind: 'error',
				status: 400,
				body: { code: 'invalid_code' }
			});
			// not even six digits: the form schema or `requireFreshCode` says no
			expect(['failure', 'error']).toContain((await send('12345')).kind);
			expect(audits()).toBe(before);

			// a right code gets past the check (the action then refuses the unknown target)...
			const code = freshCode();
			const first = await send(code);
			expect(first.kind === 'error' && first.body.code).not.toBe('invalid_code');
			expect(auditActions()).toContain('admin.code.success');
			// ...and the same code never authorises a second action
			const replay = await send(code);
			expect(replay).toMatchObject({ kind: 'error', body: { code: 'invalid_code' } });
		}
	);
});
