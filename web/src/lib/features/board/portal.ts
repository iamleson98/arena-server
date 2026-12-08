// The portal's wiring of the arena client: one player socket and one guest socket per browser tab
// (client-side navigation keeps them; a second player socket of the same user would push the
// first out with 4409) and the ticket source. Browser only.
import {
	ArenaSocket,
	arenaEndpoints,
	LobbyStore,
	portalTicketSource,
	type ArenaEndpoints
} from '#lib/arena-client/index.js';

/** The ticket endpoint: same-origin POST with the session cookie (see `api/play/ticket`). */
const TICKET_URL = '/api/play/ticket';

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
		getTicket: portalTicketSource(TICKET_URL)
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
