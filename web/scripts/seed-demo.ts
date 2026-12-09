import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdirSync as mkdir, writeFileSync as write } from 'node:fs';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { DEFAULT_DATABASE_PATH, openDatabase, type Db } from '../src/lib/server/db/connection.ts';
import { migrateDb } from '../src/lib/server/db/migrate.ts';
import { userActor } from '../src/lib/server/db/ids.ts';
import {
	announcement,
	identity,
	passwordCredential,
	rulesVersion,
	season,
	seasonParticipant,
	seasonStanding,
	session,
	sponsor,
	syncJob,
	syncState,
	tournament,
	trophy,
	user,
	adminTotp
} from '../src/lib/server/db/schema.ts';
import { randomToken, sha256Hex } from '../src/lib/server/auth/crypto.ts';
import { hashPassword } from '../src/lib/server/auth/password.ts';
import { sealTotpSecret } from '../src/lib/server/auth/stepup/secret-box.ts';
import { adminSecretKey } from '../src/lib/server/auth/stepup/config.ts';
import { base32Encode } from '../src/lib/server/auth/stepup/base32.ts';
import { recomputeSeason, refreshLive } from '../src/lib/server/standings/recompute.ts';
import { addFinalSnapshot, addResults, shuffled } from '../tests/standings/world.ts';
import {
	OPENINGS,
	addLeaderboard,
	addMirrorGame,
	addRating
} from '../tests/portal/mirror-world.ts';
import {
	ARENA_FEED_JOB,
	ARENA_LEADERBOARD_JOB,
	ARENA_RATINGS_JOB,
	FEED_HEAD_KEY,
	FEED_SEQ_KEY,
	leaderboardMetaKey,
	type PerfCode
} from '../src/lib/server/arena/types.ts';
import { nameKey } from '../src/lib/schemas/profile.ts';

// Deterministic demo database for the public pages, screenshots and Playwright. Everything is
// fake and generated from fixed seeds; the only moving part is "now". It writes rows only:
// no code path in the app knows about it. Refuses to run in production.

if (process.env.NODE_ENV === 'production') {
	console.error('seed-demo: refusing to run with NODE_ENV=production');
	process.exit(1);
}

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const NOW = Date.now();
const file = process.env.DATABASE_PATH ?? './data/demo.db';
if (file === DEFAULT_DATABASE_PATH) {
	console.error(`seed-demo: refusing to overwrite ${DEFAULT_DATABASE_PATH}; set DATABASE_PATH`);
	process.exit(1);
}
for (const suffix of ['', '-wal', '-shm']) {
	if (existsSync(file + suffix)) rmSync(file + suffix);
}
const db: Db = openDatabase(file);
migrateDb(db);

// ---- deterministic randomness ----
let seed = 20260101;
const next = (): number => {
	seed = (seed * 1103515245 + 12345) & 0x7fffffff;
	return seed / 0x7fffffff;
};
const between = (min: number, max: number): number => Math.floor(min + next() * (max - min + 1));

// ---- players ----
const GIVEN = [
	'minh',
	'anh',
	'bao',
	'khoa',
	'linh',
	'huy',
	'trang',
	'nam',
	'quang',
	'thuy',
	'hieu',
	'phuong',
	'duc',
	'lan',
	'tuan',
	'mai',
	'long',
	'ngoc',
	'son',
	'ha'
];
const FAMILY = ['nguyen', 'tran', 'le', 'pham', 'hoang', 'vu', 'dang', 'bui', 'do', 'ngo'];
const PLAYER_INDEX = 11;
const PLAYER_NAME = 'demo_player';
const VISITOR_NAME = 'demo_visitor';
const ADMIN_NAME = 'demo_admin';
/** The demo player's password (tests/e2e/account signs in with it). */
const PLAYER_PASSWORD = 'demo-password-2026';
// The admin is inserted first (id 1, `ADMIN_USER_IDS=1` in the Playwright configs), the players
// next (ids 2..41), the visitor last.
const ADMIN_ID = 1;
const FIRST_PLAYER_ID = 2;

