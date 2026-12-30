---
status: completed
---

# Plan: Align Summary Card Typography and Spacing with Orca Native Left Sidebar

Design: [UI 呈现与整体交互设计](../../designs/ui-and-interaction.md), [Summary Card 整体设计](../../designs/summary-card.md), [Tasks & Threads](../../designs/blocks/tasks-and-threads.md), [Issues & PRs](../../designs/blocks/issues-and-prs.md), [Workspace Repos](../../designs/blocks/workspace-repos.md)

## Goal

Align Summary Card's typography hierarchy, vertical/horizontal spacing rhythm, thread-tree connector geometry, and compact icon/control dimensions with Orca's native left navigation sidebar (Option A: `12px` muted section headers, `13px` primary entity names, `12px` list/thread body rows at `24px` height, `11px` metadata and controls, `10px` micro badges/ticks, `1.33` line-height, and ~25%–30% tighter vertical spacing), verified in both Dark and Light themes and loaded locally as an Orca dev plugin for visual inspection.

**Architecture:** Pure CSS design-token and layout refinement inside `src/panel/styles.css` coupled with small proportional icon-size updates in four panel view files and one dedicated CSS/icon geometry regression test suite (`tests/panel/typography-and-spacing.test.ts`). Zero changes to Worker collectors, IPC contracts, caching, or remote host protocols.

**Tech Stack:** Native TypeScript (zero-build Orca plugin v2), vanilla CSS custom properties, `node:test`, Orca plugin CLI (`orca plugin validate`, `orca plugin test`, `orca plugin release-entry`, `orca plugin dev load`).

## Global Constraints

- **Process count:** Single Orca Worker process + isolated HTML Panel sandbox (this change touches panel CSS/views only; zero runtime worker overhead).
- **User count:** Single local desktop user (macOS Retina + Windows desktop DPI scaling — all font sizes stay crisp integer pixel rem equivalents with `html` kept at default `16px` root).
- **Invocation frequency:** Static stylesheet loaded once per panel mount; zero extra polls, timers, or DOM nodes per render/patch cycle.
- **Failure cost:** Pure visual layer; a misaligned CSS rule or negative margin can clip badges, misalign tree connectors, or break absolute-positioned refresh controls, so every geometric relationship is pinned by automated tests and inspected via headless Chromium renders in Dark and Light modes.
- **Public repository boundary:** Zero company names, private repo names, personal hostnames, usernames, or local absolute paths anywhere in source, tests, docs, or commits.
- **Zero-build & browser hygiene:** Zero runtime dependencies, zero `node:*` imports in `src/panel/` or `src/blocks/*/view.ts`, zero `innerHTML`.
- **Versioning rule:** Bump `orca-plugin.json` `version` to `2026.1230.1` (`YYYY.<M><DD>.<seq>` per `AGENTS.md`).

## Review Focus

