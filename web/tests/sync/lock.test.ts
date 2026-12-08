import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LockHeldError, SyncLock } from '../../src/lib/server/sync/lock.ts';

let dir: string;
let file: string;
const children: ChildProcess[] = [];
beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), 'sync-lock-'));
	file = path.join(dir, 'sync.lock.db');
});
afterEach(() => {
	for (const child of children.splice(0)) child.kill('SIGKILL');
	rmSync(dir, { recursive: true, force: true });
});

// The same acquisition as SyncLock, in another process, to prove the kernel (not our code) decides.
const HOLDER = `
const Database = require('better-sqlite3');
const db = new Database(process.argv[1]);
db.pragma('busy_timeout = 0');
db.pragma('locking_mode = EXCLUSIVE');
try { db.exec('BEGIN EXCLUSIVE'); } catch { console.log('busy'); process.exit(3); }
console.log('locked');
setInterval(() => {}, 1000);
`;

function holder(): Promise<{ child: ChildProcess; line: string }> {
	const child = spawn(process.execPath, ['-e', HOLDER, file], { cwd: process.cwd() });
	children.push(child);
	return new Promise((resolve, reject) => {
		child.stdout.once('data', (data: Buffer) =>
			resolve({ child, line: data.toString().trim() })
		);
		child.once('error', reject);
	});
}

const exited = (child: ChildProcess) =>
	new Promise<void>((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) resolve();
		else child.once('exit', () => resolve());
	});

describe('sync lock', () => {
	it('refuses a second holder in the same process and frees on release', () => {
		const first = SyncLock.acquire(file);
		expect(() => SyncLock.acquire(file)).toThrow(LockHeldError);
		first.release();
		const second = SyncLock.acquire(file);
		second.release();
	});

	it('release is idempotent', () => {
		const lock = SyncLock.acquire(file);
		lock.release();
		expect(() => lock.release()).not.toThrow();
	});

	it('refuses while another process holds it', async () => {
		const { line } = await holder();
		expect(line).toBe('locked');
		expect(() => SyncLock.acquire(file)).toThrow(LockHeldError);
	});

	it('loses the race against a holder that took it first', async () => {
		const lock = SyncLock.acquire(file);
		const { line } = await holder();
		expect(line).toBe('busy');
		lock.release();
	});

	it('is freed by the kernel when the holder dies', async () => {
		const { child } = await holder();
		expect(() => SyncLock.acquire(file)).toThrow(LockHeldError);
		child.kill('SIGKILL');
		await exited(child);
		const lock = SyncLock.acquire(file);
		lock.release();
	});
});
