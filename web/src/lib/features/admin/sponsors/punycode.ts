// A host as the admin should read it: `xn--` labels decoded (RFC 3492), so a lookalike link is
// visible as what it really is. The server shows the same through `domainToUnicode`; the browser
// has no such function, and the form previews the host while the link is typed.

const BASE = 36;
const T_MIN = 1;
const T_MAX = 26;
const SKEW = 38;
const DAMP = 700;
const INITIAL_BIAS = 72;
const INITIAL_N = 128;
const MAX_CODE_POINT = 0x10ffff;

function adapt(delta: number, points: number, first: boolean): number {
	let d = first ? Math.floor(delta / DAMP) : delta >> 1;
	d += Math.floor(d / points);
	let k = 0;
	while (d > ((BASE - T_MIN) * T_MAX) >> 1) {
		d = Math.floor(d / (BASE - T_MIN));
		k += BASE;
	}
	return k + Math.floor(((BASE - T_MIN + 1) * d) / (d + SKEW));
}

const digitOf = (code: number): number => {
	if (code >= 0x30 && code <= 0x39) return code - 0x30 + 26;
	if (code >= 0x61 && code <= 0x7a) return code - 0x61;
	if (code >= 0x41 && code <= 0x5a) return code - 0x41;
	return -1;
};

/** The Unicode text of one punycode label body (without `xn--`), or null when it is malformed. */
export function punycodeDecode(input: string): string | null {
	const delimiter = input.lastIndexOf('-');
	const output: number[] = [...input.slice(0, Math.max(0, delimiter))].map((c) =>
		c.codePointAt(0)!
	);
	if (output.some((code) => code >= 0x80)) return null;
	let n = INITIAL_N;
	let i = 0;
	let bias = INITIAL_BIAS;
	let index = delimiter > 0 ? delimiter + 1 : 0;
	while (index < input.length) {
		const oldI = i;
		let weight = 1;
		for (let k = BASE; ; k += BASE) {
			if (index >= input.length) return null;
			const digit = digitOf(input.charCodeAt(index++));
			if (digit < 0) return null;
			i += digit * weight;
			const t = k <= bias ? T_MIN : k >= bias + T_MAX ? T_MAX : k - bias;
			if (digit < t) break;
			weight *= BASE - t;
		}
		const length = output.length + 1;
		bias = adapt(i - oldI, length, oldI === 0);
		n += Math.floor(i / length);
		if (n > MAX_CODE_POINT) return null;
		i %= length;
		output.splice(i++, 0, n);
	}
	return String.fromCodePoint(...output);
}

/** A hostname with every `xn--` label decoded; a label that does not decode stays as it is. */
export function hostToUnicode(host: string): string {
	return host
		.split('.')
		.map((label) =>
			label.toLowerCase().startsWith('xn--')
				? (punycodeDecode(label.slice(4)) ?? label)
				: label
		)
		.join('.');
}

export type LinkPreview =
	{ ok: true; host: string; displayHost: string; idn: boolean } | { ok: false };

/** The host of what is typed, for the preview under the link field (the server decides validity). */
export function previewLink(text: string): LinkPreview {
	let url: URL;
	try {
		url = new URL(text.trim());
	} catch {
		return { ok: false };
	}
	if (url.protocol !== 'https:' || url.hostname === '') return { ok: false };
	const host = url.hostname.toLowerCase();
	const displayHost = hostToUnicode(host);
	return { ok: true, host, displayHost, idn: displayHost !== host };
}
