// Characters that could end a script element, be rewritten by Svelte's text escaping, or break
// a JavaScript line (U+2028 and U+2029).
const UNSAFE = new RegExp(`[<>&${String.fromCharCode(0x2028, 0x2029)}]`, 'g');

const escapeChar = (ch: string): string => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;

/**
 * A JSON-LD document as text that is safe as the content of a `<script>` element: the unsafe
 * characters become unicode escapes, so the text can neither close the element nor be altered by
 * Svelte's own text escaping.
 */
export const ldJson = (value: unknown): string => JSON.stringify(value).replace(UNSAFE, escapeChar);
