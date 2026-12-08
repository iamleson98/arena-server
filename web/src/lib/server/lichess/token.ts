import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { and, desc, eq, gt, isNull, or } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { organizerToken } from '../db/schema.ts';

export interface OrganizerCredential {
	token: string;
	lichessId: string;
	scopes: readonly string[];
}

/** `absent`: no usable row; `undecryptable`: a row exists but the key or the row is wrong. */
export type OrganizerTokenState =
	| { status: 'valid'; credential: OrganizerCredential }
	| { status: 'absent' }
	| { status: 'undecryptable'; lichessId: string };

export type OrganizerTokenStatus = OrganizerTokenState['status'];

/** Where the lane gets the organizer token; the only credential the portal stores (D-09). */
export interface OrganizerTokenProvider {
	current(): Promise<OrganizerTokenState>;
}

const ALGORITHM = 'aes-256-gcm';
const VERSION = 2;
const TAG_BYTES = 16;
const aad = (lichessId: string) => Buffer.from(`organizer-token:v${VERSION}:${lichessId}`);

/** The key is 32 random bytes, base64 encoded, in `ORGANIZER_TOKEN_KEY` (never in a backup). */
export function parseTokenKey(value: string | undefined): Buffer {
	const key = Buffer.from(value ?? '', 'base64');
	if (key.length !== 32) throw new Error('ORGANIZER_TOKEN_KEY must be 32 bytes, base64 encoded');
	return key;
}

/**
 * AES-256-GCM bound to the row's Lichess account (AAD), so a ciphertext cannot be moved to
 * another row. `ciphertext` is base64 of: version byte, encrypted bytes, 16-byte tag.
 */
export function encryptToken(
	plain: string,
	key: Buffer,
	lichessId: string
): { ciphertext: string; iv: string } {
	const iv = randomBytes(12);
	const cipher = createCipheriv(ALGORITHM, key, iv);
	cipher.setAAD(aad(lichessId));
	const encrypted = Buffer.concat([
		cipher.update(plain, 'utf8'),
		cipher.final(),
		cipher.getAuthTag()
	]);
	return {
		ciphertext: Buffer.concat([Buffer.from([VERSION]), encrypted]).toString('base64'),
		iv: iv.toString('base64')
	};
}

function open(data: Buffer, iv: string, key: Buffer, associated?: Buffer): string {
	const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(iv, 'base64'));
	if (associated) decipher.setAAD(associated);
	decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
	return Buffer.concat([
		decipher.update(data.subarray(0, data.length - TAG_BYTES)),
		decipher.final()
	]).toString('utf8');
}

/** Decrypts the current format; `legacy` is true for the unversioned, AAD-less first format. */
export function decryptToken(
	ciphertext: string,
	iv: string,
	key: Buffer,
	lichessId: string
): { token: string; legacy: boolean } {
	const data = Buffer.from(ciphertext, 'base64');
	if (data[0] === VERSION) {
		try {
			return { token: open(data.subarray(1), iv, key, aad(lichessId)), legacy: false };
		} catch {
			// fall through: a legacy ciphertext may start with the version byte by chance
		}
	}
	return { token: open(data, iv, key), legacy: true };
}

/** Reads the newest unrevoked, unexpired `organizer_token` row and decrypts it with the env key. */
export class EnvKeyOrganizerTokenProvider implements OrganizerTokenProvider {
	readonly #db: Db;
	readonly #key: Buffer;
	readonly #now: () => number;

	constructor(db: Db, key: Buffer, now: () => number = Date.now) {
		this.#db = db;
		this.#key = key;
		this.#now = now;
	}

	async current(): Promise<OrganizerTokenState> {
		const row = this.#db
			.select()
			.from(organizerToken)
			.where(
				and(
					isNull(organizerToken.revokedAt),
					or(isNull(organizerToken.expiresAt), gt(organizerToken.expiresAt, this.#now()))
				)
			)
			.orderBy(desc(organizerToken.createdAt))
			.limit(1)
			.get();
		if (!row) return { status: 'absent' };
		try {
			const { token, legacy } = decryptToken(
				row.ciphertext,
				row.iv,
				this.#key,
				row.lichessId
			);
			if (legacy) {
				// Lazy migration to the versioned, account-bound format.
				this.#db
					.update(organizerToken)
					.set(encryptToken(token, this.#key, row.lichessId))
					.where(eq(organizerToken.id, row.id))
					.run();
			}
			return {
				status: 'valid',
				credential: { token, lichessId: row.lichessId, scopes: row.scopes }
			};
		} catch {
			return { status: 'undecryptable', lichessId: row.lichessId };
		}
	}
}
