import Database from 'better-sqlite3';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { backupDir, databasePath, log, rcloneUpload, rcloneUploadDir } from './common.ts';

/**
 * Hourly snapshot of the SQLite file with `VACUUM INTO` (a consistent copy while the service
 * keeps writing), verified with `PRAGMA integrity_check` before it counts, plus a mirror of the
 * sponsor logos (content-hashed, so never rewritten). Run by `chess-arena-backup.timer`.
 *
 *   BACKUP_DIR            default ./data/backups (created 0700)
 *   BACKUP_KEEP_HOURLY    newest snapshots kept as they are (default 48)
 *   BACKUP_KEEP_DAILY     older snapshots: the newest of each UTC day, for this many days (default 30)
 *   RCLONE_REMOTE         optional off-box target, never required (see docs/RUNBOOK.md)
 *
 * The database holds sealed secrets only (organizer token, admin TOTP); ORGANIZER_TOKEN_KEY and
 * ADMIN_SECRET_KEY are not read here and must never be put next to a snapshot.
 * Exit 0 done, 1 failed (nothing kept from this run), 3 snapshot kept but the upload failed.
 */

const NAME = /^arena-(\d{8}T\d{6}Z)\.db$/;

const stamp = (now: number): string =>
	new Date(now)
		.toISOString()
		.replace(/[-:]/g, '')
		.replace(/\.\d{3}Z$/, 'Z');

/**
 * The retention rule: every snapshot among the newest `hourly`, then the newest snapshot of each
 * UTC day for the `daily` most recent days that have one. Pure: file names in, names to keep out.
 */
export function selectKeep(names: readonly string[], hourly: number, daily: number): Set<string> {
	const snapshots = names.filter((name) => NAME.test(name)).sort((a, b) => (a < b ? 1 : -1));
	const keep = new Set(snapshots.slice(0, Math.max(0, hourly)));
	const days = new Set<string>();
	for (const name of snapshots) {
		const day = NAME.exec(name)![1]!.slice(0, 8);
		if (days.has(day)) continue;
		if (days.size >= daily) break;
		days.add(day);
		keep.add(name);
	}
	return keep;
}

const positive = (raw: string | undefined, fallback: number): number => {
	if (raw === undefined || raw === '') return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 0) throw new Error(`not a whole number: ${raw}`);
	return value;
};

/** Snapshots `source` into `dir`; returns the final file name. The partial file never survives. */
export function snapshot(source: string, dir: string, now: number): string {
	const name = `arena-${stamp(now)}.db`;
	const partial = path.join(dir, `.${name}.partial`);
	const final = path.join(dir, name);
	if (existsSync(final)) throw new Error(`${name} exists already (two backups in one second?)`);
	rmSync(partial, { force: true });
	const origin = new Database(source, { readonly: true, fileMustExist: true });
	try {
		origin.pragma('busy_timeout = 15000');
		origin.prepare('VACUUM INTO ?').run(partial);
	} finally {
		origin.close();
	}
	chmodSync(partial, 0o600);
	const copy = new Database(partial, { readonly: true });
	try {
		const verdict = copy.pragma('integrity_check', { simple: true });
		if (verdict !== 'ok') throw new Error(`integrity_check failed on the copy: ${verdict}`);
		const rows = copy.prepare('SELECT count(*) AS n FROM sqlite_schema').get() as { n: number };
		if (rows.n === 0) throw new Error('the copy has no tables');
	} catch (error) {
		copy.close();
		rmSync(partial, { force: true });
		throw error;
	}
	copy.close();
	renameSync(partial, final);
	return name;
}

function main(): number {
	const source = databasePath();
	const dir = backupDir();
	const hourly = positive(process.env.BACKUP_KEEP_HOURLY, 48);
	const daily = positive(process.env.BACKUP_KEEP_DAILY, 30);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);

	const started = Date.now();
	let name: string;
	try {
		name = snapshot(source, dir, started);
	} catch (error) {
		log('backup.failed', { error: error instanceof Error ? error.message : String(error) });
		return 1;
	}
	log('backup.snapshot', { file: name, ms: Date.now() - started });

	const media = path.resolve(process.env.MEDIA_DIR || './data/media', 'sponsors');
	if (existsSync(media)) {
		const mirror = path.join(dir, 'media', 'sponsors');
		mkdirSync(mirror, { recursive: true, mode: 0o700 });
		cpSync(media, mirror, { recursive: true, force: false, errorOnExist: false });
		for (const file of readdirSync(mirror)) chmodSync(path.join(mirror, file), 0o600);
		log('backup.media', { files: readdirSync(mirror).length });
	}

	const keep = selectKeep(readdirSync(dir), hourly, daily);
	let pruned = 0;
	for (const file of readdirSync(dir)) {
		if (!NAME.test(file) || keep.has(file)) continue;
		rmSync(path.join(dir, file));
		pruned += 1;
	}
	log('backup.retention', { kept: keep.size, pruned });

	const uploads = [rcloneUpload(path.join(dir, name), 'db')];
	if (existsSync(path.join(dir, 'media', 'sponsors'))) {
		uploads.push(rcloneUploadDir(path.join(dir, 'media', 'sponsors'), 'media/sponsors'));
	}
	if (uploads.includes('failed')) return 3;
	if (uploads.includes('ok')) log('backup.upload', { file: name });
	return 0;
}

if (import.meta.main) process.exitCode = main();
