import { appeal, withdraw } from '#lib/features/account/actions.server.js';
import type { Actions } from './$types';

// Anonymous HTML again: the appeal state comes from `/api/me/participation`.
export const actions: Actions = { appeal, withdraw };
