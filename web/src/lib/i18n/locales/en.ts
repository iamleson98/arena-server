import { adminEn } from './admin.en.ts';
import { adminseasonEn } from './adminseason.en.ts';
import { accountEn } from './account.en.ts';
import { authEn } from './auth.en.ts';
import { baseEn } from './base.en.ts';
import { playEn } from './play.en.ts';
import { siteEn } from './site.en.ts';
import type { TranslationKey } from '../keys.ts';

export const en = {
	...baseEn,
	...adminEn,
	...siteEn,
	...adminseasonEn,
	...accountEn,
	...authEn,
	...playEn
} as const satisfies Record<TranslationKey, string>;
