# Muuvies Design System (`DESIGN.md`)

Quiet console, warm palette. The signed-in app (and the sign-in page) use the **malex-dashboard console layout**: the same header, sections row, panels, segmented controls, table rows, 13-14px type and 6/8px corners, in muuvies' own three-colour palette (below) instead of the dashboard's greys. Text stays short: icons for theme and the account menu, filters inside the search field, one primary action per row. The signed-out landing page is the one place that goes editorial (the 3D Z-axis corridor hero, a giant italic wordmark, film stills). Everything in `frontend/src/` follows this file.

The frontend is React 19 + TypeScript, built by Vite into `backend/static/app/` (build output, never edited by hand). Styles are plain CSS: `frontend/src/styles/tokens.css` (tokens, fonts, `bp-*` components), `frontend/src/styles/motion.css` (loading bar, progress fill), `frontend/src/styles/workspace.css` (header vs. phone layout), `frontend/src/styles/auth.css` (sign-in poster wall and right-docked panel) and `frontend/src/components/corridor/corridor.css` (landing corridor hero, HUD, inspection modal). There is no Tailwind.

## 1. Tokens

Colors are CSS variables in `tokens.css`. Light values sit on `:root`, dark values on `html.dark`; `App.tsx` toggles the `dark` class and stores the choice in `localStorage` (`theme`, dark by default). Use `var(--bp-*)` in CSS and inline styles. Never hard-code hex values in components.

**Palette: "Projector booth", three colours per theme.** A warm neutral ground, warm paper ink and one vermilion accent. Every other token is a step of the ground or ink mixed toward the ground (`color-mix`), never a new hue.

| Token | Dark | Light | Use |
|---|---|---|---|
| `--bp-canvas` | `#131110` | `#f3efe8` | Page background, input fill |
| `--bp-surface` | `#1d1a18` | `#e8e2d9` | Cards, modals, mobile tab bar |
| `--bp-raised` | `#262220` | `#faf7f2` | Rare: suggestion dropdown, the AI-picked row |
| `--bp-ink` | `#ddd5cc` (13:1) | `#1f1b17` (14.9:1) | Text, the one solid button per screen, current nav item |
| `--bp-accent` | `#e4572e` vermilion (5.1:1) | `#b23a1c` (5.2:1) | The only colour. Fills (focus ring, current-nav underline, loading bar, vault-open, destructive confirm) and text (errors, AI pick, offline services) |
| `--bp-muted` | ink 64% (~5.8:1) | ink 70% (~5.9:1) | Secondary text, metadata, labels, inactive nav, connected services |
| `--bp-field` | ink 46% (~3.6:1) | ink 55% (~3.7:1) | Borders of inputs, selects and outlined buttons |
| `--bp-line` / `--bp-line-strong` | ink 12% / ink 64% | ink 12% / ink 72% | Hairlines between rows / hover borders only, never at rest |
| `--bp-scrim` | near-black 78% | ink 72% | Dialog backdrop, dropdown shadow |

`--bp-red`, `--bp-red-text`, `--bp-on-red`, `--bp-ok` and `--bp-warn` are legacy aliases that resolve to the tokens above (`ok` is ink, `warn` is accent); prefer the new names in new code. Status is always stated in words ("Prowlarr offline"), never by colour alone.

**Contrast (WCAG 2.2 AA):** text 4.5:1 or better, large text, icons, focus rings and field borders 3:1 or better, in both themes. Dark ink is held near 13:1 on purpose: the app is used at night, and 18:1 read as glare. Accent text on `--bp-surface` is only ~4.6:1, so keep it at 13px/600 or larger. Re-check with a contrast calculator when you change a token. Text selection, caret, checkboxes and scrollbars take the palette (`accent-color`, `caret-color`, `::selection`, `scrollbar-color`).

**Glare budget:** at most one solid ink fill per screen region. In search that is the Search button, plus Quick grab on the AI-picked row only; every other row action is ghost.

Font stacks are `--f-sans`, `--f-mono` and `--f-serif`. No other colours: no blues, greens or purples. The accent stays under about 5% of a screen. The only gradients are the burn hero's pre-WebGL fill and the dark scrims over the hero and the slider still.

## 2. Type

Three self-hosted variable fonts in `backend/static/fonts/`, declared with `@font-face` at the top of `tokens.css`: **Geist**, **Geist Mono** and **Newsreader italic**. Geist is preloaded in `frontend/index.html`.

