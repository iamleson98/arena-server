// Scenario (c): `/api/me` at a fixed rate, anonymous and with one session cookie, each request from
// a random client address (`run-server.sh` sets ADDRESS_HEADER=CF-Connecting-IP, as production).
//   k6 run -e COOKIE=dev-session=<token> scripts/load/me.js
import http from 'k6/http';
import { check } from 'k6';

const BASE = __ENV.BASE ?? 'http://127.0.0.1:4173';
const RATE = Number(__ENV.RATE ?? 20);
const COOKIE = __ENV.COOKIE ?? '';

const scenario = (exec) => ({
	executor: 'constant-arrival-rate',
	exec,
	rate: RATE,
	timeUnit: '1s',
	duration: __ENV.DURATION ?? '30s',
	preAllocatedVUs: 20,
	maxVUs: 80
});

export const options = {
	summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
	discardResponseBodies: true,
	scenarios: { anonymous: scenario('anonymous'), session: scenario('withSession') },
	thresholds: {
		'http_req_failed{scenario:anonymous}': ['rate<0.01'],
		'http_req_failed{scenario:session}': ['rate<0.01'],
		'http_req_duration{scenario:anonymous}': ['p(99)<50'],
		'http_req_duration{scenario:session}': ['p(99)<50']
	}
};

const octet = () => Math.floor(Math.random() * 254) + 1;
const clientAddress = () => `10.${octet()}.${octet()}.${octet()}`;

export function anonymous() {
	const response = http.get(`${BASE}/api/me`, {
		headers: { 'cf-connecting-ip': clientAddress() },
		tags: { name: 'me-anonymous' }
	});
	check(response, { 200: (r) => r.status === 200 });
}

export function withSession() {
	const response = http.get(`${BASE}/api/me`, {
		headers: { cookie: COOKIE, 'cf-connecting-ip': clientAddress() },
		tags: { name: 'me-session' }
	});
	check(response, { 200: (r) => r.status === 200 });
}
