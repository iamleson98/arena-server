// The public read API of arena-server (PROTOCOL §8, `/pub/v1`): unauthenticated JSON, CORS `*`,
// parsed with zod. Also the addresses of the two sockets.
import { z } from 'zod';
import { formatControl } from './clock.ts';
import { replay, splitMoves } from './chess.ts';

export type ArenaEndpoints = {
	/** Player socket. */
	ws: string;
	/** Guest socket. */
	watch: string;
	/** An address under `/pub/v1`. */
	pub: (path: string) => string;
};

/**
 * The endpoints of an arena base URL: `https://play.example.com`, or a path on the page's own
 * origin (a dev proxy prefix such as `/__arena`, resolved against `pageUrl`).
 */
export function arenaEndpoints(
	base: string,
	pageUrl: string | undefined = globalThis.location?.href
): ArenaEndpoints {
	const root = new URL(base.endsWith('/') ? base : `${base}/`, pageUrl);
	const http = (path: string) => new URL(path.replace(/^\//, ''), root).toString();
	const socket = (path: string) => {
		const url = new URL(path, root);
		url.protocol = root.protocol === 'https:' ? 'wss:' : 'ws:';
		return url.toString();
	};
	return {
		ws: socket('ws'),
		watch: socket('watch'),
		pub: (path) => http(`pub/v1/${path.replace(/^\//, '')}`)
	};
}

export class PubError extends Error {
	readonly status: number;

	constructor(status: number) {
		super(`pub request failed (${status})`);
		this.name = 'PubError';
		this.status = status;
	}
}

async function getJson<T>(url: string, schema: z.ZodType<T>, fetcher: typeof fetch): Promise<T> {
	const response = await fetcher(url, { headers: { accept: 'application/json' } });
	if (!response.ok) throw new PubError(response.status);
	const parsed = schema.safeParse(await response.json());
	if (!parsed.success) throw new PubError(0);
	return parsed.data;
}

const liveSide = z.object({ u: z.string(), name: z.string(), r: z.number() });
const liveGame = z.object({
	id: z.string(),
	w: liveSide,
	b: liveSide,
	init: z.number(),
	inc: z.number(),
	ply: z.number(),
	last_move_age_ms: z.number()
});
const liveList = z.object({
	updated_ms: z.number(),
	games: z.array(z.unknown())
});

export type LiveGame = z.infer<typeof liveGame>;
export type LiveList = { updatedMs: number; games: LiveGame[]; invalid: number };

/** Rated games in progress, highest average rating first; a malformed row is dropped, counted. */
export async function fetchLive(
	endpoints: ArenaEndpoints,
	fetcher: typeof fetch = fetch
): Promise<LiveList> {
	const body = await getJson(endpoints.pub('live'), liveList, fetcher);
	const games: LiveGame[] = [];
	let invalid = 0;
	for (const row of body.games) {
		const parsed = liveGame.safeParse(row);
		if (parsed.success) games.push(parsed.data);
		else invalid += 1;
	}
	return { updatedMs: body.updated_ms, games, invalid };
}

const ratingSide = z.object({ before: z.number(), rd: z.number(), delta: z.number() });
const archivedGame = z.object({
	id: z.string(),
	w: z.string(),
	b: z.string(),
	wn: z.string().optional(),
	bn: z.string().optional(),
	init: z.number(),
	inc: z.number(),
	rated: z.boolean(),
	perf_name: z.string().optional(),
	start_ms: z.number(),
	end_ms: z.number(),
	st: z.string(),
	res: z.string(),
	rating: z.object({
		state: z.string(),
		w: ratingSide.optional(),
		b: ratingSide.optional()
	}),
	moves: z.string(),
	clk: z.array(z.number())
});

export type ArchivedGame = z.infer<typeof archivedGame>;

/** A finished rated game; `PubError` 404 for an unrated or unknown game. */
export function fetchArchivedGame(
	endpoints: ArenaEndpoints,
	id: string,
	fetcher: typeof fetch = fetch
): Promise<ArchivedGame> {
	return getJson(endpoints.pub(`games/${encodeURIComponent(id)}`), archivedGame, fetcher);
}

/** "1:05:09" for a PGN `[%clk]` comment, from centiseconds. */
function pgnClock(cs: number): string {
	const s = Math.max(0, Math.floor(cs / 100));
	const h = Math.floor(s / 3600);
	const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
	return `${h}:${m}:${String(s % 60).padStart(2, '0')}`;
}

function pgnString(value: string): string {
	return value.replace(/[\\"]/g, (c) => `\\${c}`).replace(/[\r\n]/g, ' ');
}

function pgnDate(ms: number): string {
	const d = new Date(ms);
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${d.getUTCFullYear()}.${pad(d.getUTCMonth() + 1)}.${pad(d.getUTCDate())}`;
}

/** The archived game as PGN with `[%clk]` comments (SAN replayed here; names, not user ids). */
export function toPgn(game: ArchivedGame, site: string): string {
	const moves = splitMoves(game.moves);
	const { sans } = replay(moves);
	const tags: [string, string][] = [
		[
			'Event',
			!game.rated
				? 'Casual game'
				: game.perf_name
					? `Rated ${game.perf_name} game`
					: 'Rated game'
		],
		['Site', site],
		['Date', pgnDate(game.start_ms)],
		['White', game.wn ?? '?'],
		['Black', game.bn ?? '?'],
		['Result', game.res],
		['TimeControl', `${Math.round(game.init / 100)}+${Math.round(game.inc / 100)}`]
	];
	if (game.rating.state === 'applied' && game.rating.w && game.rating.b) {
		tags.push(['WhiteElo', String(Math.round(game.rating.w.before))]);
		tags.push(['BlackElo', String(Math.round(game.rating.b.before))]);
	}
	tags.push(['Termination', game.st]);
	const body: string[] = [];
	sans.forEach((san, i) => {
		if (i % 2 === 0) body.push(`${i / 2 + 1}.`);
		body.push(san);
		const clk = game.clk[i];
		if (clk !== undefined) body.push(`{ [%clk ${pgnClock(clk)}] }`);
	});
	body.push(game.res);
	const head = tags.map(([k, v]) => `[${k} "${pgnString(v)}"]`).join('\n');
	return `${head}\n\n${body.join(' ')}\n`;
}

/** "5+3" of an archived or live game (centiseconds). */
export const controlOf = (game: { init: number; inc: number }): string =>
	formatControl(game.init, game.inc);
