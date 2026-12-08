// The ticket keys, read from files named in the environment (never the keys themselves):
// `ARENA_TICKET_KEY_FILE` holds the Ed25519 private key whose public half sits in arena's keyring
// under `ARENA_TICKET_KID` (arena.toml `[[auth.keys]]`), `DEVICE_HASH_KEY_FILE` the HMAC key that
// turns a device cookie into the ticket's `dh`. In production a key file readable or writable by
// group or others is refused. No error message ever carries a key or a file's contents.
import { createPrivateKey, createPublicKey, timingSafeEqual, type KeyObject } from 'node:crypto';
import { readFileSync, statSync, type Stats } from 'node:fs';
import { isProductionLike } from '../auth/access/settings.ts';
import { AuthConfigError, type Env } from '../auth/config.ts';

/** arena's kid rule (`auth.rs` `valid_kid`). */
const KID = /^[A-Za-z0-9._-]{1,64}$/;
/** arena's own key file format (`arena-bot gen-config`): seed then public key, 64 bytes as hex. */
const HEX_SECRET = /^[0-9a-f]{128}$/i;
/** The PKCS#8 DER prefix of an Ed25519 private key (RFC 8410); the 32-byte seed follows. */
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const MIN_DEVICE_KEY_BYTES = 32;

export type TicketKeys = {
	/** The key id arena's keyring knows the public half by. */
	kid: string;
	signingKey: KeyObject;
	/** The HMAC key of the device hash. */
	deviceKey: Buffer;
};

const rawPublicKey = (key: KeyObject): Buffer =>
	createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32);

/**
 * An Ed25519 private key from a PEM (PKCS#8, as `openssl genpkey -algorithm ed25519` writes it)
 * or from arena's hex form (the 32-byte seed then the 32-byte public key, which must match).
 */
export function parseSigningKey(text: string, name = 'ARENA_TICKET_KEY_FILE'): KeyObject {
	const trimmed = text.trim();
	const invalid = () => new AuthConfigError(`${name} must hold an Ed25519 private key`);
	let key: KeyObject;
	try {
		if (HEX_SECRET.test(trimmed)) {
			const raw = Buffer.from(trimmed, 'hex');
			key = createPrivateKey({
				key: Buffer.concat([PKCS8_ED25519_PREFIX, raw.subarray(0, 32)]),
				format: 'der',
				type: 'pkcs8'
			});
			if (!timingSafeEqual(rawPublicKey(key), raw.subarray(32))) throw invalid();
		} else {
			key = createPrivateKey(trimmed);
		}
	} catch {
		throw invalid();
	}
	if (key.asymmetricKeyType !== 'ed25519') throw invalid();
	return key;
}

function readKeyFile(env: Env, name: string, production: boolean): string {
	const file = env[name]?.trim();
	if (!file) throw new AuthConfigError(`${name} must name a key file`);
	let stats: Stats;
	try {
		stats = statSync(file);
	} catch {
		throw new AuthConfigError(`${name} must name a readable file`);
	}
	if (!stats.isFile()) throw new AuthConfigError(`${name} must name a regular file`);
	if (production && (stats.mode & 0o077) !== 0) {
		throw new AuthConfigError(`${name} must not be open to group or others (chmod 600)`);
	}
	try {
		return readFileSync(file, 'utf8');
	} catch {
		throw new AuthConfigError(`${name} must name a readable file`);
	}
}

let cached: { source: string; keys: TicketKeys } | null = null;

/**
 * The ticket keys of this deployment, read once per configuration (a key rotation is a
 * restart: arena accepts the old and the new kid meanwhile). Throws `AuthConfigError`.
 */
export function ticketKeys(env: Env = process.env): TicketKeys {
	const production = isProductionLike(env);
	const source = JSON.stringify([
		env.ARENA_TICKET_KEY_FILE,
		env.ARENA_TICKET_KID,
		env.DEVICE_HASH_KEY_FILE,
		production
	]);
	if (cached?.source === source) return cached.keys;
	const kid = env.ARENA_TICKET_KID?.trim() ?? '';
	if (!KID.test(kid)) {
		throw new AuthConfigError('ARENA_TICKET_KID must be 1 to 64 of A-Z a-z 0-9 . _ -');
	}
	const signingKey = parseSigningKey(readKeyFile(env, 'ARENA_TICKET_KEY_FILE', production));
	const deviceKey = Buffer.from(
		readKeyFile(env, 'DEVICE_HASH_KEY_FILE', production).trim(),
		'utf8'
	);
	if (deviceKey.length < MIN_DEVICE_KEY_BYTES) {
		throw new AuthConfigError(
			`DEVICE_HASH_KEY_FILE must hold at least ${MIN_DEVICE_KEY_BYTES} bytes (openssl rand -hex 32)`
		);
	}
	const keys = { kid, signingKey, deviceKey };
	cached = { source, keys };
	return keys;
}
