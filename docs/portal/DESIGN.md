# Design system and UX

**Pivot note (2026-12-08):** section 4 (screens, join flow) describes the Lichess portal; the
player UI of the new system (play, game, watch; `docs/portal/PLATFORM-PLAN.md` §B) is designed in slice
1c and this file is revised then. Tokens, principles, states and motion still apply.

Mobile first (375 px is the design baseline), then 768 and 1280. The portal belongs to the
same family as [hocvui.org](https://www.hocvui.org/) (the owner's platform and title
sponsor): Inter, a blue→indigo gradient hero, a warm gold accent, dark-first with a full
light theme, generous radius. Chess identity comes from restraint: a faint board texture,
gold/silver/bronze medals and tabular numerals, never clip-art pieces.
Working mockup: `docs/portal/design/mockup/index.html` (open it in a browser; it is the visual
source of truth until the Svelte pages replace it).

## 1. Principles

1. **The countdown is the hero.** The first screen answers: how long is left, where am I,
   who is winning, what do I play next.
2. **Thumb first.** Primary actions sit in the bottom 40 % of the screen; the main CTA is a
   sticky bar on mobile. Targets ≥ 44 px.
3. **Calm competition.** Dark navy surfaces, one gradient, gold used only for prizes,
   ranks and the live moment. Colour is never the only signal.
4. **Always honest data.** Every Lichess figure shows its age; stale and offline states are
   designed, not afterthoughts.
5. **Fast and light.** CSS gradients and inline SVG, no hero photo, one variable font.

## 2. Tokens (single source: `web/src/lib/styles/tokens.css`, mirrored in `sui` variables)

| Token                               | Dark (default)                                                | Light                             |
| ----------------------------------- | ------------------------------------------------------------- | --------------------------------- |
| `--bg`                              | `#09090b` (zinc-950, as Học Vui)                              | `#f6f7fb`                         |
| `--surface` / `--surface-2`         | `#111116` / `#18181f`                                         | `#ffffff` / `#f1f3f9`             |
| `--border`                          | `rgb(255 255 255 / .10)`                                      | `rgb(15 23 42 / .10)`             |
| `--text` / `--text-muted`           | `#fafafa` / `#a1a1b0`                                         | `#0f172a` / `#5b6478`             |
| `--primary`                         | `#60a5fa` (blue-400)                                          | `#2563eb` (blue-600)              |
| `--brand-from` → `--brand-to`       | `#2563eb → #4338ca` (hero)                                    | same                              |
| `--accent` (gold)                   | `#fcd34d`                                                     | `#b45309` text, `#fcd34d` fills   |
| `--gold` / `--silver` / `--bronze`  | `#f5c451` / `#cbd5e1` / `#d58a4a` (+ lighter highlight stops) | same                              |
| `--success` / `--warn` / `--danger` | `#34d399` / `#fbbf24` / `#fb7185`                             | `#059669` / `#b45309` / `#e11d48` |
| `--live`                            | `#ef4444` with a 1.6 s pulse                                  | same                              |
| `--ring`                            | `#3b82f6`, 2 px offset 2 px                                   | same                              |

Type: **Inter Variable** (self-hosted, Vietnamese + Latin subsets, `font-display: swap`),
tabular numerals for every number that changes. Scale (mobile → desktop): display 38/42 →
60/62 (800, −0.03em), h1 28/32 → 40/44 (750), h2 22/28 → 28/34 (700), body 16/24, small
14/20, caption 12/16 (600, +0.04em uppercase for labels). Radius: controls 10, cards 18, hero
28, chips full. Space: 4-pt grid, page gutter 16 (mobile) / 24 / 32, max content 1120.
Elevation: 1 px border + soft shadow `0 8px 30px -12px rgb(0 0 0 / .5)` (dark), glass top bar
`backdrop-blur-xl` over `--bg / .7`. Motion: 150-250 ms `cubic-bezier(.2,.8,.2,1)`; count
tiles flip with a 180 ms translate; rank changes slide 300 ms; everything off under
`prefers-reduced-motion`.

## 3. Layout and navigation

