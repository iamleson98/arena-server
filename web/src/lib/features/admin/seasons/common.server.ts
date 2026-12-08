import { error, fail, isHttpError, type RequestEvent } from '@sveltejs/kit';
import { translate, type TranslationKey } from '#lib/i18n/index.js';
import type { Locale } from '#lib/i18n/locales.js';
import { schemaMessages, type Translate } from './common.js';
import { requireAdmin, type AuthUser } from '#lib/server/auth/roles.js';
import { stepUpRedirect } from '#lib/server/auth/stepup/redirect.js';
import { adminPageLang } from '#lib/server/auth/stepup/page.js';
import { requireFreshCode } from '#lib/server/auth/stepup/http.js';
import { db } from '#lib/server/db/index.js';
import { userActor } from '#lib/server/db/ids.js';
import { season } from '#lib/server/db/schema.js';
import { pickSeason } from '#lib/server/portal/common.js';
import { sql } from 'drizzle-orm';

// Server helpers of the season console: the language, the admin guards in the order the admin
// README demands, and the one shape every refusal takes.

export type AdminEvent = Pick<
	RequestEvent,
	'locals' | 'request' | 'url' | 'route' | 'params' | 'cookies' | 'getClientAddress'
>;

export const pageLang = (event: Pick<RequestEvent, 'url'>): Locale => adminPageLang(event.url);

export const translator =
	(lang: Locale): Translate =>
	(key, params) =>
		translate(lang, key, params);

export const messagesFor = (lang: Locale) => schemaMessages(translator(lang));

/** An action's first line: an admin with a fresh step-up, whose id is the actor of every audit row. */
export const actionActor = (event: AdminEvent): string =>
	userActor(requireAdmin(event, { stepUp: true }).id);

/** A console page whose GET shows no evidence: an admin session (the step-up is for what it changes). */
export const openAdmin = (event: AdminEvent): AuthUser => requireAdmin(event, { stepUp: false });

/** A load that shows evidence or personal data: a missing step-up goes to the step-up page and back. */
export function evidenceAdmin(event: AdminEvent): AuthUser {
	try {
		return requireAdmin(event, { stepUp: true });
	} catch (thrown) {
		if (isHttpError(thrown) && thrown.body.code === 'step_up_required') stepUpRedirect(event);
		throw thrown;
	}
}

/** An irreversible action: the authenticator code in the form, checked here and spent. */
export const freshCode = (event: AdminEvent, form: FormData, purpose: string): void =>
	requireFreshCode(event, form, purpose);

/** The form-level message of a refusal code (`adminseason.err.<code>`), as `fail()` data. */
export function refuse(
	lang: Locale,
	code: string,
	status = 409,
	extra: Record<string, unknown> = {}
) {
	const key = `adminseason.err.${code}` as TranslationKey;
	const text = translate(lang, key);
	return fail(status, {
		code,
		errors: { '': [text === key ? translate(lang, 'adminseason.err.generic') : text] },
		...extra
	});
}

/** Field errors as `fail()` data (sui maps them onto the fields). */
export const invalid = (errors: Record<string, string[]>) =>
	fail(400, { code: 'invalid_input', errors });

/** Problems a service reported (`issues`) as one form-level list. */
export const issuesFail = (lang: Locale, code: string, issues: readonly string[]) =>
	fail(422, {
		code,
		errors: {
			'': [
				translate(lang, `adminseason.err.${code}` as TranslationKey),
				...issues.map((issue) => `- ${issue}`)
			]
		}
	});

/** The season a list page is about: `?season=` when it names one, else the site's current season. */
export function selectedSeason(url: URL) {
	const wanted = url.searchParams.get('season');
	const row = pickSeason(db(), wanted && wanted.length <= 64 ? wanted : undefined);
	const seasons = db()
		.select({ id: season.id, name: season.name, status: season.status })
		.from(season)
		.orderBy(sql`${season.startsAt} DESC`, season.id)
		.all();
	return { seasons, selected: row ?? null };
}

/** A 404 for an id that names nothing. */
export function notFound(): never {
	error(404, { message: 'Not found' });
}
