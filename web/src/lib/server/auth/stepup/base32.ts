const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32 without padding: what authenticator apps expect in an `otpauth://` secret. */
export function base32Encode(bytes: Uint8Array): string {
	let bits = 0;
	let buffer = 0;
	let out = '';
	for (const byte of bytes) {
		buffer = (buffer << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			out += ALPHABET[(buffer >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
	return out;
}

/** The bytes of a base32 text (case and padding ignored); `null` for any other character. */
export function base32Decode(text: string): Buffer | null {
	const clean = text.toUpperCase().replace(/=+$/, '');
	let bits = 0;
	let buffer = 0;
	const out: number[] = [];
	for (const char of clean) {
		const index = ALPHABET.indexOf(char);
		if (index === -1) return null;
		buffer = (buffer << 5) | index;
		bits += 5;
		if (bits >= 8) {
			out.push((buffer >>> (bits - 8)) & 255);
			bits -= 8;
		}
	}
	return Buffer.from(out);
}
