import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32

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

/**
 * How a user appears as the `actor` (or `target`) of an audit row and in the "done by" columns
 * (`decided_by`, `created_by`, `author_id`): `user:<id>`, never a name or an email.
 */
export const userActor = (userId: number): string => `user:${userId}`;

/** The user id of a `userActor` string, or `null` for any other actor (`system`, a CLI). */
export function actorUserId(actor: string): number | null {
	const match = /^user:([1-9]\d{0,15})$/.exec(actor);
	if (!match) return null;
	const id = Number(match[1]);
	return Number.isSafeInteger(id) ? id : null;
}
