import { replaceState } from '$app/navigation';
import { page } from '$app/state';
import { linkToken } from './client.js';

/**
 * The token of the emailed link that opened this page, read after hydration and whenever a new
 * link is opened in the same tab; the fragment then leaves the address bar and the history entry.
 * `read` is false until the first read (the server render and the first paint show a skeleton).
 */
export function createLinkToken() {
	let token = $state<string | null>(null);
	let read = $state(false);
	$effect(() => {
		const { hash, pathname, search } = page.url;
		if (hash) {
			token = linkToken(hash);
			replaceState(pathname + search, {});
		}
		read = true;
	});
	return {
		get read() {
			return read;
		},
		get value() {
			return token;
		},
		/** Forget the token (a refused link): the page falls back to asking for a new one. */
		drop() {
			token = null;
		}
	};
}
