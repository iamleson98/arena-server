import type { z } from 'zod';
import { LichessError } from './errors.ts';

const MAX_LINE_BYTES = 1_048_576;

export interface NdjsonStats {
	ok: number;
	bad: number;
}

export interface NdjsonOptions {
	signal?: AbortSignal;
	/** Fail when no chunk arrives for this long (a hung stream). */
	idleMs?: number;
	/** An empty stream is a valid answer (a team with no tournament yet). */
	allowEmpty?: boolean;
}

/** Splits a byte stream into non-empty lines without buffering more than one line. */
async function* readLines(
	body: ReadableStream<Uint8Array>,
	options: NdjsonOptions
): AsyncGenerator<string> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let pending = '';
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	let idleFired = false;
	const armIdle = () => {
		if (options.idleMs === undefined) return;
		clearTimeout(idleTimer);
		idleTimer = setTimeout(() => {
			idleFired = true;
			void reader.cancel().catch(() => undefined);
		}, options.idleMs);
	};
	const onAbort = () => void reader.cancel().catch(() => undefined);
	options.signal?.addEventListener('abort', onAbort, { once: true });
	try {
		armIdle();
		for (;;) {
			let chunk: ReadableStreamReadResult<Uint8Array>;
			try {
				chunk = await reader.read();
			} catch (cause) {
				if (options.signal?.aborted)
					throw new LichessError('aborted', 'stream aborted', { cause });
				throw new LichessError('network', 'stream interrupted', { cause });
			}
			if (options.signal?.aborted) throw new LichessError('aborted', 'stream aborted');
			if (idleFired) throw new LichessError('timeout', 'stream idle timeout');
			if (chunk.done) break;
			armIdle();
			pending += decoder.decode(chunk.value, { stream: true });
			let newline = pending.indexOf('\n');
			while (newline >= 0) {
				const line = pending.slice(0, newline).trim();
				pending = pending.slice(newline + 1);
				if (options.signal?.aborted) throw new LichessError('aborted', 'stream aborted');
				if (line) yield line;
				newline = pending.indexOf('\n');
			}
			if (pending.length > MAX_LINE_BYTES) {
				yield pending.slice(0, 64); // surfaces as one bad line
				pending = '';
			}
		}
		pending += decoder.decode();
		const last = pending.trim();
		if (last) yield last;
	} finally {
		clearTimeout(idleTimer);
		options.signal?.removeEventListener('abort', onAbort);
		void reader.cancel().catch(() => undefined);
	}
}

/**
 * Consumes an NDJSON response line by line. Each line is parsed with `schema`; a line that is
 * not JSON or does not match is counted in `bad` and skipped. A stream that yields no valid
 * line fails (unless `allowEmpty` and it was empty). `onItem` runs in order and may throw to stop.
 */
export async function consumeNdjson<S extends z.ZodType>(
	response: Response,
	schema: S,
	onItem: (item: z.infer<S>) => void | Promise<void>,
	options: NdjsonOptions = {}
): Promise<NdjsonStats> {
	if (!response.body) throw new LichessError('parse', 'response has no body');
	const stats: NdjsonStats = { ok: 0, bad: 0 };
	for await (const line of readLines(response.body, options)) {
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			stats.bad++;
			continue;
		}
		const parsed = schema.safeParse(value);
		if (!parsed.success) {
			stats.bad++;
			continue;
		}
		stats.ok++;
		await onItem(parsed.data);
	}
	if (stats.ok === 0 && !(options.allowEmpty && stats.bad === 0)) {
		throw new LichessError('parse', `stream had no valid line (${stats.bad} bad)`);
	}
	return stats;
}
