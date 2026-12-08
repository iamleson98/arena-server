import type { vi } from './locales/vi.ts';

/** Every translation key; Vietnamese defines them and English must provide the same set. */
export type TranslationKey = keyof typeof vi;
