import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { signTicket, ticketClaims } from '../../src/lib/server/ticket/claims.ts';
import { deviceHash } from '../../src/lib/server/ticket/device.ts';
import { parseSigningKey } from '../../src/lib/server/ticket/keys.ts';

// The cross-check with arena: `crates/arena-server/src/auth.rs` verifies this checked-in ticket
// (`a_ticket_signed_by_the_portal_verifies`); here the portal must still sign the very same bytes.
// After a deliberate change of the ticket format, copy the token this test prints into the
// fixture's `ticket` and run arena's test again (`cargo test -p arena-server auth`).
const FIXTURE = path.resolve(
	import.meta.dirname,
	'../../../crates/arena-server/tests/fixtures/portal-ticket.json'
);

type Fixture = {
	kid: string;
	secret_key: string;
	public_key: string;
	device_key: string;
	device_id: string;
	iat_ms: number;
	sub: string;
	name: string;
	dh: string;
	jti: string;
	ticket: string;
};

describe('the ticket fixture arena verifies', () => {
	it('is what the portal signer produces', () => {
		const f = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Fixture;
		expect(deviceHash(Buffer.from(f.device_key), f.device_id)).toBe(f.dh);
		const claims = ticketClaims(
			{ userId: Number(f.sub), name: f.name, device: f.dh },
			f.iat_ms,
			f.jti
		);
		expect(claims.sub).toBe(f.sub);
		const signingKey = parseSigningKey(f.secret_key);
		expect(signTicket(claims, { kid: f.kid, signingKey })).toBe(f.ticket);
		expect(f.secret_key.slice(64)).toBe(f.public_key);
	});
});
