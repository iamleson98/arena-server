import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	MAX_UPLOAD_BYTES,
	MediaError,
	gcMedia,
	mediaPath,
	processLogo,
	sniffFormat,
	storeLogo,
	type MediaErrorCode
} from '../../src/lib/server/sponsors/media.ts';
import { createSponsor } from '../../src/lib/server/sponsors/service.ts';
import { tempDb, type TestDb } from '../standings/world.ts';
import {
	GIF,
	SVG,
	animatedWebp,
	asApng,
	jpeg,
	jpegWithExif,
	png,
	pngBomb,
	pngClaiming,
	webp
} from './images.ts';

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), 'media-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const codeOf = async (bytes: Uint8Array): Promise<MediaErrorCode | 'accepted'> => {
	try {
		await processLogo(bytes);
		return 'accepted';
	} catch (error) {
		if (error instanceof MediaError) return error.code;
		throw error;
	}
};

describe('storeLogo', () => {
	it.each([
		['PNG', png],
		['JPEG', jpeg],
		['WebP', webp]
	])('re-encodes a valid %s into the fixed box under its content hash', async (_, make) => {
		const stored = await storeLogo(await make(), dir);
		expect(stored.hash).toMatch(/^[a-f0-9]{64}$/);
		expect(['png', 'webp']).toContain(stored.ext);
		expect(stored.width).toBe(480);
		expect(stored.height).toBe(240);
		const file = path.join(dir, `${stored.hash}.${stored.ext}`);
		expect(sniffFormat(readFileSync(file))).toBe(stored.ext);
		const meta = await sharp(file).metadata();
		expect([meta.width, meta.height]).toEqual([480, 240]);
		expect(readdirSync(dir)).toEqual([`${stored.hash}.${stored.ext}`]);
	});

	it('never enlarges a small logo and keeps its proportions when shrinking', async () => {
		expect(await processLogo(await png(100, 50))).toMatchObject({ width: 100, height: 50 });
		expect(await processLogo(await png(1000, 1000))).toMatchObject({ width: 240, height: 240 });
	});

	it('is deterministic: the same upload gives the same hash and file', async () => {
		const bytes = await png(600, 300);
		const a = await storeLogo(bytes, dir);
		const b = await storeLogo(bytes, dir);
		expect(b).toEqual(a);
		expect(readdirSync(dir)).toHaveLength(1);
	});

	it('strips EXIF and every other metadata', async () => {
		const marker = 'SECRET-OWNER-NAME';
		const input = await jpegWithExif(marker);
		expect((await sharp(input).metadata()).exif).toBeDefined();
		expect(input.includes(marker)).toBe(true);
		const { data } = await processLogo(input);
		expect(data.includes(marker)).toBe(false);
		const meta = await sharp(data).metadata();
		expect(meta.exif).toBeUndefined();
		expect(meta.icc).toBeUndefined();
		expect(meta.xmp).toBeUndefined();
	});

	it('drops a payload appended to a valid image', async () => {
		const bytes = Buffer.concat([
			await png(200, 100),
			Buffer.from('PK\x03\x04<script>evil</script>')
		]);
		const outcome = await codeOf(bytes);
		expect(['accepted', 'invalid_image']).toContain(outcome);
		if (outcome === 'accepted') {
			const { data } = await processLogo(bytes);
			expect(data.includes('PK\x03\x04')).toBe(false);
			expect(data.includes('<script>')).toBe(false);
		}
	});

	it('writes atomically: no temp file is left behind, a re-upload refreshes the age', async () => {
		const stored = await storeLogo(await png(), dir);
		const file = path.join(dir, `${stored.hash}.${stored.ext}`);
		utimesSync(file, 1, 1);
		await storeLogo(await png(), dir);
		expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
		expect(Date.now() - statSync(file).mtimeMs).toBeLessThan(60_000);
	});
});

