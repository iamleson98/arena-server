// DEV ONLY, replaced in slice 1b by the real ticket signer behind `POST /api/play/ticket`.
// PASETO v4.public (Ed25519) signing with node:crypto, for the arena ticket of PROTOCOL §5.2.
import { createPrivateKey, randomBytes, sign, type KeyObject } from 'node:crypto';

const HEADER = 'v4.public.';
/** A ticket lives 30 s (the server accepts at most 60 s). */
export const TICKET_TTL_MS = 30_000;
const MAX_USER_ID = 2 ** 53 - 1;

function le64(n: number): Buffer {
	const out = Buffer.alloc(8);
	out.writeBigUInt64LE(BigInt(n));
	return out;
}

/** Pre-authentication encoding (PASETO spec, PAE). */
export function pae(pieces: Buffer[]): Buffer {
	return Buffer.concat([le64(pieces.length), ...pieces.flatMap((p) => [le64(p.length), p])]);
}

/** Signs `payload` with an Ed25519 private key; the footer is authenticated too. */
export function signV4Public(payload: unknown, footer: string, key: KeyObject): string {
	const message = Buffer.from(JSON.stringify(payload), 'utf8');
	const foot = Buffer.from(footer, 'utf8');
	const signature = sign(null, pae([Buffer.from(HEADER), message, foot, Buffer.alloc(0)]), key);
	return `${HEADER}${Buffer.concat([message, signature]).toString('base64url')}.${foot.toString('base64url')}`;
}

export function loadSigningKey(pem: string): KeyObject {
	const key = createPrivateKey(pem);
	if (key.asymmetricKeyType !== 'ed25519') throw new Error('the ticket key must be Ed25519');
	return key;
}

/** A canonical user id of the ticket `sub`: decimal, no sign or leading zero, 1..2^53-1. */
export function isTicketUserId(value: string): boolean {
	return /^[1-9]\d{0,15}$/.test(value) && Number(value) <= MAX_USER_ID;
}

/** The ticket of PROTOCOL §5.2 for `sub` (a canonical id) named `name` (NFC). */
export function issueTicket(
	key: KeyObject,
	kid: string,
	sub: string,
	name: string,
	nowMs: number
): string {
	const claims = {
		sub,
		name: name.normalize('NFC'),
		iat: new Date(nowMs).toISOString(),
		exp: new Date(nowMs + TICKET_TTL_MS).toISOString(),
		jti: randomBytes(16).toString('hex'),
		aud: 'arena-ws'
	};
	return signV4Public(claims, JSON.stringify({ kid }), key);
}
