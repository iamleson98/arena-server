import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { consumeNdjson } from '../../src/lib/server/lichess/ndjson.ts';
import { isLichessError } from '../../src/lib/server/lichess/errors.ts';

const Line = z.object({ rank: z.number(), username: z.string() });
const encoder = new TextEncoder();

function streamOf(chunks: string[], options: { error?: boolean; hang?: boolean } = {}): Response {
	let index = 0;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (index < chunks.length) {
				controller.enqueue(encoder.encode(chunks[index++]));
				return;
			}
			if (options.error) controller.error(new TypeError('terminated'));
			else if (!options.hang) controller.close();
			else return new Promise(() => undefined);
		}
	});
	return new Response(body);
}

async function collect(response: Response, options: Parameters<typeof consumeNdjson>[3] = {}) {
	const items: z.infer<typeof Line>[] = [];
	const stats = await consumeNdjson(response, Line, (item) => void items.push(item), options);
	return { items, stats };
}

afterEach(() => vi.useRealTimers());

describe('consumeNdjson', () => {
	it('parses lines that arrive split across chunks, including a last line without newline', async () => {
		const { items, stats } = await collect(
			streamOf([
				'{"rank":1,"user',
				'name":"a"}\n{"rank":2,',
				'"username":"b"}\n',
				'{"rank":3,"username":"c"}'
			])
		);
		expect(items.map((i) => i.username)).toEqual(['a', 'b', 'c']);
		expect(stats).toEqual({ ok: 3, bad: 0 });
	});

	it('handles multi-byte characters cut between chunks', async () => {
		const bytes = encoder.encode('{"rank":1,"username":"Đỗ Lê"}\n');
		const response = new Response(
			new ReadableStream({
				start(controller) {
					controller.enqueue(bytes.slice(0, 22));
					controller.enqueue(bytes.slice(22));
					controller.close();
				}
			})
		);
		expect((await collect(response)).items[0]?.username).toBe('Đỗ Lê');
	});

	it('ignores unknown fields and skips blank keep-alive lines', async () => {
		const { items, stats } = await collect(
			streamOf([
				'{"rank":1,"username":"a","flair":"x","sheet":{"scores":"1"}}\n\n\n{"rank":2,"username":"b"}\n'
			])
		);
		expect(items).toEqual([
			{ rank: 1, username: 'a' },
			{ rank: 2, username: 'b' }
		]);
		expect(stats.bad).toBe(0);
	});

	it('counts and skips bad lines without failing the stream', async () => {
		const { items, stats } = await collect(
			streamOf([
				'{"rank":1,"username":"a"}\n',
				'not json\n',
				'{"rank":"x","username":"b"}\n',
				'{"username":"c"}\n',
				'{"rank":4,"username":"d"}\n'
			])
		);
		expect(items.map((i) => i.username)).toEqual(['a', 'd']);
		expect(stats).toEqual({ ok: 2, bad: 3 });
	});

	it('fails when no line is valid', async () => {
		await expect(collect(streamOf(['oops\n', '{}\n']))).rejects.toMatchObject({
			kind: 'parse'
		});
		await expect(collect(streamOf([]))).rejects.toMatchObject({ kind: 'parse' });
	});

	it('accepts an empty stream only when allowed, never when it also had bad lines', async () => {
		expect((await collect(streamOf([]), { allowEmpty: true })).stats).toEqual({
			ok: 0,
			bad: 0
		});
		await expect(collect(streamOf(['oops\n']), { allowEmpty: true })).rejects.toMatchObject({
			kind: 'parse'
		});
	});

	it('surfaces a truncated stream as a network error after the lines already delivered', async () => {
		const items: unknown[] = [];
		const error = await consumeNdjson(
			streamOf(['{"rank":1,"username":"a"}\n'], { error: true }),
			Line,
			(item) => void items.push(item)
		).catch((e: unknown) => e);
		expect(isLichessError(error) && error.kind).toBe('network');
		expect(items).toHaveLength(1);
	});

	it('stops at the caller signal after the last delivered line', async () => {
		const controller = new AbortController();
		const items: unknown[] = [];
		const error = await consumeNdjson(
			streamOf([
				'{"rank":1,"username":"a"}\n{"rank":2,"username":"b"}\n{"rank":3,"username":"c"}\n'
			]),
			Line,
			(item) => {
				items.push(item);
				controller.abort();
			},
			{ signal: controller.signal }
		).catch((e: unknown) => e);
		expect(isLichessError(error) && error.kind).toBe('aborted');
		expect(items.length).toBeLessThan(3);
	});

	it('fails a stream that goes idle', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const pending = collect(streamOf(['{"rank":1,"username":"a"}\n'], { hang: true }), {
			idleMs: 1000
		}).catch((e: unknown) => e);
		await vi.advanceTimersByTimeAsync(1000);
		const error = await pending;
		expect(isLichessError(error) && error.kind).toBe('timeout');
	});

	it('lets the consumer stop the stream by throwing', async () => {
		const stop = new Error('stop');
		await expect(
			consumeNdjson(
				streamOf(['{"rank":1,"username":"a"}\n{"rank":2,"username":"b"}\n']),
				Line,
				() => {
					throw stop;
				}
			)
		).rejects.toBe(stop);
	});

	it('treats a line longer than a megabyte as one bad line', async () => {
		const huge = 'x'.repeat(1_100_000);
		const { items, stats } = await collect(streamOf([huge, '\n{"rank":1,"username":"a"}\n']));
		expect(items).toHaveLength(1);
		expect(stats.bad).toBeGreaterThanOrEqual(1);
	});
});
