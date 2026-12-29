---
status: active
---

# Orca Summary Card Publishing Readiness Plan (Icon, Screenshots, English README, Repo Hygiene)

Design: [Summary Card 整体设计](../designs/summary-card.md)（现有 Design 仍准确描述产品功能与视觉规范；本次为对外上架前的仓库整备，仅同步 [AGENTS.md](../../AGENTS.md) 目录树与公开边界说明，不修改既有产品行为。）

## Global Constraints

- **Process count**: Single existing Orca `trusted-worker` + HTML panel; this PR adds zero runtime processes or new runtime dependencies.
- **User count**: Public GitHub and Orca plugin directory users installing `GilbertzzzZZ/orca-summary-card`.
- **Call / change frequency**: One-time pre-publishing setup; screenshots and README refresh only when user-facing UI or capabilities change materially.
- **Failure cost**: Leaking any company/private repo, personal hostname, email, or absolute path into `docs/_assets/` screenshots or `README.md` violates the public repository boundary; invalid `icon.png` or `orca-plugin.json` metadata breaks `orca plugin validate` and Orca catalog ingestion.

## Goal & Scope

Prepare `GilbertzzzZZ/orca-summary-card` for public Orca plugin directory listing without changing plugin runtime behavior:

1. **Plugin icon (`icon.png`)**:
   - Exact `256×256` px static square PNG (`<= 256 KB`, target `< 30 KB`) at repository root (`icon.png`).
   - Minimal, high-contrast layered-card vector emblem aligned with Orca's native `layers` sidebar aesthetic, legible at both 24 px list scale and 256 px showcase scale.
   - Rasterized cleanly via a temporary scratch script outside the repository using local headless Google Chrome / SVG (no one-off scripts or dependencies committed to the repo).
2. **Manifest metadata, repo hygiene & typo audit (`orca-plugin.json`, `.gitignore`, `AGENTS.md`)**:
   - Update `orca-plugin.json`:
     - Set `"version": "2026.1229.5"`.
     - Refresh `"description"` to accurately cover all 7 blocks plus paired remote host vitals (`"Compact Orca sidebar card and status bar aggregating workspace repos, thread tree and tasks, linked issues and PRs, context window, AI provider quotas, and host vitals."`).
     - Add `"icon": "icon.png"`, `"author": { "name": "GilbertzzzZZ", "url": "https://github.com/GilbertzzzZZ" }`, `"repository": "https://github.com/GilbertzzzZZ/orca-summary-card"`, and `"homepage": "https://github.com/GilbertzzzZZ/orca-summary-card"`.
   - Update `.gitignore` to ignore `.orca/` explicitly alongside `.DS_Store`, `node_modules/`, `.superpowers/`, and `.gstack/`.
   - Sync `AGENTS.md`: add `icon.png`, `LICENSE`, and `docs/_assets/` to the repository directory tree, clarify the 6 panel views + 1 native status bar architecture description, and confirm public-boundary rules explicitly cover `docs/_assets/` screenshots.
   - Run a **read-only** English spelling audit across `orca-plugin.json`, `package.json`, `AGENTS.md`, and visible strings in `src/` and report any concrete typos to the coordinator (without concurrently modifying `src/` during Batch 1).
