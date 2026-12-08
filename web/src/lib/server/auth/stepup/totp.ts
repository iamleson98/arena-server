import { createHmac, timingSafeEqual } from 'node:crypto';

/** RFC 6238 with the only parameters authenticator apps all support: SHA-1, 6 digits, 30 s. */
export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** A code is accepted one step either side of the current one (clock drift, typing time). */
export const TOTP_WINDOW = 1;
export const TOTP_SECRET_BYTES = 20;

export const stepAt = (nowMs: number): number => Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);

/** RFC 4226 HOTP: dynamic truncation of HMAC-SHA-1 over the 8-byte big-endian counter. */
export function hotp(secret: Uint8Array, counter: number, digits: number = TOTP_DIGITS): string {
	const message = Buffer.alloc(8);
	message.writeBigUInt64BE(BigInt(counter));
	const mac = createHmac('sha1', secret).update(message).digest();
	const offset = mac[mac.length - 1]! & 0x0f;
	const binary =
		((mac[offset]! & 0x7f) << 24) |
		(mac[offset + 1]! << 16) |
		(mac[offset + 2]! << 8) |
		mac[offset + 3]!;
	return String(binary % 10 ** digits).padStart(digits, '0');
}

/**
 * The step a code belongs to, or `null`. Only steps after `afterStep` count (the last accepted
 * step: a code is never accepted twice, nor an older one). Every candidate in the window is
 * compared in constant time and none exits early, so timing says nothing about which step, or
 * how many digits, matched.
 */
export function matchTotp(
	secret: Uint8Array,
	code: string,
	now: number,
	afterStep: number
): number | null {
	if (!/^\d{6}$/.test(code)) return null;
	const given = Buffer.from(code);
	const current = stepAt(now);
	let matched: number | null = null;
	for (let step = current - TOTP_WINDOW; step <= current + TOTP_WINDOW; step += 1) {
		if (step < 0) continue;
		const equal = timingSafeEqual(given, Buffer.from(hotp(secret, step)));
		if (equal && step > afterStep) matched = step;
	}
	return matched;
}

/** The `otpauth://` URI an authenticator app imports (typed in by hand, no QR code is drawn). */
export function otpauthUri(input: {
	secretBase32: string;
	account: string;
	issuer: string;
}): string {
	const label = `${encodeURIComponent(input.issuer)}:${encodeURIComponent(input.account)}`;
	const query = new URLSearchParams({
		secret: input.secretBase32,
		issuer: input.issuer,
		algorithm: 'SHA1',
		digits: String(TOTP_DIGITS),
		period: String(TOTP_STEP_SECONDS)
	});
	return `otpauth://totp/${label}?${query.toString()}`;
}
