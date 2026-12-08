/** Why a call to an identity provider failed; the message never carries a URL, a header or a body. */
export class UpstreamError extends Error {
	override readonly name = 'UpstreamError';
	readonly kind: 'network' | 'timeout' | 'status' | 'parse';
	readonly status?: number;
	/** The `Retry-After` of a 429, in milliseconds. */
	readonly retryAfterMs?: number;

	constructor(kind: UpstreamError['kind'], status?: number, retryAfterMs?: number) {
		super(status === undefined ? `upstream ${kind}` : `upstream ${kind} ${status}`);
		this.kind = kind;
		this.status = status;
		this.retryAfterMs = retryAfterMs;
	}
}

const TIMEOUT_MS = 8_000;
const MAX_BODY_BYTES = 64 * 1024;

const retryAfterMs = (response: Response): number | undefined => {
	const seconds = Number(response.headers.get('retry-after'));
	return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
};

/** The body as text, read as a stream so a lying or missing Content-Length cannot bypass the cap. */
async function readCapped(response: Response): Promise<string> {
	const declared = Number(response.headers.get('content-length'));
	if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
		void response.body?.cancel().catch(() => undefined);
		throw new UpstreamError('parse');
	}
	const reader = response.body?.getReader();
	if (!reader) return '';
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > MAX_BODY_BYTES) {
			void reader.cancel().catch(() => undefined);
			throw new UpstreamError('parse');
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString('utf8');
}

/**
 * One request to an identity provider (token endpoint, JWKS): hard timeout, redirects refused (a
 * redirect would carry the client secret or the code elsewhere), no credentials (cookies) sent,
 * the body capped at 64 KB. Resolves with the parsed JSON and the response headers, and throws
 * `UpstreamError`. Callers pass the process's global `fetch`, never SvelteKit's `event.fetch`.
 */
export async function upstreamRequest(
	fetchImpl: typeof fetch,
	url: string,
	init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string }
): Promise<{ json: unknown; headers: Headers }> {
	let response: Response;
	try {
		response = await fetchImpl(url, {
			...init,
			redirect: 'error',
			credentials: 'omit',
			signal: AbortSignal.timeout(TIMEOUT_MS)
		});
	} catch (cause) {
		const timedOut = cause instanceof Error && cause.name === 'TimeoutError';
		throw new UpstreamError(timedOut ? 'timeout' : 'network');
	}
	if (!response.ok) {
		void response.body?.cancel().catch(() => undefined);
		throw new UpstreamError('status', response.status, retryAfterMs(response));
	}
	let text: string;
	try {
		text = await readCapped(response);
	} catch (cause) {
		if (cause instanceof UpstreamError) throw cause;
		throw new UpstreamError(
			cause instanceof Error && cause.name === 'TimeoutError' ? 'timeout' : 'network'
		);
	}
	try {
		return { json: JSON.parse(text) as unknown, headers: response.headers };
	} catch {
		throw new UpstreamError('parse');
	}
}
