// The arena ticket (PROTOCOL section 5.2): who the player is, for 30 s, once. No `rh`: every new
// player starts at 1500 (D-09).
import { randomBytes } from 'node:crypto';
import { nameError } from '../auth/names.ts';
import { MAX_USER_ID } from '../db/schema.ts';
import type { TicketKeys } from './keys.ts';
import { signV4Public } from './paseto.ts';

/** A ticket lives 30 s; arena accepts at most 60 s between `iat` and `exp`. */
export const TICKET_TTL_MS = 30_000;
export const TICKET_AUDIENCE = 'arena-ws';
const DEVICE_HASH = /^[A-Za-z0-9_-]{1,64}$/;
const JTI = /^[0-9a-f]{32}$/;

export type TicketClaims = {
	sub: string;
	name: string;
	iat: string;
	exp: string;
	jti: string;
	aud: typeof TICKET_AUDIENCE;
	dh?: string;
};

export type TicketHolder = {
	userId: number;
	/** The display name, already in NFC and within arena's name rules. */
	name: string;
	/** The device hash (`dh`), when the browser has a device id. */
	device?: string;
};

/** A single-use id: 128 random bits as 32 lowercase hex digits. */
export const newJti = (): string => randomBytes(16).toString('hex');

/**
 * The claims of a ticket issued at `nowMs`. A holder arena would refuse (a user id outside
 * 1..2^53-1, a name outside the rules, a malformed device hash) is a programming error here:
 * the caller checks the name first and refuses the ticket itself.
 */
export function ticketClaims(holder: TicketHolder, nowMs: number, jti = newJti()): TicketClaims {
	const { userId, name, device } = holder;
	if (!Number.isSafeInteger(userId) || userId < 1 || userId > MAX_USER_ID) {
		throw new RangeError('a ticket subject is a user id from 1 to 2^53-1');
	}
	if (name.normalize('NFC') !== name || nameError(name) !== null) {
		throw new RangeError('a ticket name follows the arena name rules, in NFC');
	}
	if (device !== undefined && !DEVICE_HASH.test(device)) {
		throw new RangeError('a device hash is 1 to 64 of A-Z a-z 0-9 _ -');
	}
	if (!JTI.test(jti)) throw new RangeError('a jti is 32 lowercase hex digits');
	return {
		sub: String(userId),
		name,
		iat: new Date(nowMs).toISOString(),
		exp: new Date(nowMs + TICKET_TTL_MS).toISOString(),
		jti,
		aud: TICKET_AUDIENCE,
		...(device === undefined ? {} : { dh: device })
	};
}

/** The signed ticket: PASETO v4.public, footer `{"kid":...}` naming the key in arena's keyring. */
export const signTicket = (claims: TicketClaims, keys: Pick<TicketKeys, 'kid' | 'signingKey'>) =>
	signV4Public(JSON.stringify(claims), keys.signingKey, JSON.stringify({ kid: keys.kid }));
