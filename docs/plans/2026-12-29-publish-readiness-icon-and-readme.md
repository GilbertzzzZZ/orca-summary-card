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
   - Static square PNG (`256×256` px, `<= 256 KB`, target `< 30 KB`) at repository root (`icon.png`).
   - Minimal, high-contrast layered-card vector emblem aligned with Orca's native `layers` sidebar aesthetic, legible at both 24 px list scale and 256 px showcase scale.
   - Rasterized cleanly via a temporary scratch script outside the repository (no one-off build scripts committed to the repo).
2. **Manifest metadata, repo hygiene & typo cleanup (`orca-plugin.json`, `.gitignore`, `AGENTS.md`, audited strings)**:
   - Update `orca-plugin.json`:
     - Set `"version": "2026.1229.5"`.
     - Refresh `"description"` to accurately cover all 7 blocks plus paired remote host vitals (`"Compact Orca sidebar card and status bar aggregating workspace repos, thread tree and tasks, linked issues and PRs, context window, AI provider quotas, and host vitals."`).
     - Add `"icon": "icon.png"`, `"author": { "name": "GilbertzzzZZ", "url": "https://github.com/GilbertzzzZZ" }`, `"repository": "https://github.com/GilbertzzzZZ/orca-summary-card"`, and `"homepage": "https://github.com/GilbertzzzZZ/orca-summary-card"`.
   - Update `.gitignore` to ignore `.orca/` explicitly alongside `.DS_Store`, `node_modules/`, `.superpowers/`, and `.gstack/`.
   - Sync `AGENTS.md` repository directory tree to include `icon.png` and `docs/_assets/` (explicitly noting public-boundary sanitization for screenshots).
   - Audit English spelling and visible wording across `orca-plugin.json`, `package.json`, `AGENTS.md`, `README.md`, and user-facing strings in `src/` (fixing only genuine typos or stale wording without touching working logic).
3. **Sanitized real-panel screenshots (`docs/_assets/`)**:
   - Render our actual `src/panel/` TypeScript views and `src/panel/styles.css` inside headless Chromium using Orca's authentic Light and Dark CSS variables (`--orca-background`, `--orca-secondary`, `--orca-foreground`, `--orca-muted-foreground`, `--orca-border`, etc.) with 100% synthetic, public-safe fixture data (`orca-summary-card`, `feat/remote-workspace-sync`, `dev-mac · Apple M4 · 10C (4P+6E) / 10G`, synthetic blurred account, public-safe PRs/Issues, multi-level Thread Tree, expanded 68 px CPU trend chart, and paired remote workspace state).
   - Produce 3 Retina PNG images in `docs/_assets/` (each `< 200 KB`, zero personal/company strings):
     - `docs/_assets/sidebar-dark.png`: Full 6-block sidebar in Orca Dark theme (with expanded 68 px Host CPU trend chart).
     - `docs/_assets/sidebar-light.png`: Full 6-block sidebar in Orca Light theme.
     - `docs/_assets/remote-workspace-dark.png`: Paired remote workspace view in Dark theme (showing remote repos, remote Thread Tree, linked PRs, remote Host memory/load, and omitted local-only blocks).
   - Visually inspect `icon.png` and all 3 screenshots with an image reader before proceeding.
4. **English-first `README.md`**:
   - Rewrite `README.md` in crisp, natural English covering:
     - Header with `icon.png`, concise value proposition, Orca requirement (`>=1.4.302`), MIT license, and quick install command.
     - Dark & Light visual showcase table (`docs/_assets/sidebar-dark.png`, `docs/_assets/sidebar-light.png`) plus paired remote workspace preview (`docs/_assets/remote-workspace-dark.png`).
     - Feature overview across all 7 blocks + unified capability-driven remote workspace behavior.
     - Installation, updates, and local development (`orca plugin install`, `orca plugin update`, `orca plugin dev load`, approval expectations for `trusted-worker`).
     - Permissions & privacy table (6 declared Orca capabilities, read-only SQLite / lock-free Git, zero telemetry, blurred account email).
     - Architecture & local verification commands (`npm run typecheck`, `npm run validate`, `npm test`).
     - Documentation links (`AGENTS.md`, `docs/designs/summary-card.md`, `docs/designs/ui-and-interaction.md`, `docs/references/orca-plugin-research.md`, `LICENSE`).

## Out of Scope

- Merging the PR, pushing release tags (`2026-12-29-v5` / `v2026.1229.5`), creating a GitHub Release, or adding the public GitHub `orca-plugin` repository topic (all remain gated on user confirmation after formal PR delivery).
- Changing plugin runtime collectors, IPC contracts, or CSS layout rules (except fixing any verified typo in visible text if discovered during audit).
- Committing any temporary screenshot/icon generator scripts into the repository (all generator scripts stay in conversation scratch space).

## 执行批次

