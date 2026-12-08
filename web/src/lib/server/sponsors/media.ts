import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import type { Db } from '../db/connection.ts';
import { sponsor } from '../db/schema.ts';

// Decoding is the dangerous step: one image at a time, bounded in pixels and in time, and the
// libvips operation cache is off so a hostile upload leaves nothing behind in memory.
sharp.cache(false);
// one libvips worker thread: an upload never takes more than one core from the request loop
sharp.concurrency(1);

export const MAX_UPLOAD_BYTES = 1024 * 1024;
/** `limitInputPixels`: 2048 x 2048. */
export const MAX_INPUT_PIXELS = 2048 * 2048;
export const BOX = { width: 480, height: 240 } as const;
export const DECODE_TIMEOUT_MS = 10_000;
const MAX_WAITING = 4;
/** Files younger than this are never collected: an upload is stored before its row exists. */
export const GC_MIN_AGE_MS = 24 * 60 * 60 * 1000;

/** The only extensions a stored logo can have; the served content type follows from it. */
export const MEDIA_TYPES = { png: 'image/png', webp: 'image/webp' } as const;
export type MediaExt = keyof typeof MEDIA_TYPES;

export const MEDIA_FILE = /^([a-f0-9]{64})\.(png|webp)$/;
const HASH = /^[a-f0-9]{64}$/;

export type MediaErrorCode =
	| 'empty'
	| 'too_large'
	| 'unsupported_type'
	| 'animated'
	| 'too_many_pixels'
	| 'invalid_image'
	| 'busy'
	| 'timeout';

export class MediaError extends Error {
	constructor(readonly code: MediaErrorCode) {
		super(`media rejected: ${code}`);
		this.name = 'MediaError';
	}
}

export interface StoredLogo {
	hash: string;
	ext: MediaExt;
	width: number;
	height: number;
}

type Format = 'png' | 'jpeg' | 'webp';

const startsWith = (bytes: Uint8Array, signature: number[], offset = 0): boolean =>
	bytes.length >= offset + signature.length && signature.every((b, i) => bytes[offset + i] === b);

/** The format from the leading bytes only; a client type or file name is never consulted. */
export function sniffFormat(bytes: Uint8Array): Format | null {
	if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
	if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'jpeg';
	if (
		startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
		startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)
	)
		return 'webp';
	return null;
}

/** APNG: an `acTL` chunk before the first `IDAT`. */
function isAnimatedPng(bytes: Uint8Array): boolean {
	let offset = 8;
	while (offset + 8 <= bytes.length) {
		const length = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
		const type = Buffer.from(bytes.subarray(offset + 4, offset + 8)).toString('latin1');
		if (type === 'acTL') return true;
		if (type === 'IDAT' || type === 'IEND') return false;
		offset += 12 + length;
	}
	return false;
}

/** Animated WebP: the animation flag of the `VP8X` header chunk. */
function isAnimatedWebp(bytes: Uint8Array): boolean {
	if (Buffer.from(bytes.subarray(12, 16)).toString('latin1') === 'VP8X')
		return ((bytes[20] ?? 0) & 0x02) !== 0;
	return false;
}

/** A decode: what the caller waits for, and when the work itself is over (even after a timeout). */
interface Work<T> {
	result: Promise<T>;
	settled: Promise<unknown>;
}

/**
 * One decode at a time. The slot is held until the work SETTLES, not until the caller stops
 * waiting: a decode that timed out is abandoned by the caller but still runs in the native
 * library, and handing its slot to the next upload would run two at once.
 */
export class Semaphore {
	private busy = false;
	private readonly waiting: Array<() => void> = [];

	private release(): void {
		const next = this.waiting.shift();
		if (next) next();
		else this.busy = false;
	}

	async run<T>(task: () => Work<T>): Promise<T> {
		if (this.busy) {
			if (this.waiting.length >= MAX_WAITING) throw new MediaError('busy');
			await new Promise<void>((resolve) => this.waiting.push(resolve));
		}
		this.busy = true;
		let work: Work<T>;
		try {
			work = task();
		} catch (error) {
			this.release();
			throw error;
		}
		void work.settled.then(
			() => this.release(),
			() => this.release()
		);
		return work.result;
	}
}

const slot = new Semaphore();

function withTimeout<T>(work: Promise<T>, ms: number): Work<T> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new MediaError('timeout')), ms);
	});
	// A late failure of the abandoned decode must not become an unhandled rejection.
	const settled = work.then(
		() => undefined,
		() => undefined
	);
	return { result: Promise.race([work, timeout]).finally(() => clearTimeout(timer)), settled };
}

const classify = (error: unknown): MediaError => {
	if (error instanceof MediaError) return error;
	const message = error instanceof Error ? error.message : '';
	return new MediaError(/pixel limit/i.test(message) ? 'too_many_pixels' : 'invalid_image');
};

export interface ProcessedLogo extends StoredLogo {
	data: Buffer;
}

