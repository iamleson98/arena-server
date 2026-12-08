import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const TEST_KID = 'portal-test';

export type TicketKeyFiles = {
	dir: string;
	env: { ARENA_TICKET_KEY_FILE: string; ARENA_TICKET_KID: string; DEVICE_HASH_KEY_FILE: string };
	/** The raw public key as hex (arena.toml `public_key`). */
	publicHex: string;
};

/** Writes a fresh ticket key (PEM) and device key, both mode 0600, in a new temporary folder. */
export function writeTicketKeys(mode = 0o600): TicketKeyFiles {
	const dir = mkdtempSync(path.join(tmpdir(), 'ticket-keys-'));
	const { privateKey, publicKey } = generateKeyPairSync('ed25519');
	const keyFile = path.join(dir, 'ticket-ed25519.pem');
	const deviceFile = path.join(dir, 'device-hash.key');
	writeFileSync(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }));
	writeFileSync(deviceFile, randomBytes(32).toString('hex'));
	chmodSync(keyFile, mode);
	chmodSync(deviceFile, mode);
	const der = publicKey.export({ format: 'der', type: 'spki' });
	return {
		dir,
		env: {
			ARENA_TICKET_KEY_FILE: keyFile,
			ARENA_TICKET_KID: TEST_KID,
			DEVICE_HASH_KEY_FILE: deviceFile
		},
		publicHex: der.subarray(-32).toString('hex')
	};
}
