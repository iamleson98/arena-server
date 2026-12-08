import { logger } from '../http/logger.ts';
import { mailSettings } from './config.ts';
import { fileTransport, smtpTransport, type MailMessage, type MailTransport } from './transport.ts';

/**
 * Sends in the background: the caller never waits for the mail server, so an answer takes the
 * same time whether or not a message went out (no account enumeration by timing). A full queue
 * drops the message and logs only that it did: never the address, the subject or the body
 * (links carry tokens).
 */
export interface Mailer {
	/** `kind` names the template for the log; the message itself is never logged. */
	send(kind: string, message: MailMessage): void;
	/** Resolves once nothing is queued or in flight (tests, shutdown). */
	idle(): Promise<void>;
}

const MAX_QUEUED = 500;
const CONCURRENCY = 2;

export function createMailer(transport: MailTransport): Mailer {
	const queue: { kind: string; message: MailMessage }[] = [];
	let running = 0;
	let waiters: (() => void)[] = [];

	const settle = () => {
		if (running > 0 || queue.length > 0) return;
		const done = waiters;
		waiters = [];
		for (const resolve of done) resolve();
	};

	const pump = () => {
		while (running < CONCURRENCY && queue.length > 0) {
			const next = queue.shift()!;
			running += 1;
			transport
				.send(next.message)
				.catch((error: unknown) =>
					logger.warn(
						{ kind: next.kind, error: error instanceof Error ? error.name : 'unknown' },
						'mail could not be sent'
					)
				)
				.finally(() => {
					running -= 1;
					pump();
					settle();
				});
		}
	};

	return {
		send(kind, message) {
			if (queue.length >= MAX_QUEUED) {
				logger.warn({ kind }, 'mail queue full: message dropped');
				return;
			}
			queue.push({ kind, message });
			queueMicrotask(pump);
		},
		idle() {
			return new Promise((resolve) => {
				waiters.push(resolve);
				queueMicrotask(settle);
			});
		}
	};
}

let shared: Mailer | undefined;

/** The process's mailer, built from the environment on first use (`mailSettings`). */
export function mailer(): Mailer {
	if (!shared) {
		const settings = mailSettings();
		shared = createMailer(
			settings.transport === 'smtp'
				? smtpTransport(settings.smtp)
				: fileTransport(settings.dir, settings.from)
		);
	}
	return shared;
}
