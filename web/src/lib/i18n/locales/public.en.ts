import { accountEn } from './account.en.ts';
import { baseEn } from './base.en.ts';
import { siteEn } from './site.en.ts';

export const publicEn = { ...baseEn, ...siteEn, ...accountEn };
