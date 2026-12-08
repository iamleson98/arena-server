import type { Tone } from '#lib/features/admin/tone.js';
import type { Locale, TranslationKey } from '#lib/i18n/index.js';
import type { AdminSeasonMessages } from '#lib/schemas/admin-season.js';

// Shared by every page of the season console (client and server safe: no server imports).

export type Translate = (key: TranslationKey, params?: Record<string, string | number>) => string;

/** The sentences a failed field says, from the page's translator. */
export const schemaMessages = (t: Translate): AdminSeasonMessages => ({
	required: t('adminseason.v.required'),
	number: t('adminseason.v.number'),
	time: t('adminseason.v.time'),
	list: t('adminseason.v.list'),
	reason: t('adminseason.v.reason'),
	code: t('adminseason.v.code'),
	understood: t('adminseason.v.understood')
});

export type { Tone };

export const SEASON_STATUS_KEYS = {
	scheduled: 'adminseason.status.season.scheduled',
	live: 'adminseason.status.season.live',
	closing: 'adminseason.status.season.closing',
	review: 'adminseason.status.season.review',
	final: 'adminseason.status.season.final'
} as const satisfies Record<string, TranslationKey>;

export const SEASON_STATUS_TONE: Record<string, Tone> = {
	scheduled: 'muted',
	live: 'ok',
	closing: 'warn',
	review: 'muted',
	final: 'muted'
};

export const PARTICIPANT_STATUS_KEYS = {
	pending: 'adminseason.status.participant.pending',
	active: 'adminseason.status.participant.active',
	removed: 'adminseason.status.participant.removed',
	dq: 'adminseason.status.participant.dq'
} as const satisfies Record<string, TranslationKey>;

export const PARTICIPANT_STATUS_TONE: Record<string, Tone> = {
	pending: 'warn',
	active: 'ok',
	removed: 'muted',
	dq: 'bad'
};

export const REGISTRATION_KEYS = {
	open: 'adminseason.registration.open',
	approval: 'adminseason.registration.approval',
	invite_only: 'adminseason.registration.invite_only'
} as const satisfies Record<string, TranslationKey>;

export const INTENT_STATUS_KEYS = {
	planned: 'adminseason.intent.planned',
	sent: 'adminseason.intent.sent',
	confirmed: 'adminseason.intent.confirmed',
	failed: 'adminseason.intent.failed',
	abandoned: 'adminseason.intent.abandoned'
} as const satisfies Record<string, TranslationKey>;

export const INTENT_STATUS_TONE: Record<string, Tone> = {
	planned: 'warn',
	sent: 'warn',
	confirmed: 'ok',
	failed: 'bad',
	abandoned: 'bad'
};

export const INVITE_STATE_KEYS = {
	active: 'adminseason.invites.state.active',
	revoked: 'adminseason.invites.state.revoked',
	expired: 'adminseason.invites.state.expired',
	exhausted: 'adminseason.invites.state.exhausted'
} as const satisfies Record<string, TranslationKey>;

export const TOURNAMENT_STATUS_KEYS = {
	created: 'adminseason.status.tournament.created',
	started: 'adminseason.status.tournament.started',
	finished: 'adminseason.status.tournament.finished',
	cancelled: 'adminseason.status.tournament.cancelled',
	terminated: 'adminseason.status.tournament.terminated'
} as const satisfies Record<string, TranslationKey>;

export const APPEAL_STATUS_KEYS = {
	open: 'adminseason.status.appeal.open',
	accepted: 'adminseason.status.appeal.accepted',
	rejected: 'adminseason.status.appeal.rejected',
	withdrawn: 'adminseason.status.appeal.withdrawn'
} as const satisfies Record<string, TranslationKey>;

export const APPEAL_STATUS_TONE: Record<string, Tone> = {
	open: 'warn',
	accepted: 'ok',
	rejected: 'bad',
	withdrawn: 'muted'
};

export const FLAG_STATUS_KEYS = {
	open: 'adminseason.status.flag.open',
	confirmed: 'adminseason.status.flag.confirmed',
	false_positive: 'adminseason.status.flag.false_positive'
} as const satisfies Record<string, TranslationKey>;

export const FLAG_STATUS_TONE: Record<string, Tone> = {
	open: 'warn',
	confirmed: 'bad',
	false_positive: 'muted'
};

/** The label of a status the console may meet, falling back to the raw value for an unknown one. */
export const statusLabel = (
	t: Translate,
	keys: Record<string, TranslationKey>,
	status: string
): string => (Object.hasOwn(keys, status) ? t(keys[status]!) : status);

/** `?season=<id>&status=...` for a list page: empty values are left out. */
export function listQuery(params: Record<string, string | number | null | undefined>): string {
	const query = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) {
		if (value !== null && value !== undefined && value !== '') query.set(key, String(value));
	}
	const text = query.toString();
	return text === '' ? '' : `?${text}`;
}

/** A path with its query and the page's language (`?lang=en` for English). */
export function pageHref(
	path: string,
	params: Record<string, string | number | null | undefined>,
	lang: Locale
): string {
	const query = new URLSearchParams(listQuery(params).slice(1));
	if (lang === 'en') query.set('lang', 'en');
	const text = query.toString();
	return text === '' ? path : `${path}?${text}`;
}

/** The Lichess page of a tournament (arena or swiss). */
export const lichessTournamentUrl = (kind: 'arena' | 'swiss', lichessId: string): string =>
	`https://lichess.org/${kind === 'swiss' ? 'swiss' : 'tournament'}/${encodeURIComponent(lichessId)}`;
