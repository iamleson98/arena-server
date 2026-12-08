// Scenario (d): 600 open tabs polling the live standings every 12 s (as `features/live.ts` does)
// plus the season status, with ETag revalidation like a browser.
//   k6 run scripts/load/live-poll.js
import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE = __ENV.BASE ?? 'http://127.0.0.1:4173';

export const options = {
	summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
	discardResponseBodies: false,
	scenarios: {
		poll: {
			executor: 'constant-vus',
			vus: Number(__ENV.VUS ?? 600),
			duration: __ENV.DURATION ?? '60s'
		}
	},
	thresholds: {
		'http_req_failed{name:live-standings}': ['rate<0.01'],
		'http_req_failed{name:season-status}': ['rate<0.01'],
		'http_req_duration{name:live-standings}': ['p(99)<100'],
		'http_req_duration{name:season-status}': ['p(99)<100']
	}
};

let etag = null;

export default function () {
	// tabs open at random moments, not all in the same millisecond
	if (__ITER === 0) sleep(Math.random() * 12);
	const headers = etag ? { 'if-none-match': etag } : {};
	const live = http.get(`${BASE}/api/live/standings?limit=50`, {
		headers,
		tags: { name: 'live-standings' }
	});
	check(live, { '200 or 304': (r) => r.status === 200 || r.status === 304 });
	etag = live.headers.Etag ?? live.headers.ETag ?? etag;
	const status = http.get(`${BASE}/api/season/status`, { tags: { name: 'season-status' } });
	check(status, { 200: (r) => r.status === 200 });
	sleep(10 + Math.random() * 4);
}
