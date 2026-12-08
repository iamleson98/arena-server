import { isInviteCodeShape } from '#lib/schemas/account.js';

// An invitation code travels from `/join/<code>` to the join form in this tab's session storage,
// never in a URL, a log or an analytics event. Storage can be blocked: every access is guarded.

const KEY = 'arena.invite';

export function saveInvite(code: string): boolean {
	if (!isInviteCodeShape(code)) return false;
	try {
		sessionStorage.setItem(KEY, code);
		return true;
	} catch {
		return false;
	}
}

export function readInvite(): string {
	try {
		const code = sessionStorage.getItem(KEY) ?? '';
		return isInviteCodeShape(code) ? code : '';
	} catch {
		return '';
	}
}

export function clearInvite(): void {
	try {
		sessionStorage.removeItem(KEY);
	} catch {
		// nothing stored, nothing to clear
	}
}
