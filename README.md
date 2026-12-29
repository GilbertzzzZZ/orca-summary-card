<p align="center">
  <img src="icon.png" alt="Orca Summary Card icon" width="96" height="96" />
</p>

<h1 align="center">Orca Summary Card</h1>

<p align="center">
  One compact sidebar card and status bar for <a href="https://github.com/stablyai/orca">Orca</a> — aggregating workspace repositories, thread tree &amp; tasks, linked Issues &amp; PRs, context window usage, AI provider quotas, and host vitals in real time.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Orca-%3E%3D1.4.302-171717.svg" alt="Orca >= 1.4.302" />
  <img src="https://img.shields.io/badge/TypeScript-zero--build-3178c6.svg" alt="Zero-build TypeScript" />
</p>

---

## Preview

### Dark & Light Themes

<table>
  <tr>
    <th align="center">Dark Theme (with Host CPU Trend)</th>
    <th align="center">Light Theme</th>
  </tr>
  <tr>
    <td valign="top" align="center">
      <img src="docs/_assets/sidebar-dark.png" alt="Orca Summary Card dark theme sidebar" width="360" />
    </td>
    <td valign="top" align="center">
      <img src="docs/_assets/sidebar-light.png" alt="Orca Summary Card light theme sidebar" width="360" />
    </td>
  </tr>
</table>

### Paired Remote Workspaces

When you focus a workspace on a paired remote Orca host, Summary Card uses the same unified pipeline to display every metric Orca provides remotely and quietly omits local-only blocks (`Context`, `AI Provider`, local Git diff, and local host trend history).

<p align="center">
  <img src="docs/_assets/remote-workspace-dark.png" alt="Orca Summary Card paired remote workspace view" width="360" />
</p>

---

## Features

- **Workspace Repos**: Shows the active workspace and chat title, primary and collapsible additional repositories, copyable branch names, branch PR badges with optional CI status icons, and a single clickable Git summary control (ahead/behind counts, working-tree file flags, and `+add / -del` line diffs) that opens Orca's native Source Control view.
- **Tasks & Threads**: Renders a unified workspace `Thread Tree` anchored at L1 roots (including orchestrated child threads, `Fork` branches, in-session subagents, and sibling chats with provider icons, corner status dots, focus actions, and resume controls) plus a compact `Current Task` checklist showing the active step when collapsed.
- **Issues & PRs**: Combines Orca-linked references with branch PRs discovered via shared GitHub GraphQL caching, ordered by creation time with open items expanded, closed/merged items folded (retaining the latest closed item when none are open), comment counters, unread badges, and semantic CI icons.
- **Context**: Reads Orca's local session database to track the active conversation's token window, model and reasoning effort, auto-compact threshold marker, and expandable token breakdowns.
- **AI Provider**: Displays active provider usage windows (`5H` / `7D`) and reset countdowns using native Orca provider icons, a `Remaining` / `Used` toggle, and a privacy-blurred account handle (click to reveal while hovered).
- **Host**: Reports host name, chip summary, and live `CPU`, `GPU`, `Memory`, and `Disk` meters with expandable interactive 68 px trend charts (`10m` to `28d` across 3-tier persisted buckets and sleep-gap handling). On paired remote hosts, displays host name, CPU core count, 1-minute load average, and live memory usage.
- **Status Bar**: Keeps the tightest remaining quota and waiting-reply count visible in Orca's bottom status bar, with one click to toggle the sidebar.

---

## Installation

### From GitHub (Recommended)

```sh
orca plugin install GilbertzzzZZ/orca-summary-card
```

Because Summary Card runs an out-of-process `trusted-worker` to read workspace state and local diagnostics, the first install exits with code `3` (`approval_required`) and prints the exact `--approve <fingerprint>` command after listing every requested permission. Re-run the printed command once you review the grants.

### Updating & Uninstalling

Orca registers GitHub plugins under the lowercase key `<owner>.<id>` (`gilbertzzzzz.summary-card`):

