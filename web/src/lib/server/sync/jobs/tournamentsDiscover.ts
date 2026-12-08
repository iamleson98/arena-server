import { and, eq, gte, lte } from 'drizzle-orm';
import { isLichessError } from '../../lichess/errors.ts';
import type { ArenaListItem, SwissListItem } from '../../lichess/schemas.ts';
import { season, tournament } from '../../db/schema.ts';
import { findIntentByMarker, findSwissIntent, type IntentRow } from '../../organizer/store.ts';
import type { ValidatedPlan } from '../../organizer/plan.ts';
import { activeTeamIds } from '../mirror.ts';
import { getState, setJson, type Conn } from '../state.ts';
import type { JobContext, JobDefinition } from '../types.ts';

/** `[sa:<ULID>]` in the description of an organizer-created tournament: our creation marker (D-09). */
const MARKER_PATTERN = /\[sa:([0-9A-HJKMNP-TV-Z]{26})\]/;
const DETAIL_BUDGET_PER_RUN = 20;
const markerReadKey = (lichessId: string) => `discover_marker_read:${lichessId}`;
const STATUS_ORDER: Record<string, number> = { created: 0, started: 1, finished: 2 };

export const markerOf = (description: string | undefined): string | null => {
	const match = description ? MARKER_PATTERN.exec(description) : null;
	return match ? `[sa:${match[1]}]` : null;
};

interface Candidate {
	lichessId: string;
	kind: 'arena' | 'swiss';
	name: string;
	clock: string;
	startsAt: number;
	minutes: number | null;
	rounds: number | null;
	status: 'created' | 'started' | 'finished';
	finishedAt: number | null;
	createdBy: string;
	perf: string;
	bracketCap: number | null;
	conditions: Record<string, unknown>;
}

/** Lichess speed classes from the estimated duration `limit + 40 * increment` (seconds). */
export function perfFromClock(limit: number, increment: number): string {
	const total = limit + 40 * increment;
	if (total < 30) return 'ultraBullet';
	if (total < 180) return 'bullet';
	if (total < 480) return 'blitz';
	if (total < 1500) return 'rapid';
	return 'classical';
}

const ARENA_STATUS = { 10: 'created', 20: 'started', 30: 'finished' } as const;

function fromArena(item: ArenaListItem): Candidate {
	return {
		lichessId: item.id,
		kind: 'arena',
		name: item.fullName,
		clock: `${item.clock.limit}+${item.clock.increment}`,
		startsAt: item.startsAt,
		minutes: item.minutes,
		rounds: null,
		status: ARENA_STATUS[item.status],
		finishedAt: item.status === 30 ? item.finishesAt : null,
		createdBy: item.createdBy,
		perf: item.perf.key,
		bracketCap: item.maxRating?.rating ?? null,
		conditions: {
			perf: item.perf.key,
			teamMember: item.teamMember,
			maxRating: item.maxRating,
			minRating: item.minRating,
			minRatedGames: item.minRatedGames?.nb,
			minAccountAgeInDays: item.minAccountAgeInDays,
			botsAllowed: item.botsAllowed,
			onlyTitled: item.onlyTitled,
			private: item.private
		}
	};
}

function fromSwiss(item: SwissListItem): Candidate | undefined {
	const startsAt = Date.parse(item.startsAt);
	if (Number.isNaN(startsAt)) return undefined;
	return {
		lichessId: item.id,
		kind: 'swiss',
		name: item.name,
		clock: `${item.clock.limit}+${item.clock.increment}`,
		startsAt,
		minutes: null,
		rounds: item.nbRounds,
		status: item.status,
		finishedAt: null,
		createdBy: item.createdBy,
		perf: perfFromClock(item.clock.limit, item.clock.increment),
		bracketCap: null, // a swiss cap comes from the portal's own creation intent
		conditions: { variant: item.variant }
	};
}

/** Only an intent that reached Lichess can own a tournament found there. */
const sentIntent = (row: IntentRow | undefined, kind: IntentRow['kind']): IntentRow | undefined =>
	row && row.kind === kind && (row.status === 'sent' || row.status === 'confirmed')
		? row
		: undefined;

function seasonFor(conn: Conn, teamId: string, startsAt: number): string | null {
	return (
		conn
			.select({ id: season.id })
			.from(season)
			.where(
				and(
					eq(season.teamId, teamId),
					lte(season.startsAt, startsAt),
					gte(season.endsAt, startsAt)
				)
			)
			.limit(1)
			.get()?.id ?? null
	);
}

