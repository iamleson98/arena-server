import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { LOG_REDACT } from '../../src/lib/server/http/logger.ts';

describe('logs never carry a ticket or a device', () => {
	it('removes ticket, device hash and device id fields wherever they are nested', () => {
		const lines: string[] = [];
		const log = pino(
			{ level: 'info', redact: LOG_REDACT },
			{ write: (l: string) => void lines.push(l) }
		);
		const secret = {
			ticket: 'v4.public.secret-ticket',
			dh: 'secret-device-hash',
			deviceId: 'secret-device-id',
			dev_id: 'secret-cookie-value'
		};
		log.info({ grant: secret, cookieJar: secret }, 'ticket issued');
		expect(lines).toHaveLength(1);
		expect(lines[0]).not.toMatch(/secret/);
		expect(JSON.parse(lines[0]!)).toMatchObject({
			grant: {},
			cookieJar: {},
			msg: 'ticket issued'
		});
	});
});
