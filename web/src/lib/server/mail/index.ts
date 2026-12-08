export { DEFAULT_OUTBOX_DIR, mailSettings, type MailSettings } from './config.ts';
export { createMailer, mailer, type Mailer } from './mailer.ts';
export {
	LINK_PAGES,
	renderMail,
	type MailInput,
	type MailKind,
	type SignInMethod
} from './templates.ts';
export { fileTransport, smtpTransport, type MailMessage, type MailTransport } from './transport.ts';
