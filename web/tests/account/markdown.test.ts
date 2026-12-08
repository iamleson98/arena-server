import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
	outlineOf,
	parseInline,
	parseRules,
	safeHref,
	slugify,
	type Block,
	type Inline
} from '../../src/lib/features/rules/markdown.ts';
import { ldJson } from '../../src/lib/features/rules/jsonld.ts';

const walk = (nodes: Inline[], visit: (node: Inline) => void): void => {
	for (const node of nodes) {
		visit(node);
		if ('c' in node) walk(node.c, visit);
	}
};
const inlinesOf = (blocks: Block[]): Inline[] =>
	blocks.flatMap((b) => (b.t === 'ul' || b.t === 'ol' ? b.items.flat() : 'c' in b ? b.c : []));
const textOf = (nodes: Inline[]): string =>
	nodes.map((n) => (n.t === 'text' || n.t === 'code' ? n.v : textOf(n.c))).join('');

describe('rules markdown subset', () => {
	it('parses headings, lists, bold, italic, code and https links', () => {
		const blocks = parseRules(
			[
				'## 1. Organizer',
				'',
				'Entry is **free**, *really* `ok`. See [rules](https://example.org/a?b=1).',
				'',
				'- one',
				'- two',
				'',
				'1. first',
				'2) second',
				'',
				'> quoted',
				'',
				'---'
			].join('\n')
		);
		expect(blocks.map((b) => b.t)).toEqual(['heading', 'p', 'ul', 'ol', 'quote', 'hr']);
		const heading = blocks[0]!;
		expect(heading).toMatchObject({ level: 2, id: 'rules-section-1', text: '1. Organizer' });
		const kinds = new Set<string>();
		walk(inlinesOf(blocks), (n) => kinds.add(n.t));
		expect([...kinds].sort()).toEqual(['code', 'em', 'link', 'strong', 'text']);
		expect(outlineOf(blocks)).toEqual([{ id: 'rules-section-1', text: '1. Organizer' }]);
	});

	it('joins wrapped lines into one paragraph and folds list continuations', () => {
		const blocks = parseRules('first line\nsecond line\n\n- item\n  continues here');
		expect(blocks[0]).toEqual({ t: 'p', c: [{ t: 'text', v: 'first line second line' }] });
		expect(blocks[1]).toMatchObject({ t: 'ul' });
		expect(textOf((blocks[1] as Extract<Block, { t: 'ul' }>).items[0]!)).toBe(
			'item continues here'
		);
	});

	it('keeps raw HTML as plain text', () => {
		const blocks = parseRules('<script>alert(1)</script> <img src=x onerror=alert(1)>');
		const nodes = inlinesOf(blocks);
		expect(nodes.every((n) => n.t === 'text')).toBe(true);
		expect(textOf(nodes)).toBe('<script>alert(1)</script> <img src=x onerror=alert(1)>');
	});

	it.each([
		'javascript:alert(1)',
		'JaVaScRiPt:alert(1)',
		' javascript:alert(1)',
		'data:text/html,<script>alert(1)</script>',
		'http://example.org',
		'//example.org',
		'/relative',
		'https://user:pass@example.org',
		'vbscript:x',
		'https://',
		''
	])('refuses the link target %j and shows only the label', (target) => {
		expect(safeHref(target)).toBeNull();
		const nodes = parseInline(`[label](${target})`);
		expect(nodes.some((n) => n.t === 'link')).toBe(false);
		expect(textOf(nodes)).toContain('label');
	});

	it('accepts an https link and normalises it', () => {
		expect(safeHref('https://Example.org/path')).toBe('https://example.org/path');
		const nodes = parseInline('[x](https://example.org)');
		expect(nodes).toEqual([
			{ t: 'link', href: 'https://example.org/', c: [{ t: 'text', v: 'x' }] }
		]);
	});

	it('handles nested markup without losing text and stops at a depth limit', () => {
		const nodes = parseInline('**bold *and em* [link](https://a.example)**');
		expect(textOf(nodes)).toBe('bold and em link');
		const deep = '**'.repeat(30) + 'x' + '**'.repeat(30);
		expect(textOf(parseInline(deep)).includes('x')).toBe(true);
	});

	it('does not take a lone asterisk or unmatched markers for markup', () => {
		expect(textOf(parseInline('2 * 3 = 6 and **unclosed `code [link]('))).toBe(
			'2 * 3 = 6 and **unclosed `code [link]('
		);
	});

	it('parses very long lines in linear time', () => {
		for (const unit of ['**', '*a', '[a](', '`', '[', '](']) {
			const started = performance.now();
			const blocks = parseRules(unit.repeat(100_000));
			expect(blocks.length).toBe(1);
			expect(performance.now() - started).toBeLessThan(1500);
		}
		const lines = Array.from({ length: 50_000 }, (_, i) => `- item ${i}`).join('\n');
		expect(parseRules(lines)).toHaveLength(1);
	});

	it('gives unique ASCII anchors that cannot clash with page ids', () => {
		const blocks = parseRules('## Điều kiện\n## Điều kiện\n## 2. Thể thức\n## ###');
		const ids = blocks.flatMap((b) => (b.t === 'heading' ? [b.id] : []));
		expect(new Set(ids).size).toBe(ids.length);
		for (const id of ids) expect(id).toMatch(/^rules-[a-z0-9-]+$/);
		expect(slugify('Đồng ý thể lệ')).toBe('rules-dong-y-the-le');
		expect(slugify('???')).toBe('rules-section');
	});

	it('never throws and only ever emits https links (property)', () => {
		fc.assert(
			fc.property(fc.string({ maxLength: 400 }), (source) => {
				const blocks = parseRules(source);
				walk(inlinesOf(blocks), (n) => {
					if (n.t === 'link') expect(n.href.startsWith('https://')).toBe(true);
				});
			}),
			{ numRuns: 300 }
		);
		fc.assert(
			fc.property(
				fc.array(
					fc.constantFrom('[', ']', '(', ')', '*', '`', 'a', ' ', 'https://x.y', '\n'),
					{
						maxLength: 120
					}
				),
				(parts) => {
					parseRules(parts.join(''));
				}
			),
			{ numRuns: 300 }
		);
	});

	it('serialises JSON-LD so it cannot end the script element', () => {
		const text = ldJson({ headline: '</script><script>alert(1)</script> & more' });
		expect(text).not.toMatch(/[<>&]/);
		expect(JSON.parse(text)).toEqual({ headline: '</script><script>alert(1)</script> & more' });
	});
});