interface Player {
	id: number;
	name: string;
	/** Playing strength, only to order the demo results. */
	rating: number;
}
const players: Player[] = Array.from({ length: 40 }, (_, i) => {
	const family = FAMILY[(i * 7) % FAMILY.length]!;
	const given = GIVEN[(i * 3 + Math.floor(i / 5)) % GIVEN.length]!;
	const year = 2003 + ((i * 5) % 12);
	const base = i % 3 === 0 ? `${family}${given}${year}` : `${given}_${family}${(i * 13) % 97}`;
	return {
		id: FIRST_PLAYER_ID + i,
		name: i === PLAYER_INDEX ? PLAYER_NAME : base,
		rating: Math.round(2150 - i * 27 - between(0, 40))
	};
});
const PLAYER_ID = FIRST_PLAYER_ID + PLAYER_INDEX;
const VISITOR_ID = FIRST_PLAYER_ID + players.length;

// ---- rules, seasons ----
db.insert(rulesVersion)
	.values({
		version: '1.0',
		textVi: 'Thể lệ mùa giải (nội dung mẫu cho bản demo).',
		textEn: 'Season rules (sample content for the demo).',
		changelog: 'Phiên bản đầu tiên',
		effectiveAt: NOW - 240 * DAY,
		material: false
	})
	.run();

const PREV = 'season-1';
const CURR = 'season-2';
const seasonBase = { perfs: ['blitz'], config: {}, rulesVersion: '1.0' };
db.insert(season)
	.values({
		...seasonBase,
		id: PREV,
		name: 'Mùa 1',
		startsAt: NOW - 240 * DAY,
		endsAt: NOW - 100 * DAY,
		status: 'final',
		frozenAt: NOW - 100 * DAY,
		reviewEndsAt: NOW - 93 * DAY,
		createdAt: NOW - 250 * DAY
	})
	.run();
db.insert(season)
	.values({
		...seasonBase,
		id: CURR,
		name: 'Mùa 2',
		startsAt: NOW - 60 * DAY,
		endsAt: NOW + 83 * DAY,
		status: 'live',
		createdAt: NOW - 70 * DAY
	})
	.run();

// ---- users and participants ----
// Every account signs in with a password identity at `<name>@demo.test`, already verified.
const insertUser = (id: number, name: string) => {
	const createdAt = NOW - between(70, 400) * DAY;
	const email = `${name.toLowerCase()}@demo.test`;
	db.insert(user)
		.values({
			id,
			displayName: name,
			nameKey: nameKey(name),
			birthDate: `${between(1975, 2008)}-0${between(1, 9)}-1${between(0, 9)}`,
			rulesVersion: '1.0',
			rulesAcceptedAt: createdAt,
			createdAt
		})
		.run();
	db.insert(identity)
		.values({
			provider: 'password',
			subject: email,
			userId: id,
			email,
			emailVerifiedAt: createdAt,
			createdAt
		})
		.run();
};

insertUser(ADMIN_ID, ADMIN_NAME);
for (const p of players) insertUser(p.id, p.name);
insertUser(VISITOR_ID, VISITOR_NAME);
db.insert(passwordCredential)
	.values({ userId: PLAYER_ID, hash: await hashPassword(PLAYER_PASSWORD), updatedAt: NOW })
	.run();

const join = (seasonId: string, p: Player, joinedAt: number) =>
	db
		.insert(seasonParticipant)
		.values({
			seasonId,
			userId: p.id,
			joinedAt,
			rulesVersionAccepted: '1.0',
			rulesAcceptedAt: joinedAt,
			status: 'active'
		})
		.run();
players.forEach((p, i) => join(CURR, p, NOW - (59 - (i % 20)) * DAY));
players.slice(0, 14).forEach((p) => join(PREV, p, NOW - 235 * DAY));

// ---- tournaments of the live season ----
const strength = new Map(players.map((p) => [p.id, p.rating]));
const order = (ids: readonly number[]): number[] =>
	[...ids]
		.map((id) => ({ id, s: (strength.get(id) ?? 1500) + between(-260, 260) }))
		.sort((a, b) => b.s - a.s)
		.map((x) => x.id);
const field = (share: number): number[] =>
	shuffled(
		players.map((p) => p.id),
		between(1, 9999)
	).slice(0, Math.round(players.length * share));

const FORMATS = [
	{ kind: 'arena', clock: '180+0', perf: 'blitz', minutes: 90, name: 'Blitz Arena 3+0' },
	{ kind: 'arena', clock: '180+2', perf: 'blitz', minutes: 120, name: 'Blitz Arena 3+2' },
	{ kind: 'swiss', clock: '300+3', perf: 'blitz', minutes: null, name: 'Blitz Swiss 5+3' },
	{ kind: 'arena', clock: '300+0', perf: 'blitz', minutes: 90, name: 'Blitz Arena 5+0' }
] as const;
const lichessId = (n: number): string => `hv${String(n).padStart(6, '0')}`.slice(0, 8);

