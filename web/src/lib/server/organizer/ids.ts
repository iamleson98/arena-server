import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32
const MARKER_PATTERN = /\[sa:([0-9A-HJKMNP-TV-Z]{26})\]/;

/** A ULID: 48 bits of time then 80 random bits, 26 characters. */
export function ulid(now: number, random: (size: number) => Uint8Array = randomBytes): string {
	let time = '';
	let rest = Math.floor(now);
	for (let i = 0; i < 10; i++) {
		time = ALPHABET[rest % 32]! + time;
		rest = Math.floor(rest / 32);
	}
	let tail = '';
	for (const byte of random(16)) tail += ALPHABET[byte % 32];
	return time + tail;
}

/** `[sa:<ULID>]` in a tournament description: our creation marker (docs/LICHESS.md). */
export const markerFor = (intentId: string): string => `[sa:${intentId}]`;

export function markerOf(description: string | undefined): string | null {
	const match = description ? MARKER_PATTERN.exec(description) : null;
	return match ? `[sa:${match[1]}]` : null;
}