### Batch 1 (Parallel, 2 independent workers with non-overlapping file ownership)

- **Worker 1A — Manifest, Repo Hygiene & Typo Audit**
  - **Owned files**: `orca-plugin.json`, `.gitignore`, `AGENTS.md` (plus any verified visible-text spelling fix in `src/` only if concrete typos are found and reported).
  - **Tasks**:
    1. Update `orca-plugin.json` with `version: "2026.1229.5"`, refreshed `description`, `icon: "icon.png"`, `author`, `repository`, and `homepage`.
    2. Add `.orca/` to `.gitignore`.
    3. Update `AGENTS.md` directory tree to include `icon.png` and `docs/_assets/`.
    4. Run a read-only spelling audit across `orca-plugin.json`, `package.json`, `AGENTS.md`, and visible strings in `src/`, fixing only verified spelling typos.
  - **Constraint**: Do not touch `README.md`, `icon.png`, or `docs/_assets/`; do not run `git commit`.

- **Worker 1B — Icon & Sanitized Real-Panel Screenshots**
  - **Owned files**: `icon.png`, `docs/_assets/sidebar-dark.png`, `docs/_assets/sidebar-light.png`, `docs/_assets/remote-workspace-dark.png`.
  - **Tasks**:
    1. Author a temporary generator script in the session scratch directory (outside the repo) to create a crisp `256×256` static square PNG `icon.png` (`<= 256 KB`) featuring a minimal geometric layered-card emblem suitable for Orca's plugin list and README hero.
    2. Author a temporary headless-Chromium renderer script in the session scratch directory that bundles/loads the real `src/panel/` views and `src/panel/styles.css` with authentic Orca Light and Dark CSS variables and 100% synthetic, public-safe fixture snapshots, capturing `docs/_assets/sidebar-dark.png`, `docs/_assets/sidebar-light.png`, and `docs/_assets/remote-workspace-dark.png`.
    3. Verify PNG dimensions, file sizes (`icon.png` `>= 128×128` square `<= 256 KB`, screenshots crisp and `< 200 KB` each), and ensure zero temporary files remain in the repo.
  - **Constraint**: Do not touch `orca-plugin.json`, `.gitignore`, `AGENTS.md`, `README.md`, or `src/`; do not run `git commit`.

- **Batch 1 Coordinator Verification Gate**:
  1. Visually inspect `icon.png` and all 3 `docs/_assets/*.png` images with `read_file` to confirm aesthetics, layout fidelity, legibility, and zero private/company leaks.
  2. Run `npm run typecheck`, `npm run validate` (confirming `icon.png` passes Orca's official schema & image validator with `valid: true`), `npm test`, and `git diff --check`.
  3. Commit Batch 1 locally on `chore/publish-readiness-icon-readme`.

### Batch 2 (Serial — depends on Batch 1's verified icon, screenshot paths, and manifest metadata)

- **Coordinator (single-file English README & doc verification)**: Keeping Batch 2 serial because it edits only `README.md` (and plan archive metadata right before review), so parallel dispatch overhead would exceed the cost of writing a single cohesive document.
- **Tasks**:
  1. Rewrite `README.md` in crisp, natural English embedding `icon.png` and all 3 `docs/_assets/*.png` previews, with accurate feature overview, install/update instructions, capability/privacy table, development commands, and doc links.
  2. Run full verification: `npm run typecheck`, `npm run validate`, `npm test`, `python3 <docs-manager>/scripts/check_docs.py --structure .`, `git diff --check`, public-boundary grep, and live `orca plugin dev reload . --json` check.
  3. Archive this plan to `docs/plans/_archive/2026-12-29-publish-readiness-icon-and-readme.md` (`status: completed`), commit locally as the frozen baseline for Tier 2 Code & Deliverable Review, resolve any findings, push, and open a formal PR (`Plan: docs/plans/_archive/2026-12-29-publish-readiness-icon-and-readme.md`).

## Acceptance Criteria

1. `icon.png` is a crisp `256×256` static square PNG (`<= 256 KB`), visually verified, and accepted by `orca plugin validate . --json` (`valid: true`, `errors: []`).
2. `orca-plugin.json` includes valid `icon`, `author`, `repository`, `homepage`, updated `description`, and `version: "2026.1229.5"`.
3. `docs/_assets/` contains visually verified, public-safe Dark, Light, and Remote Workspace screenshots rendered from the real `src/panel/` UI with zero company/personal/private identifiers.
4. `README.md` is clear, accurate, English-first, renders all images and relative links cleanly (`check_docs.py --structure .` reports `0 issues`), and matches the actual shipped capabilities.
5. `npm run typecheck`, `npm run validate`, `npm test`, `git diff --check`, public-boundary grep, and live Orca reload all pass cleanly.
6. Both Planning and Code/Deliverables pass Tier 2 read-only external review (Codex + Antigravity).