let tournamentNo = 0;
const addTournament = (
	startsAt: number,
	status: 'finished' | 'started' | 'created',
	format: (typeof FORMATS)[number]
): string => {
	tournamentNo += 1;
	const id = lichessId(tournamentNo);
	db.insert(tournament)
		.values({
			id,
			lichessId: id,
			kind: format.kind,
			seasonId: CURR,
			name: `${format.name} · #${tournamentNo}`,
			clock: format.clock,
			startsAt,
			minutes: format.minutes,
			rounds: format.kind === 'swiss' ? 9 : null,
			status,
			finishedAt:
				status === 'finished'
					? startsAt + (format.minutes ?? 100) * MINUTE + 3 * MINUTE
					: null,
			conditions: { minAccountAgeInDays: 14 },
			createdByPortal: true,
			perf: format.perf,
			fieldSize: null
		})
		.run();
	return id;
};

for (let i = 0; i < 8; i++) {
	const startsAt = NOW - (57 - i * 7) * DAY - ((i * 3) % 5) * HOUR;
	const id = addTournament(startsAt, 'finished', FORMATS[i % FORMATS.length]!);
	const ranked = order(field(0.55 + next() * 0.35));
	addResults(db, id, ranked, { final: true, fetchedAt: startsAt + 4 * HOUR });
	db.update(tournament).set({ fieldSize: ranked.length }).where(eq(tournament.id, id)).run();
	addFinalSnapshot(db, id, startsAt + 4 * HOUR);
}

const running = addTournament(NOW - 40 * MINUTE, 'started', FORMATS[1]!);
addResults(db, running, order(field(0.6)), { final: false, fetchedAt: NOW - 30_000 });
[2 * DAY, 6 * DAY + 2 * HOUR, 9 * DAY].forEach((offset, i) =>
	addTournament(NOW + offset, 'created', FORMATS[[0, 2, 3][i]!]!)
);

// ---- sync health: static demo jobs that never turn stale on their own ----
for (const name of [
	'standings_recompute',
	'live_projection',
	ARENA_FEED_JOB,
	ARENA_RATINGS_JOB,
	ARENA_LEADERBOARD_JOB
]) {
	db.insert(syncJob)
		.values({ name, cadenceMs: DAY, nextRunAt: NOW + DAY, enabled: true })
		.run();
	db.insert(syncState)
		.values({ key: `last_success:${name}`, value: String(NOW - 45_000), updatedAt: NOW })
		.run();
}

// ---- arena mirror: games, ratings, leaderboards (as the sync jobs would have copied them) ----
// `DemoG001` is the demo player's newest game; they have more than a page of games.
const RESULTS = ['1-0', '0-1', '1/2-1/2'] as const;
const DEMO_GAMES = 90;
const elo = new Map(players.map((p) => [p.id, p.rating - 600]));
const gamesOf = new Map<number, number>();
let lastGameId = '';
for (let n = 1; n <= DEMO_GAMES; n++) {
	// the demo player is in every third game, the rest pair neighbours of the table
	const a = n % 3 === 0 ? PLAYER_ID : players[(n * 7) % players.length]!.id;
	let b = players[(n * 11 + 3) % players.length]!.id;
	if (b === a) b = players[(n * 11 + 4) % players.length]!.id;
	const [white, black] = n % 2 === 0 ? [a, b] : [b, a];
	const opening = OPENINGS[n % OPENINGS.length]!;
	const mated = opening === OPENINGS[3];
	const result = mated ? '0-1' : RESULTS[between(0, 2)]!;
	const score = result === '1-0' ? 1 : result === '0-1' ? 0 : 0.5;
	const delta = Math.round((score - 0.5) * 16);
	const rated = n % 10 !== 0;
	const perf: PerfCode = n % 5 === 0 ? 2 : 3;
	const before = { w: elo.get(white)!, b: elo.get(black)! };
	const id = `DemoG${String(DEMO_GAMES + 1 - n).padStart(3, '0')}`;
	addMirrorGame(db, {
		id,
		seq: n,
		white,
		black,
		perf,
		rated,
		init: perf === 2 ? 6_000 : 18_000,
		inc: perf === 2 ? 0 : 200,
		endMs: NOW - (DEMO_GAMES + 1 - n) * 3 * HOUR,
		status: mated ? 'mate' : result === '1/2-1/2' ? 'draw' : 'resign',
		result,
		moves: opening,
		rating: rated ? { w: [before.w, delta], b: [before.b, -delta] } : undefined
	});
	if (rated) {
		elo.set(white, before.w + delta);
		elo.set(black, before.b - delta);
		for (const user of [white, black]) gamesOf.set(user, (gamesOf.get(user) ?? 0) + 1);
	}
	lastGameId = id;
}
for (const [userId, games] of gamesOf) {
	addRating(db, userId, 3, elo.get(userId)!, games, NOW - HOUR);
}
const board = [...gamesOf.keys()]
	.sort((x, y) => elo.get(y)! - elo.get(x)!)
	.slice(0, 20)
	.map((userId) => ({
		userId,
		rating: elo.get(userId)!,
		games: gamesOf.get(userId)!,
		lastMs: NOW - HOUR
	}));