- **Mobile**: slim top bar (logo, language VI/EN, theme, avatar or "Đăng nhập") + **bottom tab
  bar** (Trang chủ, Bảng xếp hạng, Giải đấu, Tôi) with safe-area padding; a sticky primary CTA
  above the tab bar where relevant (Tham gia / Chơi trên Lichess).
- **Tablet/desktop**: top nav with the same four destinations plus Luật thi, Nhà tài trợ;
  content in a 12-column grid (home: 8/4 split, standings full width, profile 4/8).
- Pages never jump: skeletons match the final layout, images and logos reserve their box.

## 4. Screens

**Home** (order on mobile)

1. _Season hero_ (28-radius, brand gradient with a 4 % board-checker overlay, soft gold glow at
   the bottom): eyebrow "MÙA GIẢI 1 · ĐANG DIỄN RA" with live dot, headline "Giải cờ vua
   Học Vui" with the gold highlighted word, **countdown tiles** (ngày · giờ · phút · giây,
   tabular, 56 px tall on mobile), progress bar of the season (elapsed %), two CTAs:
   primary "Tham gia mùa giải" (or "Chơi trên Lichess" once joined), secondary "Xem luật thi".
   State copy changes by lifecycle: scheduled "Bắt đầu sau", live "Kết thúc sau", closing
   "Đang chốt kết quả…", review "Công bố kết quả sau", final "Nhà vô địch mùa 1".
2. _Prize podium preview_: three pedestals (gold centre, silver left, bronze right) with the
   current top 3 avatars (initial discs), points, and a trophy glyph; "Tạm thời" tag.
3. _Live standings (top 10)_: rows with rank medal/number, avatar, name + title chip, points,
   tournaments played, ▲▼ change since yesterday; **your row pinned** at the bottom when
   signed in; "Xem tất cả".
4. _Next for you_: a tournament card with countdown to start, format chips (3+2 · Blitz ·
   Arena), players registered, **"Vào giải trên Lichess"** deep link.
5. _Upcoming tournaments_: horizontal snap-scroll cards on mobile, grid on desktop.
6. _How it works_ in 3 steps (Đăng nhập Lichess → Vào đội & tham gia → Thi đấu & leo hạng).
7. _Sponsors_ (see §6). 8. _Previous champions_ (empty until the first season ends).
8. Footer: rules, privacy, "Không liên kết với Lichess" disclaimer, language, Học Vui link.

**Standings**: sticky header (season, countdown chip), segmented filter (Tất cả · Hạng mục ·
Của tôi), searchable list; mobile = cards (rank · player · points · mini sparkline of best
results), desktop = `SuiDataTable` with sortable columns; row tap opens the profile sheet.

**Tournaments**: tabs Sắp diễn ra · Đang diễn ra · Đã kết thúc, filter chips (time control,
format, rating bracket), cards with countdown and "Vào giải". **Detail**: header card, live
results table (rank, player, Lichess score, points earned here), data-age line, "Chơi trên
Lichess" CTA, rules and conditions (team only, min account age).

**Profile**: avatar disc, name, title, Lichess ratings chips (bullet/blitz/rapid), season
rank card with trend, results timeline (each tournament: rank, points, counted/not counted
in best N), trophies shelf, link to the Lichess profile.

**Join flow** (bottom sheet on mobile, dialog on desktop): 1 Đăng nhập với Lichess → 2 Kiểm
tra điều kiện (checklist with live ticks: tuổi tài khoản, số ván, tình trạng tài khoản) → 3 Đồng
ý thể lệ (scroll-to-accept) → 4 Vào đội Lichess (status: đang chờ duyệt → đã tham gia). Errors
explain what to fix, never a dead end.

**Final / review**: podium reveal with a one-time restrained confetti (gold dust, off under
reduced motion), share image generated server-side, "Kết quả tạm thời, đang chờ thẩm định
fair-play" badge during review.

**Admin** (desktop first, still usable on a phone): left rail (Mùa giải, Người chơi, Giải đấu,
Nhà tài trợ, Đồng bộ, Nhật ký), dense `SuiDataTable`s, destructive actions behind a confirm
dialog with a reason field and step-up prompt, sync dashboard with lag gauges and a "Đồng bộ
ngay" button.

