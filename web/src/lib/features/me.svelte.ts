import { getContext, setContext } from 'svelte';
import {
	meFromResponse,
	participationOf,
	standingOf,
	type MeUser,
	type OwnStanding,
	type Participation
} from './me.js';

// Personalised bits of public pages (own row, join call to action, avatar) come from client-side
// fetches, so the page HTML stays identical for everyone and cacheable. A 401, 404 or any failure
// means "signed out": the page then shows its anonymous form. A 429 keeps what was known.

export class MeStore {
	user = $state<MeUser | null>(null);
	participation = $state<Participation>('unknown');
	/** Official season rank and points; known once the player has a standings row. */
	standing = $state<OwnStanding | null>(null);
	loaded = $state(false);

	async load(): Promise<void> {
		let user: MeUser | null | 'keep';
		try {
			const response = await fetch('/api/me', { cache: 'no-store' });
			const body: unknown = response.ok ? await response.json() : null;
			user = meFromResponse(response.status, body);
		} catch {
			user = meFromResponse(null, null);
		}
		if (user === 'keep') {
			this.loaded = true;
			return;
		}
		this.user = user;
		if (this.user === null) {
			this.participation = 'none';
			this.loaded = true;
			return;
		}
		try {
			const response = await fetch('/api/me/participation', { cache: 'no-store' });
			const body: unknown = response.ok ? await response.json() : null;
			this.participation = participationOf(body);
			this.standing = standingOf(body);
		} catch {
			this.participation = 'none';
		}
		this.loaded = true;
	}
}

const KEY = Symbol('arena-me');
export const setMe = (store: MeStore): MeStore => {
	setContext(KEY, store);
	return store;
};
export const useMe = (): MeStore => getContext<MeStore>(KEY);