3. **Sanitized real-panel screenshots (`docs/_assets/`)**:
   - Render our actual `src/panel/index.ts` and `src/panel/styles.css` using the following **Screenshot Harness Contract** (stored strictly in session scratch outside the repository):
     - **Toolchain**: Bundle `src/panel/index.ts` with local `/opt/homebrew/bin/bun build --target=browser` (erasing `import type` `'orca/host'` with zero repo dependencies) and render via local `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` headless + local HTTP server / CDP; verify exact PNG dimensions with `/usr/bin/sips`.
     - **Styles & theme switching**: Copy `src/panel/styles.css` alongside the scratch bundle OR pre-inject `<link rel="stylesheet" data-summary-card-styles="true" ...>` so `ensureStylesheet()` never 404s. Inject authentic Orca Dark (`--orca-background: #0a0a0a`, `--orca-secondary: #262626`, `--orca-foreground: #f0f0f0`, `--orca-muted-foreground: #acacac`, `--orca-border: #ffffff12`, etc.) and Light (`--orca-background: #fff`, `--orca-secondary: #f5f5f5`, `--orca-foreground: #0a0a0a`, `--orca-muted-foreground: #696969`, `--orca-border: #e5e5e5`, etc.) CSS variables, and **explicitly set `<html class="light">` for `sidebar-light.png`** (required by `src/panel/styles.css` `html.light` overrides).
     - **Host bridge mock (installed BEFORE loading the panel bundle)**: Mock `window.orca.plugin.request`, `window.orca.plugin.on`, `window.orca.storage`, and `window.orca.shell.openExternal`:
       - `ui.presence`: MUST return an abort-aware pending `Promise` (never resolve immediately, preventing `PanelShell.runPresenceLoop()` microtask spinning).
       - `snapshot.getAll`: returns fixture snapshots with fixed `runtimeId`, `scopeKey`, `generation`, and `hostLabel`.
       - `host.getHistory`: returns `{ ok: true, runtimeId, scopeKey, generation, hostLabel, diskVolumeKey, history: { range, stepSec, windowSec, startMs, endMs, recordedSec, memTotalBytes, diskTotalBytes, timestamps, cpu: { avg, max }, gpu: { avg, max }, memory: { avg, max }, disk: { avg, max } } }` strictly matching `extractHostHistoryResponse()` in `src/panel/index.ts`.
       - `window.orca.storage.get/set`: returns `'1h'` for `'host.trendRange'`.
     - **Public-safe synthetic fixtures & view state**:
       - Use strictly synthetic public identifiers (`orca-summary-card`, `feat/remote-workspace-sync`, `dev-mac · Apple M4 · 10C (4P+6E) / 10G`, synthetic blurred account `dev@example.com` so CSS blur never masks a real address, public `orca-summary-card` style Issues/PRs, multi-level Thread Tree).
       - For `docs/_assets/sidebar-dark.png`: after initial mount, programmatically click `[data-block-id="machine"] [data-key="cpu"]` and wait for `.sc-trend-svg` to draw before capturing.
       - For `docs/_assets/sidebar-light.png`: render with `<html class="light">` + authentic Light tokens (all 6 visible blocks).
       - For `docs/_assets/remote-workspace-dark.png`: set `workspace-repos` `isRemote: false` (omitted) with `hasLocalGit: false` per repo (so the remote repos render instead of the unpaired fallback banner), `machine` with `state: 'local'`, `isRemoteHost: true`, `supportsHistory: false`, `memory.available: true` (`cpu`/`gpu`/`disk` `available: false`), `chip.summary: '10C'`, `loadAvg: [1.42]`, and `context` / `quota` snapshots set to `status: 'hidden'`.
   - Produce 3 crisp Retina PNG images in `docs/_assets/` (`< 250 KB` each, zero personal/company strings), and visually inspect `icon.png` + all 3 screenshots with `read_file`.
