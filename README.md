<p align="center">
  <img src="icon.png" alt="Orca Summary Card icon" width="88" height="88" />
</p>

<h1 align="center">Orca Summary Card</h1>

<p align="center">
  <b>Every agent, branch, PR, and quota — at a glance.</b><br />
  See which workspaces need you and which AI quota is running low, even with the sidebar closed.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2FGilbertzzzZZ%2Forca-summary-card%2Fmain%2Forca-plugin.json&query=%24.version&label=version&color=27272a&labelColor=18181b" alt="Version" />
  <img src="https://img.shields.io/badge/Orca-%E2%89%A51.4.302-27272a?labelColor=18181b" alt="Orca >= 1.4.302" />
  <a href="https://github.com/GilbertzzzZZ/orca-summary-card/stargazers"><img src="https://img.shields.io/github/stars/GilbertzzzZZ/orca-summary-card?style=flat&color=27272a&labelColor=18181b" alt="GitHub Stars" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-27272a?labelColor=18181b" alt="MIT License" /></a>
</p>

```sh
orca plugin install GilbertzzzZZ/orca-summary-card
```

<p align="center">
  <sub>
    Orca displays every requested permission before first run — approve once, and you're set.<br />
    Optional: install &amp; sign in to <a href="https://cli.github.com/"><code>gh</code></a> for GitHub PR, comment &amp; CI status.
  </sub>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/_assets/hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/_assets/hero-light.png" />
    <img src="docs/_assets/hero-dark.png" alt="Orca Summary Card docked inside Orca sidebar and status bar" width="100%" />
  </picture>
</p>

<p align="center">
  <sub>Read-only background polling &nbsp;·&nbsp; Zero third-party telemetry &nbsp;·&nbsp; Acts only when you click</sub>
</p>

---

## Why Summary Card?

<table>
  <tr>
    <td width="33%" valign="top">
      <h3>Know who needs you</h3>
      Live status dots across every thread — forks, subagents, and orchestrated workers — plus an always-on Status Bar badge (<code>Quota 78% · Waiting 1</code>) so you instantly spot blocked agents across workspaces.
    </td>
    <td width="33%" valign="top">
      <h3>Ship without tab-hopping</h3>
      Multi-repo branches, ahead/behind counts, diff stats, branch PR badges with live CI icons, and unread GitHub comments in one sidebar. Click the Git summary to jump straight into Source Control.
    </td>
    <td width="33%" valign="top">
      <h3>Never hit a wall mid-run</h3>
      Track context window fill with its auto-compact threshold marker, <code>5H / 7D</code> quotas across all 14 Orca-supported providers, and live CPU, GPU, memory &amp; disk trends up to 28 days.
    </td>
  </tr>
</table>

| Without Summary Card | With Summary Card |
| --- | --- |
| Click through 5 workspaces to see which agent stopped | Live status dot per thread + `Waiting N` pinned in the Status Bar |
| Switch to GitHub to check PR CI status and new comments | PR badge, CI icon, comment count & unread `+N*` right in the sidebar |
| Run `git status` across multi-repo task folders | Primary & additional repos with ahead/behind, file flags & `+add -del` |
| Hit a 5-hour quota wall or silent auto-compact mid-task | Tightest quota pinned in Status Bar + auto-compact tick on Context bar |
| Guess why your machine or remote build box feels sluggish | Live CPU, GPU, RAM & Disk meters with interactive 10m–28d trend charts |

---

## Crafted for Daily Flow

Every block is isolated behind its own fault boundary so a slow Git repo or offline CLI never stalls the rest of the card.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/_assets/interactions-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/_assets/interactions-light.png" />
    <img src="docs/_assets/interactions-dark.png" alt="Interactive host trends, always-on status bar tooltip, privacy-first blurred quotas, and one-click thread actions" width="100%" />
  </picture>
</p>

- **Interactive Host Trends**: Click any meter (`CPU`, `GPU`, `Memory`, `Disk`) or the chart icon to expand 68 px history curves from `10m` to `28d` with hover crosshair readouts and sleep-gap handling.
- **Always-On Status Bar**: Keeps the tightest remaining quota and waiting-reply workspace list one hover away — even while the sidebar is closed — and toggles the panel with a single click.
- **Privacy-First Quotas**: Supports all 14 Orca AI providers with `Remaining` / `Used` mode switching; account handles stay blurred by default and reveal only when clicked while hovered.
- **One-Click Thread Actions**: Jump straight to any open chat in the workspace Thread Tree, or hover any thread to resume it in a new terminal or a new Git worktree.

---

## Native Dark & Light Themes

Styled strictly from Orca's live `--orca-*` theme tokens and interface font stack, with flat borderless dividers that blend seamlessly into Orca's native sidebar.

<p align="center">
  <img src="docs/_assets/themes-showcase.png" alt="Orca Summary Card in native Dark and Light themes" width="100%" />
</p>

---

## Paired Remote Hosts — Zero Remote Install

