import { eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { awardFormSchema, confirmShape, tieFormSchema } from '#lib/schemas/admin-season.js';
import { db } from '#lib/server/db/index.js';
import { season, user } from '#lib/server/db/schema.js';
import {
	awardTrophy,
	finalisePreview,
	finaliseSeason,
	latestTieDecision,
	recordTieDecision,
	requestFreshResyncForReview,
	revokeTrophy
} from '#lib/server/standings/index.js';
import { audit } from '#lib/server/standings/audit.js';
import { suiParseFormData } from '#lib/sui/form/kit.js';
import type { Locale } from '#lib/i18n/locales.js';
import { translate, type TranslationKey } from '#lib/i18n/index.js';
import {
	actionActor,
	freshCode,
	invalid,
	messagesFor,
	pageLang,
	refuse,
	type AdminEvent
} from '../seasons/common.server.js';
import { finalistPgn } from './pgn.server.js';
import { fail } from '@sveltejs/kit';

type ReviewEvent = AdminEvent & { params: { seasonId: string } };

const blocksFail = (lang: Locale, reasons: readonly string[], resyncRequested = 0) =>
	fail(409, {
		code: 'finalise_blocked',
		reasons,
		resyncRequested,
		errors: {
			'': [
				translate(lang, 'adminseason.err.finalise_blocked'),
				...reasons.map(
					(reason) =>
						`- ${translate(lang, `adminseason.review.block.${reason}` as TranslationKey)}`
				)
			]
		}
	});

/** The podium the owner did not review, in words: who is where now. */
function podiumChangedFail(
	lang: Locale,
	podium: { places: readonly { place: number; userId: string }[] },
	digest: string
) {
	const ids = podium.places.map((p) => p.userId);
	const names = new Map(
		ids.length === 0
			? []
			: db()
					.select({ id: user.lichessId, name: user.username })
					.from(user)
					.where(inArray(user.lichessId, ids))
					.all()
					.map((u) => [u.id, u.name])
	);
	return fail(409, {
		code: 'podium_changed',
		digest,
		errors: {
			'': [
				translate(lang, 'adminseason.err.podium_changed'),
				...podium.places.map((p) => `${p.place}. ${names.get(p.userId) ?? p.userId}`)
			]
		}
	});
}

/**
 * Finalise the season: the one irreversible step (trophies written, podium public; only an audited
 * revocation changes it afterwards). The form carries the digest of the podium the owner reviewed;
 * it is compared with the podium now BEFORE the authenticator code is spent (a re-sync, a
 * disqualification or a second admin's tie decision may have moved it) and again by
 * `finaliseSeason` inside its transaction. Then, if anything blocks, the reasons come back without
 * spending the code; otherwise the fresh code is checked and the guard runs once more.
 */
export async function finalise(event: ReviewEvent) {
	const actor = actionActor(event);
	const lang = pageLang(event);
	const form = await event.request.formData();
	const parsed = suiParseFormData(
		z.object({
			digest: z.string().max(64),
			...confirmShape({ code: true, understood: true }, messagesFor(lang))
		}),
		form
	);
	if (!parsed.ok) return invalid(parsed.errors);
	const seasonId = event.params.seasonId;
	const preview = finalisePreview(db(), seasonId);
	if (preview.kind === 'unknown_season') return refuse(lang, 'unknown_season', 404);
	if (preview.kind === 'already_final') return refuse(lang, 'already_final');
	if (preview.kind === 'invalid_input') return refuse(lang, 'invalid_scoring');
	if (preview.preview.digest !== parsed.data.digest) {
		return podiumChangedFail(lang, preview.preview.podium, preview.preview.digest);
	}
	if (preview.preview.blocks.length > 0) return blocksFail(lang, preview.preview.blocks);
	freshCode(event, form, 'season.finalise');
	const outcome = finaliseSeason(
		db(),
		seasonId,
		actor,
		latestTieDecision(db(), seasonId) ?? undefined,
		Date.now(),
		parsed.data.digest
	);
	switch (outcome.kind) {
		case 'ok':
			return { ok: true as const, trophies: outcome.trophies.length };
		case 'blocked':
			return blocksFail(lang, outcome.reasons, outcome.resyncRequested);
		case 'already_final':
			return refuse(lang, 'already_final');
		case 'podium_changed':
			return refuse(lang, 'podium_changed', 409, { digest: outcome.digest });
		case 'unknown_season':
			return refuse(lang, 'unknown_season', 404);
		default:
			return refuse(lang, 'invalid_scoring');
	}
}

/** Ask the sync to re-fetch the final results of every scoring tournament (so the freshness guard can pass). */
export async function resync(event: ReviewEvent) {
	const actor = actionActor(event);
	const lang = pageLang(event);
	const seasonId = event.params.seasonId;
	if (!db().select({ id: season.id }).from(season).where(eq(season.id, seasonId)).get()) {
		return refuse(lang, 'unknown_season', 404);
	}
	// the flags and the audit row that says who set them are one transaction
	const at = Date.now();
	const requested = db().transaction((tx) => {
		const count = requestFreshResyncForReview(tx, seasonId, at);
		audit(tx, {
			at,
			actor,
			action: 'season.resync_requested',
			target: seasonId,
			payload: { seasonId, requested: count }
		});
		return count;
	});
	return { ok: true as const, requested };
}

/** Record how a top-3 tie is settled: a Lichess playoff result (best first) or shared places. */
export async function tie(event: ReviewEvent) {
	const actor = actionActor(event);
	const lang = pageLang(event);
	const parsed = suiParseFormData(
		tieFormSchema(messagesFor(lang)),
		await event.request.formData()
	);
	if (!parsed.ok) return invalid(parsed.errors);
	const order = parsed.data.order
		.split(',')
		.map((id) => id.trim())
		.filter((id) => id !== '');
	const result = recordTieDecision(
		db(),
		event.params.seasonId,
		parsed.data.kind === 'playoff'
			? { kind: 'playoff', tiers: order.map((id) => [id]), note: parsed.data.note }
			: { kind: 'shared', note: parsed.data.note },
		actor
	);
	if (!result.ok) return refuse(lang, result.error);
	return { ok: true as const, auditRef: result.auditRef };
}

const UserForm = z.object({ userId: z.string().min(1).max(64) });

/** A finalist's games as a PGN file, from the mirror (a POST: no side effect on a GET). */
export async function pgn(event: ReviewEvent) {
	actionActor(event);
	const lang = pageLang(event);
	const parsed = suiParseFormData(UserForm, await event.request.formData());
	if (!parsed.ok) return invalid(parsed.errors);
	const file = finalistPgn(db(), event.params.seasonId, parsed.data.userId);
	if (!file) return refuse(lang, 'unknown_player', 404);
	return { ok: true as const, ...file };
}

/** Revoke a trophy with a reason (never promotes anybody; the next ranked player is only a suggestion). */
export async function revoke(event: ReviewEvent) {
	const actor = actionActor(event);
	const lang = pageLang(event);
	const form = await event.request.formData();
	const parsed = suiParseFormData(
		z.object({
			...UserForm.shape,
			...confirmShape({ reason: true, code: true }, messagesFor(lang))
		}),
		form
	);
	if (!parsed.ok) return invalid(parsed.errors);
	freshCode(event, form, 'trophy.revoke');
	const result = revokeTrophy(
		db(),
		event.params.seasonId,
		parsed.data.userId,
		parsed.data.reason ?? '',
		actor
	);
	if (!result.ok) return refuse(lang, result.error);
	return { ok: true as const, rank: result.rank };
}

/** Award a vacated place to a named player, explicitly, with a reason and a fresh code. */
export async function award(event: ReviewEvent) {
	const actor = actionActor(event);
	const lang = pageLang(event);
	const form = await event.request.formData();
	const parsed = suiParseFormData(awardFormSchema(messagesFor(lang)), form);
	if (!parsed.ok) return invalid(parsed.errors);
	freshCode(event, form, 'trophy.award');
	const result = awardTrophy(
		db(),
		{
			seasonId: event.params.seasonId,
			userId: parsed.data.userId,
			rank: Number(parsed.data.rank),
			shared: parsed.data.shared,
			reason: parsed.data.reason
		},
		actor
	);
	if (!result.ok) return refuse(lang, result.error);
	return { ok: true as const, rank: result.rank };
}
