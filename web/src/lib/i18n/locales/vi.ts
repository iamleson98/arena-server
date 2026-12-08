import { adminVi } from './admin.vi.ts';
import { adminseasonVi } from './adminseason.vi.ts';
import { accountVi } from './account.vi.ts';
import { authVi } from './auth.vi.ts';
import { baseVi } from './base.vi.ts';
import { playVi } from './play.vi.ts';
import { siteVi } from './site.vi.ts';

// Vietnamese is the default language: this file defines the keys; en.ts must have the same.
// Split in two for the browser: `public.vi.ts` (every page) and `admin.all.vi.ts` (the console).
export const vi = {
	...baseVi,
	...adminVi,
	...siteVi,
	...adminseasonVi,
	...accountVi,
	...authVi,
	...playVi
} as const satisfies Record<string, string>;
