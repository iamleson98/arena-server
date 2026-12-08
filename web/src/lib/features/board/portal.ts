// The portal's wiring of the arena client: one player socket and one guest socket per browser tab
// (client-side navigation keeps them; a second player socket of the same user would push the
// first out with 4409), the ticket source and the dev-only user switch. Browser only.
import {
	ArenaSocket,
	arenaEndpoints,
	LobbyStore,
	portalTicketSource,
	type ArenaEndpoints
} from '#lib/arena-client/index.js';

/**
 * The ticket endpoint. Slice 1b builds the real `POST /api/play/ticket` (session + CSRF) and
 * removes the dev branch: until then a dev server signs tickets at `POST /api/dev/ticket` for
 * the session's user, or for the dev user picked with `?u=<id>` in a page address (remembered
 * per tab; 401 without either, so the page watches as a guest). Production builds never use it.
 */
export const TICKET_URL = '/api/play/ticket';
const DEV_TICKET_URL = '/api/dev/ticket';
const DEV_USER_KEY = 'arena.devUser';

function devUser(): string | null {
	try {
		return sessionStorage.getItem(DEV_USER_KEY);
	} catch {
		return null;
	}
}

/** Dev server only: `?u=<id>` in the address picks the dev user of this tab. */
export function rememberDevUser(search: { get(name: string): string | null }): void {
	if (!import.meta.env.DEV) return;
	const u = search.get('u');
	if (u === null || !/^[1-9]\d{0,15}$/.test(u)) return;
	try {
		sessionStorage.setItem(DEV_USER_KEY, u);
	} catch {
		// no storage: the dev user is not remembered
	}
}

export function ticketUrl(): string {
	if (!import.meta.env.DEV) return TICKET_URL;
	const u = devUser();
	return u === null ? DEV_TICKET_URL : `${DEV_TICKET_URL}?${new URLSearchParams({ u })}`;
}

export type PlayerConnection = {
	socket: ArenaSocket;
	lobby: LobbyStore;
	endpoints: ArenaEndpoints;
};

let player: (PlayerConnection & { base: string }) | null = null;
let guest: { socket: ArenaSocket; base: string } | null = null;
let wakeups = false;

/** Reconnect at once when the tab comes back or the network returns, instead of waiting out a backoff. */
function listenForWakeups(): void {
	if (wakeups) return;
	wakeups = true;
	const nudge = () => {
		if (document.visibilityState !== 'visible') return;
		player?.socket.nudge();
		guest?.socket.nudge();
	};
	document.addEventListener('visibilitychange', nudge);
	window.addEventListener('online', nudge);
}

function sessionStore(): Storage | null {
	try {
		return sessionStorage;
	} catch {
		return null;
	}
}

/** The tab's player socket and lobby for the arena at `base` (created on first use). */
export function playerConnection(base: string): PlayerConnection {
	if (player && player.base === base) return player;
	player?.socket.stop();
	const endpoints = arenaEndpoints(base);
	const socket = new ArenaSocket({
		url: endpoints.ws,
		mode: 'player',
		// the address is read per connect: switching the dev user needs no reload
		getTicket: () => portalTicketSource(ticketUrl())()
	});
	const lobby = new LobbyStore(socket, sessionStore());
	lobby.start();
	player = { socket, lobby, endpoints, base };
	listenForWakeups();
	return player;
}

/** The tab's guest socket (`/watch`), for visitors without an account. */
export function guestSocket(base: string): ArenaSocket {
	if (guest && guest.base === base) return guest.socket;
	guest?.socket.stop();
	const socket = new ArenaSocket({ url: arenaEndpoints(base).watch, mode: 'guest' });
	guest = { socket, base };
	listenForWakeups();
	return socket;
}
