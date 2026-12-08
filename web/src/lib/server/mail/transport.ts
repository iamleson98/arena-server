import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createTransport } from 'nodemailer';

/** A plain-text message: no HTML, so nothing a template fills in can become markup. */
export type MailMessage = { to: string; subject: string; text: string };

export interface MailTransport {
	send(message: MailMessage): Promise<void>;
}

export type SmtpSettings = {
	host: string;
	port: number;
	/** TLS from the first byte (port 465); otherwise STARTTLS is required. */
	secure: boolean;
	user?: string;
	password?: string;
	from: string;
};

/** SMTP through nodemailer; plain connections are refused (TLS or STARTTLS, certificate checked). */
export function smtpTransport(settings: SmtpSettings): MailTransport {
	const transporter = createTransport({
		host: settings.host,
		port: settings.port,
		secure: settings.secure,
		requireTLS: !settings.secure,
		auth:
			settings.user === undefined
				? undefined
				: { user: settings.user, pass: settings.password ?? '' },
		connectionTimeout: 10_000,
		greetingTimeout: 10_000,
		socketTimeout: 20_000
	});
	return {
		async send(message) {
			await transporter.sendMail({
				from: settings.from,
				to: message.to,
				subject: message.subject,
				text: message.text
			});
		}
	};
}

/**
 * Development: every message becomes a file in `dir` (`data/outbox/` by default), readable by
 * the developer and by the e2e suite. Links in a message carry tokens, so they are written to
 * files only (owner-readable), never to the log.
 */
export function fileTransport(dir: string, from: string): MailTransport {
	return {
		async send(message) {
			await mkdir(dir, { recursive: true, mode: 0o700 });
			const name = `${Date.now()}-${randomBytes(6).toString('hex')}.eml`;
			const body = [
				`From: ${from}`,
				`To: ${message.to}`,
				`Subject: ${message.subject}`,
				'Content-Type: text/plain; charset=utf-8',
				'',
				message.text,
				''
			].join('\n');
			await writeFile(path.join(dir, name), body, { mode: 0o600 });
		}
	};
}
