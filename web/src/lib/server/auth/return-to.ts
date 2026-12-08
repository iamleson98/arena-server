// `returnTo` is attacker-controlled input that ends up in a Location header: it is accepted
// only as a same-origin path, checked as given, percent-decoded and after URL normalisation.

const BASE = new URL('https://return.invalid');
const MAX_LENGTH = 512;
// eslint-disable-next-line no-control-regex -- control characters (tab, newline) are stripped by browsers, turning `/\t/x` into `//x`
const CONTROL = /[\u0000-\u001f\u007f]/;
// never a place to land after sign-in: the auth routes (a loop) and the non-page endpoints
const NOT_A_PAGE = /^\/(auth|r|api|healthz)(\/|$)/;

const decode = (value: string): string | null => {
	try {
		return decodeURIComponent(value);
	} catch {
		return null;
	}
};

const isPlainPath = (path: string): boolean =>
	path.startsWith('/') && !path.startsWith('//') && !path.includes('\\') && !CONTROL.test(path);

/** A safe same-origin path (with query) to send the browser to, or `/` for anything else. */
export function safeReturnTo(raw: unknown): string {
	if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_LENGTH) return '/';
	if (!isPlainPath(raw)) return '/';
	const decoded = decode(raw);
	if (decoded === null || !isPlainPath(decoded)) return '/';
	let url: URL;
	try {
		url = new URL(raw, BASE);
	} catch {
		return '/';
	}
	if (url.origin !== BASE.origin) return '/';
	const normalized = url.pathname + url.search;
	const decodedPath = decode(url.pathname);
	if (!isPlainPath(normalized) || decodedPath === null || NOT_A_PAGE.test(decodedPath))
		return '/';
	return normalized;
}