4. **English-first `README.md`**:
   - Rewrite `README.md` in crisp, natural English covering:
     - Header with `icon.png`, concise value proposition, Orca requirement (`>=1.4.302`), MIT license, and quick install command.
     - Dark & Light visual showcase table (`docs/_assets/sidebar-dark.png`, `docs/_assets/sidebar-light.png`) plus paired remote workspace preview (`docs/_assets/remote-workspace-dark.png`).
     - Feature overview across all 7 blocks + unified capability-driven remote workspace behavior.
     - Installation, updates, and local development:
       - `orca plugin install GilbertzzzZZ/orca-summary-card` (explicitly noting first-time `trusted-worker` approval exit code `3` / `--approve <fingerprint>`).
       - `orca plugin update gilbertzzzzz.summary-card` (lowercase `<publisher>.<id>` key) and `orca plugin update --all`.
       - Local dev: `orca plugin dev load .` / `orca plugin dev reload .`.
     - Permissions, data flow & privacy:
       - Transparent table of the 6 declared Orca capabilities.
       - Honest data-flow disclosure: `trusted-worker` runs locally with read-only SQLite + lock-free Git reads, queries GitHub via local authenticated `gh` CLI (`gh api graphql`) for linked Issues/PRs and branch PR badges, persists private caches (branch PRs, issue read state, expanded repo prefs, 3-tier host metric history) in Orca plugin storage, blurs account emails in UI, and sends zero third-party telemetry.
     - Fresh-clone development & verification commands: `npm ci`, `npm run types` (generates `.orca/types/tsconfig.json`), `npm run typecheck`, `npm run validate`, and `npm test`.
     - Documentation links (`AGENTS.md`, `docs/designs/summary-card.md`, `docs/designs/ui-and-interaction.md`, `docs/references/orca-plugin-research.md`, `LICENSE`).

## Out of Scope

- Merging the PR, pushing release tags (`2026-12-29-v5` / `v2026.1229.5`), creating a GitHub Release, or adding the public GitHub `orca-plugin` repository topic (all remain gated on user confirmation after formal PR delivery).
- Adding `cover` (`>= 800×500`) or `screenshots` (`>= 1280×800`) fields to `orca-plugin.json`: narrow sidebar previews live in `docs/_assets/` and `README.md` rather than forcing stretched widescreen crops into manifest metadata.
- Changing plugin runtime collectors, IPC contracts, or CSS layout rules.
- Committing any temporary screenshot/icon generator scripts into the repository (all generator scripts stay in conversation scratch space).

## 执行批次

### Batch 1 (Parallel, 2 independent workers with strict non-overlapping file ownership)

- **Worker 1A — Manifest, Repo Hygiene & Read-Only Typo Audit**
  - **Owned files**: `orca-plugin.json`, `.gitignore`, `AGENTS.md`.
  - **Tasks**:
    1. Update `orca-plugin.json` with `version: "2026.1229.5"`, refreshed `description`, `icon: "icon.png"`, `author`, `repository`, and `homepage`.
    2. Add `.orca/` to `.gitignore`.
    3. Update `AGENTS.md` directory tree (`icon.png`, `LICENSE`, `docs/_assets/`) and clarify the 6 panel views + 1 native status bar architecture sentence.
    4. Run a strictly **read-only** English spelling audit across `orca-plugin.json`, `package.json`, `AGENTS.md`, and visible strings in `src/` and report any findings in the completion message (never editing `src/` or `package.json` concurrently with Worker 1B).
  - **Constraint**: Do not touch `README.md`, `icon.png`, `docs/_assets/`, `package.json`, or `src/`; do not run `git commit`; do not treat `npm run validate` failing on missing `icon.png` as a blocker (validation runs in Coordinator Gate once Worker 1B delivers `icon.png`).

- **Worker 1B — Icon & Sanitized Real-Panel Screenshots**
  - **Owned files**: `icon.png`, `docs/_assets/sidebar-dark.png`, `docs/_assets/sidebar-light.png`, `docs/_assets/remote-workspace-dark.png`.
  - **Tasks**:
    1. Implement the scratch generator script outside the repository to create exact `256×256` px static square PNG `icon.png` (`<= 256 KB`).
    2. Implement the scratch headless-Chromium real-panel screenshot harness strictly following the **Screenshot Harness Contract** in Goal §3 (`bun build` + local Chrome headless + `<html class="light">` + pre-injected stylesheet + abort-aware `ui.presence` + `host.getHistory` + CPU click trigger + remote fixture flags + synthetic `dev@example.com`), producing `docs/_assets/sidebar-dark.png`, `docs/_assets/sidebar-light.png`, and `docs/_assets/remote-workspace-dark.png`.
    3. Verify exact dimensions via `sips` (`icon.png` = `256×256`, `<= 256 KB`), verify zero temporary scripts/files remain inside the repo, and verify rendered text contains zero private/company strings.
  - **Constraint**: Do not touch `orca-plugin.json`, `.gitignore`, `AGENTS.md`, `README.md`, or `src/`; do not run `git commit`.

