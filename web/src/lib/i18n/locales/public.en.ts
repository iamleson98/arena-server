import { accountEn } from './account.en.ts';
import { authEn } from './auth.en.ts';
import { baseEn } from './base.en.ts';
import { playEn } from './play.en.ts';
import { siteEn } from './site.en.ts';

export const publicEn = { ...baseEn, ...siteEn, ...accountEn, ...authEn, ...playEn };