## 5. States, feedback, accessibility

- Loading skeletons per component; empty states with an illustration-free message and one
  action; errors with retry; **stale banner** under the top bar when sync lag > 3x cadence:
  "Dữ liệu cập nhật 4 phút trước. Đang thử kết nối lại với Lichess." Offline Lichess never blanks a page.
- Toasts bottom-centre above the tab bar, 4 s, dismissible, `role=status`.
- WCAG AA contrast on both themes, visible focus ring, full keyboard order, countdown has
  `aria-live="off"` and a visually hidden text that updates once a minute, tables have
  captions, language switch keeps the page, rank/trend never rely on colour alone.
- Vietnamese first copy, English complete; dates formatted with `Intl` in the viewer's zone,
  weekday + time, relative "còn 2 giờ".

## 6. Sponsors

Section "Nhà tài trợ" with a small "Được tài trợ" disclosure.

- **Title sponsor (Học Vui)**: full-width card, gradient border, the Học Vui logo
  (`docs/portal/design/hocvui-logo.svg`), tagline, 1-line value text, button "Khám phá Học Vui" →
  `/r/{id}`. Always first, larger than anyone else.
- **Gold**: 2-up cards with logo, name, blurb. **Silver**: 3-up compact. **Bronze**: logo grid
  (greyscale at rest, colour on hover/focus). Logos sit on a neutral plate (white in dark mode)
  so any brand reads well; fixed aspect box, `loading=lazy`, descriptive `alt`.
- Links `rel="sponsored noopener noreferrer"`, open in a new tab; keyboard focusable.
- Admin preview shows exactly this block per tier.

## 7. Components to build (sui first; these are portal compositions)

`SeasonHero`, `CountdownTiles`, `SeasonProgress`, `Podium`, `StandingsList` (cards on mobile,
`SuiDataTable` on desktop), `StandingRow`, `RankDelta`, `PlayerAvatar` (initials disc with a
deterministic gradient), `TournamentCard`, `FormatChips`, `DataAge`, `StaleBanner`,
`SponsorBlock` (+ tiers), `BottomTabBar`, `TopBar`, `JoinSheet`, `TrophyShelf`, `LiveDot`.
Reuse `SuiButton`, `SuiInput`, `SuiSelect`, `SuiDataTable`, skeletons, dialogs/sheets and the
`setSuiStrings` hook from sui; map tokens above onto sui's semantic variants instead of
restyling components. Gaps in sui are noted in the PR and requested upstream, never patched in
`vendor/`.

## 8. Quality bars

Lighthouse a11y 100 / best-practices 100 / SEO 100 and performance ≥ 90 on a slow phone;
CLS 0; home ≤ 120 KB gzip JS; Playwright screenshots at 375, 768, 1280 in both themes for
every public page; no horizontal scroll at 320 px.

## 9. Motion (smoothness rules)

- Animate only `transform` and `opacity` (plus grid-row height for disclosures); never `top/left/height/width`,
  never large `backdrop-filter` surfaces that scroll (the bottom tab bar is near-opaque instead of blurred).
- **Navigation** uses the View Transitions API (`document.startViewTransition`, in SvelteKit via
  `onNavigate`): 160 ms out / 300 ms in with a 10 px rise; the top bar, tab bar and sticky CTA carry their own
  `view-transition-name` so they stay still. Theme and language switches cross-fade (260 ms). Scroll jumps are
  instant (`scroll-behavior:auto`), never smooth during a swap.
- **Everything that appears also disappears**: sheets slide down 220 ms, toasts fade out, banners collapse by
  animating `grid-template-rows: 1fr → 0fr`. No `display:none` pops while content is visible.
- Keyframes never end in `transform:none` on an element that is positioned with a transform (the toast bug);
  use dedicated keyframes.
- Lists update by key (rank slide 300 ms, number count-up), never by re-rendering the whole list; live data
  (F9) must not flash.
- `prefers-reduced-motion`: all of the above becomes an instant swap. Without View Transitions support the page
  falls back to a 250 ms fade-in.
