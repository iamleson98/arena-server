import { describe, expect, it } from 'vitest';
import {
	APPEAL_MAX_CHARS,
	appealSchema,
	isInviteCodeShape,
	joinSchema,
	withdrawSchema
} from '../../src/lib/schemas/account.ts';

const messages = { accept: 'accept', invite: 'invite' };

describe('account schemas', () => {
	it('requires the rules box and accepts an empty or well-formed invitation code', () => {
		const schema = joinSchema(messages);
		expect(
			schema.safeParse({ acceptRules: false, rulesVersion: 'v1', inviteCode: '' }).success
		).toBe(false);
		expect(
			schema.safeParse({ acceptRules: true, rulesVersion: 'v1', inviteCode: '' }).success
		).toBe(true);
		expect(
			schema.safeParse({
				acceptRules: true,
				rulesVersion: 'v1',
				inviteCode: 'abcDEF12_-xyz789'
			}).success
		).toBe(true);
		for (const bad of [
			'short',
			'has space in it',
			'x'.repeat(129),
			'../../etc/passwd',
			'a<b>c1234567'
		]) {
			const parsed = schema.safeParse({
				acceptRules: true,
				rulesVersion: 'v1',
				inviteCode: bad
			});
			expect(parsed.success, bad).toBe(false);
		}
	});

	it('checks the invitation shape only', () => {
		expect(isInviteCodeShape('AbC_def-123456')).toBe(true);
		expect(isInviteCodeShape('')).toBe(false);
		expect(isInviteCodeShape('a b c d e f g h')).toBe(false);
	});

	it('bounds an appeal to 1..2000 characters after trimming', () => {
		const schema = appealSchema({ required: 'r', tooLong: 'l' });
		expect(schema.safeParse({ text: '   ' }).success).toBe(false);
		expect(schema.safeParse({ text: 'a'.repeat(APPEAL_MAX_CHARS) }).success).toBe(true);
		expect(schema.safeParse({ text: 'a'.repeat(APPEAL_MAX_CHARS + 1) }).success).toBe(false);
		const issue = schema.safeParse({ text: '' });
		expect(issue.success ? '' : issue.error.issues[0]?.message).toBe('r');
	});

	it('needs an appeal id to withdraw', () => {
		expect(withdrawSchema.safeParse({ appealId: '' }).success).toBe(false);
		expect(withdrawSchema.safeParse({ appealId: '01ABC' }).success).toBe(true);
	});
});
