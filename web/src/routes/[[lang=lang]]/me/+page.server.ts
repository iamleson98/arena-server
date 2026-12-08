import { leave } from '#lib/features/account/actions.server.js';
import type { Actions } from './$types';

// The page itself is anonymous HTML; the player's own data comes from `/api/me/participation`.
export const actions: Actions = { leave };
