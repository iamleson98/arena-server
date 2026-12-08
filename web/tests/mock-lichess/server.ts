import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
	buildFixtures,
	ORGANIZER,
	TEAM_ID,
	type MockArena,
	type MockData,
	type MockGame,
	type MockProfile,
	type MockSwiss
} from './fixtures.ts';

export interface Behaviour {
	/** The next `count` requests answer 429 (with `Retry-After` when given). */
	rateLimit?: { count: number; retryAfter?: number };
	/** The next `count` requests answer with this 5xx status. */
	serverError?: { count: number; status?: number };
	/** Every connection is destroyed. */
	outage?: boolean;
	/** NDJSON streams end in the middle of the last line and the connection drops. */
	truncate?: boolean;
	/** NDJSON streams get one garbage line after the first. */
	malformedLine?: boolean;
	/** NDJSON streams write one line and wait for this gate before the rest. */
	gate?: Promise<void>;
	/** NDJSON streams end cleanly after this many lines (an early EOF, no error). */
	earlyEof?: number;
	/** Requests whose path contains this text answer 500 (one failing tournament). */
	failPath?: string;
	/**
	 * The next `count` creations and updates are applied, then the connection is destroyed before
	 * the answer: the caller sees a network error although the tournament exists.
	 */
	loseResponse?: { count: number };
	/** The games export is throttled to this many games per second (via `mock.sleep`). */
	gamesPerSecond?: number;
}

export interface LoggedRequest {
	method: string;
	path: string;
	query: Record<string, string>;
	authorization: string | undefined;
	userAgent: string | undefined;
	body: string;
}

export interface MockLichess {
	url: string;
	data: MockData;
	/** Tournaments created through the API since the last reset, against the daily quota. */
	created: { public: number; private: number };
	/** Creations allowed per day (Lichess: 12 public, 24 private); more answer 429. */
	quota: { public: number; private: number };
	behaviour: Behaviour;
	requests: LoggedRequest[];
	/** Waits between throttled games; tests replace it to advance a fake clock instead. */
	sleep: (ms: number) => Promise<void>;
	/** Replaces the dataset (default: the fixtures). */
	reset(now?: number): void;
	/** Makes the stream wait after its first line; call the result to let it continue. */
	slowStreams(): () => void;
	arena(id: string): MockArena;
	swiss(id: string): MockSwiss;
	profile(id: string): MockProfile;
	close(): Promise<void>;
}

const teamOf = (path: string) => /^\/api\/team\/([^/]+)\//.exec(path)?.[1];

function readBody(request: IncomingMessage): Promise<string> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		request.on('data', (chunk: Buffer) => chunks.push(chunk));
		request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
	});
}

function json(response: ServerResponse, status: number, body: unknown): void {
	response.writeHead(status, { 'content-type': 'application/json' });
	response.end(JSON.stringify(body));
}

const WRITE_PATHS = [
	/^\/api\/tournament$/,
	/^\/api\/tournament\/[^/]+$/,
	/^\/api\/tournament\/[^/]+\/terminate$/,
	/^\/api\/swiss\/new\/[^/]+$/,
	/^\/api\/swiss\/[^/]+\/edit$/,
	/^\/api\/swiss\/[^/]+\/terminate$/
];
const organizerWrite = (path: string) => WRITE_PATHS.some((pattern) => pattern.test(path));
const conditionsOf = (form: Record<string, string>) =>
	Object.fromEntries(Object.entries(form).filter(([key]) => key.startsWith('conditions.')));
const missing = (form: Record<string, string>, fields: string[]) =>
	fields.filter((field) => form[field] === undefined || form[field] === '');