- **App UI** (`--f-ui`): the system sans stack, as in malex-dashboard. Body 14px/1.5 with `tabular-nums`; secondary 13px; release metadata 12.5px. Page title `.bp-page-title` 22px/600 (20px on phones), panel and section titles `.bp-section-title` / `.bp-panel-head h2` 15px/600. No display sizes inside the app.
- **Geist**: the landing corridor only (`--f-sans`, set explicitly in `corridor.css`).
- **Geist Mono**: only in the burn hero's search and timecode, where it's part of the film look. Everywhere else, figures use Geist with `tabular-nums`.
- **Newsreader italic**: the accent voice. `.bp-serif` for one word in a heading ("Public-domain *prints.*"), `.bp-slider-note` for the line under a slider title, and the italic half of the burn hero lede.

Rules:

- Sentence case for every label, button and heading ("Active downloads", "Quick grab"). Write it that way in the source; no all-caps strings, no tracked eyebrows, no arrows glued to labels.
- No eyebrow label above a heading. `.bp-kicker` (13px, muted) is for a label next to a value, never above a title.
- At most one serif accent per heading. Never put the serif on labels, buttons, metadata or form text.
- Nothing below 12.5px in the app (release metadata lines); everything else 13px or more.

## 3. Components (`bp-*` classes in `tokens.css`)

| Class | Spec |
|---|---|
| `.bp-shell` | Full-height page wrapper on canvas, `--f-ui` |
| `.ws-header`, `.ws-top`, `.ws-controls`, `.ws-subnav`, `.ws-link` (`workspace.css`) | Dashboard header at every width: brand (dot + name) left, theme and account-menu icon buttons right, then a hairline row of section links (13px, muted; the current one on `--bp-track`). No bottom bar on phones; the sections row scrolls if it must |
| `.ws-menu`, `.ws-actions`, `.ws-menu-item` | Account menu behind the hamburger: user name, vault, history, passkeys, settings, sign out. Closes on a pick, outside click or Escape. While the vault is open, a small accent countdown sits next to the icons |
| `.bp-icon-btn` (+ `Icons.tsx`) | 30px square (40px on touch), 6px radius, drawn 1.4-stroke SVG icons. Never Unicode glyphs or emoji |
| `.bp-pill` + `.bp-pill-solid` / `.bp-pill-ghost` / `.bp-pill-accent` / `.bp-pill-active` | Button (dashboard `.btn`): 30px min height (40px on touch), 6px radius, 13px/500. Solid (ink) is the one primary action in a region, ghost (outlined) is everything else, accent only for vault-open and destructive confirms |
| `.bp-segmented`, `.bp-seg-btn` | Segmented control (search categories). Arrow keys move between segments |
| `.bp-input`, `.bp-search-input`, `.ws-select` | 34px fields (40px on touch), 6px radius, `--bp-field` border |
| `.ws-searchbox` (+ `.ws-inline-select`, `.ws-inline-check`, `.ws-filters-toggle`) | The search field holds its filters: format, sort and Deep sit inside it after a hairline. Below 640px they fold behind a filters icon and open as a second line inside the field |
| `.bp-container` | 1200px max width, 20/24px padding (14/16px on phones) |
| `.bp-card`, `.bp-panel-head`, `.bp-panel-note` | Panel (dashboard `.panel`): surface, 1px `--bp-border`, 8px radius. Head = 15px title left, muted note and small actions right. Cards inside cards flatten to hairline rows; rows of a `.bp-list` become hairline rows |
| `.ws-result-table`, `.ws-result`, `.ws-num`, `.ws-more` | Search results as a table: release (title 14px/500 + one muted facts line, resolution duplicates removed), size, seeds, score, then actions. Columns share one grid (rows are subgrids). One action per row (Grab; solid only on the AI pick); Stream and Send to *arr live in the row's ⋯ menu. Release names are two-tone (title/year/episode in ink, the technical tail muted, `splitReleaseTitle`). Seeds carry a 3px health bar (log scale, full at 100; accent under 5 seeds). A density icon toggles compact one-line rows (remembered per browser). Rows highlight on hover/focus; keys: `G` grab, `P` preview. Below 720px the header row hides and numbers move under the title |
| `.ws-toast` | Grab confirmations: bottom-right toast, clears after 6s (errors stay until dismissed) |
| `.bp-row`, `.bp-list`, `.bp-grid-2`, `.bp-grid-3` | Flex row with space-between, vertical stack, auto-fit grids |
| `.bp-modal-backdrop`, `.bp-modal` (+ `.bp-modal-wide`, 1080px) | Dialog scrim (`--bp-scrim`, no blur) and 560px panel, 8px radius. Always rendered through `Modal.tsx` |
| `.bp-alert` | Error banner (dashboard `.error-banner`): accent border, 8% accent tint, 8px radius, 13px |
| `.bp-tag` | Metadata as plain muted text, 12.5px. Colour only when it carries state |
| `.bp-kicker`, `.bp-muted`, `.bp-accent`, `.bp-serif`, `.bp-hr` | Label beside a value, secondary text, accent text, serif accent (landing), divider |
| `.ws-footer` | Status line: seedbox host, DL/UL, free space, then "All services up" or each offline service in accent |
| `.bp-slider-band`, `.bp-slider-title`, `.bp-slider-note` | Section bands and titles (landing and app) |
| `.bp-loading-bar`, `.bp-progress-fill` (`motion.css`) | Top loading bar; torrent progress fill with an eased width transition |

