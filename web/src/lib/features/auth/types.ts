/** What `/api/me/account` answers: the signed-in account, never a hash or a token. */
export type AccountInfo = {
	displayName: string;
	/** The sign-in email of a password account. */
	email: string | null;
	hasPassword: boolean;
	/** The linked Google account's address, `null` when none is linked. */
	google: { email: string | null } | null;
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
	| 'rules_required'
	| 'too_short'
	| 'too_long'
	| 'common'
	| 'contains_identity'
	| 'wrong_password'
	| 'no_password'
	| 'same_email'
	| 'email_taken'
	| 'session_gone';

export type AuthFailureData = {
	code: AuthErrorCode;
	errors: Record<string, string[]>;
	retryAfterSeconds?: number;
};
