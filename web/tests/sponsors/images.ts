import { crc32, deflateSync } from 'node:zlib';
import sharp from 'sharp';

const raw = (width: number, height: number, channels: 3 | 4 = 3) => ({
	create: { width, height, channels, background: { r: 200, g: 30, b: 60, alpha: 1 } }
});

export const png = (width = 800, height = 400): Promise<Buffer> =>
	sharp(raw(width, height)).png().toBuffer();

export const jpeg = (width = 800, height = 400): Promise<Buffer> =>
	sharp(raw(width, height)).jpeg().toBuffer();

export const webp = (width = 800, height = 400): Promise<Buffer> =>
	sharp(raw(width, height)).webp().toBuffer();

/** A JPEG carrying EXIF text (a camera model and copyright) that must not survive. */
export const jpegWithExif = (marker: string): Promise<Buffer> =>
	sharp(raw(300, 200))
		.jpeg()
		.withExif({ IFD0: { Copyright: marker, Artist: marker } })
		.toBuffer();

/** An animated WebP of two different frames. */
export async function animatedWebp(): Promise<Buffer> {
	const frame = (r: number, g: number, b: number) =>
		sharp({ create: { width: 40, height: 40, channels: 3, background: { r, g, b } } })
			.png()
			.toBuffer();
	return sharp([await frame(255, 0, 0), await frame(0, 0, 255)], { join: { animated: true } })
		.webp()
		.toBuffer();
}

const chunk = (type: string, data: Buffer): Buffer => {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(data.length, 0);
	head.write(type, 4, 'latin1');
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
	return Buffer.concat([head, data, crc]);
};

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A PNG header of any claimed size with a minimal (usually inconsistent) data chunk. */
export function pngClaiming(width: number, height: number, data = Buffer.alloc(0)): Buffer {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 0; // greyscale
	return Buffer.concat([
		SIGNATURE,
		chunk('IHDR', ihdr),
		chunk('IDAT', deflateSync(data)),
		chunk('IEND', Buffer.alloc(0))
	]);
}

/** A tiny file that inflates to `width * height` bytes: a decompression bomb when large. */
export function pngBomb(width: number, height: number): Buffer {
	const rows = Buffer.alloc((width + 1) * height); // filter byte 0 then zeros, every row
	return pngClaiming(width, height, rows);
}

/** The same PNG with an `acTL` (animation control) chunk after the header: an APNG. */
export function asApng(source: Buffer): Buffer {
	const actl = Buffer.alloc(8);
	actl.writeUInt32BE(2, 0);
	return Buffer.concat([source.subarray(0, 33), chunk('acTL', actl), source.subarray(33)]);
}

export const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(30)]);
export const SVG = Buffer.from(
	'<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>'
);