1. **Pixel-locked Thread Tree connectors at 24 px row height:** Changing `.sc-tree-row` from `28px` (`1.75rem`) to `24px` (`1.5rem`), `.sc-tree-marker-slot` from `16px` to `14px`, `.sc-tree-provider-icon` from `15px` to `13px` with explicit `flex: 0 0 0.8125rem` (overriding `.sc-provider-icon`'s `flex: 0 0 1rem`), `.sc-tree-children` indent from `22px` to `19px`, and horizontal hover gutter from `-6px` to `-5px` must preserve exact zero-seam junctions (`trunk left = -(19 - 7) - 0.75px`, `arm left = -(19 - 7) + 0.75px`, `arm width = 7px - 0.75px`, `arm top = 12px - 0.75px`, `last-branch bottom = 100% - 12px - 0.75px`, and `.sc-tree-ancestors::before` centered at `7px - 0.75px` with `bottom: -0.5625rem` matching `4px` gap + `5px` top slot clearance).
2. **`Issues & PRs` absolute refresh button vertical centering:** Shrinking `.sc-block-header` `min-height` to `1rem` (`16px`) and `.sc-icon-btn` to `1.25rem` (`20px`) shifts the dead-center vertical offset of `.sc-ip-toolbar` to `calc(var(--sc-space-block-y) - 0.125rem)` (`7 - 2 + 10 = 15 === 7 + 8`); leaving the old `- 0.0625rem` offset would drift the button 1 px off-center.
3. **Shared `.sc-tt-subheading` differentiation and `Current Task` symmetric centering:** `.sc-tt-subheading` renders both `Thread Tree (L1)` (muted `11px` sub-label) and `Current Task` (interactive `12px` semibold foreground toggle inside `.sc-current-task-header`); `.sc-divider` bottom margin must remain `var(--sc-space-block-y)` (`7px`) while `.sc-current-task-header` negative vertical margin cancels its padding so collapsed `Current Task` stays centered (`7px` above and `7px` below).
4. **Compact grid column widths, contrast, and badge legibility across Dark and Light themes:** Narrowing `.sc-ip-badge` (`4.125rem` / `66px`), `.sc-wr-id-row` label column (`4.25rem` / `68px`), `.sc-quota .sc-meter-row` label column (`6.25rem` / `100px`), and `.sc-host .sc-meter-row` columns (`3.25rem` / `7.5rem`) must prevent clipping of `Merged`/`Closed`, `Workspace`, `Claude/GPT 5H`, and `715 / 931 GB` in both Dark and Light themes at narrow widths (`280px` and `320px`); `--sc-section-title-fg` maps directly to `var(--sc-muted-fg)` on both themes to maintain ≥ 4.5:1 contrast while visually stepping behind `--sc-fg`.
5. **Existing icon & panel contracts:** Keep `AI Provider` header provider logo at `16px` (`tests/blocks/quota.test.ts` pins `width="16"`), synchronize `tests/blocks/issues-and-prs.test.ts:1094` badge SVG assertion from `12` to `11` (width and height), pin `.sc-fork-badge` at explicit compact `height: 1rem` (`16px`) inside the `24px` thread row, keep interactive Host trend chart stage at `68px`, and preserve zero `html { font-size }` scaling override so `1rem === 16px` natively.

---

## Tasks

### Task 1: Add Typography, Spacing, and Geometry Regression Tests (`tests/panel/typography-and-spacing.test.ts`)

**Files:**
- Create: `tests/panel/typography-and-spacing.test.ts`
- Modify: `tests/blocks/issues-and-prs.test.ts:1091-1096`

**Interfaces:**
- Reads `src/panel/styles.css` directly in Node test runner using a comment-stripping CSS rule parser that handles comma-grouped selectors cleanly, validates token declarations, Dark/Light overrides, geometric invariants, and verifies rendered SVG icon sizes from `src/blocks/tasks-and-threads/view.ts`, `src/blocks/issues-and-prs/view.ts`, `src/blocks/machine/view.ts`, `src/blocks/context/view.ts`, and `src/blocks/quota/view.ts`.

- [x] **Step 1: Write failing regression tests in `tests/panel/typography-and-spacing.test.ts` and update `tests/blocks/issues-and-prs.test.ts`**

Pin these exact assertions:
- Update `tests/blocks/issues-and-prs.test.ts:1094` from `width === '12'` to `width === '11'` and also assert `height === '11'` for the compact 18 px status badge SVG.
- In `tests/panel/typography-and-spacing.test.ts`, strip `/* ... */` comments and match rule blocks by exact selector member inside comma-separated selector lists:
- `:root` declares `--sc-font-section: 0.75rem`, `--sc-font-entity: 0.8125rem`, `--sc-font-body: 0.75rem`, `--sc-font-meta: 0.6875rem`, `--sc-font-micro: 0.625rem`, and `--sc-section-title-fg: var(--sc-muted-fg)`.
- `html.light` declares `--sc-section-title-fg: var(--sc-muted-fg)`.
- `:root` spacing tokens match `--sc-space-tight: 0.125rem`, `--sc-space-item: 0.25rem`, `--sc-space-compound-half: 0.25rem`, `--sc-space-section: 0.3125rem`, `--sc-space-divider: 0.375rem`, `--sc-space-block-y: 0.4375rem`, `--sc-space-block-x: 0.625rem`.
- `html` does NOT declare `font-size`; `body` declares `font-size: var(--sc-font-body)` and `line-height: 1.33`.
- `.sc-block-title` uses `font-size: var(--sc-font-section)` and `color: var(--sc-section-title-fg)`; `.sc-block-header` uses `min-height: 1rem`.
- `.sc-ip-toolbar` uses `top: calc(var(--sc-space-block-y) - 0.125rem)` (dead-centered for 20 px icon button in 16 px header).
- `.sc-tree-row` and `.sc-tree-completed-toggle` use `height: 1.5rem; min-height: 1.5rem`, `.sc-tree-marker-slot` uses `width: 0.875rem; height: 0.875rem`, `.sc-tree-provider-icon` uses `width: 0.8125rem; height: 0.8125rem; flex: 0 0 0.8125rem` (overriding `.sc-provider-icon`'s `flex: 0 0 1rem`), `.sc-tree-children` uses `padding-left: 1.1875rem`, `.sc-tree-branch::before` uses `left: calc(-0.75rem - 0.75px)`, `.sc-tree-branch::after` uses `left: calc(-0.75rem + 0.75px)`, `top: calc(0.75rem - 0.75px)`, and `width: calc(0.4375rem - 0.75px)`, `.sc-tree-branch-last::before` uses `bottom: calc(100% - 0.75rem - 0.75px)`, and `.sc-tree-ancestors::before` uses `left: calc(0.4375rem - 0.75px)` and `bottom: -0.5625rem`.
- `.sc-tt-subheading` uses `font-size: var(--sc-font-meta)` and `color: var(--sc-muted-fg)` while `.sc-current-task-header .sc-tt-subheading` uses `font-size: var(--sc-font-body)` and `color: var(--sc-fg)`.
- `.sc-divider` uses `margin: var(--sc-space-divider) calc(var(--sc-space-block-x) * -1) var(--sc-space-block-y)`.
- `.sc-wr-pr-btn` and `.sc-ip-badge` both use `height: 1.125rem` and `font-size: var(--sc-font-micro)`; `.sc-fork-badge` uses `height: 1rem` and `font-size: var(--sc-font-micro)`; `.sc-meter-track` uses `height: 0.3125rem`; `.sc-icon-btn` and `.sc-ctrl-btn` and `.sc-row-action-btn` use `height: 1.25rem`.
- View-level SVG icon sizing: `tasks-and-threads` renders `13` px `sc-tree-provider-icon`, `12` px `sc-row-action-btn` icons, and `11` px step/chevron icons; `issues-and-prs` renders `11` px status badge & CI icons; `machine` renders `13` px `bar-chart` icon; `context` renders `11` px chevron icon; `quota` keeps `16` px provider icon.

- [x] **Step 2: Run the new test file to verify it fails before implementation**

Run: `node --test tests/panel/typography-and-spacing.test.ts`
Expected: FAIL on old typography/spacing tokens and icon sizes.

---

### Task 2: Update `src/panel/styles.css` Typography, Spacing, Controls, and Tree Geometry

**Files:**
- Modify: `src/panel/styles.css`

**Interfaces:**
- Consumes: `:root` / `html.light` `--orca-*` tokens injected by Orca host.
- Produces: Central CSS custom properties `--sc-font-section`, `--sc-font-entity`, `--sc-font-body`, `--sc-font-meta`, `--sc-font-micro`, `--sc-section-title-fg`, `--sc-space-divider`, and updated spacing/layout rules across all 6 panel blocks.

- [x] **Step 1: Update `:root`, `html.light`, `body`, and control families in `src/panel/styles.css`**

Apply these exact values:
- Update file header comment to reflect Orca-aligned 5-tier typography (`12px` muted section / `13px` entity / `12px` body / `11px` meta / `10px` micro) and compact spacing.
- `:root`:
  - `--sc-section-title-fg: var(--sc-muted-fg);`
  - `--sc-font-section: 0.75rem;`
  - `--sc-font-entity: 0.8125rem;`
  - `--sc-font-body: 0.75rem;`
  - `--sc-font-meta: 0.6875rem;`
  - `--sc-font-micro: 0.625rem;`
  - `--sc-space-tight: 0.125rem;`
  - `--sc-space-item: 0.25rem;`
  - `--sc-space-compound-half: 0.25rem;`
  - `--sc-space-section: 0.3125rem;`
  - `--sc-space-divider: 0.375rem;`
  - `--sc-space-block-y: 0.4375rem;`
  - `--sc-space-block-x: 0.625rem;`
- `html.light`:
  - `--sc-section-title-fg: var(--sc-muted-fg);`
- `body`: `font-size: var(--sc-font-body); line-height: 1.33;`
- Family 1 inline toggles (`.sc-inline-toggle` group): `padding: 0.125rem 0.3125rem; margin-left: -0.3125rem; font-size: var(--sc-font-meta); line-height: 1.33;`
- Family 3 bordered controls (`.sc-ctrl-btn` group): `height: 1.25rem; padding: 0 0.375rem; font-size: var(--sc-font-meta);`
  - `.sc-ctrl-select, .sc-host-range-select`: `padding-right: 1.125rem; background-position: right 0.25rem center; background-size: 0.6875rem 0.6875rem; line-height: 1.125rem;`
- Family 2 icon buttons (`.sc-icon-btn` group): `width: 1.25rem; height: 1.25rem;`
- `.sc-block-header`: `gap: 0.375rem; min-height: 1rem;`
- `.sc-block-title`: `font-size: var(--sc-font-section); font-weight: 600; line-height: 1.33; color: var(--sc-section-title-fg);`
- `.sc-block-error`, `.sc-block-degraded`, `.sc-panel-notice`, `.sc-placeholder-meta`, `.sc-muted`, `.sc-placeholder-pre`: `font-size: var(--sc-font-meta);` (with `.sc-panel-notice { margin: 0.375rem var(--sc-space-block-x); }`)

- [x] **Step 2: Update MeterBar, Trend Chart, Workspace Repos, Issues & PRs, Tasks & Threads, Context, AI Provider, and Host rules in `src/panel/styles.css`**

Apply these exact values:
- **MeterBar & Sparkline / Trend Chart**:
  - `.sc-meter-row`: `gap: 0.4375rem; font-size: var(--sc-font-body);`
  - `.sc-meter-track`: `height: 0.3125rem;`
  - `.sc-meter-value`: `font-size: var(--sc-font-meta);`
  - `.sc-sparkline-caption, .sc-sparkline-empty, .sc-sparkline-fallback`: `font-size: var(--sc-font-meta);`
  - `.sc-trend-chart`: `margin: 0.1875rem 0 0.375rem; padding: 0.3125rem 0.4375rem;`
  - `.sc-trend-head`, `.sc-trend-tooltip`, `.sc-trend-axis`: `font-size: var(--sc-font-micro);`
  - `.sc-trend-empty`: `font-size: var(--sc-font-meta);` (keep `68px` height on stage/svg/empty)
- **Workspace Repos**:
  - `.sc-wr-identity`: `padding: 0 var(--sc-space-block-x) var(--sc-space-divider); margin: 0 calc(var(--sc-space-block-x) * -1) var(--sc-space-divider);`
  - `.sc-wr-id-row`: `grid-template-columns: 4.25rem minmax(0, 1fr); gap: 0.3125rem; font-size: var(--sc-font-meta);`
  - `.sc-wr-id-key`, `.sc-wr-remote-note`: `font-size: var(--sc-font-meta);`
  - `.sc-wr-row`: `gap: 0.4375rem; font-size: var(--sc-font-entity);`
  - `.sc-wr-row-top`: `gap: 0.4375rem; line-height: 1.25;`
  - `.sc-wr-row-bottom`: `font-size: var(--sc-font-meta); line-height: 1.2; min-height: 1.125rem;`
  - `.sc-wr-branch, .sc-wr-branch-btn`, `.sc-wr-sync`, `.sc-wr-wt`: `font-size: var(--sc-font-meta);`
  - `.sc-wr-metrics-btn`: `margin-right: -0.3125rem; padding: 0.0625rem calc(0.3125rem - 1px);`
  - `.sc-wr-toggle, .sc-ip-toggle`: `margin-right: -0.3125rem;` (`.sc-wr-toggle { margin-top: 0.0625rem; margin-bottom: -0.125rem; }`)
  - `.sc-wr-pr-btn`: `height: 1.125rem; gap: 0.1875rem; padding: 0 0.375rem 0 0.25rem; font-size: var(--sc-font-micro);`
- **Issues & PRs**:
  - `.sc-ip-group`: `gap: 0.125rem;`
  - `.sc-block[data-block-id="issues-and-prs"] > .sc-block-header`: `padding-right: 1.625rem;`
  - `.sc-ip-toolbar`: `top: calc(var(--sc-space-block-y) - 0.125rem); right: var(--sc-space-block-x);`
  - `.sc-ip-group-issues + .sc-ip-group-prs`: `margin: var(--sc-space-divider) calc(var(--sc-space-block-x) * -1) 0; padding: var(--sc-space-divider) var(--sc-space-block-x) 0;`
  - `.sc-ip-offline, .sc-ip-loading`, `.sc-ip-num`, `.sc-ip-meta`: `font-size: var(--sc-font-meta);`
  - `.sc-ip-item`: `gap: 0.3125rem; padding: 0.125rem calc(0.3125rem - 1px); margin: 0 -0.3125rem; width: calc(100% + 0.625rem); font-size: var(--sc-font-body); line-height: 1.33;`
  - `.sc-ip-group > .sc-ip-item:first-child { margin-top: -0.125rem; }`, `.sc-ip-group > .sc-ip-item:last-child, .sc-ip-group > .sc-ip-toggle:last-child { margin-bottom: -0.125rem; }`
  - `.sc-ip-badge`: `flex: 0 0 4.125rem; height: 1.125rem; padding: 0 0.3125rem 0 0.25rem; font-size: var(--sc-font-micro);`
  - `.sc-ip-icon`: `width: 0.6875rem; height: 0.6875rem;`
- **Tasks & Threads**:
  - `.sc-tt-subheading`: `font-size: var(--sc-font-meta); font-weight: 500; color: var(--sc-muted-fg); letter-spacing: 0.01em;`
  - `.sc-current-task-header`: `gap: 0.25rem; padding: 0.0625rem 0.3125rem; margin: -0.0625rem 0 -0.0625rem -0.3125rem; font-size: var(--sc-font-body); font-weight: 600; line-height: 1.33;`
  - `.sc-current-task-header .sc-tt-subheading`: `font-size: var(--sc-font-body); font-weight: 600; color: var(--sc-fg); letter-spacing: 0;`
  - `.sc-current-task-subtitle`, `.sc-side-chat-state`, `.sc-tree-state`, `.sc-current-task-count`, `.sc-tree-action-feedback`: `font-size: var(--sc-font-meta);`
  - `.sc-side-chat-row, .sc-tree-row`: `gap: 0.375rem; font-size: var(--sc-font-body); height: 1.5rem; min-height: 1.5rem; padding: 0.0625rem 0.25rem 0.0625rem 0.3125rem; margin: 0 -0.25rem 0 -0.3125rem;`
  - `.sc-tree-row.sc-tree-current::before`: `top: 0.1875rem; bottom: 0.1875rem;`
  - `.sc-side-chat-main, .sc-tree-title-btn`: `gap: 0.375rem;`
  - `.sc-fork-badge`: `height: 1rem; padding: 0 0.25rem; font-size: var(--sc-font-micro); line-height: 1;`
  - `.sc-divider`: `margin: var(--sc-space-divider) calc(var(--sc-space-block-x) * -1) var(--sc-space-block-y);`
  - `.sc-current-task-steps`: `margin: 0.0625rem 0 0; gap: 0.125rem;`
  - `.sc-current-task-step`: `gap: 0.3125rem; font-size: var(--sc-font-body);`
  - `.sc-step-marker`: `width: 0.75rem; height: 0.75rem;`
  - `.sc-tree-ancestors`: `padding-left: 1.1875rem;`
  - `.sc-tree-ancestors::before`: `left: calc(0.4375rem - 0.75px); bottom: -0.5625rem;`
  - `.sc-tree-ancestor-row`: `min-height: 1.5rem; font-size: var(--sc-font-body);`
  - `.sc-tree-marker-slot`: `width: 0.875rem; height: 0.875rem;`
  - `.sc-tree-provider-icon`: `width: 0.8125rem; height: 0.8125rem; flex: 0 0 0.8125rem;`
  - `.sc-tree-corner-dot, .sc-tree-icon-status`: `width: 0.4375rem; height: 0.4375rem;`
  - `.sc-tree-children`: `padding-left: 1.1875rem;`
  - `.sc-tree-branch::before`: `left: calc(-0.75rem - 0.75px);`
  - `.sc-tree-row + .sc-tree-children > .sc-tree-branch:first-child::before`: `top: -0.1875rem;`
  - `.sc-tree-branch::after`: `left: calc(-0.75rem + 0.75px); top: calc(0.75rem - 0.75px); width: calc(0.4375rem - 0.75px);`
  - `.sc-tree-branch-last::before`: `bottom: calc(100% - 0.75rem - 0.75px);`
  - `.sc-tree-completed-toggle`: `height: 1.5rem; min-height: 1.5rem; margin-left: -0.3125rem; padding-left: 0.3125rem;`
  - `.sc-row-action-btn`: `width: 1.25rem; height: 1.25rem;`
- **Context**:
  - `.sc-ctx-model`: `font-size: var(--sc-font-entity); line-height: 1.25;`
  - `.sc-ctx-usage-text`, `.sc-ctx-summary`, `.sc-ctx-detail-val`, `.sc-ctx-deferred-caption`: `font-size: var(--sc-font-meta);`
  - `.sc-ctx-detail-row`: `font-size: var(--sc-font-body);`
  - `.sc-ctx-breakdown`: `gap: 0.125rem; padding-top: 0.25rem;`
- **AI Provider**:
  - `.sc-quota .sc-meter-row`: `grid-template-columns: 6.25rem minmax(2.5rem, 1fr) auto; column-gap: 0.375rem;`
  - `.sc-quota-provider`: `font-size: var(--sc-font-entity); line-height: 1.25;`
  - `.sc-quota-account`, `.sc-quota-footnote`, `.sc-quota-reset-credits`: `font-size: var(--sc-font-meta);` (keep soft blur margin/padding for `.sc-quota-identity` and `.sc-quota-account`)
- **Host**:
  - `.sc-host-name`: `font-size: var(--sc-font-entity); line-height: 1.25;`
  - `.sc-host-chip`: `font-size: var(--sc-font-meta);`
  - `.sc-machine .sc-meter-row, .sc-host .sc-meter-row`: `grid-template-columns: 3.25rem minmax(2.5rem, 1fr) minmax(7.5rem, auto); column-gap: 0.4375rem;`

---

### Task 3: Proportional Icon Sizing in Panel Views and Manifest Version Bump

**Files:**
- Modify: `src/blocks/tasks-and-threads/view.ts:178,284,316,396,445`
- Modify: `src/blocks/issues-and-prs/view.ts:270,404`
- Modify: `src/blocks/machine/view.ts:813`
- Modify: `src/blocks/context/view.ts:336`
- Modify: `orca-plugin.json:8`

**Interfaces:**
- Consumes: `createProviderIcon` and `createUiIcon` from `src/panel/components/icons.ts` (signatures unchanged).
- Produces: Proportional SVG `width`/`height` attributes matching the 24 px thread row, 20 px icon button, and 18 px badge geometry; manifest `version: "2026.1230.1"`.

- [x] **Step 1: Update icon dimensions in the 4 view files**

  - `src/blocks/tasks-and-threads/view.ts`:
    - `createProviderIcon(doc, agent, 13, 'sc-tree-provider-icon')` (was `15`)
    - `createUiIcon(doc, 'play', 12)` and `createUiIcon(doc, 'plus-square', 12)` (were `13`)
    - `createUiIcon(doc, state.currentTaskExpanded ? 'chevron-down' : 'chevron-right', 11)` (was `12`)
    - `createUiIcon(doc, STEP_STATUS_ICONS[step.status], 11)` (was `12`)
  - `src/blocks/issues-and-prs/view.ts`:
    - `createUiIcon(doc, iconName, 11, 'sc-ip-icon')` (was `12`)
    - `createUiIcon(doc, ciInfo.icon, 11, 'sc-ip-ci-icon')` (was `12`)
  - `src/blocks/machine/view.ts`:
    - `createUiIcon(doc, 'bar-chart', 13)` (was `14`)
  - `src/blocks/context/view.ts`:
    - `createUiIcon(doc, expanded ? 'chevron-down' : 'chevron-right', 11)` (was `12`)
  - Keep `src/blocks/quota/view.ts` `createProviderIcon(doc, provider.providerKey, 16)` unchanged (`13px` entity header).

- [x] **Step 2: Bump `orca-plugin.json` version**

  - Set `"version": "2026.1230.1"` in `orca-plugin.json`.

- [x] **Step 3: Run full verification suite and headless Chromium visual verification**

  - Run:
    - `npm run typecheck`
    - `npm run validate`
    - `npm test`
    - `<docs-manager-skill>/scripts/check_docs.py --structure docs`
    - Public-boundary scan across `git diff origin/main..HEAD`
  - Render Dark and Light real-panel visual previews (via headless Chrome in the session scratch directory, zero temporary files left in repo) at both `280px` and `320px` sidebar widths, assert real DOM geometry (`scrollWidth <= clientWidth` with zero clipping/overflow on `.sc-ip-badge`, `.sc-quota .sc-meter-row`, `.sc-host .sc-meter-row`, `13×13` `.sc-tree-provider-icon`, dead-centered `.sc-ip-toolbar`, and symmetric `Current Task` centering), and visually inspect the rendered PNG screenshots in both themes.

- [x] **Step 4: Archive completed plan and verify commit metadata before code review and PR**

  - Move `docs/plans/2026-12-30-orca-sidebar-typography-spacing.md` to `docs/plans/_archive/2026-12-30-orca-sidebar-typography-spacing.md`, set `status: completed`, update its relative `Design:` links to `../../designs/...`, re-run `<docs-manager-skill>/scripts/check_docs.py --structure docs`, commit cleanly, and verify `orca plugin release-entry . --json` on the frozen `HEAD` commit (`version: "2026.1230.1"`).

- [ ] **Step 5: Load locally on host Orca after Tier 2 code review and formal PR**

  - Run `orca plugin dev load . --json` (and approve if prompted for version fingerprint change only with identical capabilities) and verify the panel runs cleanly in Orca so the user can inspect the live result immediately.

---

## 执行批次

- **Batch 1（主代理串行执行：Task 1 → Task 2 → Task 3）**：本次改动高度集中于单一核心样式表 `src/panel/styles.css` 与 4 个视图文件中各 1–5 处强耦合的图标尺寸（加上 1 份 CSS/几何回归单测和清单版本号更新），不存在可拆分且无写入冲突的独立大模块；拆给并行 worker 会产生样式与测试契约耦合且派发/回收成本高于直接实施，因此保持单批串行执行并由主代理统一完成全部自动化校验与无头 Chrome 视觉自审。