addLeaderboard(db, 3, board);
for (const perf of [2, 3] as const) {
	db.insert(syncState)
		.values({
			key: leaderboardMetaKey(perf),
			value: JSON.stringify({
				updatedMs: NOW - 40_000,
				minGames: 1,
				maxRd: 110,
				activeDays: 30
			}),
			updatedAt: NOW
		})
		.run();
}
db.insert(syncState)
	.values({ key: FEED_SEQ_KEY, value: String(DEMO_GAMES), updatedAt: NOW })
	.run();
db.insert(syncState).values({ key: FEED_HEAD_KEY, value: lastGameId, updatedAt: NOW }).run();

// ---- standings ----
const official = recomputeSeason(db, CURR, NOW - 25 * MINUTE);
if (!official.ok) throw new Error(`official standings failed: ${official.error}`);
if (!refreshLive(db, CURR, NOW - 20_000)) throw new Error('live projection failed');

// ---- the previous, final season: standings and the podium ----
players.slice(0, 14).forEach((p, i) => {
	db.insert(seasonStanding)
		.values({
			seasonId: PREV,
			userId: p.id,
			points: 118 - i * 6.5,
			breakdown: [],
			rank: i + 1,
			computedAt: NOW - 93 * DAY
		})
		.run();
});
players.slice(0, 3).forEach((p, i) => {
	db.insert(trophy)
		.values({
			id: `demo-trophy-${i + 1}`,
			seasonId: PREV,
			userId: p.id,
			rank: i + 1,
			awardedAt: NOW - 93 * DAY
		})
		.run();
});

// ---- announcement ----
db.insert(announcement)
	.values({
		id: 'demo-announcement',
		textVi: 'Giải Blitz Arena đặc biệt cuối tuần này: gấp đôi điểm thưởng cho top 3!',
		textEn: 'Special weekend Blitz Arena: double bonus for the top 3!',
		startsAt: NOW - DAY,
		endsAt: NOW + 5 * DAY,
		authorId: userActor(ADMIN_ID),
		createdAt: NOW - DAY
	})
	.run();

// ---- sponsors (logos are real files under MEDIA_DIR) ----
const dir = path.resolve(process.env.MEDIA_DIR || './data/media', 'sponsors');
mkdir(dir, { recursive: true });
const logoOf = async (input: Buffer | string): Promise<{ hash: string; ext: 'png' }> => {
	const png = await sharp(input, { density: 300 })
		.resize(480, 240, { fit: 'inside' })
		.png()
		.toBuffer();
	const hash = createHash('sha256').update(png).digest('hex');
	write(path.join(dir, `${hash}.png`), png);
	return { hash, ext: 'png' };
};
const wordmark = (text: string, color: string): Buffer =>
	Buffer.from(
		`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="240"><rect width="480" height="240" fill="${color}"/><text x="240" y="138" font-family="sans-serif" font-size="56" font-weight="800" fill="#ffffff" text-anchor="middle">${text}</text></svg>`
	);
