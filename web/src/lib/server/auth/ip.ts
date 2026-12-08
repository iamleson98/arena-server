import { createHmac, randomBytes } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';

const USER_AGENT_MAX = 200;
// eslint-disable-next-line no-control-regex -- strips control characters from the stored user agent
const CONTROL = /[\u0000-\u001f\u007f]/g;
// Rate-limit keys only: random for the life of the process, so a key is stable (buckets do not
// reset at midnight) yet means nothing outside this process. Never stored, never logged.
const PROCESS_KEY = randomBytes(32);
const DEV_KEY = 'dev-unknown';

/** The eight 16-bit groups of a valid IPv6 address, lowercase, zero padded. */
function ipv6Groups(address: string): string[] {
	let text = address;
	const embedded = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
	if (embedded) {
		const [, a, b, c, d] = embedded.map(Number);
		text = `${text.slice(0, embedded.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
	}
	const [left, right] = text.split('::');
	const head = left ? left.split(':') : [];
	const tail = right ? right.split(':') : [];
	const fill = right === undefined ? 0 : 8 - head.length - tail.length;
	return [...head, ...Array<string>(fill).fill('0'), ...tail].map((g) => g.padStart(4, '0'));
}

/**
 * What a client is limited as: an IPv4 address as is (one subscriber, or one CGNAT pool),
 * an IPv6 address as its /64 (one subscriber owns a whole /64, so per-address keys are free to
 * mint). IPv4-mapped IPv6 counts as IPv4. `null` for anything that is not an IP address.
 */
export function addressKey(address: string): string | null {
	let text = address.trim().replace(/^\[|\]$/g, '');
	text = text.split('%')[0].toLowerCase();
	const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
	if (mapped) text = mapped[1];
	if (isIPv4(text)) return `v4:${text}`;
	if (isIPv6(text)) return `v6:${ipv6Groups(text).slice(0, 4).join(':')}`;
	return null;
}

/**
 * The rate-limit key of the caller, or `null` when the address cannot be determined. The
 * address comes from SvelteKit's `getClientAddress()`, which adapter-node bases on
 * `ADDRESS_HEADER` (`CF-Connecting-IP`, D-21; checked at startup); no forwarding header is read
 * here. In production an unknown address is refused by the caller (never one shared bucket);
 * the dev server has no such header, so there it maps to a fixed key.
 */
export function clientKey(
	event: { getClientAddress: () => string },
	production: boolean
): string | null {
	let address: string;
	try {
		address = event.getClientAddress();
	} catch {
		address = '';
	}
	const key = address ? addressKey(address) : null;
	if (key) return createHmac('sha256', PROCESS_KEY).update(key).digest('hex').slice(0, 32);
	return production ? null : DEV_KEY;
}

/** The user agent, stripped of control characters and truncated. */
export const truncateUserAgent = (value: string | null): string | null =>
	value ? value.replace(CONTROL, '').slice(0, USER_AGENT_MAX) : null;
