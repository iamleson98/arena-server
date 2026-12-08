export interface H2HGame {
	tournamentId: string;
	whiteId: string;
	blackId: string;
	result: 'white' | 'black' | 'draw';
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Mini-league among the tied users: 1 / 0.5 / 0 per game played between two of them inside the
 * counted tournaments. Returns tiers best first; users with equal league score stay in one tier
 * (the caller never guesses). Pure reference resolver for D-27.
 */
export function headToHead(
	games: readonly H2HGame[],
	countedTournamentIds: ReadonlySet<string>,
	userIds: readonly string[]
): readonly (readonly string[])[] {
	const members = new Set(userIds);
	// Scores doubled so draws are integers.
	const score = new Map<string, number>([...members].map((id) => [id, 0]));
	const add = (id: string, n: number) => score.set(id, (score.get(id) ?? 0) + n);
	for (const g of games) {
		if (!countedTournamentIds.has(g.tournamentId)) continue;
		if (g.whiteId === g.blackId || !members.has(g.whiteId) || !members.has(g.blackId)) continue;
		if (g.result === 'white') add(g.whiteId, 2);
		else if (g.result === 'black') add(g.blackId, 2);
		else {
			add(g.whiteId, 1);
			add(g.blackId, 1);
		}
	}
	const tiers = new Map<number, string[]>();
	for (const [id, s] of score) {
		const list = tiers.get(s);
		if (list) list.push(id);
		else tiers.set(s, [id]);
	}
	return [...tiers].sort((a, b) => b[0] - a[0]).map(([, ids]) => ids.sort(cmp));
}
