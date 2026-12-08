import { openDatabase } from '../../src/lib/server/db/connection.ts';
import { verifyAuditChain } from '../../src/lib/server/portal/admin.ts';
import { databasePath, log } from './common.ts';

/**
 * `arena audit verify`: walks the whole audit hash chain with the same function the admin
 * audit page uses (`verifyAuditChain`), so there is one definition of "intact".
 *
 *   node scripts/ops/audit-verify.ts [--anchor <seq>:<hash>]
 *
 * With `--anchor` (a head exported off-box by `audit-head.ts`) it also checks that the row with
 * that `seq` still carries that hash: a chain rewritten after the anchor was exported, or cut
 * back before it, fails here even though the rewritten chain is internally consistent.
 * Exit 0 intact, 1 broken or anchor mismatch, 2 bad usage.
 */
async function main(argv: readonly string[]): Promise<number> {
	let anchor: { seq: number; hash: string } | undefined;
	const flag = argv.indexOf('--anchor');
	if (argv.length > 0 && (flag !== 0 || argv.length !== 2)) {
		console.error('usage: audit-verify.ts [--anchor <seq>:<hash>]');
		return 2;
	}
	if (flag === 0) {
		const match = /^(\d+):([a-f0-9]{64})$/.exec(argv[1] ?? '');
		if (!match) {
			console.error('--anchor expects <seq>:<64 hex chars>');
			return 2;
		}
		anchor = { seq: Number(match[1]), hash: match[2]! };
	}

	const database = openDatabase(databasePath());
	try {
		const verdict = await verifyAuditChain(database);
		if (!verdict.ok) {
			log('audit.verify.broken', {
				checked: verdict.checked,
				badSeq: verdict.badSeq,
				reason: verdict.reason
			});
			return 1;
		}
		if (anchor) {
			const row = database.$client
				.prepare('SELECT hash FROM audit_log WHERE seq = ?')
				.get(anchor.seq) as { hash: string } | undefined;
			if (row?.hash !== anchor.hash) {
				log('audit.verify.anchor_mismatch', {
					seq: anchor.seq,
					present: row !== undefined
				});
				return 1;
			}
		}
		log('audit.verify.ok', {
			checked: verdict.checked,
			lastSeq: verdict.lastSeq,
			anchored: !!anchor
		});
		return 0;
	} finally {
		database.$client.close();
	}
}

process.exitCode = await main(process.argv.slice(2));
