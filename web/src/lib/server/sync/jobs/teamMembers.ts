import { eq } from 'drizzle-orm';
import { teamMember } from '../../db/schema.ts';
import type { TeamMemberLine } from '../../lichess/schemas.ts';
import { activeTeamIds, ensureUsers, inChunks, prepared } from '../mirror.ts';
import type { JobDefinition } from '../types.ts';

/** Lichess lists at most 5 000 members: beyond that a missing member is not proof of leaving. */
export const TEAM_LISTING_LIMIT = 5000;
const SEEN_REFRESH_MS = 3_600_000;
/** After a slow roster stream the next run waits this many stream durations. */
const SLOWDOWN_FACTOR = 3;
const CADENCE_MS = 120_000;

/**
 * Mirrors the team roster (`GET /api/team/{id}/users`) into `team_member`. It runs at `profiles`
 * priority (a roster is not time critical) and spaces itself by the stream's own duration. The
 * roster is applied only after a complete, clean stream, in chunks of 500 (one transaction each).
 */
export const teamMembersJob: JobDefinition = {
	name: 'team_members',
	cadenceMs: CADENCE_MS,
	onDemand: true,
	async run({ db, client, config, now, signal }) {
		const teams = activeTeamIds(db, config.teamId);
		if (teams.length === 0) return { items: 0, skipped: true };
		const startedAt = now();
		let items = 0;
		for (const teamId of teams) {
			const roster = new Map<string, TeamMemberLine>();
			const stats = await client.teamMembers(
				teamId,
				(member) => void roster.set(member.id, member),
				{ priority: 'profiles', signal }
			);
			const at = now();
			const known = new Map(
				db
					.select()
					.from(teamMember)
					.where(eq(teamMember.teamId, teamId))
					.all()
					.map((row) => [row.userId, row])
			);
			const present = [...roster.values()];
			const fresh = present.filter((member) => !known.has(member.id));
			await inChunks(db, fresh, (chunk) =>
				ensureUsers(
					db,
					chunk.map((m) => ({ id: m.id, username: m.name, title: m.title })),
					at
				)
			);
			const upsert = prepared(
				db,
				`INSERT INTO team_member (team_id, user_id, joined_at, left_at, last_seen_at)
				 VALUES (?, ?, ?, NULL, ?)
				 ON CONFLICT(team_id, user_id) DO UPDATE SET
				  joined_at = CASE WHEN team_member.left_at IS NOT NULL THEN excluded.joined_at ELSE team_member.joined_at END,
				  left_at = NULL, last_seen_at = excluded.last_seen_at`
			);
			const touched = present.filter((member) => {
				const previous = known.get(member.id);
				return (
					!previous ||
					previous.leftAt !== null ||
					at - previous.lastSeenAt >= SEEN_REFRESH_MS
				);
			});
			await inChunks(db, touched, (chunk) => {
				for (const member of chunk)
					upsert.run(teamId, member.id, member.joinedTeamAt ?? at, at);
			});
			if (stats.bad === 0 && roster.size < TEAM_LISTING_LIMIT) {
				const left = [...known.values()].filter(
					(row) => row.leftAt === null && !roster.has(row.userId)
				);
				const leave = prepared(
					db,
					'UPDATE team_member SET left_at = ? WHERE team_id = ? AND user_id = ? AND left_at IS NULL'
				);
				await inChunks(db, left, (chunk) => {
					for (const row of chunk) leave.run(at, teamId, row.userId);
				});
			}
			items += roster.size;
		}
		const duration = now() - startedAt;
		return {
			items,
			nextRunAt: Math.max(startedAt + CADENCE_MS, now() + SLOWDOWN_FACTOR * duration)
		};
	}
};
