import { acceptRulesAction, loadRulesAcceptance } from '#lib/features/play/rules.server.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = (event) => loadRulesAcceptance(event);
export const actions: Actions = { accept: acceptRulesAction };
