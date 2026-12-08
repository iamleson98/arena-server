import { accountVi } from './account.vi.ts';
import { authVi } from './auth.vi.ts';
import { baseVi } from './base.vi.ts';
import { playVi } from './play.vi.ts';
import { siteVi } from './site.vi.ts';

/** What every public page needs; the admin console's strings load only under /admin. */
export const publicVi = { ...baseVi, ...siteVi, ...accountVi, ...authVi, ...playVi };
