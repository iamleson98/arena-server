/**
 * What sign-up checks on both sides (browser and server): display names and age.
 *
 * Display names, by the arena server's rules (arena PROTOCOL section 5.2, `sanitise_name`): 1 to
 * 20 characters, each a Unicode letter or digit or one of ASCII `space _ - .`, no leading,
 * trailing or doubled space. The portal is stricter where the arena would accept an invisible or
 * combining character: names are NFC (Vietnamese precomposed) and every combining mark, control,
 * format character (bidi overrides and isolates, zero-width characters, byte order marks) and
 * blank-looking letter is refused. Look-alike letters from different scripts are not detected.
 */

export const NAME_MAX_CHARS = 20;

export type NameError = 'empty' | 'too_long' | 'bad_char' | 'bad_spacing';

// Letters that render as blank (Hangul fillers, Khmer inherent vowels): alphabetic, but refused.
const BLANK_LETTERS = new Set(['ᅟ', 'ᅠ', '឴', '឵', 'ㅤ', 'ﾠ']);
const ASCII_ALLOWED = /^[A-Za-z0-9 _.-]$/;
const UNICODE_ALLOWED = /^[\p{Alphabetic}\p{N}]$/u;
const MARK = /^\p{M}$/u;

/** The name as stored and sent to the arena: NFC, outer spaces trimmed. */
export const normaliseName = (raw: string): string => raw.normalize('NFC').replace(/^ +| +$/g, '');

/** Checks an already normalised name; `null` when it is valid. */
export function nameError(name: string): NameError | null {
	const chars = [...name];
	if (chars.length === 0) return 'empty';
	if (chars.length > NAME_MAX_CHARS) return 'too_long';
	let previousSpace = true;
	for (const c of chars) {
		const allowed =
			c.codePointAt(0)! < 0x80
				? ASCII_ALLOWED.test(c)
				: UNICODE_ALLOWED.test(c) && !MARK.test(c) && !BLANK_LETTERS.has(c);
		if (!allowed) return 'bad_char';
		if (c === ' ' && previousSpace) return 'bad_spacing';
		previousSpace = c === ' ';
	}
	return previousSpace ? 'bad_spacing' : null;
}

/** The uniqueness key: names are unique without regard to case (`user.name_key`). */
export const nameKey = (name: string): string =>
	name.normalize('NFC').toLowerCase().normalize('NFC');

/** Sign-up needs 16 years of age; under 18 a parent's or guardian's consent (plan decision 14). */
export const MIN_AGE = 16;
export const ADULT_AGE = 18;
const ICT_OFFSET_MS = 7 * 3_600_000;

const BIRTH_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Whole years of age on the Vietnam calendar day of `now`, or `null` for a date that does not
 * exist, lies in the future or before 1900.
 */
export function ageOn(birthDate: string, now: number): number | null {
	const match = BIRTH_DATE.exec(birthDate);
	if (!match) return null;
	const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
	const born = new Date(Date.UTC(year, month - 1, day));
	if (
		year < 1900 ||
		born.getUTCFullYear() !== year ||
		born.getUTCMonth() !== month - 1 ||
		born.getUTCDate() !== day
	) {
		return null;
	}
	const today = new Date(now + ICT_OFFSET_MS);
	const [ty, tm, td] = [today.getUTCFullYear(), today.getUTCMonth() + 1, today.getUTCDate()];
	if (born.getTime() > Date.UTC(ty, tm - 1, td)) return null;
	return ty - year - (tm < month || (tm === month && td < day) ? 1 : 0);
}