const hocvui = await logoOf(path.resolve('../docs/portal/design/hocvui-logo.svg'));
const specs = [
	{
		name: 'Học Vui',
		tier: 'title',
		logo: hocvui,
		blurbVi: 'Chủ sở hữu nền tảng và nhà tài trợ chính của mùa giải.',
		blurbEn: 'Platform owner and title sponsor of the season.',
		linkUrl: 'https://www.hocvui.org/',
		amount: 150_000_000,
		showAmount: true
	},
	{
		name: 'Cờ Việt Academy',
		tier: 'gold',
		logo: await logoOf(wordmark('Cờ Việt', '#b45309')),
		blurbVi: 'Học viện cờ vua cho thiếu nhi.',
		blurbEn: 'A chess academy for young players.',
		linkUrl: 'https://example.com/co-viet',
		amount: 60_000_000,
		showAmount: false
	},
	{
		name: 'Sao Mai Books',
		tier: 'gold',
		logo: await logoOf(wordmark('Sao Mai', '#0f766e')),
		blurbVi: 'Sách và dụng cụ cờ vua.',
		blurbEn: 'Chess books and equipment.',
		linkUrl: 'https://example.com/sao-mai',
		amount: null,
		showAmount: false
	},
	{
		name: 'Trà Hạc Silver',
		tier: 'silver',
		logo: await logoOf(wordmark('Trà Hạc', '#475569')),
		blurbVi: 'Đồng hành cùng người chơi.',
		blurbEn: 'Fuelling the players.',
		linkUrl: 'https://example.com/tra-hac',
		amount: null,
		showAmount: false
	},
	{
		name: 'Bình Minh Cafe',
		tier: 'bronze',
		logo: await logoOf(wordmark('Bình Minh', '#9a3412')),
		blurbVi: '',
		blurbEn: '',
		linkUrl: 'https://example.com/binh-minh',
		amount: null,
		showAmount: false
	}
] as const;
specs.forEach((s, i) =>
	db
		.insert(sponsor)
		.values({
			id: `01HZ${String(i + 1).padStart(22, '0')}`,
			name: s.name,
			tier: s.tier,
			blurbVi: s.blurbVi,
			blurbEn: s.blurbEn,
			mediaHash: s.logo.hash,
			mediaExt: s.logo.ext,
			linkUrl: s.linkUrl,
			amount: s.amount,
			currency: 'VND',
			showAmount: s.showAmount,
			active: true,
			sortOrder: i,
			createdAt: NOW - 10 * DAY,
			updatedAt: NOW - 10 * DAY
		})
		.run()
);

// ---- sessions with known dev tokens (hashed exactly as the app stores them) ----
const key = adminSecretKey(process.env);
const totpSecret = Buffer.from('demo-admin-totp-20b!', 'utf8');
db.insert(adminTotp)
	.values({
		userId: ADMIN_ID,
		secretEnc: sealTotpSecret(totpSecret, key, ADMIN_ID),
		lastStep: 0,
		failedCount: 0,
		lockedUntil: null,
		enrolledAt: NOW - DAY
	})
	.run();
// Same shape as auth/sessions.ts createSession: the cookie holds the token, the row its SHA-256.
const open = (userId: number, admin: boolean) => {
	const token = randomToken(32);
	const expiresAt = NOW + (admin ? 8 * HOUR : 90 * DAY);
	db.insert(session)
		.values({
			id: sha256Hex(token),
			userId,
			createdAt: NOW,
			expiresAt,
			lastSeenAt: NOW,
			ipHash: null,
			userAgent: 'demo-seed',
			adminActiveAt: admin ? NOW : null,
			adminVerifiedUntil: null
		})
		.run();
	return { token, expiresAt };
};
const sessions = {
	player: open(PLAYER_ID, false),
	visitor: open(VISITOR_ID, false),
	admin: open(ADMIN_ID, true),
	adminFresh: open(ADMIN_ID, true)
};
db.update(session)
	.set({ adminVerifiedUntil: sessions.admin.expiresAt })
	.where(eq(session.id, sha256Hex(sessions.admin.token)))
	.run();

const cookieName = 'dev-session';
const cookies = Object.fromEntries(
	Object.entries(sessions).map(([name, s]) => [name, { name: cookieName, value: s.token }])
);
const out = path.resolve('data/demo-cookies.json');
mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(
	out,
	JSON.stringify(
		{
			cookies,
			users: { player: PLAYER_NAME, visitor: VISITOR_NAME, admin: ADMIN_NAME },
			adminTotpBase32: base32Encode(totpSecret)
		},
		null,
		2
	)
);
db.$client.close();
console.log(`seeded ${file} (season ${CURR}, ${players.length} players); cookies in ${out}`);
