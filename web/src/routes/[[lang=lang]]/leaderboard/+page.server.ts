import { redirect } from '@sveltejs/kit';
import { DEFAULT_PERF } from '#lib/features/ratings/perfs.js';
import type { PageServerLoad } from './$types';

// `/leaderboard` is the default perf's board.
export const load: PageServerLoad = ({ params }) => {
	redirect(307, `${params.lang ? `/${params.lang}` : ''}/leaderboard/${DEFAULT_PERF}`);
};
