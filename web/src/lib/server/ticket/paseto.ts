// PASETO v4.public signing (Ed25519, node:crypto), the format of the arena ticket (PROTOCOL
// section 5.2). Only signing lives here: the portal never verifies a ticket, arena does.
import { sign, type KeyObject } from 'node:crypto';

export const V4_PUBLIC_HEADER = 'v4.public.';

function le64(n: number): Buffer {
	const out = Buffer.alloc(8);
	// the spec clears the top bit; a JavaScript length never reaches it
	out.writeBigUInt64LE(BigInt(n));
	return out;
}

/** Pre-authentication encoding (PASETO spec, PAE): the count, then each piece with its length. */
export function pae(pieces: readonly Buffer[]): Buffer {
	return Buffer.concat([le64(pieces.length), ...pieces.flatMap((p) => [le64(p.length), p])]);
}

/**
 * Signs `message` (the exact payload bytes) with an Ed25519 private key. The footer and the
 * implicit assertion are authenticated too; an empty footer is left out of the token.
 */
export function signV4Public(
	message: string,
	key: KeyObject,
	footer = '',
	implicitAssertion = ''
): string {
	const body = Buffer.from(message, 'utf8');
	const foot = Buffer.from(footer, 'utf8');
	const signed = pae([
		Buffer.from(V4_PUBLIC_HEADER),
		body,
		foot,
		Buffer.from(implicitAssertion, 'utf8')
	]);
	const signature = sign(null, signed, key);
	const token = V4_PUBLIC_HEADER + Buffer.concat([body, signature]).toString('base64url');
	return foot.length === 0 ? token : `${token}.${foot.toString('base64url')}`;
}
