// Whether a signed-in user gets an arena ticket now, and the ticket itself. Nothing is audited
// or logged per ticket (one per connect would drown the log); a refusal is a stable code.
import { eq } from 'drizzle-orm';
import type { TicketRefusal } from '../../arena-client/ticket.ts';
import type { AuthUser } from '../auth/roles.ts';
import { guardianConsentMissing, nameError } from '../auth/names.ts';
import { createRateLimiter } from '../auth/rate-limit.ts';
import { user } from '../db/schema.ts';
import { getCurrentRules, needsReacceptance } from '../participation/rules.ts';
import type { Conn } from '../sync/state.ts';
import { TICKET_TTL_MS, signTicket, ticketClaims } from './claims.ts';
import { deviceHash } from './device.ts';
import type { TicketKeys } from './keys.ts';

export type TicketGrant =
	| { ok: true; ticket: string; /** Unix ms. */ exp: number }
	| { ok: false; refusal: TicketRefusal };

/**
 * About six tickets a minute per user: a burst of 6 (tabs, reconnects), then one every 10 s. Room
 * for 100k players at once, so a mass reconnect (an arena restart) never pushes newcomers into
 * the shared overflow bucket (about 12 MB at 100k keys: docs/portal/CAPACITY.md).
 */
export const ticketLimits = {
	user: createRateLimiter({ capacity: 6, refillPerSecond: 0.1, maxKeys: 100_000 })
} as const;

/**
 * A ticket for `account` on the device `deviceId`, or why not: a disabled account, an email
 * address never proven (no throwaway accounts at the board), a minor whose guardian has not
 * confirmed (D-48), rules in force the account never accepted (or changed materially since), or
 * a stored name arena would refuse. Reads the user row afresh, so a change made after the session
 * was resolved still counts.
 */
export function grantTicket(
	conn: Conn,
	account: Pick<AuthUser, 'id' | 'emailVerified'>,
	deviceId: string,
	keys: TicketKeys,
	now: number
): TicketGrant {
	const row = conn
		.select({
			displayName: user.displayName,
			disabled: user.disabled,
			birthDate: user.birthDate,
			guardianConsentAt: user.guardianConsentAt,
			rulesVersion: user.rulesVersion
		})
		.from(user)
		.where(eq(user.id, account.id))
		.get();
	if (!row || row.disabled) return { ok: false, refusal: 'account_disabled' };
	if (!account.emailVerified) return { ok: false, refusal: 'email_unverified' };
	if (guardianConsentMissing(row, now)) return { ok: false, refusal: 'guardian_pending' };
	const rulesInForce = getCurrentRules(conn, now) !== null;
	if (
		rulesInForce &&
		(row.rulesVersion === null ||
			needsReacceptance(conn, { rulesVersionAccepted: row.rulesVersion }, now))
	) {
		return { ok: false, refusal: 'rules_not_accepted' };
	}
	const name = row.displayName.normalize('NFC');
	if (nameError(name) !== null) return { ok: false, refusal: 'name_invalid' };
	const claims = ticketClaims(
		{ userId: account.id, name, device: deviceHash(keys.deviceKey, deviceId) },
		now
	);
	return { ok: true, ticket: signTicket(claims, keys), exp: now + TICKET_TTL_MS };
}
