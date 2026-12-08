import { describe, expect, it } from 'vitest';

// The hero's text sits on the brand gradient (the same in both themes). Contrast of white text on
// both gradient ends must reach WCAG AA (4.5:1), also under the ghost button's dark wash (15 %,
// 25 % on hover).
const channel = (v: number): number => {
	const c = v / 255;
	return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const luminance = ([r, g, b]: number[]): number =>
	0.2126 * channel(r!) + 0.7152 * channel(g!) + 0.0722 * channel(b!);
const ratio = (a: number[], b: number[]): number => {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi! + 0.05) / (lo! + 0.05);
};
const wash = (base: number[], alpha: number): number[] => base.map((v) => v * (1 - alpha));
const lighten = (base: number[], alpha: number): number[] => base.map((v) => v + (255 - v) * alpha);

const FROM = [0x25, 0x63, 0xeb];
const TO = [0x43, 0x38, 0xca];
const WHITE = [255, 255, 255];

describe('hero contrast', () => {
	it.each([
		['gradient start', FROM],
		['gradient end', TO]
	])('white text is AA on the %s, plain and under the ghost-button wash', (_, base) => {
		expect(ratio(WHITE, base!)).toBeGreaterThanOrEqual(4.5);
		expect(ratio(WHITE, wash(base!, 0.15))).toBeGreaterThanOrEqual(4.5);
		expect(ratio(WHITE, wash(base!, 0.25))).toBeGreaterThanOrEqual(4.5);
	});

	it('the ghost button border (70 % white) is at least 3:1 against the gradient', () => {
		for (const base of [FROM, TO]) {
			expect(ratio(lighten(base, 0.7), base)).toBeGreaterThanOrEqual(3);
		}
	});
});
