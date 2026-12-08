import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { openDatabase } from '../../src/lib/server/db/connection.ts';
import { verifyAuditChain } from '../../src/lib/server/portal/admin.ts';
import { backupDir, databasePath, log, rcloneUpload } from './common.ts';

/**
 * Daily export of the audit chain head (`chess-arena-audit-head.timer`): verifies the chain, then
 * writes `{ at, rows, seq, hash, intact }` to `<BACKUP_DIR>/audit-head/audit-head-<UTC time>.json`
 * (0600) and, when `RCLONE_REMOTE` is set, copies it off the box. The head is public-safe: a
 * hash and a counter, no content. Kept somewhere an intruder on this host cannot rewrite, it lets
 * `audit-verify.ts --anchor <seq>:<hash>` prove the log was not rewritten or cut back after it.
 * Exit 0 written and the chain intact, 1 chain broken (the file says so), 3 upload failed.
 */
async function main(): Promise<number> {
	const database = openDatabase(databasePath());
	try {
		const verdict = await verifyAuditChain(database);
		const head = database.$client
			.prepare('SELECT seq, hash FROM audit_log ORDER BY seq DESC LIMIT 1')
			.get() as { seq: number; hash: string } | undefined;
		const rows = (
			database.$client.prepare('SELECT count(*) AS n FROM audit_log').get() as { n: number }
		).n;
		const at = new Date();
		const dir = path.join(backupDir(), 'audit-head');
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const file = path.join(
			dir,
			`audit-head-${at
				.toISOString()
				.replace(/[-:]/g, '')
				.replace(/\.\d{3}Z$/, 'Z')}.json`
		);
		writeFileSync(
			file,
			`${JSON.stringify({ at: at.toISOString(), rows, seq: head?.seq ?? 0, hash: head?.hash ?? null, intact: verdict.ok })}\n`,
			{ mode: 0o600 }
		);
		chmodSync(file, 0o600);
		log('audit.head', {
			file: path.basename(file),
			seq: head?.seq ?? 0,
			rows,
			intact: verdict.ok
		});
		const upload = rcloneUpload(file, 'audit-head');
		if (!verdict.ok) {
			log('audit.verify.broken', {
				checked: verdict.checked,
				badSeq: verdict.badSeq,
				reason: verdict.reason
			});
			return 1;
		}
		return upload === 'failed' ? 3 : 0;
	} finally {
		database.$client.close();
	}
}

process.exitCode = await main();