async function discoverTeam(context: JobContext, teamId: string, organizerId: string | undefined) {
	const { db, client, signal, now } = context;
	const options = { priority: 'live', signal } as const;
	const candidates = new Map<string, Candidate>();
	const collect = (candidate: Candidate | undefined) => {
		if (candidate) candidates.set(candidate.lichessId, candidate);
	};
	// The general lists are for display only (anyone can create tournaments for the team).
	await client.teamArenas(teamId, (item) => collect(fromArena(item)), options);
	await client.teamSwiss(teamId, (item) => collect(fromSwiss(item)), options);
	// The counted set: tournaments created by the organizer account, fetched with their own
	// filtered call so foreign or future tournaments cannot push ours out of the 100 window.
	const counted = new Set<string>();
	if (organizerId) {
		const own = (candidate: Candidate | undefined) => {
			if (!candidate || candidate.createdBy.toLowerCase() !== organizerId) return;
			candidates.set(candidate.lichessId, candidate);
			counted.add(candidate.lichessId);
		};
		await client.teamArenas(teamId, (item) => own(fromArena(item)), {
			...options,
			createdBy: organizerId
		});
		await client.teamSwiss(teamId, (item) => own(fromSwiss(item)), {
			...options,
			createdBy: organizerId
		});
	}
	let items = 0;
	let failed = 0;
	let details = 0;
	for (const candidate of candidates.values()) {
		const existing = db
			.select()
			.from(tournament)
			.where(eq(tournament.lichessId, candidate.lichessId))
			.get();
		const organizerMade = counted.has(candidate.lichessId);
		let marker: string | null = existing?.marker ?? null;
		// The description (marker) is read once per organizer arena; one first seen while the
		// organizer token was unusable is read when the token comes back.
		const unread =
			organizerMade &&
			candidate.kind === 'arena' &&
			marker === null &&
			getState(db, markerReadKey(candidate.lichessId)) === undefined;
		if (unread) {
			if (details >= DETAIL_BUDGET_PER_RUN) continue; // picked up on the next run
			details++;
			try {
				marker = markerOf((await client.arena(candidate.lichessId, options)).description);
				setJson(db, markerReadKey(candidate.lichessId), true, now());
			} catch (error) {
				if (isLichessError(error) && (error.kind === 'paused' || error.kind === 'aborted'))
					throw error;
				failed++;
				continue; // retried next run
			}
		}
		const at = now();
		db.transaction((tx) => {
			// A marker is only trusted on a tournament the organizer account created, and only once.
			const holder =
				marker === null
					? undefined
					: tx
							.select({ lichessId: tournament.lichessId })
							.from(tournament)
							.where(eq(tournament.marker, marker))
							.get();
			const markerTaken = holder !== undefined && holder.lichessId !== candidate.lichessId;
			// Portal-created = made by the organizer account AND owned by one of our creation
			// intents: an arena by its marker, a swiss (no readable description) by name and start.
			const owner = !organizerMade
				? undefined
				: candidate.kind === 'arena'
					? marker === null || markerTaken
						? undefined
						: sentIntent(findIntentByMarker(tx, marker), 'create_arena')
					: sentIntent(
							findSwissIntent(tx, {
								name: candidate.name,
								startsAt: candidate.startsAt
							}),
							'create_swiss'
						);
			const intent =
				owner && (owner.lichessId === null || owner.lichessId === candidate.lichessId)
					? owner
					: undefined;
			const portal = intent !== undefined;
			const plan = (intent?.payload as { plan?: ValidatedPlan } | undefined)?.plan;
			const status =
				existing &&
				(STATUS_ORDER[existing.status] === undefined ||
					(STATUS_ORDER[existing.status] ?? 0) >= (STATUS_ORDER[candidate.status] ?? 0))
					? existing.status
					: candidate.status;
			const values = {
				kind: candidate.kind,
				seasonId: seasonFor(tx, teamId, candidate.startsAt) ?? existing?.seasonId ?? null,
				name: candidate.name,
				clock: candidate.clock,
				startsAt: candidate.startsAt,
				minutes: candidate.minutes,
				rounds: candidate.rounds,
				status,
				finishedAt:
					existing?.finishedAt ??
					(status === 'finished' ? (candidate.finishedAt ?? at) : null),
				conditions: candidate.conditions,
				// What the organizer planned is authoritative for the perf and the bracket cap (D-26):
				// a swiss list carries neither, and an arena list may omit the cap.
				perf:
					plan?.perf ??
					(existing?.createdByPortal ? existing.perf : null) ??
					candidate.perf,
				bracketCap: plan
					? (plan.spec.maxRating ?? null)
					: existing?.createdByPortal
						? (existing.bracketCap ?? candidate.bracketCap)
						: candidate.bracketCap,
				createdByPortal: (existing?.createdByPortal ?? false) || portal
			};
			if (existing) {
				tx.update(tournament)
					.set({
						...values,
						marker: existing.marker ?? (portal && !markerTaken ? marker : null)
					})
					.where(eq(tournament.id, existing.id))
					.run();
			} else {
				tx.insert(tournament)
					.values({
						id: crypto.randomUUID(),
						lichessId: candidate.lichessId,
						marker: portal && !markerTaken ? marker : null,
						...values
					})
					.run();
			}
		});
		items++;
	}
	if (failed > 0 && items === 0) throw new Error('tournament details failed');
	return { items, failed };
}

/**
 * Mirrors the team's arena and swiss lists. Portal-created means created by the organizer
 * account, nothing else: a marker in someone else's description never counts.
 */
export const tournamentsDiscoverJob: JobDefinition = {
	name: 'tournaments_discover',
	cadenceMs: 60_000,
	async run(context) {
		const teams = activeTeamIds(context.db, context.config.teamId);
		if (teams.length === 0) return { items: 0, skipped: true };
		// Without a usable organizer token nothing is flagged as portal-created (a later run upgrades).
		const token = await context.tokens.current();
		const organizerId =
			token.status === 'valid' ? token.credential.lichessId.toLowerCase() : undefined;
		let items = 0;
		let failedItems = 0;
		for (const teamId of teams) {
			const result = await discoverTeam(context, teamId, organizerId);
			items += result.items;
			failedItems += result.failed;
		}
		return { items, failedItems };
	}
};
