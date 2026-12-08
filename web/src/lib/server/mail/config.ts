import { readFileSync } from 'node:fs';
import { AuthConfigError, type Env } from '../auth/config.ts';
import { isProductionLike } from '../auth/access/settings.ts';
import type { SmtpSettings } from './transport.ts';

export const DEFAULT_OUTBOX_DIR = './data/outbox';
const DEV_FROM = 'Chess Arena <no-reply@localhost>';
// An address as nodemailer accepts it in `from`: `Name <a@b>` or `a@b`, no line breaks.
const FROM = /^(?:[^<>\r\n]{1,64} <[^\s<>@]+@[^\s<>@]+>|[^\s<>@]+@[^\s<>@]+)$/;

export type MailSettings =
	{ transport: 'smtp'; smtp: SmtpSettings } | { transport: 'file'; dir: string; from: string };

const readSecretFile = (file: string, name: string): string => {
	try {
		const value = readFileSync(file, 'utf8').trim();
		if (value) return value;
	} catch {
		// reported below without the path's contents
	}
	throw new AuthConfigError(`${name} must name a readable, non-empty file`);
};

/**
 * Where mail goes. `MAIL_TRANSPORT=smtp` (required in production): `SMTP_HOST`, `SMTP_PORT`
 * (default 587, or 465 with `SMTP_SECURE=true`), optional `SMTP_USER` with the password in the
 * file `SMTP_PASSWORD_FILE`, and `MAIL_FROM`. `MAIL_TRANSPORT=file` (the default elsewhere):
 * messages are written to `MAIL_OUTBOX_DIR` (default `data/outbox`), refused in production.
 */
export function mailSettings(env: Env = process.env): MailSettings {
	const production = isProductionLike(env);
	const kind = env.MAIL_TRANSPORT?.trim().toLowerCase() || (production ? 'smtp' : 'file');
	if (kind === 'file') {
		if (production) throw new AuthConfigError('MAIL_TRANSPORT=file is refused in production');
		const from = env.MAIL_FROM?.trim() || DEV_FROM;
		if (!FROM.test(from)) throw new AuthConfigError('MAIL_FROM is not a valid address');
		return { transport: 'file', dir: env.MAIL_OUTBOX_DIR?.trim() || DEFAULT_OUTBOX_DIR, from };
	}
	if (kind !== 'smtp') throw new AuthConfigError('MAIL_TRANSPORT must be "smtp" or "file"');
	const host = env.SMTP_HOST?.trim();
	if (!host) throw new AuthConfigError('SMTP_HOST is not set');
	const secureRaw = env.SMTP_SECURE?.trim().toLowerCase() ?? '';
	if (!['', 'true', 'false'].includes(secureRaw)) {
		throw new AuthConfigError('SMTP_SECURE must be "true" or "false"');
	}
	const secure = secureRaw === 'true';
	const port = env.SMTP_PORT?.trim() ? Number(env.SMTP_PORT) : secure ? 465 : 587;
	if (!Number.isInteger(port) || port < 1 || port > 65_535) {
		throw new AuthConfigError('SMTP_PORT must be a port number');
	}
	const from = env.MAIL_FROM?.trim() ?? '';
	if (!FROM.test(from)) throw new AuthConfigError('MAIL_FROM is not a valid address');
	const user = env.SMTP_USER?.trim() || undefined;
	const passwordFile = env.SMTP_PASSWORD_FILE?.trim();
	if (user !== undefined && !passwordFile) {
		throw new AuthConfigError('SMTP_PASSWORD_FILE is required with SMTP_USER');
	}
	const password =
		user === undefined || !passwordFile
			? undefined
			: readSecretFile(passwordFile, 'SMTP_PASSWORD_FILE');
	return { transport: 'smtp', smtp: { host, port, secure, user, password, from } };
}
