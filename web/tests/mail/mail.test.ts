import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../src/lib/server/http/logger.ts', () => ({
	logger: {
		warn: (fields: unknown, message: string) =>
			void captured.lines.push(JSON.stringify({ fields, message }))
	}
}));

import { AuthConfigError } from '../../src/lib/server/auth/config.ts';
import { mailSettings } from '../../src/lib/server/mail/config.ts';
import { createMailer } from '../../src/lib/server/mail/mailer.ts';
import { LINK_PAGES, renderMail, type MailKind } from '../../src/lib/server/mail/templates.ts';
import { fileTransport, type MailMessage } from '../../src/lib/server/mail/transport.ts';

const ORIGIN = 'https://chess.example.org';
const TOKEN = 'T'.repeat(43);
const KINDS: MailKind[] = [
	'signup',
	'signup_exists',
	'reset_password',
	'password_changed',
	'change_email',
	'email_change_requested',
	'email_changed',
	'google_linked',
	'google_unlinked',
	'guardian_consent'
];

let dir = '';
afterEach(() => {
	captured.lines.length = 0;
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = '';
});

describe('templates', () => {
	it.each(
		KINDS.flatMap((kind) => (['vi', 'en'] as const).map((locale) => [kind, locale] as const))
	)('%s in %s is plain text with the right links', (kind, locale) => {
		const mail = renderMail(kind, {
			to: 'quan@example.org',
			locale,
			origin: ORIGIN,
			token: TOKEN,
			email: 'new@example.org',
			name: 'Quân',
			methods: [
				{ provider: 'password', email: 'quan@example.org' },
				{ provider: 'google', email: null }
			]
		});
		expect(mail.to).toBe('quan@example.org');
		expect(mail.subject.length).toBeGreaterThan(5);
		expect(mail.subject).not.toMatch(/[\r\n]/);
		expect(mail.text).not.toMatch(/undefined|\{\w+\}|<[a-z]/i);
		const prefix = locale === 'en' ? '/en' : '';
		const page = LINK_PAGES[kind as keyof typeof LINK_PAGES];
		if (page) expect(mail.text).toContain(`${ORIGIN}${prefix}${page}#${TOKEN}`);
		else expect(mail.text).not.toContain(TOKEN);
	});

	it('lists the sign-in methods in a password notice, in the language of the page', () => {
		const methods = [
			{ provider: 'password', email: 'quan@example.org' },
			{ provider: 'google', email: 'quan@gmail.com' }
		] as const;
		const vi = renderMail('password_changed', {
			to: 'a@b.co',
			locale: 'vi',
			origin: ORIGIN,
			methods
		});
		expect(vi.text).toContain(
			'- Email và mật khẩu (quan@example.org)\n- Google (quan@gmail.com)'
		);
		expect(vi.text).toContain(`${ORIGIN}/me`);
		const bare = renderMail('password_changed', { to: 'a@b.co', locale: 'en', origin: ORIGIN });
		expect(bare.text).not.toContain('signs in with');
	});

	it('differs between the two languages and refuses a link mail without its token', () => {
		const vi = renderMail('signup', {
			to: 'a@b.co',
			locale: 'vi',
			origin: ORIGIN,
			token: TOKEN
		});
		const en = renderMail('signup', {
			to: 'a@b.co',
			locale: 'en',
			origin: ORIGIN,
			token: TOKEN
		});
		expect(vi.subject).not.toBe(en.subject);
		expect(() =>
			renderMail('reset_password', { to: 'a@b.co', locale: 'en', origin: ORIGIN })
		).toThrow();
	});
});

describe('file transport', () => {
	it('writes one owner-only file per message into the outbox', async () => {
		dir = mkdtempSync(path.join(tmpdir(), 'arena-outbox-'));
		const outbox = path.join(dir, 'outbox');
		await fileTransport(outbox, 'Arena <no-reply@localhost>').send({
			to: 'quan@example.org',
			subject: 'Hello',
			text: `link ${ORIGIN}/signup#${TOKEN}`
		});
		const [file] = readdirSync(outbox);
		expect(file).toMatch(/^\d+-[0-9a-f]{12}\.eml$/);
		const content = readFileSync(path.join(outbox, file), 'utf8');
		expect(content).toContain('To: quan@example.org');
		expect(content).toContain(`#${TOKEN}`);
		expect(statSync(path.join(outbox, file)).mode & 0o077).toBe(0);
	});
});

describe('mailer', () => {
	it('sends in the background and logs a failure by kind only, never the message', async () => {
		const delivered: MailMessage[] = [];
		const mailer = createMailer({
			send: async (message) => {
				if (message.to === 'broken@example.org') throw new Error(`smtp said no ${TOKEN}`);
				delivered.push(message);
			}
		});
		mailer.send('signup', { to: 'quan@example.org', subject: 'S', text: TOKEN });
		mailer.send('reset_password', { to: 'broken@example.org', subject: 'S', text: TOKEN });
		expect(delivered).toEqual([]);
		await mailer.idle();
		expect(delivered).toHaveLength(1);
		const log = captured.lines.join('\n');
		expect(log).toContain('reset_password');
		expect(log).not.toContain(TOKEN);
		expect(log).not.toContain('broken@example.org');
	});

	it('drops messages beyond a full queue instead of growing without bound', async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let sent = 0;
		const mailer = createMailer({
			send: async () => {
				await gate;
				sent += 1;
			}
		});
		for (let i = 0; i < 600; i++)
			mailer.send('signup', { to: `p${i}@x.co`, subject: 'S', text: 'T' });
		await new Promise((resolve) => setTimeout(resolve, 0));
		release();
		await mailer.idle();
		expect(sent).toBeLessThan(600);
		expect(captured.lines.join('\n')).toContain('mail queue full');
	});
});

describe('mail settings', () => {
	const SMTP = {
		NODE_ENV: 'production',
		ORIGIN,
		SMTP_HOST: 'smtp.example.org',
		MAIL_FROM: 'Chess Arena <no-reply@chess.example.org>'
	};

	it('uses SMTP in production (STARTTLS on 587 by default) and the outbox elsewhere', () => {
		expect(mailSettings(SMTP)).toEqual({
			transport: 'smtp',
			smtp: {
				host: 'smtp.example.org',
				port: 587,
				secure: false,
				user: undefined,
				password: undefined,
				from: 'Chess Arena <no-reply@chess.example.org>'
			}
		});
		expect(mailSettings({ ...SMTP, SMTP_SECURE: 'true' })).toMatchObject({
			smtp: { port: 465, secure: true }
		});
		expect(mailSettings({ NODE_ENV: 'development' })).toMatchObject({
			transport: 'file',
			dir: './data/outbox'
		});
	});

	it.each([
		['the outbox in production', { MAIL_TRANSPORT: 'file' }],
		['no SMTP host', { SMTP_HOST: '' }],
		['a bad port', { SMTP_PORT: '70000' }],
		['a bad TLS flag', { SMTP_SECURE: 'yes' }],
		['a user without a password file', { SMTP_USER: 'arena' }],
		['an unreadable password file', { SMTP_USER: 'arena', SMTP_PASSWORD_FILE: '/nonexistent' }],
		['a sender with a line break', { MAIL_FROM: 'a@b.co\r\nBcc: x@y.z' }],
		['an unknown transport', { MAIL_TRANSPORT: 'carrier-pigeon' }]
	])('refuses %s', (_name, override) => {
		expect(() => mailSettings({ ...SMTP, ...override })).toThrow(AuthConfigError);
	});
});