/** An in-process Lichess: the endpoints of docs/LICHESS.md, served from fixtures. */
export async function startMockLichess(now?: number): Promise<MockLichess> {
	const mock = {
		data: buildFixtures(now),
		behaviour: {} as Behaviour,
		created: { public: 0, private: 0 },
		quota: { public: 12, private: 24 },
		requests: [] as LoggedRequest[],
		sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
	};
	const sockets = new Set<import('node:net').Socket>();

	async function ndjson(
		response: ServerResponse,
		lines: unknown[],
		throttled = false
	): Promise<void> {
		response.writeHead(200, { 'content-type': 'application/x-ndjson' });
		const { behaviour } = mock;
		const out = lines
			.slice(0, behaviour.earlyEof ?? lines.length)
			.map((line) => JSON.stringify(line));
		if (behaviour.malformedLine && out.length > 0) out.splice(1, 0, '{"rank": not json');
		for (const [index, line] of out.entries()) {
			const last = index === out.length - 1;
			if (behaviour.truncate && last) {
				response.write(line.slice(0, Math.max(1, Math.floor(line.length / 2))));
				response.destroy();
				return;
			}
			response.write(`${line}\n`);
			if (index === 0 && behaviour.gate) await behaviour.gate;
			if (throttled && behaviour.gamesPerSecond)
				await mock.sleep(1000 / behaviour.gamesPerSecond);
		}
		response.end();
	}

	const gamesOf = (games: MockGame[], url: URL) => {
		const player = url.searchParams.get('player')?.toLowerCase();
		return player
			? games.filter(
					(g) => g.players.white.user.id === player || g.players.black.user.id === player
				)
			: games;
	};

	const arenaDetail = (arena: MockArena) => ({
		id: arena.id,
		fullName: arena.fullName,
		clock: arena.clock,
		minutes: arena.minutes,
		createdBy: arena.createdBy,
		nbPlayers: arena.nbPlayers ?? arena.results.length,
		isFinished: arena.status === 30,
		secondsToStart: arena.status === 10 ? 600 : undefined,
		startsAt: new Date(arena.startsAt).toISOString(),
		description: arena.description,
		standing: {
			page: 1,
			players: arena.results.slice(0, 10).map((r) => ({
				name: r.username,
				rank: r.rank,
				rating: r.rating,
				score: r.score,
				...(r.title ? { title: r.title } : {})
			}))
		}
	});

	let nextId = 1;

	/** Arena and swiss creation, update and termination (organizer token, form-encoded bodies). */
	function write(
		request: IncomingMessage,
		response: ServerResponse,
		path: string,
		body: string
	): void {
		const form = Object.fromEntries(new URLSearchParams(body));
		const lose = () => {
			const lost = mock.behaviour.loseResponse;
			if (!lost || lost.count <= 0) return false;
			lost.count--;
			request.socket.destroy();
			return true;
		};
		let match: RegExpExecArray | null;
		if ((match = /^\/api\/(tournament|swiss)\/([^/]+)\/terminate$/.exec(path))) {
			const arena = match[1] === 'tournament';
			const found = arena
				? mock.data.arenas.find((a) => a.id === match![2])
				: mock.data.swisses.find((s) => s.id === match![2]);
			if (!found) return json(response, 404, { error: 'Not found' });
			if (found.kind === 'arena') found.status = 30;
			else found.status = 'finished';
			return json(response, 200, { ok: true });
		}
		const create = path === '/api/tournament' || /^\/api\/swiss\/new\//.test(path);
		const required = path.includes('swiss')
			? ['clock.limit', 'clock.increment', 'nbRounds']
			: ['clockTime', 'clockIncrement', 'minutes'];
		const absent = missing(form, required);
		if (absent.length > 0) {
			return json(response, 400, {
				error: Object.fromEntries(absent.map((field) => [field, ['Required']]))
			});
		}
		if (create) {
			const isPrivate = Boolean(form.password);
			const kind = isPrivate ? 'private' : 'public';
			if (mock.created[kind] >= mock.quota[kind]) {
				response.writeHead(429);
				response.end('Too many requests');
				return;
			}
			mock.created[kind]++;
			const id = `mk${String(nextId++).padStart(6, '0')}`;
			if (path === '/api/tournament') {
				const clockTime = Number(form.clockTime);
				const cap = form['conditions.maxRating.rating'];
				mock.data.arenas.push({
					kind: 'arena',
					id,
					createdBy: ORGANIZER,
					fullName: `${form.name ?? 'Arena'} Arena`,
					minutes: Number(form.minutes),
					clock: { limit: clockTime * 60, increment: Number(form.clockIncrement) },
					startsAt: Number(form.startDate),
					status: 10,
					description: form.description,
					conditions: conditionsOf(form),
					private: isPrivate,
					...(cap ? { maxRating: { perf: 'blitz', rating: Number(cap) } } : {}),
					results: [],
					games: []
				});
			} else {
				mock.data.swisses.push({
					kind: 'swiss',
					id,
					createdBy: ORGANIZER,
					name: form.name ?? 'Swiss',
					startsAt: Number(form.startsAt),
					clock: {
						limit: Number(form['clock.limit']),
						increment: Number(form['clock.increment'])
					},
					nbRounds: Number(form.nbRounds),
					status: 'created',
					description: form.description,
					conditions: conditionsOf(form),
					private: isPrivate,
					results: [],
					games: []
				});
			}
			if (lose()) return;
			return json(response, 200, { id });
		}
		const arena = /^\/api\/tournament\//.test(path);
		const target = arena
			? mock.data.arenas.find((a) => a.id === path.split('/')[3])
			: mock.data.swisses.find((s) => s.id === path.split('/')[3]);
		if (!target) return json(response, 404, { error: 'Not found' });
		target.conditions = conditionsOf(form);
		if (form.description !== undefined) target.description = form.description;
		if (lose()) return;
		return json(response, 200, { id: target.id });
	}

	async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const url = new URL(request.url ?? '/', 'http://mock');
		const path = url.pathname;
		const body = await readBody(request);
		mock.requests.push({
			method: request.method ?? 'GET',
			path,
			query: Object.fromEntries(url.searchParams),
			authorization: request.headers.authorization,
			userAgent: request.headers['user-agent'],
			body
		});
		const { behaviour } = mock;
		if (behaviour.outage) {
			request.socket.destroy();
			return;
		}
		if (behaviour.rateLimit && behaviour.rateLimit.count > 0) {
			behaviour.rateLimit.count--;
			response.writeHead(
				429,
				behaviour.rateLimit.retryAfter
					? { 'retry-after': String(behaviour.rateLimit.retryAfter) }
					: {}
			);
			response.end('Too many requests');
			return;
		}
		if (behaviour.serverError && behaviour.serverError.count > 0) {
			behaviour.serverError.count--;
			response.writeHead(behaviour.serverError.status ?? 500);
			response.end('boom');
			return;
		}
		if (behaviour.failPath && path.includes(behaviour.failPath)) {
			response.writeHead(500);
			response.end('boom');
			return;
		}
		const team = teamOf(path);
		const known = team === TEAM_ID;
		let match: RegExpExecArray | null;
		if (request.method === 'GET' && (match = /^\/api\/team\/[^/]+\/users$/.exec(path))) {
			if (!known) return json(response, 404, { error: 'Not found' });
			return ndjson(response, mock.data.members);
		}
		if (request.method === 'GET' && /^\/api\/team\/[^/]+\/requests$/.test(path)) {
			if (!request.headers.authorization)
				return json(response, 401, { error: 'No authentication' });
			return json(response, 200, mock.data.requests);
		}
		if (
			request.method === 'POST' &&
			(match = /^\/api\/team\/[^/]+\/request\/([^/]+)\/(accept|decline)$/.exec(path))
		) {
			if (!request.headers.authorization)
				return json(response, 401, { error: 'No authentication' });
			const userId = match[1];
			mock.data.requests = mock.data.requests.filter((r) => r.request.userId !== userId);
			if (match[2] === 'accept') {
				mock.data.members.unshift({ id: userId!, name: userId!, joinedTeamAt: Date.now() });
			}
			return json(response, 200, { ok: true });
		}
		if (
			request.method === 'POST' &&
			(match = /^\/api\/team\/[^/]+\/kick\/([^/]+)$/.exec(path))
		) {
			if (!request.headers.authorization)
				return json(response, 401, { error: 'No authentication' });
			mock.data.members = mock.data.members.filter((m) => m.id !== match![1]);
			return json(response, 200, { ok: true });
		}
		if (request.method === 'POST' && /^\/team\/[^/]+\/pm-all$/.test(path)) {
			if (!request.headers.authorization)
				return json(response, 401, { error: 'No authentication' });
			return json(response, 200, { ok: true });
		}
		if (request.method === 'POST' && path.startsWith('/api/') && organizerWrite(path)) {
			if (!request.headers.authorization)
				return json(response, 401, { error: 'No authentication' });
			return write(request, response, path, body);
		}
		if (request.method === 'GET' && /^\/api\/team\/[^/]+\/arena$/.test(path)) {
			const max = Number(url.searchParams.get('max') ?? 100);
			const creator = url.searchParams.get('createdBy');
			return ndjson(
				response,
				mock.data.arenas
					.filter((a) => !creator || a.createdBy.toLowerCase() === creator.toLowerCase())
					.slice(0, max)
					.map((a) => ({
						id: a.id,
						createdBy: a.createdBy,
						system: 'arena',
						minutes: a.minutes,
						clock: a.clock,
						rated: true,
						fullName: a.fullName,
						nbPlayers: a.nbPlayers ?? a.results.length,
						variant: { key: 'standard', short: 'Std', name: 'Standard' },
						startsAt: a.startsAt,
						finishesAt: a.startsAt + a.minutes * 60_000,
						status: a.status,
						perf: { key: 'blitz', name: 'Blitz', position: 1, icon: ')' },
						teamMember: TEAM_ID,
						...(a.maxRating ? { maxRating: a.maxRating } : {})
					}))
			);
		}
		if (request.method === 'GET' && /^\/api\/team\/[^/]+\/swiss$/.test(path)) {
			const creator = url.searchParams.get('createdBy');
			return ndjson(
				response,
				mock.data.swisses
					.filter((s) => !creator || s.createdBy.toLowerCase() === creator.toLowerCase())
					.map((s) => ({
						id: s.id,
						createdBy: s.createdBy,
						startsAt: new Date(s.startsAt).toISOString(),
						name: s.name,
						clock: s.clock,
						variant: 'standard',
						round: s.status === 'finished' ? s.nbRounds : 0,
						nbRounds: s.nbRounds,
						nbPlayers: s.results.length,
						nbOngoing: 0,
						status: s.status,
						rated: true,
						verdicts: { accepted: true, list: [] }
					}))
			);
		}
		if (
			request.method === 'GET' &&
			(match = /^\/api\/tournament\/([^/]+)(?:\/(results|games))?$/.exec(path))
		) {
			const arena = mock.data.arenas.find((a) => a.id === match![1]);
			if (!arena) return json(response, 404, { error: 'Not found' });
			if (!match[2]) return json(response, 200, arenaDetail(arena));
			if (match[2] === 'games') return ndjson(response, gamesOf(arena.games, url), true);
			const nb = Number(url.searchParams.get('nb') ?? arena.results.length);
			const sheet = url.searchParams.get('sheet') === 'true';
			return ndjson(
				response,
				arena.results.slice(0, nb).map(({ scores, ...line }) => ({
					...line,
					...(sheet && scores !== undefined ? { sheet: { scores } } : {})
				}))
			);
		}
		if (
			request.method === 'GET' &&
			(match = /^\/api\/swiss\/([^/]+)(?:\/(results|games))?$/.exec(path))
		) {
			const swiss = mock.data.swisses.find((s) => s.id === match![1]);
			if (!swiss) return json(response, 404, { error: 'Not found' });
			if (match[2] === 'games') return ndjson(response, gamesOf(swiss.games, url), true);
			if (match[2] === 'results') return ndjson(response, swiss.results);
			return json(response, 200, {
				id: swiss.id,
				createdBy: swiss.createdBy,
				startsAt: new Date(swiss.startsAt).toISOString(),
				name: swiss.name,
				clock: swiss.clock,
				variant: 'standard',
				round: swiss.status === 'finished' ? swiss.nbRounds : 1,
				nbRounds: swiss.nbRounds,
				nbPlayers: swiss.results.length,
				nbOngoing: 0,
				status: swiss.status,
				rated: true,
				verdicts: { accepted: true, list: [] }
			});
		}
		if (request.method === 'POST' && path === '/api/users') {
			const ids = body.split(',').filter(Boolean);
			if (ids.length > 300) return json(response, 400, { error: 'too many ids' });
			return json(
				response,
				200,
				ids.flatMap((id) => mock.data.profiles.filter((p) => p.id === id))
			);
		}
		if (
			request.method === 'GET' &&
			(match = /^\/api\/user\/([^/]+)\/rating-history$/.exec(path))
		) {
			const history = mock.data.ratingHistory[match[1]!];
			if (!history) return json(response, 404, { error: 'Not found' });
			return json(response, 200, history);
		}
		json(response, 404, { error: 'Not found' });
	}

	const server: Server = createServer((request, response) => {
		route(request, response).catch(() => {
			if (!response.headersSent) response.writeHead(500);
			response.end();
		});
	});
	server.on('connection', (socket) => {
		sockets.add(socket);
		socket.on('close', () => sockets.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;

	return Object.assign(mock, {
		url: `http://127.0.0.1:${port}`,
		reset(at?: number) {
			mock.data = buildFixtures(at);
			mock.sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
			mock.behaviour = {};
			mock.created = { public: 0, private: 0 };
			mock.quota = { public: 12, private: 24 };
			mock.requests.length = 0;
		},
		slowStreams() {
			let release!: () => void;
			mock.behaviour.gate = new Promise<void>((resolve) => (release = resolve));
			return release;
		},
		arena(id: string) {
			const found = mock.data.arenas.find((a) => a.id === id);
			if (!found) throw new Error(`no arena ${id}`);
			return found;
		},
		swiss(id: string) {
			const found = mock.data.swisses.find((s) => s.id === id);
			if (!found) throw new Error(`no swiss ${id}`);
			return found;
		},
		profile(id: string) {
			const found = mock.data.profiles.find((p) => p.id === id);
			if (!found) throw new Error(`no profile ${id}`);
			return found;
		},
		async close() {
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	}) as MockLichess;
}
