// Defence in depth for anything that reaches a log line: OAuth codes, tokens and our own
// opaque values are masked even when an upstream error message carries them.

const PATTERNS: readonly (readonly [RegExp, string])[] = [
	[/\b(code|state|code_verifier|access_token|token)=[^&\s"']+/gi, '$1=[redacted]'],
	[/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]'],
	[/\bli[a-z]_[A-Za-z0-9]{8,}/g, '[redacted]'],
	// our 256-bit tokens (session, state, verifier, cookie secrets): 43 URL-safe characters
	[/(?<![\w-])[\w-]{43}(?![\w-])/g, '[redacted]'],
	// SHA-256 hex: a stored session id or an enrolment code hash
	[/(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/gi, '[redacted]']
];

// drizzle appends the bound values of a failed query ("\nparams: a,b,c"): ids, codes, hashes
const QUERY_PARAMS = /\r?\nparams:[\s\S]*$/;

export function scrubSecrets(text: string): string {
	return PATTERNS.reduce(
		(out, [pattern, replacement]) => out.replace(pattern, replacement),
		text.replace(QUERY_PARAMS, '')
	);
}

/** A loggable message of an unknown thrown value; never the stack, never the cause. */
export function safeErrorMessage(error: unknown): string {
	return scrubSecrets(error instanceof Error ? error.message : String(error));
}
