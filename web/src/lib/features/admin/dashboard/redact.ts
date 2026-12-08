/**
 * Fair-play actions name a player (the target of a disqualification, a flag, an appeal, a trophy).
 * The landing page is not evidence, so it says WHAT happened and when but not to whom; the audit
 * log (evidence, behind a fresh step-up) has the full row.
 */
const FAIR_PLAY = [
	'season.disqualify',
	'season.reinstate',
	'season.tie_decision',
	'participation.remove',
	'trophy.',
	'flag.',
	'appeal.',
	'podium.'
];

export const isFairPlayAction = (action: string): boolean =>
	FAIR_PLAY.some(
		(prefix) => action === prefix || (prefix.endsWith('.') && action.startsWith(prefix))
	);

export function dashboardAuditRow<T extends { action: string; target: string | null }>(row: T): T {
	return isFairPlayAction(row.action) ? { ...row, target: null } : row;
}
