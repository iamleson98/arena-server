import { createCipheriv, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../../src/lib/server/db/connection.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { organizerToken } from '../../src/lib/server/db/schema.ts';
import {
	EnvKeyOrganizerTokenProvider,
	decryptToken,
	encryptToken,
	parseTokenKey
} from '../../src/lib/server/lichess/token.ts';

const key = randomBytes(32);
let db: Db;
const NOW = 5_000_000;
beforeEach(() => {
	db = openDatabase(':memory:');
	migrateDb(db);
});
afterEach(() => db.$client.close());

function store(id: string, token: string, extra: Partial<typeof organizerToken.$inferInsert> = {}) {
	db.insert(organizerToken)
		.values({
			id,
			lichessId: 'arena-organizer',
			scopes: ['tournament:write', 'team:read', 'team:lead'],
			createdAt: NOW,
			...encryptToken(token, key, 'arena-organizer'),
			...extra
		})
		.run();
}

describe('token crypto', () => {
	it('round-trips and never repeats an IV', () => {
		const a = encryptToken('lip_secret', key, 'arena-organizer');
		const b = encryptToken('lip_secret', key, 'arena-organizer');
		expect(a.iv).not.toBe(b.iv);
		expect(a.ciphertext).not.toContain('lip_secret');
		expect(Buffer.from(a.ciphertext, 'base64')[0]).toBe(2);
		expect(decryptToken(a.ciphertext, a.iv, key, 'arena-organizer')).toEqual({
			token: 'lip_secret',
			legacy: false
		});
	});

	it('rejects a wrong key and a tampered ciphertext', () => {
		const sealed = encryptToken('lip_secret', key, 'arena-organizer');
		expect(() =>
			decryptToken(sealed.ciphertext, sealed.iv, randomBytes(32), 'arena-organizer')
		).toThrow();
		const flipped = Buffer.from(sealed.ciphertext, 'base64');
		flipped[0] = flipped[0]! ^ 1;
		expect(() =>
			decryptToken(flipped.toString('base64'), sealed.iv, key, 'arena-organizer')
		).toThrow();
	});

	it('binds the ciphertext to the account of its row', () => {
		const sealed = encryptToken('lip_secret', key, 'arena-organizer');
		expect(() => decryptToken(sealed.ciphertext, sealed.iv, key, 'someone-else')).toThrow();
	});

	it('still reads the legacy unversioned format', () => {
		const iv = randomBytes(12);
		const cipher = createCipheriv('aes-256-gcm', key, iv);
		const data = Buffer.concat([
			cipher.update('lip_old', 'utf8'),
			cipher.final(),
			cipher.getAuthTag()
		]);
		expect(
			decryptToken(data.toString('base64'), iv.toString('base64'), key, 'arena-organizer')
		).toEqual({
			token: 'lip_old',
			legacy: true
		});
	});

	it('requires a 32-byte base64 key', () => {
		expect(parseTokenKey(key.toString('base64'))).toEqual(key);
		expect(() => parseTokenKey(undefined)).toThrow(/32 bytes/);
		expect(() => parseTokenKey('c2hvcnQ=')).toThrow(/32 bytes/);
	});
});

describe('EnvKeyOrganizerTokenProvider', () => {
	it('returns the newest usable token with its account and scopes', async () => {
		store('old', 'lip_old', { createdAt: NOW - 10 });
		store('new', 'lip_new');
		const provider = new EnvKeyOrganizerTokenProvider(db, key, () => NOW);
		expect(await provider.current()).toEqual({
			status: 'valid',
			credential: {
				token: 'lip_new',
				lichessId: 'arena-organizer',
				scopes: ['tournament:write', 'team:read', 'team:lead']
			}
		});
	});

	it('skips revoked and expired tokens', async () => {
		store('valid', 'lip_valid', { createdAt: NOW - 100 });
		store('revoked', 'lip_revoked', { revokedAt: NOW - 1 });
		store('expired', 'lip_expired', { expiresAt: NOW - 1 });
		const state = await new EnvKeyOrganizerTokenProvider(db, key, () => NOW).current();
		expect(state.status === 'valid' && state.credential.token).toBe('lip_valid');
	});

	it('says absent when no row exists and undecryptable when the key is wrong', async () => {
		expect(await new EnvKeyOrganizerTokenProvider(db, key, () => NOW).current()).toEqual({
			status: 'absent'
		});
		store('a', 'lip_a');
		expect(
			await new EnvKeyOrganizerTokenProvider(db, randomBytes(32), () => NOW).current()
		).toEqual({
			status: 'undecryptable',
			lichessId: 'arena-organizer'
		});
	});

	it('refuses a ciphertext moved to another account', async () => {
		store('moved', 'lip_a', { lichessId: 'someone-else' });
		expect((await new EnvKeyOrganizerTokenProvider(db, key, () => NOW).current()).status).toBe(
			'undecryptable'
		);
	});

	it('migrates a legacy row to the versioned format when it reads it', async () => {
		const iv = randomBytes(12);
		const cipher = createCipheriv('aes-256-gcm', key, iv);
		const data = Buffer.concat([
			cipher.update('lip_old', 'utf8'),
			cipher.final(),
			cipher.getAuthTag()
		]);
		db.insert(organizerToken)
			.values({
				id: 'legacy',
				lichessId: 'arena-organizer',
				scopes: [],
				createdAt: NOW,
				ciphertext: data.toString('base64'),
				iv: iv.toString('base64')
			})
			.run();
		const provider = new EnvKeyOrganizerTokenProvider(db, key, () => NOW);
		expect((await provider.current()).status).toBe('valid');
		const row = db.select().from(organizerToken).get()!;
		expect(Buffer.from(row.ciphertext, 'base64')[0]).toBe(2);
		expect(decryptToken(row.ciphertext, row.iv, key, 'arena-organizer').token).toBe('lip_old');
	});
});
