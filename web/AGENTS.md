# web/AGENTS.md

The whole app: SvelteKit 3 (Svelte 5 runes), TypeScript strict, `adapter-node`, Tailwind v4,
SQLite (better-sqlite3 + Drizzle), zod, pino, vitest + fast-check, playwright, bun.
Root rules apply (`../AGENTS.md`); procedures: `../.claude/skills/`.

## Layout

| Path                                    | What                                                                                        |
| --------------------------------------- | ------------------------------------------------------------------------------------------- |
| `src/routes/[[lang=lang]]/`             | public pages; Vietnamese at the root, English under `/en` (matcher `src/params.ts`)         |
| `src/routes/healthz`, `src/routes/api/` | endpoints; always `no-store`                                                                |
| `src/hooks.server.ts`                   | request id, Origin check, security headers, cache rules, request log                        |
| `src/lib/components/`                   | portal components (compositions of sui)                                                     |
| `src/lib/i18n/`                         | `locales/vi.ts` (defines keys) + `en.ts`; `useI18n()` gives `t` and `localized` per request |
| `src/lib/styles/tokens.css`             | design tokens (dark default, `data-theme='light'`), mapped onto sui variables               |
| `src/lib/server/db/`                    | `schema.ts`, `connection.ts` (`openDatabase`, pragmas), `index.ts` (`db()`), `migrate.ts`   |
| `src/lib/server/http/`                  | CSP, security headers, cache and Origin rules, logger (pure, unit-tested)                   |
| `drizzle/`                              | generated migrations (commit them); `0001` holds the audit-log triggers by hand             |
| `vendor/sui`                            | git submodule, consumed as source through `package.json` `imports`; never edit              |
| `tests/` `e2e/`                         | vitest, playwright (against `node build`)                                                   |

## Rules that matter here

- sui first (`#lib/sui/*`); forms are zod + `createSuiForm` + `SuiForm`. `#lib/...` imports use
  the `.js` extension; relative imports and `tests/` use `.ts`.
- Every string in `vi.ts` and `en.ts` (a test and the type checker fail on a missing key).
  The language is per request (context), never a module store.
- CSP forbids inline script: no inline `<script>`, no `{@html}`. The theme is applied by
  `static/theme-init.js`. Anonymous HTML never sets a cookie; set `event.locals.hasSession`
  when a session is attached so the response turns `no-store`.
- Schema changes: edit `schema.ts`, `bun run db:generate`, review the SQL, commit it. Triggers or
  anything drizzle cannot express: `bunx drizzle-kit generate --custom --name=<what>`.
- No new dependency without the owner; pin exact versions (`bun add -E`).

## Gates

```bash
bun run format:check && bun run lint && bun run check && bun run test && bun run build
bun run test:e2e        # builds, migrates a throwaway DB, runs chromium against node build
```
