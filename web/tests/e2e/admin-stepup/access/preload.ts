// Preloaded into the e2e server (`node --import`): answers the Cloudflare Access certs request
// with the public half of the test key, and leaves every other fetch alone. Only used by
// playwright.access.config.ts; nothing in the app knows about it.
import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';

const CERTS = `https://${process.env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`;
const KEY_FILE = process.env.E2E_ACCESS_KEY_FILE ?? '';
const jwk = {
	...createPublicKey(readFileSync(KEY_FILE, 'utf8')).export({
		format: 'jwk'
	}),
	kid: 'e2e-kid',
	alg: 'RS256',
	use: 'sig'
};
const realFetch = globalThis.fetch;
globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
	const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
	return url === CERTS ? Promise.resolve(Response.json({ keys: [jwk] })) : realFetch(input, init);
};