Shared components: `Modal.tsx` (every dialog), `LoadingBar.tsx`, `components/corridor/*`. Prefer an existing `bp-*` class over new inline styles; add a class to `tokens.css` when a pattern repeats.

## 4. Motion

GSAP 3.15 + ScrollTrigger + `@gsap/react` (`useGSAP`), and Lenis, all from npm. Always import from `frontend/src/motion/gsap.ts`, which registers the plugins once and exports `prefersReducedMotion()`. Motion explains the product or confirms an action. It never hides content for long.

- **Landing** (`LandingPage.tsx`, signed-out only):
  - `useSmoothScroll` runs Lenis on GSAP's ticker, on the landing only; `smoothScrollTo` scrolls through it. The app keeps native scroll. Any inner scroller added to the landing needs `data-lenis-prevent`.
  - `CorridorHero` & `CorridorScene`: Full-width hero backed by a 3D WebGL corridor of 2.5D film stills (`components/corridor/`), driven cleanly via GSAP ScrollTrigger + Lenis.
  - `InspectionModal`: Opens when clicking any film still from the corridor or HUD to inspect metadata and launch search.
  - The hero search sends you to `/login` and keeps the query in `sessionStorage` (`muuvies_pending_q`); the workspace runs it after sign-in.
- **App:**
  - `LoadingBar`: a 2px red bar at the top of the viewport for loads the user asked for (searches, the maintenance report). Never for background polling.
  - Switching tabs fades and rises the main column in (`WorkspaceShell`).
  - `useStaggerIn` fades and rises new rows (queue, library, maintenance cards). Search results do not animate: the console shows data as soon as it lands. Rows already on screen don't re-animate; the total stagger is capped at 0.5s.
  - `Modal` fades the backdrop and lifts the panel in, and plays a short exit before unmounting. `useDialogEnter` and `useBackdropDismiss` give the player and the preview lightbox the same behaviour.
- **Reduced motion** (`prefers-reduced-motion`): no Lenis, no burn animation (a still frame and a 100svh hero), no reveals, parallax, staggers or modal animations, no blinking status dot. Everything is visible at once.
- Not allowed: cursor followers in the app, film-grain overlays, app-wide scroll hijacking, and decorative loops that don't show something the app does.
- **Public-page rule:** the landing (and `/login`, `/register`) never names or hints at the vault or adult content (see `plans/adult-vault.md`).

## 5. Dialogs and player

`Modal.tsx` is the only dialog. It closes on Escape, or on a backdrop click only when the press both started and ended on the backdrop (so selecting text in a field and releasing outside doesn't close it). It moves focus to the first field, gives focus back on close, and locks page scroll.

`TheaterModal.tsx` uses the native `<video controls>` plus keyboard shortcuts: `Space` play/pause, `←`/`→` 10s, `J`/`L` 30s, `M` mute, `F` fullscreen, `Esc` close. `hls.js` is imported lazily, only when an HLS stream opens. Audio-track and subtitle (`.vtt`/`.srt`, with offset) controls sit under the video.

## 6. Sign-in page (`AuthPage.tsx`, `styles/auth.css`)

- **Desktop (`>= 900px`):** Full-viewport decorative grid of the shipped `/static/media/ribbon/*.jpg` film stills, blurred (`7px`) and dimmed under `--bp-scrim` so it reads as texture only (lazy-loaded, `alt=""`, `aria-hidden`, never focusable; subtle slow drift only when `prefers-reduced-motion: no-preference`). A `480px` console panel docks to the right edge with a `24px` outer margin (`--bp-surface`, `1px solid --bp-border`, `8px` radius, no shadow, no backdrop blur). All text lives inside the panel.
- **Panel structure:** Vertically centred brand (dot + "Muuvies"), `.bp-page-title` ("Sign in", no eyebrow), subtitle, `.bp-input` fields with Show/Hide toggle, one full-width solid ink "Sign in" button, full-width ghost "Sign in with passkey" button, and a 13px/600 `--bp-accent` "Forgot password?" link. Theme toggle and secondary links ("Home") sit pinned to the bottom in muted 13px text.
- **Phones (`< 900px`):** The poster wall is not mounted (zero image requests). The panel fills the viewport directly on `--bp-canvas` with no border or radius.