```sh
orca plugin update gilbertzzzzz.summary-card
# or update all installed plugins:
orca plugin update --all

# remove the plugin and its private storage:
orca plugin uninstall gilbertzzzzz.summary-card
```

Upgrades from the same repository that add no new capabilities, execution level, commands, shortcuts, or panels keep their existing approval automatically.

---

## Permissions, Data Flow & Privacy

Summary Card runs as a local Orca `trusted-worker` plugin: background polling is strictly read-only, while explicit user clicks can invoke Orca workspace and agent actions (such as focusing terminals, resuming sessions, or creating a resume worktree). The plugin sends **zero third-party telemetry**.

### Declared Orca Capabilities

| Capability | Why it is requested |
| --- | --- |
| `workspace:read` | Read active workspace metadata, repository list, and agent status changes. |
| `workspace:write` | Focus open terminals and run allowlisted Orca UI commands (such as opening Source Control or Tasks). |
| `workspace:create` | Support the `Resume in New Worktree` action from the Thread Tree. |
| `agent:read` | Subscribe to live agent status updates for Thread Tree and Status Bar badges. |
| `agent:launch` | Support `Resume in New Terminal` and `Resume in New Worktree` actions. |
| `storage:own` | Persist private plugin caches inside Orca's `plugins-data/` directory. |

### Local Reads, Network Calls & Caches

- **Local SQLite & Git**: Opens Orca's local databases (`profile-state.db`, `agent-session-domain.db`, `orchestration.db`) strictly with `readOnly: true`, bounded row/byte limits, and no WAL sidecar writes; local Git commands run with `GIT_OPTIONAL_LOCKS=0` and never perform network fetches.
- **GitHub & provider quota queries**: When local `gh` CLI is installed and authenticated, `Issues & PRs` and branch PR badges query GitHub via batched `gh api graphql` calls (falling back cleanly offline). Refreshing `AI Provider` invokes Orca's `orca account list` CLI, which may prompt Orca to refresh usage from your signed-in provider accounts.
- **Private plugin storage**: Stores branch PR caches, GitHub Issue unread comment baselines, additional-repo collapse preferences, UI display preferences (quota mode and host trend range), and 3-tier host resource history (`10m`–`28d`) locally via Orca's plugin storage API.
- **UI privacy**: Provider account labels are blurred by default and only revealed on explicit click while hovered; no external analytics, crash reporting, or unrelated remote services are ever contacted.

---

## Architecture & Development

Summary Card uses Orca's native **zero-build TypeScript** plugin architecture (`orca-plugin.json` points directly to `src/worker/index.ts` and `src/panel/index.ts`, requiring no build artifacts in Git):

- `src/core/`: Context bus, per-block fault isolator (timeouts, backoff, payload caps), dual-frequency scheduler with `whenHidden: "close"` suspension, read-only SQLite/CLI helpers, paired remote workspace resolver, and shared GitHub cache.
- `src/blocks/`: 7 isolated blocks (6 sidebar panel views + 1 native status bar controller), each with its own collector, contract types, and fault isolation (plus a dedicated panel view and DOM error boundary for the 6 sidebar blocks).
- `src/panel/` & `src/worker/`: Lightweight native-DOM panel shell styled strictly from Orca `--orca-*` theme variables plus a single worker entry point.

### Local Setup & Verification

On a fresh clone, install dev dependencies and generate Orca's local type definitions before running typecheck:

```sh
npm ci
npm run types
npm run typecheck
npm run validate
npm test
```

### Loading Locally in Orca

```sh
orca plugin dev load .
# first load for a trusted-worker folder requires approval (follow the printed --approve command)
# after code edits:
orca plugin dev reload .
```

---

## Documentation

- Repository principles, architecture, and public boundary: [AGENTS.md](AGENTS.md)
- Overall design and 7-block index: [Summary Card Design](docs/designs/summary-card.md)
- Cross-block UI specification and interaction matrix: [UI & Interaction Design](docs/designs/ui-and-interaction.md)
- Orca plugin capability research: [Plugin Research Notes](docs/references/orca-plugin-research.md)
- License: [MIT](LICENSE)
