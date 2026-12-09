// Scenario (a): origin misses on the public pages at a fixed arrival rate. Run against `node build`
// on 127.0.0.1 with a seeded demo database (`run-server.sh`). No CDN in front: every
// request reaches the origin, which is what a cache miss or a purge storm costs.
//   k6 run -e RATE=100 -e PLAYERS=a,b,c -e GAMES=x,y scripts/load/origin-mix.js
import http from 'k6/http';
import { check } from 'k6';

const BASE = __ENV.BASE ?? 'http://127.0.0.1:4173';
const RATE = Number(__ENV.RATE ?? 50);
const DURATION = __ENV.DURATION ?? '30s';
const PLAYERS = (__ENV.PLAYERS ?? '').split(',').filter(Boolean);
const GAMES = (__ENV.GAMES ?? '').split(',').filter(Boolean);
const QUERIES = ['minh', 'tran', 'a', 'nguyen', 'bao', 'zz'];

export const options = {
	summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
	discardResponseBodies: true,
	scenarios: {
		mix: {
			executor: 'constant-arrival-rate',
			rate: RATE,
			timeUnit: '1s',
			duration: DURATION,
			preAllocatedVUs: Math.max(20, RATE),
			maxVUs: RATE * 4
		}
	},
	thresholds: { http_req_failed: ['rate<0.01'] }
};

const pick = (list) => list[Math.floor(Math.random() * list.length)];

function path() {
	const roll = Math.random();
	if (roll < 0.25) return '/';
	if (roll < 0.45) return '/standings';
	if (roll < 0.55) return `/standings?q=${pick(QUERIES)}`;
	if (roll < 0.7 && PLAYERS.length) return `/players/${pick(PLAYERS)}`;
	if (roll < 0.75 && GAMES.length) return `/game/${pick(GAMES)}`;
	if (roll < 0.8) return '/leaderboard/blitz';
	if (roll < 0.9) return '/standings/__data.json?x-sveltekit-invalidated=001';
	return '/__data.json?x-sveltekit-invalidated=001';
}

export default function () {
	const target = path();
	const response = http.get(`${BASE}${target}`, { tags: { name: target.split('?')[0] } });
	check(response, { 200: (r) => r.status === 200 });
}