Focus any workspace on a paired remote Orca server and Summary Card automatically adapts through Orca's native environment channel — showing remote repos, active threads, linked PRs, and live remote host cores, load & memory without installing the plugin on the remote machine. Install Summary Card on the paired remote Orca desktop too to automatically unlock full remote chip specs, CPU, GPU, memory, disk & live trend charts over Orca's pairing channel with zero SSH.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/_assets/remote-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/_assets/remote-light.png" />
    <img src="docs/_assets/remote-dark.png" alt="Orca Summary Card auto-adaptive paired remote host view" width="100%" />
  </picture>
</p>

---

<details>
<summary><b>Permissions, data flow &amp; privacy</b></summary>

<br />

Summary Card runs as a local Orca `trusted-worker` plugin. Background polling is strictly read-only, while explicit user clicks can invoke Orca workspace and agent actions (focusing terminals, opening Source Control, resuming sessions, or creating a resume worktree). **Zero third-party telemetry is ever sent.**

### Declared Orca Capabilities

| Capability | Why it is requested |
| --- | --- |
| `workspace:read` | Read active workspace metadata, repository list, and agent status changes. |
| `workspace:write` | Focus open terminals and run allowlisted Orca UI commands (such as opening Source Control or Tasks). |
| `workspace:create` | Support the `Resume in New Worktree` action from the Thread Tree. |
| `agent:read` | Subscribe to live agent status updates for Thread Tree and Status Bar badges. |
| `agent:launch` | Support `Resume in New Terminal` and `Resume in New Worktree` actions. |
| `storage:own` | Persist private plugin caches inside Orca's `plugins-data/` directory. |

### Local Reads, Network Calls, Refresh Cadence & Caches

- **Local SQLite & Git**: Opens Orca's local databases (`profile-state.db`, `agent-session-domain.db`, `orchestration.db`) strictly with `readOnly: true`, bounded row/byte limits, and no WAL sidecar writes; local Git commands run with `GIT_OPTIONAL_LOCKS=0` and never perform network fetches.
- **GitHub & provider quota queries**: When local `gh` CLI is installed and authenticated, `Issues & PRs` and branch PR badges query GitHub via batched `gh api graphql` calls (falling back cleanly offline). Refreshing `AI Provider` invokes Orca's `orca account list` CLI, which may prompt Orca to refresh usage from your signed-in provider accounts.
- **Background cadence when sidebar is hidden**: Closing the sidebar pauses polling for `Workspace Repos`, `Tasks & Threads`, `Issues & PRs`, and `Context` (and stops all remote CLI queries); `Host` keeps 5 s local sampling while active and steps down to 60 s after 5 min idle to preserve multi-day history and remote beacons; `AI Provider` and `Status Bar` stay active to keep the bottom bar accurate.
- **Private plugin storage**: Stores branch PR caches, GitHub Issue unread comment baselines, additional-repo collapse preferences, UI display preferences (quota mode and host trend range), and 3-tier host resource history (`10m`–`28d`) locally via Orca's plugin storage API.

</details>

<details>
<summary><b>Updating &amp; uninstalling</b></summary>

<br />

Orca registers GitHub plugins under the lowercase key `<owner>.<id>` (`gilbertzzzzz.summary-card`):

```sh
# update Summary Card to the latest release tag
orca plugin update gilbertzzzzz.summary-card

# or update all installed plugins
orca plugin update --all

# uninstall and clear private plugin storage
orca plugin uninstall gilbertzzzzz.summary-card
```

Upgrades from the same repository that add no new capabilities, execution level, commands, shortcuts, or panels keep their existing approval automatically.

</details>

<details>
<summary><b>Architecture, local development &amp; documentation</b></summary>

<br />

Summary Card uses Orca's native **zero-build TypeScript** architecture (`orca-plugin.json` points directly to `src/worker/index.ts` and `src/panel/index.ts` with no committed build artifacts):

- `src/core/`: Context bus, per-block fault isolator (timeouts, backoff, payload caps), dual-frequency scheduler, read-only SQLite/CLI helpers, paired remote workspace resolver, and shared GitHub cache.
- `src/blocks/`: 7 isolated blocks (`6` sidebar panel views + `1` native status bar controller), each with its own collector, contract types, and fault isolation (plus a dedicated panel view and DOM error boundary for the 6 sidebar blocks).
- `src/panel/` & `src/worker/`: Lightweight native-DOM panel shell styled from Orca `--orca-*` tokens plus a single worker entry point.

### Fresh-Clone Setup & Verification

```sh
npm ci
npm run types
npm run typecheck
npm run validate
npm test
```

### Local Development in Orca

```sh
orca plugin dev load .
# first load for a trusted-worker folder prompts for approval (run the printed --approve command)
# after code edits:
orca plugin dev reload .
```

### Internal Documentation

- Repository rules, architecture & public boundary: [AGENTS.md](AGENTS.md)
- Overall design & 7-block index: [Summary Card Design](docs/designs/summary-card.md)
- Cross-block UI specification & interaction matrix: [UI & Interaction Design](docs/designs/ui-and-interaction.md)
- Orca plugin capability research: [Plugin Research Notes](docs/references/orca-plugin-research.md)

</details>

---

<p align="center">
  <sub>MIT License · Built for <a href="https://github.com/stablyai/orca">Orca</a></sub>
</p>
