import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { DEFAULT_DATABASE_PATH } from '../../src/lib/server/db/connection.ts';

/** One JSON line per event on stdout (journald); never a secret, a token or a request path. */
export function log(event: string, fields: Record<string, unknown> = {}): void {
	console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
}

export const databasePath = (env: NodeJS.ProcessEnv = process.env): string =>
	path.resolve(env.DATABASE_PATH || DEFAULT_DATABASE_PATH);

/** Where snapshots, the media mirror and the audit-head files go (a directory of its own, 0700). */
export const backupDir = (env: NodeJS.ProcessEnv = process.env): string =>
	path.resolve(env.BACKUP_DIR || './data/backups');

/**
 * Copies one local file to `RCLONE_REMOTE` (for example `r2:chess-arena-backups/prod`) under
 * `subdir`. Optional everywhere: with the variable unset nothing runs. `copyto` never deletes
 * anything on the remote, so a compromised host cannot erase off-box copies through this path.
 */
export function rcloneUpload(
	file: string,
	subdir: string,
	env: NodeJS.ProcessEnv = process.env
): 'skipped' | 'ok' | 'failed' {
	return rclone(['copyto', '--immutable'], file, `${subdir}/${path.basename(file)}`, env);
}

/** Copies a directory to `RCLONE_REMOTE/<subdir>`, skipping files that exist (never deletes). */
export function rcloneUploadDir(
	dir: string,
	subdir: string,
	env: NodeJS.ProcessEnv = process.env
): 'skipped' | 'ok' | 'failed' {
	return rclone(['copy', '--ignore-existing'], dir, subdir, env);
}

function rclone(
	args: string[],
	from: string,
	to: string,
	env: NodeJS.ProcessEnv
): 'skipped' | 'ok' | 'failed' {
	const remote = env.RCLONE_REMOTE?.trim();
	if (!remote) return 'skipped';
	const target = `${remote.replace(/\/+$/, '')}/${to}`;
	const run = spawnSync('rclone', [...args, '--', from, target], {
		encoding: 'utf8',
		timeout: 10 * 60_000
	});
	if (run.status === 0) return 'ok';
	log('rclone.failed', {
		subdir: to,
		status: run.status,
		error: run.error?.message,
		stderr: run.stderr?.split('\n').slice(-5).join(' | ')
	});
	return 'failed';
}
