/** What `/api/me/account` answers: the signed-in account, never a hash or a token. */
export type AccountInfo = {
	displayName: string;
	/** The sign-in email of a password account. */
	email: string | null;
	hasPassword: boolean;
	/** The linked Google account's address, `null` when none is linked. */
	google: { email: string | null } | null;
	/** The guardian named at sign-up (under 18), and whether their consent is still missing. */
	guardian: { name: string; email: string; pending: boolean } | null;
	/** How long this session may still start a Google link, in seconds (0: enter the password). */
	reauthSeconds: number;
	createdAt: number;
};

/** The codes an account form can be refused with (the text comes with them, translated). */
export type AuthErrorCode =
	| 'invalid_input'
	| 'invalid_credentials'
	| 'locked'
	| 'disabled'
	| 'rate_limited'
	| 'unavailable'
	| 'token_invalid'
	| 'name_invalid'
	| 'name_taken'
	| 'birth_date_invalid'
	| 'too_young'
	| 'guardian_required'
	| 'guardian_self'
	| 'guardian_own_address'
	| 'rules_required'
	| 'too_short'
	| 'too_long'
	| 'common'
	| 'contains_identity'
	| 'wrong_password'
	| 'no_password'
	| 'same_email'
	| 'email_taken'
	| 'last_method'
	| 'not_linked'
	| 'session_gone';

export type AuthFailureData = {
	code: AuthErrorCode;
	errors: Record<string, string[]>;
	retryAfterSeconds?: number;
};
