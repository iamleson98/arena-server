/**
 * What sign-up checks on both sides (browser and server): display names and age.
 *
 * Display names, within the arena server's rules (arena PROTOCOL section 5.2, `sanitise_name`):
 * 1 to 20 characters, no leading, trailing or doubled space. The portal allows Latin script only,
 * so a name cannot borrow a look-alike letter from another script (Cyrillic `а`, Greek `ο`):
 * ASCII letters and digits, ASCII `space _ - .`, and the cased Latin letters of Latin-1, Latin
 * Extended-A/B and Latin Extended Additional, which hold every Vietnamese letter (`ă â đ ê ô ơ
 * ư` with their tones), as long as the letter has a skeleton of plain `a`-`z` (`letterSkeleton`):
 * IPA-like letters without one (`Ɩ`, `ƚ`, `ʃ`) are refused, so no look-alike escapes the
 * uniqueness key. Names are NFC (Vietnamese precomposed) and must not change under NFKC, so
 * compatibility forms (fullwidth letters, ligatures, superscripts) are refused, and so is every
 * combining mark, control and format character (none of them is a Latin letter).
 */

export const NAME_MAX_CHARS = 20;

export type NameError = 'empty' | 'too_long' | 'bad_char' | 'bad_spacing';

const ASCII_ALLOWED = /^[A-Za-z0-9 _.-]$/;
const LATIN_CASED = /^(?=\p{Script=Latin})\p{LC}$/u;
/** Latin-1 Supplement to Latin Extended-B, and Latin Extended Additional. */
const inLatinBlocks = (code: number): boolean =>
	(code >= 0xc0 && code <= 0x24f) || (code >= 0x1e00 && code <= 0x1eff);

/** The name as stored and sent to the arena: NFC, outer spaces trimmed. */
export const normaliseName = (raw: string): string => raw.normalize('NFC').replace(/^ +| +$/g, '');

/** Checks an already normalised name; `null` when it is valid. */
export function nameError(name: string): NameError | null {
	const chars = [...name];
	if (chars.length === 0) return 'empty';
	if (chars.length > NAME_MAX_CHARS) return 'too_long';
	if (name.normalize('NFKC') !== name) return 'bad_char';
	let previousSpace = true;
	for (const c of chars) {
		const code = c.codePointAt(0)!;
		const allowed =
			code < 0x80
				? ASCII_ALLOWED.test(c)
				: inLatinBlocks(code) &&
					LATIN_CASED.test(c) &&
					ASCII_SKELETON.test(letterSkeleton(c));
		if (!allowed) return 'bad_char';
		if (c === ' ' && previousSpace) return 'bad_spacing';
		previousSpace = c === ' ';
	}
	return previousSpace ? 'bad_spacing' : null;
}

/**
 * Latin letters that NFKD leaves alone but that read as plain letters: folded by hand. `đ`
 * matters most (Vietnamese); the others are the stroke letters and ligatures of European names.
 * Every other letter without a decomposition to `a`-`z` is refused in a name.
 */
const FOLDED_LETTERS: Readonly<Record<string, string>> = {
	đ: 'd',
	ð: 'd',
	ħ: 'h',
	ł: 'l',
	ø: 'o',
	ı: 'i',
	ŧ: 't',
	ĸ: 'k',
	ŋ: 'n',
	æ: 'ae',
	œ: 'oe',
	ß: 'ss',
	þ: 'th'
};
const ASCII_SKELETON = /^[a-z]+$/;

/** A character's Latin skeleton: NFKD without combining marks, lower case, letters above folded. */
function letterSkeleton(c: string): string {
	let skeleton = '';
	for (const part of c.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()) {
		skeleton += FOLDED_LETTERS[part] ?? part;
	}
	return skeleton;
}

/**
 * Characters and pairs that read alike in a display name, folded onto one form. Kept short on
 * purpose (each entry makes more names collide): digits that pass for letters, the `i`/`l`/`1`
 * family, and the letter pairs that render as one letter in most fonts.
 */
const CONFUSABLE_CHARS: Readonly<Record<string, string>> = {
	'0': 'o',
	'1': 'l',
	i: 'l',
	'|': 'l',
	'3': 'e',
	'5': 's',
	'8': 'b'
};
const CONFUSABLE_PAIRS: readonly (readonly [string, string])[] = [
	['rn', 'm'],
	['vv', 'w']
];

/**
 * The uniqueness key (`user.name_key`): the name's Latin skeleton, letter by letter
 * (`letterSkeleton`: `Lê` and `Le` share a key), then the confusables above. Two names with one
 * key look alike, and the second is refused. Searches fold their query the same way, so they
 * match through the key.
 */
export function nameKey(name: string): string {
	let key = '';
	for (const c of name) {
		for (const part of letterSkeleton(c)) key += CONFUSABLE_CHARS[part] ?? part;
	}
	for (const [pair, single] of CONFUSABLE_PAIRS) key = key.replaceAll(pair, single);
	return key;
}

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

/**
 * The version of the consent a guardian confirms (`/guardian`, the text is
 * `auth.guardian.consentText`); stored with the consent, so a later change of the text is a new
 * version and never rewrites what was agreed.
 */
export const GUARDIAN_CONSENT_VERSION = '2026-12-09';

/**
 * True when the player still needs their guardian's consent (OFFICIAL RULES 2.2, DECISIONS D-48):
 * under 18 on the Vietnam calendar day of `now` and no consent recorded. An unreadable birth date
 * counts as missing. Pure: the season-join and payout gates ask it.
 */
export function guardianConsentMissing(
	player: { birthDate: string; guardianConsentAt: number | null },
	now: number
): boolean {
	const age = ageOn(player.birthDate, now);
	return age === null || (age < ADULT_AGE && player.guardianConsentAt === null);
}
