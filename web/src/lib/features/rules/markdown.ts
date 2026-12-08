// A small, safe renderer for the Official Rules text: it parses a Markdown subset into a typed
// tree that the page renders with ordinary Svelte elements, so no HTML string is ever built or
// injected (`{@html}` is banned). Supported: headings, ordered and unordered lists, block quotes,
// rules, paragraphs, **bold**, *italic*, `code` and [links](https://...). Anything else, raw
// HTML included, is plain text. Parsing is linear in the input size.

export type Inline =
	| { t: 'text'; v: string }
	| { t: 'strong'; c: Inline[] }
	| { t: 'em'; c: Inline[] }
	| { t: 'code'; v: string }
	| { t: 'link'; href: string; c: Inline[] };

export type Block =
	| { t: 'heading'; level: 2 | 3 | 4; id: string; c: Inline[]; text: string }
	| { t: 'p'; c: Inline[] }
	| { t: 'ul'; items: Inline[][] }
	| { t: 'ol'; items: Inline[][] }
	| { t: 'quote'; c: Inline[] }
	| { t: 'hr' };

export interface RulesOutline {
	id: string;
	text: string;
}

const MAX_DEPTH = 4;

/** Only absolute `https:` links without credentials; anything else is shown as plain text. */
export function safeHref(raw: string): string | null {
	const value = raw.trim();
	if (value.length === 0 || value.length > 2048 || !/^https:\/\//i.test(value)) return null;
	try {
		const url = new URL(value);
		if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
		return url.href;
	} catch {
		return null;
	}
}

const push = (out: Inline[], text: string): void => {
	if (text === '') return;
	const last = out[out.length - 1];
	if (last?.t === 'text') last.v += text;
	else out.push({ t: 'text', v: text });
};

export function parseInline(source: string, depth = 0): Inline[] {
	const out: Inline[] = [];
	// A marker with no closing partner further on has none for any later opener either: remembering
	// that keeps the scan linear however many unmatched markers there are.
	const unmatched = new Set<string>();
	const find = (marker: string, from: number): number => {
		if (unmatched.has(marker)) return -1;
		const at = source.indexOf(marker, from);
		if (at === -1) unmatched.add(marker);
		return at;
	};
	let i = 0;
	while (i < source.length) {
		const ch = source[i]!;
		if (depth < MAX_DEPTH) {
			if (ch === '*' && source[i + 1] === '*') {
				const end = find('**', i + 2);
				if (end > i + 2) {
					out.push({ t: 'strong', c: parseInline(source.slice(i + 2, end), depth + 1) });
					i = end + 2;
					continue;
				}
			} else if (ch === '*' && source[i + 1] !== ' ') {
				const end = find('*', i + 1);
				if (end > i + 1 && source[end - 1] !== ' ') {
					out.push({ t: 'em', c: parseInline(source.slice(i + 1, end), depth + 1) });
					i = end + 1;
					continue;
				}
			} else if (ch === '`') {
				const end = find('`', i + 1);
				if (end > i + 1) {
					out.push({ t: 'code', v: source.slice(i + 1, end) });
					i = end + 1;
					continue;
				}
			} else if (ch === '[') {
				const close = find('](', i + 1);
				const end = close === -1 ? -1 : find(')', close + 2);
				if (close > i + 1 && end !== -1) {
					const label = source.slice(i + 1, close);
					const href = safeHref(source.slice(close + 2, end));
					const children = parseInline(label, depth + 1);
					if (href === null) out.push(...children);
					else out.push({ t: 'link', href, c: children });
					i = end + 1;
					continue;
				}
			}
		}
		push(out, ch);
		i += 1;
	}
	return out;
}

const plain = (nodes: Inline[]): string =>
	nodes
		.map((n) => (n.t === 'text' || n.t === 'code' ? n.v : plain(n.c)))
		.join('')
		.trim();

/** An ASCII slug (diacritics folded) prefixed so it can never clash with an id of the page. */
export function slugify(text: string): string {
	const slug = text
		.normalize('NFD')
		.replace(/[̀-ͯ]/g, '')
		.replace(/đ/gi, 'd')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 60);
	return `rules-${slug === '' ? 'section' : slug}`;
}

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const BULLET = /^\s{0,3}[-*•]\s+(.*)$/;
const ORDERED = /^\s{0,3}\d{1,3}[.)]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;

export function parseRules(source: string): Block[] {
	const lines = source.replace(/\r\n?/g, '\n').split('\n');
	const blocks: Block[] = [];
	const used = new Map<string, number>();
	const unique = (id: string): string => {
		const seen = used.get(id) ?? 0;
		used.set(id, seen + 1);
		return seen === 0 ? id : `${id}-${seen + 1}`;
	};

	let paragraph: string[] = [];
	const open: { list: { kind: 'ul' | 'ol'; items: string[] } | null } = { list: null };
	let quote: string[] = [];
	const flush = (): void => {
		if (paragraph.length > 0) blocks.push({ t: 'p', c: parseInline(paragraph.join(' ')) });
		if (open.list) {
			blocks.push({
				t: open.list.kind,
				items: open.list.items.map((item) => parseInline(item))
			});
		}
		if (quote.length > 0) blocks.push({ t: 'quote', c: parseInline(quote.join(' ')) });
		paragraph = [];
		open.list = null;
		quote = [];
	};

	for (const line of lines) {
		if (line.trim() === '') {
			flush();
			continue;
		}
		const heading = HEADING.exec(line);
		if (heading) {
			flush();
			const c = parseInline(heading[2]!);
			const text = plain(c);
			const numbered = /^(\d+)[.)]?\s/.exec(text);
			const hashes = heading[1]!.length;
			blocks.push({
				t: 'heading',
				level: hashes <= 2 ? 2 : hashes === 3 ? 3 : 4,
				id: unique(numbered ? `rules-section-${numbered[1]}` : slugify(text)),
				c,
				text
			});
			continue;
		}
		if (RULE.test(line)) {
			flush();
			blocks.push({ t: 'hr' });
			continue;
		}
		const bullet = BULLET.exec(line);
		const ordered = bullet ? null : ORDERED.exec(line);
		if (bullet || ordered) {
			const kind = bullet ? 'ul' : 'ol';
			if (open.list?.kind !== kind) flush();
			open.list ??= { kind, items: [] };
			open.list.items.push((bullet ?? ordered)![1]!);
			continue;
		}
		const quoted = QUOTE.exec(line);
		if (quoted) {
			if (quote.length === 0) flush();
			quote.push(quoted[1]!);
			continue;
		}
		if (open.list && /^\s+\S/.test(line)) {
			open.list.items[open.list.items.length - 1] += ` ${line.trim()}`;
			continue;
		}
		if (open.list || quote.length > 0) flush();
		paragraph.push(line.trim());
	}
	flush();
	return blocks;
}

/** The `##` sections, for the table of contents. */
export const outlineOf = (blocks: readonly Block[]): RulesOutline[] =>
	blocks.flatMap((b) => (b.t === 'heading' && b.level === 2 ? [{ id: b.id, text: b.text }] : []));