async function reencode(bytes: Uint8Array): Promise<ProcessedLogo> {
	const open = () =>
		sharp(bytes, {
			limitInputPixels: MAX_INPUT_PIXELS,
			failOn: 'warning',
			animated: false
		});
	const meta = await open().metadata();
	if ((meta.pages ?? 1) > 1) throw new MediaError('animated');
	if (!meta.width || !meta.height) throw new MediaError('invalid_image');
	// Auto-orient first (EXIF is dropped below), fit inside the box, never enlarge.
	const base = () =>
		open()
			.rotate()
			.resize({ ...BOX, fit: 'inside', withoutEnlargement: true });
	const [png, webp] = await Promise.all([
		base()
			.png({ compressionLevel: 9, adaptiveFiltering: true })
			.toBuffer({ resolveWithObject: true }),
		base().webp({ lossless: true, effort: 6 }).toBuffer({ resolveWithObject: true })
	]);
	const [ext, picked] =
		webp.data.length < png.data.length ? (['webp', webp] as const) : (['png', png] as const);
	return {
		hash: createHash('sha256').update(picked.data).digest('hex'),
		ext,
		width: picked.info.width,
		height: picked.info.height,
		data: picked.data
	};
}

/**
 * Validates and re-encodes a logo. Nothing of the upload survives: the output is a fresh PNG or
 * lossless WebP without metadata, so the hash depends on the pixels only.
 */
export async function processLogo(bytes: Uint8Array): Promise<ProcessedLogo> {
	if (bytes.length === 0) throw new MediaError('empty');
	if (bytes.length > MAX_UPLOAD_BYTES) throw new MediaError('too_large');
	const format = sniffFormat(bytes);
	if (!format) throw new MediaError('unsupported_type');
	if (format === 'png' && isAnimatedPng(bytes)) throw new MediaError('animated');
	if (format === 'webp' && isAnimatedWebp(bytes)) throw new MediaError('animated');
	try {
		return await slot.run(() => withTimeout(reencode(bytes), DECODE_TIMEOUT_MS));
	} catch (error) {
		throw classify(error);
	}
}

export const mediaDir = (env: NodeJS.ProcessEnv = process.env): string =>
	path.resolve(env.MEDIA_DIR || './data/media', 'sponsors');

/**
 * The file of a stored logo. The path is built from a 64-hex hash and a whitelisted extension
 * only, so no input can name another file.
 */
export function mediaPath(dir: string, hash: string, ext: string): string {
	if (!HASH.test(hash) || !Object.hasOwn(MEDIA_TYPES, ext)) throw new MediaError('invalid_image');
	return path.join(dir, `${hash}.${ext}`);
}

async function exists(file: string): Promise<boolean> {
	try {
		await stat(file);
		return true;
	} catch {
		return false;
	}
}

/** Validates, re-encodes and stores a logo under its content hash (temp file, then rename). */
export async function storeLogo(bytes: Uint8Array, dir: string = mediaDir()): Promise<StoredLogo> {
	const { data, hash, ext, width, height } = await processLogo(bytes);
	const file = mediaPath(dir, hash, ext);
	await mkdir(dir, { recursive: true });
	if (await exists(file)) {
		// Same pixels, same file: refresh its age so a pending collection cannot take it.
		const now = new Date();
		await utimes(file, now, now);
	} else {
		const temp = path.join(dir, `.${hash}.${randomBytes(8).toString('hex')}.tmp`);
		try {
			await writeFile(temp, data, { flag: 'wx', mode: 0o644 });
			await rename(temp, file);
		} catch (error) {
			await unlink(temp).catch(() => undefined);
			throw error;
		}
	}
	return { hash, ext, width, height };
}

/**
 * Deletes stored logos that no sponsor row references and that are older than 24 hours (an
 * upload exists before its row does), plus stale temp files of a crashed write.
 */
export async function gcMedia(
	db: Db,
	options: { dir?: string; now?: number; minAgeMs?: number } = {}
): Promise<{ deleted: number; kept: number }> {
	const { dir = mediaDir(), now = Date.now(), minAgeMs = GC_MIN_AGE_MS } = options;
	const referenced = new Set(
		db
			.select({ hash: sponsor.mediaHash, ext: sponsor.mediaExt })
			.from(sponsor)
			.all()
			.filter((row) => row.hash && row.ext)
			.map((row) => `${row.hash}.${row.ext}`)
	);
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return { deleted: 0, kept: 0 };
	}
	let deleted = 0;
	let kept = 0;
	for (const name of names) {
		const stale = /^\.[a-f0-9]{64}\.[a-f0-9]{16}\.tmp$/.test(name);
		if (!stale && !MEDIA_FILE.test(name)) continue;
		if (!stale && referenced.has(name)) {
			kept += 1;
			continue;
		}
		const file = path.join(dir, name);
		const info = await stat(file).catch(() => undefined);
		if (!info || now - info.mtimeMs < minAgeMs) {
			kept += 1;
			continue;
		}
		await unlink(file).catch(() => undefined);
		deleted += 1;
	}
	return { deleted, kept };
}