- **Batch 1 Coordinator Verification Gate**:
  1. Visually inspect `icon.png` and all 3 `docs/_assets/*.png` images with `read_file` to confirm visual quality, light/dark fidelity, expanded CPU trend chart, remote layout, and zero private/company leaks.
  2. If Worker 1A reported any verified user-facing spelling typo in `src/`, fix it centrally and re-capture any affected screenshot before continuing.
  3. Run `npm run typecheck`, `npm run validate` (confirming `icon.png` and updated `orca-plugin.json` return `valid: true`, `errors: []`), `npm test`, and `git diff --check`.
  4. Commit Batch 1 locally on `chore/publish-readiness-icon-readme`.

### Batch 2 (Serial — depends on Batch 1's verified icon, screenshot paths, and manifest metadata)

- **Coordinator (English README, plan archiving & final verification)**: Keeping Batch 2 serial because it authors a single cohesive `README.md` plus archives the plan right before code review, so parallel dispatch overhead would exceed direct execution cost.
- **Tasks**:
  1. Rewrite `README.md` in crisp, natural English embedding `icon.png` and all 3 `docs/_assets/*.png` previews, with accurate install/update commands (`gilbertzzzzz.summary-card`), honest privacy/data-flow disclosure, fresh-clone dev commands (`npm ci` + `npm run types`), and doc links.
  2. Move this plan to `docs/plans/_archive/2026-12-29-publish-readiness-icon-and-readme.md`, set `status: completed`, and update its relative links to `../../designs/summary-card.md` and `../../../AGENTS.md`.
  3. Run full verification **after** archiving: `npm run typecheck`, `npm run validate`, `npm test`, `python3 <docs-manager>/scripts/check_docs.py --structure .` (`0 issues` including archived plan links), `git diff --check`, and public-boundary grep.
  4. Verify whether this worktree is the currently registered Orca dev plugin path (`orca plugin list --json`) and run `orca plugin dev reload . --json` (confirming `version: "2026.1229.5"` and `status: "running"`, or reporting cleanly if approval is prompted).
  5. Freeze commit locally, run Tier 2 read-only deliverable review (Codex + Antigravity), resolve any valid findings, push, and open a formal PR (`Plan: docs/plans/_archive/2026-12-29-publish-readiness-icon-and-readme.md`).

## Acceptance Criteria

1. `icon.png` is an exact `256×256` px static square PNG (`<= 256 KB`), visually verified, and accepted by `orca plugin validate . --json` (`valid: true`, `errors: []`).
2. `orca-plugin.json` includes valid `icon`, `author`, `repository`, `homepage`, updated `description`, and `version: "2026.1229.5"`.
3. `docs/_assets/` contains visually verified, public-safe Dark (with expanded 68 px CPU trend chart), Light (with `html.light` styling), and Remote Workspace screenshots rendered from the real `src/panel/` UI with zero company/personal/private identifiers.
4. `README.md` is clear, accurate, English-first, renders all images and relative links cleanly (`check_docs.py --structure .` reports `0 issues` after archiving the plan), and accurately documents install/update keys, permissions, GitHub CLI queries, local caches, and fresh-clone dev setup.
5. `npm run typecheck`, `npm run validate`, `npm test`, `git diff --check`, public-boundary grep, and live Orca dev reload all pass cleanly.
6. Both Planning and Deliverables pass Tier 2 read-only external review (Codex + Antigravity).
