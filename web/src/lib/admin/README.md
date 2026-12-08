# Admin console helpers

`adminEnhance`, `onlySuccess`, `accountFormEnhance` (client), `StepUpPrompt` (dialog) and the
server guards in `server/auth` (`requireAdmin`, `requireFreshCode`, `stepUpRedirect`). Rules for
every `/admin/**` route (the review of the step-up, DECISIONS D-13/D-31/D-32):

1. Every action calls `requireAdmin(event, { stepUp: true })` FIRST and never catches it: it throws
   SvelteKit's `error`, which an enhanced form receives as `{type:'error'}` and `adminEnhance` turns
   into the step-up dialog. Never `fail()` with `step_up_required`: sui would read it as success.
2. Irreversible prize actions (finalise, publish podium, disqualify, revoke trophy) also call
   `requireFreshCode(event, form)`: the form carries the field `stepUpCode` (`FRESH_CODE_FIELD`).
3. Forms: `{@attach suiEnhance(form, adminEnhance, { onsuccess: onlySuccess(...) })}`. sui calls
   `onsuccess` for a redirect too; act (toast, reset, close) only inside `onlySuccess`.
4. A route that can show finalist evidence or other personal data is `'evidence'` in
   `server/auth/admin-routes.ts` (one line per route; `tests/auth/stepup-routes.test.ts` fails and
   says which line to add). Its load calls `requireAdmin(event, { stepUp: true })` and falls back to
   `stepUpRedirect(event)`. Links to it carry `data-sveltekit-reload` and `data-sveltekit-preload-data="off"`
   (a hover prefetch would be refused, and a client navigation is better served by a full load).
5. No evidence fields in any other load, layout or action: a layout load runs for every child.
6. No side effects on GET under `/admin`; every change is a form action (POST, same-origin, audited
   in the same transaction as the change).
7. No polling and no background `fetch` under `/admin`: only a person's own request keeps an admin
   session alive, and a stale poll must not meet a rotated session.
8. No remote functions (`*.remote.ts`) and no `/api/admin`: the gate is built for `+page.server.ts`
   and `+server.ts` under `/admin/**`. The tests fail if one appears.
9. Every string in `vi.ts` and `en.ts`; messages for error codes come from `adminErrorMessage`.
