---
name: building-web-features
description: Adding pages, components, forms, loads, i18n and the countdown in the SvelteKit app (web/).
---

# Building web features

Read `docs/portal/ARCHITECTURE.md` §6 and the F-section you implement.

1. **Svelte 5 runes** only (`$state`, `$derived`, `$effect`, snippets); TypeScript strict; no `any`.
   Routes are thin: `+page.svelte` wires data to components; logic lives in
   `src/lib/features/<feature>/`; server data in `+page.server.ts` loads and form actions.
2. **Use sui first** (`#lib/sui/*`, `#lib/components/ui/*`): forms are a zod schema in
   `src/lib/schemas/`, `createSuiForm`, `<SuiForm>`, controls bound by `field`, server
   actions through `suiParseFormData` / `suiEnhance`. Tables are `SuiDataTable`. Never edit
   `web/vendor/sui`; copy the setup (package.json `imports`, vite config, shared deps) from
   `~/Documents/class-management/lms-web` and keep it identical.
3. **Loads read the SQLite mirror only**, never arena REST; the browser reaches arena only over
   `/ws`, `/watch` and `/pub/v1`. Show data age from `fetched_at`. Tickets never go in a URL.
4. **States:** every query renders loading (skeleton matching the layout), error (message +
   retry), empty (a real empty state) and data.
5. **Caching:** anonymous public pages send `public, s-maxage=30, stale-while-revalidate=120`;
   personalised responses `private, no-store`; never cache a response that read a session.
6. **Countdown:** server `now` + `ends_at` → offset, `performance.now()` for ticking, resync on
   `visibilitychange`; at zero show "closing…" until the server status changes.
7. **i18n:** `t('key')`, keys in both `vi.ts` (default) and `en.ts`; no literal text in markup;
   dates formatted in the user's zone with `Intl`, stored and sent in UTC.
8. **Design:** Tailwind v4 tokens, light and dark, mobile first, WCAG AA contrast, visible
   focus, keyboard reachable, `prefers-reduced-motion`; first image `priority`; no inline
   scripts, no `{@html}`.
9. **Budgets:** home ≤ 120 KB gzip JS, LCP < 1.5 s on 4G, Lighthouse accessibility 100.
10. **Tests:** Vitest for logic, Playwright for flows against the real arena binary
    (`--dev-memory-journal`).
11. **Motion:** follow `docs/portal/DESIGN.md` section 9: View Transitions in `onNavigate` (named persistent bars),
    transform/opacity only, exit animations for sheets, toasts and banners, keyed list updates, no smooth
    scroll during swaps, `prefers-reduced-motion` respected; verify with a Playwright check that no console
    errors occur and that a navigation produces running animations.
12. **Live data (F9):** poll the cached `/api/live/standings` every 10-15 s only while the tab is visible,
    back off on errors, show the data age and a LIVE/stale badge, animate changes by key.