describe('rejections', () => {
	it.each<[string, () => Promise<Uint8Array> | Uint8Array, MediaErrorCode]>([
		['SVG', () => SVG, 'unsupported_type'],
		['GIF', () => GIF, 'unsupported_type'],
		['random bytes', () => Buffer.from('not an image at all'), 'unsupported_type'],
		['an empty body', () => new Uint8Array(), 'empty'],
		[
			'an oversize body',
			() => Buffer.concat([Buffer.from([0x89, 0x50]), Buffer.alloc(MAX_UPLOAD_BYTES)]),
			'too_large'
		],
		['an animated WebP', animatedWebp, 'animated'],
		['an APNG', async () => asApng(await png(40, 40)), 'animated'],
		['a truncated PNG', async () => (await png()).subarray(0, 60), 'invalid_image'],
		['a truncated JPEG', async () => (await jpeg()).subarray(0, 300), 'invalid_image'],
		[
			'a PNG signature on zip data',
			() =>
				Buffer.concat([
					Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
					Buffer.from('PK\x03\x04'),
					Buffer.alloc(64)
				]),
			'invalid_image'
		],
		['a 100000x100000 PNG header', () => pngClaiming(100_000, 100_000), 'too_many_pixels'],
		['a 4000x4000 decompression bomb', () => pngBomb(4000, 4000), 'too_many_pixels']
	])('rejects %s', async (_, make, code) => {
		expect(await codeOf(await make())).toBe(code);
	});

	it('ignores a client-declared type: a JPEG named .svg is judged by its bytes', async () => {
		expect(sniffFormat(await jpeg())).toBe('jpeg');
		expect(sniffFormat(SVG)).toBeNull();
	});

	it('accepts the largest allowed size and pixel count', async () => {
		expect(await codeOf(await png(2048, 2048))).toBe('accepted');
	});

	it('refuses to queue unbounded decodes', async () => {
		const bytes = await png(2000, 2000);
		const results = await Promise.allSettled(
			Array.from({ length: 12 }, () => processLogo(bytes))
		);
		const busy = results.filter(
			(r) => r.status === 'rejected' && (r.reason as MediaError).code === 'busy'
		);
		expect(busy.length).toBeGreaterThan(0);
		expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
	});
});

describe('mediaPath', () => {
	const hash = 'a'.repeat(64);

	it('builds a path from a hash and a whitelisted extension only', () => {
		expect(mediaPath(dir, hash, 'png')).toBe(path.join(dir, `${hash}.png`));
		expect(mediaPath(dir, hash, 'webp')).toBe(path.join(dir, `${hash}.webp`));
	});

	it.each([
		['../../etc/passwd', 'png'],
		[`${hash}/../x`, 'png'],
		['a'.repeat(63), 'png'],
		['A'.repeat(64), 'png'],
		[`${'a'.repeat(63)}/`, 'png'],
		[hash, 'svg'],
		[hash, 'png/../../x'],
		[hash, '../png'],
		[hash, 'constructor'],
		[hash, '__proto__'],
		[hash, 'toString'],
		[hash, ''],
		['', 'png']
	])('refuses hash %s / ext %s', (h, ext) => {
		expect(() => mediaPath(dir, h, ext)).toThrow(MediaError);
	});
});

describe('gcMedia', () => {
	let t: TestDb;
	beforeEach(() => {
		t = tempDb();
	});
	afterEach(() => t.close());

	const DAY = 24 * 60 * 60 * 1000;
	const NOW = Date.UTC(2026, 5, 1);
	const name = (c: string, ext = 'png') => `${c.repeat(64)}.${ext}`;
	const put = (file: string, ageMs: number) => {
		const target = path.join(dir, file);
		writeFileSync(target, 'x');
		const at = (NOW - ageMs) / 1000;
		utimesSync(target, at, at);
	};

	it('deletes only old, unreferenced logos (and stale temp files)', async () => {
		mkdirSync(dir, { recursive: true });
		createSponsor(
			t.db,
			'admin',
			{
				name: 'Referenced',
				tier: 'gold',
				linkUrl: 'https://example.com',
				logo: { hash: 'a'.repeat(64), ext: 'png' }
			},
			NOW
		);
		put(name('a'), 3 * DAY); // referenced, old: kept
		put(name('b'), 3 * DAY); // unreferenced, old: deleted
		put(name('c'), DAY / 2); // unreferenced, young: kept
		put(`.${'d'.repeat(64)}.${'e'.repeat(16)}.tmp`, 3 * DAY); // stale temp: deleted
		put('notes.txt', 3 * DAY); // not ours: untouched
		put(name('f', 'gif'), 3 * DAY); // not a logo name: untouched
		const result = await gcMedia(t.db, { dir, now: NOW });
		expect(result).toEqual({ deleted: 2, kept: 2 });
		expect(readdirSync(dir).sort()).toEqual(
			[name('a'), name('c'), name('f', 'gif'), 'notes.txt'].sort()
		);
	});

	it('is a no-op for a missing directory', async () => {
		expect(await gcMedia(t.db, { dir: path.join(dir, 'missing'), now: NOW })).toEqual({
			deleted: 0,
			kept: 0
		});
	});
});
