// DEV ONLY: signs arena tickets on a dev server so the play UI works before slice 1b. Slice 1b
// replaces it with `POST /api/play/ticket` (session + CSRF, rate limit, ban and rules checks)
// and deletes this route. It answers 404 unless BOTH hold: a dev build (`dev` is the constant
// false in a production build, so `devTicket` is tree-shaken out of it) and
// ARENA_DEV_TICKETS=true. The user is the session's when there is one, else `?u=<id>` (any id:
// dev only), named `?name=` or "Dev <id>".
import { readFileSync } from 'node:fs';
import { dev } from '$app/env';
import { error, json } from '@sveltejs/kit';
import type { RequestEvent, RequestHandler } from './$types';
import { isTicketUserId, issueTicket, loadSigningKey } from './paseto.ts';

const NAME = /^[\p{L}\p{N}_.-]+(?: [\p{L}\p{N}_.-]+)*$/u;

export const POST: RequestHandler = (event) => {
	if (dev && process.env.ARENA_DEV_TICKETS === 'true') return devTicket(event);
	error(404, 'not found');
};

function devTicket({ url, locals }: RequestEvent): Response {
	const keyFile = process.env.ARENA_DEV_KEY_FILE;
	if (!keyFile) error(500, 'ARENA_DEV_KEY_FILE is not set');
	const key = loadSigningKey(readFileSync(keyFile, 'utf8'));
	const kid = process.env.ARENA_DEV_KID || 'portal-dev';

	let sub: string;
	let name: string;
	if (locals.user) {
		sub = String(locals.user.id);
		name = locals.user.displayName;
	} else {
		const u = url.searchParams.get('u') ?? '';
		if (!isTicketUserId(u)) error(401, 'no session and no ?u=<id>');
		sub = u;
		name = url.searchParams.get('name') ?? `Dev ${u}`;
	}
	name = name.normalize('NFC');
	if (name.length < 1 || name.length > 20 || !NAME.test(name)) error(400, 'bad name');
	return json({ ticket: issueTicket(key, kid, sub, name, Date.now()) });
}
