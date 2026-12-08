import { and, eq, inArray, or } from 'drizzle-orm';
import type { Db } from '#lib/server/db/connection.js';
import { tournament, tournamentGame, user } from '#lib/server/db/schema.js';

const RESULT = { white: '1-0', black: '0-1', draw: '1/2-1/2' } as const;

/**
 * A tag line. A value is one line of printable text: line breaks (a name or a tournament title
 * could carry one and start a fake tag or move) and the characters that close a tag are removed,
 * the quote and backslash are escaped as the PGN standard says.
 */
const tag = (name: string, value: string): string =>
	`[${name} "${value
		.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
		.replace(/\]/g, '')
		.replace(/\\/g, '\\\\')
		.replace(/"/g, '\\"')
		.trim()}"]`;

const pgnDate = (ms: number): string =>
	new Date(ms).toISOString().slice(0, 10).replaceAll('-', '.');

/** The text that is safe in a PGN comment: braces end a comment. */
const comment = (text: string): string => text.replace(/[{}]/g, '');

export interface PgnFile {
	filename: string;
	pgn: string;
	games: number;
}

/**
 * The finalist's season games from the mirror as one PGN file for offline checks: the standard tags
 * (players, result, time control, the game id) and, in the movetext, the clock of every ply. The
 * mirror does not keep the moves themselves; the clocks and accuracy are what it can give offline.
 */
export function finalistPgn(db: Db, seasonId: string, userId: number): PgnFile | null {
	const player = db.select().from(user).where(eq(user.id, userId)).get();
	if (!player) return null;
	// the game mirror keeps player ids as text
	const playerId = String(userId);
	const rows = db
		.select({ game: tournamentGame, t: tournament })
		.from(tournamentGame)
		.innerJoin(tournament, eq(tournament.id, tournamentGame.tournamentId))
		.where(
			and(
				eq(tournament.seasonId, seasonId),
				eq(tournament.createdByPortal, true),
				or(eq(tournamentGame.whiteId, playerId), eq(tournamentGame.blackId, playerId))
			)
		)
		.orderBy(tournament.startsAt, tournamentGame.id)
		.all();
	const players = [
		...new Set(rows.flatMap(({ game }) => [Number(game.whiteId), Number(game.blackId)]))
	].filter(Number.isSafeInteger);
	const names = new Map(
		players.length === 0
			? []
			: db
					.select({ id: user.id, name: user.displayName })
					.from(user)
					.where(inArray(user.id, players))
					.all()
					.map((u) => [String(u.id), u.name])
	);
	const games = rows.map(({ game, t }) => {
		const result = Object.hasOwn(RESULT, game.result)
			? RESULT[game.result as keyof typeof RESULT]
			: '*';
		const accuracy = game.accuracy ?? {};
		const white = accuracy[game.whiteId];
		const black = accuracy[game.blackId];
		return [
			tag('Event', t.name),
			tag('Site', '?'),
			tag('GameId', game.id),
			tag('Date', pgnDate(t.startsAt)),
			tag('White', names.get(game.whiteId) ?? game.whiteId),
			tag('Black', names.get(game.blackId) ?? game.blackId),
			tag('Result', result),
			tag('TimeControl', t.clock),
			...(white === undefined ? [] : [tag('WhiteAccuracy', String(white))]),
			...(black === undefined ? [] : [tag('BlackAccuracy', String(black))]),
			'',
			game.clocks
				? `{ ${comment(`clock after each ply, centiseconds: ${game.clocks.join(' ')}`)} } ${result}`
				: `${result}`
		].join('\n');
	});
	return {
		filename: `${player.displayName.replace(/[^A-Za-z0-9_-]/g, '_')}-${seasonId.slice(0, 12)}.pgn`,
		pgn: games.join('\n\n') + (games.length > 0 ? '\n' : ''),
		games: games.length
	};
}
