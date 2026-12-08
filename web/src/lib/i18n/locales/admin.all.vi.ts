import { adminVi } from './admin.vi.ts';
import { adminseasonVi } from './adminseason.vi.ts';

export const adminAllVi = { ...adminVi, ...adminseasonVi };
