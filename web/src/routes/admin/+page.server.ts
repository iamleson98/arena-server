import { dashboardAuditRow } from '#lib/features/admin/dashboard/redact.js';
import { requireAdmin } from '#lib/server/auth/roles.js';
import { db } from '#lib/server/db/index.js';
import { adminDashboard } from '#lib/server/portal/index.js';
import type { PageServerLoad } from './$types';

export const prerender = false;

// The landing page. The recent audit rows go without their payload, and without the target of a
// fair-play action: this route shows no evidence (`'open'` in the manifest), and a payload can carry
// a reason or a name.
export const load: PageServerLoad = (event) => {
	requireAdmin(event, { stepUp: false });
	const model = adminDashboard(db());
	return {
		...model,
		recentAudit: model.recentAudit.map(({ seq, at, actor, action, target }) =>
			dashboardAuditRow({ seq, at, actor, action, target })
		)
	};
};
