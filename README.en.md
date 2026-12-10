# twig 🌿

[中文 README](README.md) · English documentation (this file)

<div align="center">
  <img src="assets/logo.svg" alt="twig logo" width="120">
</div>

**twig is a branch-shaped local development workflow framework**: your project is the branch, and the agents sprout and grow lush leaves on it. It plugs a file-driven, gate-checked, evidence-verified workflow into any local coding agent (Kimi Code, Claude Code, etc.) as a **CLI + MCP Server + Web dashboard + desktop app**. **All data stays on the developer's machine** (`~/.twig/twig.db`); archive files live inside each project repository as the authoritative handoff carrier.

**What it solves**: when multiple agents / sessions hand work off to each other, progress, decisions, and verification evidence no longer depend on chat context or a single agent's private memory — repository files are the only shared memory. New features get temporary branches cut from a confirmed base branch, dependent tasks queue automatically, and commits are always made by the developer in person.

> 📣 **Renamed from devguard**: the legacy command, environment variable, and config file names remain compatible during the transition (with deprecation warnings). See "Migrating from devguard" below.

## 5-minute quickstart

```bash
# 1. Deploy (once per machine)
git clone https://github.com/Noblegasesgoo/twig ~/projects/twig && cd twig
npm install && npm run build

# 2. Onboard any project (just say one sentence to the project's agent, or run init manually)
#    Send this in an agent session:
```

> **Onboard twig: please follow the procedure in the twig repo's docs/AGENT-ONBOARDING.md (locate twig on this machine → init → self-check → stage; I will run the commit myself).**

```bash
# Manual equivalent (in the target repo root):
node ~/projects/twig/dist/cli.js init --root .
node ~/projects/twig/dist/cli.js check --root .
```

Once onboarded, every agent session follows the workflow automatically; `twig web` opens the dashboard; see below for the desktop app. Full working conventions (feature branches / dependency queue / handoff checks) are in [docs/AGENT-ONBOARDING.md](docs/AGENT-ONBOARDING.md) — **that file can be pasted to any agent wholesale as a system prompt; it is machine-agnostic**.

> **Both deployment paths work**: clone + build (developers; CLI at `~/projects/twig`); or download the desktop release below (non-developers / no Node.js required — the CLI is bundled inside the `.app` and is auto-discovered by the agent lookup sequence). The "tell the agent to onboard" experience is identical on both paths.

## Interfaces

**Feature dashboard** (`twig web`, default <http://127.0.0.1:8577>): a single-screen overview of all projects — feature status, temporary branches and main-session locks, dependency blockers, unchecked acceptance items, handoff-check trend chart (green = pass / red = fail), one-click self-check / reverse sync / spec upgrade, per-project filtering, light/dark themes (persisted in localStorage; deep-linkable via `?theme=light|dark`), 30-second auto-refresh. Write endpoints are CSRF-guarded: every POST/PUT validates that Origin/Referer points at this server (absent = non-browser client such as curl, allowed; foreign origin = 403), and feature keys pass an allowlist check (letters including CJK / digits / `-` / `_`) to block path-traversal writes.

![Dashboard (dark)](docs/images/dashboard-board.png)

![Dashboard (light)](docs/images/dashboard-light.png)

**Archive files** (dashboard tab, deep-linkable via `#files`): switch projects from a dropdown, browse all process files (spec / dev index / the six-part archive) in a collapsible folder tree, click to load into a monospace editor; saving writes atomically, stages automatically, and refreshes the sync baseline (no drift warnings).

![Archive files](docs/images/dashboard-files.png)

## Desktop app

twig is also a desktop app (Electron shell reusing the same web dashboard) 🖥️.

**Direct download (macOS, GitHub Releases)**:

| Architecture | Download |
| --- | --- |
| Apple Silicon (M series) | [twig-0.9.2-arm64-mac.zip](https://github.com/Noblegasesgoo/twig/releases/latest/download/twig-0.9.2-arm64-mac.zip) |
| Intel | [twig-0.9.2-x64-mac.zip](https://github.com/Noblegasesgoo/twig/releases/latest/download/twig-0.9.2-x64-mac.zip) |

Unzip and drag `twig.app` into Applications. If Gatekeeper blocks it on first launch (unsigned app): right-click the app → Open → Open, or run `xattr -dr com.apple.quarantine /Applications/twig.app`.

**Run from source**:

```bash
npm run desktop        # open as a desktop window (auto-starts / reuses the local server)
npm run dist:mac       # package an unsigned twig.app (release/)
```

The main process only manages the lifecycle (start the twig server, open the window, reap the child process on quit); all business logic stays in the server. `ELECTRON_RUN_AS_NODE` lets the bundled Electron binary act as Node to run the CLI, so **no system Node.js is required**. Single-instance lock (reopening focuses the existing window); if something is already listening on 8577 it reuses that server. electron/electron-builder are optional dependencies — failing to install them does not affect the CLI/MCP core.

## The twig workflow

The standard loop from kickoff to handoff (every step has an equivalent CLI command and MCP tool for agents) 🌳:

**1. Onboard (once per repo, idempotent)** — `init` registers the project → writes `.twig.json` (travels with the repo) → generates `doc/development/` (spec + dev index) → appends the `AGENTS.md` entry → `check` passes with 0 errors = onboarded.

**2. Read before starting** — `get-spec` prints the full currently effective spec; `status` shows all feature states / branches / locks (this is the global broadcast queue every agent must read on startup).

**3. Kickoff registration** — `start-feature`:

- **New feature**: first **confirm the base branch** with the developer, then run
  `start-feature --key <key> --type 新需求 --session <S-xxx> --base <base>`.
  twig cuts a temporary branch **`<base>-<key>`** from the base branch (e.g. `main-奖励配置`; base existence and ref-name validity are both validated; `/` is not used as separator because git forbids a branch `X` and `X/...` coexisting) and takes the main-session lock, setting status to "开发中" (in development). Without `--base` the current branch is used as the base (the output reminds you to confirm first). The developer merges it back personally when done.
- **Other task types** (continuation / change / defect / refactor / verification follow-up): also use `start-feature`, reusing the current branch — registration and lock only.
- **Dependency queue**: `--depends-on a,b` declares dependencies; if any dependency is not "已完成" (done) the feature is registered as "排队中" (queued, exit code 2) and **no branch is cut and no code is changed**. After the developer merges the dependency and you run `update-status --status 已完成`, re-running start-feature unblocks it.

**4. During development** — `record-decision` appends a decision record (options / rationale / impact, written through to repo files + registered in the local DB); `update-status` transitions status (待澄清/待确认/开发中/验证中/阻塞/已完成).

**5. Before handoff** — `append-session` appends a session record (goal / actions / verification / handoff); `check` must pass (exit 0); explicitly `git add` the paths relevant to your task. **Commit / push / merge are always executed by the developer in person.**

Self-check coverage (`check` / `check_handoff`, hard errors + heuristic warnings): spec file exists, dev index exists, the six-part archive is complete for every feature, index↔directory consistency in both directions, archive .md files explicitly staged; warnings: acceptance items "checked but containing negative wording" heuristic, drift detection for archive files modified outside twig (run `sync` to rebuild the baseline after manual edits), unchecked acceptance items on M/L-level features, and zombie-lock hints for locks held past the threshold (24h by default, overridable via `staleLockHours` in `.twig.json`); evidence: configured `qualityCommands` that were never executed → warn, a failed latest quality run → **error** (exit codes are objective evidence).

## CLI reference

With a global install (`npm i -g`) the command is `twig`; from source use `node <twig>/dist/cli.js`; the desktop app bundles a `twig-cli` wrapper — all three are fully equivalent. Running without arguments starts the stdio MCP server (same as `serve`).

| Command | Description |
| --- | --- |
| `init --root <path>` | Onboard a repo: register project, write `.twig.json`, seed spec, generate dev index, append AGENTS.md entry (idempotent). **Re-running init after moving machines restores the global queue**: feature keys missing from the DB are backfilled from the `features/` directory and dev index (existing DB records are never touched). Optional `--name` `--archive-root` (default `doc/development`) `--spec-file` `--no-agents-md` |
| `check --root <path>` | Handoff self-check, exit 1 = has errors (same command for CI gates); `--with-quality` also runs quality commands first (off by default to keep the check fast) |
| `run-quality --root <path>` | Run each command in `.twig.json`'s `qualityCommands` (shell commands, run at repo root, 10-minute per-command timeout by default, tunable via `qualityTimeoutSeconds`); records exit codes and output tails into the local DB; prints "not configured" without error when empty; exit 1 on any failure |
| `update-checklist --key <k>` | Structured acceptance-checklist write-back: `--check`/`--uncheck` by item number (1-based) or text match (ambiguous fuzzy matches error out listing candidates), `--append` adds new items; writes through to the file and refreshes the sync baseline |
| `status` | Overview of all registered projects and feature states |
| `get-spec --root <path>` | Print the full currently effective spec (with version) |
| `start-feature --key <k> --type <t> --session <S-xxx>` | Kickoff: for new features cut `<base>-<key>` from `--base` + main-session lock; `--depends-on` comma-separated; exit code 2 when queued |
| `update-status --key <k> --status <s>` | Update feature status and main session; optional `--title` |
| `append-session --key <k> --title <t> --content <md> --started-at <ISO>` | Append a session record (written through to repo files + local DB); optional `--ended-at` |
| `record-decision --key <k> --title <t> --body <md>` | Append a decision record |
| `lock acquire\|release --key <k> --session <S-xxx>` | Main-session lock; `release --force` when the holder is unreachable (explain in a session record afterwards) |
| `sync --root <path>` | Reverse sync: rebuild archive hash baselines (basis of drift detection in check) |
| `diff-spec --root <path> [--from v1] [--to v2]` | Line-level diff of spec versions (earliest vs latest when versions omitted) |
| `upgrade-spec --root <path> [--all] [--to v] [--force]` | Spec upgrade assistant: bump the built-in template into `spec_versions` + materialize over the repo spec file + auto-append a decision record with a diff summary (single file `features/规范升级/决策记录.md`, no six-piece suite); zero writes ("already up to date") when the template is unchanged; `--to` must be greater than the current version (downgrade / overwriting a historical version rejected); when the on-disk spec file has local edits the upgrade is refused unless `--force`, which overwrites and notes the override in the decision record; projects whose directory is missing are skipped (never resurrects the directory tree); `--all` upgrades every registered project (per-project success/failure, missing-directory called out separately, summary report) |
| `web [--port 8577] [--host 127.0.0.1]` | Web dashboard (self-check / sync / spec-upgrade / kickoff / status transitions) |
| `serve` | stdio MCP server (default command) |

## MCP client registration

Kimi Code (`~/.kimi-code/config.toml` or project config):

```toml
[[mcp_servers]]
name = "twig"
command = "node"
args = ["/path/to/twig/dist/index.js"]
```

Claude Code: `.mcp.json`

```json
{
  "mcpServers": {
    "twig": {
      "command": "node",
      "args": ["/path/to/twig/dist/index.js"]
    }
  }
}
```

## Tools available to agents (15)

| Tool | Description |
| --- | --- |
| `get_spec` | Full currently effective spec (with version) — required reading before any task |
| `start_feature` | **Kickoff (new-feature branch rule)**: cut `<base>-<key>` from the confirmed base branch (`base`, default current) + main-session lock; `depends_on` queues automatically when a dependency is not done |
| `list_features` / `get_feature_state` | Feature list / full state of one feature (branch, task type, dependency & queue status, lock holder) — this is the global broadcast every agent reads on startup |
| `append_session` | Append a session record (written through to repo files + local DB) |
| `record_decision` | Append a decision record (options / rationale / impact) |
| `check_handoff` | Handoff self-check: spec exists, six-part archive complete, index↔directory consistent, archives staged, drift detection, quality-run evidence, unchecked items on M/L features |
| `update_feature_status` | Update feature status and main session (agent marks "已完成" after the developer merges) |
| `update_checklist` | Check/uncheck/append acceptance items, written through to `验收清单.md` with the sync baseline refreshed (ambiguous fuzzy text matches error out listing candidates) |
| `run_quality` | Execute `.twig.json`'s `qualityCommands`; results (command / exit code / output tail) go into the local DB, the check report, and dashboard trends |
| `sync_files` | Reverse sync: rebuild hash baselines after manually editing archive files |
| `acquire_lock` / `release_lock` | Main-session lock: one session per feature at a time; `force` as fallback |
| `diff_spec` | Line-level diff between any two spec versions |
| `upgrade_spec` | Spec upgrade assistant (roll out "templates first" in batches): bump the built-in template into `spec_versions` + materialize over the repo spec + auto-append a decision record with a section/item-level diff summary (single file `features/规范升级/决策记录.md`, no six-piece suite, never appears in the feature queue/board); idempotent "already up to date" when the template is unchanged; `to_version` must be greater than the current version (downgrade / overwriting a historical version rejected); when the on-disk spec has local edits the upgrade is refused unless `force=true`, which overwrites and notes the override in the decision record; projects whose directory is missing are skipped; `all=true` upgrades every registered project (missing-directory called out separately) |

> **The developer owns commits**: twig and agents only ever run `git add` (staging) and **never run `git commit` / `push` / merge** — commit messages are written by the developer. This is a design constraint, not a temporary convention.

## Design principles

1. **Seamless onboarding**: onboarding a project = running `twig init` once in that repo (writes `.twig.json` + appends the `AGENTS.md` entry). Zero agent-side configuration changes.
2. **Repository files are authoritative**: the six-part archive (feature contract / current progress / requirements & design / decision log / session log / acceptance checklist) travels with Git — reviewable and offline-capable; the twig DB provides versioning, indexing, and validation, and every write goes through to files (append-only, history is never rewritten).
3. **New-feature branch rule + global broadcast + dependency queue**: new features cut a `<base>-<key>` temporary branch from a developer-confirmed base via `start_feature` with the main-session lock; every agent reads the central queue (list_features) on startup, which is the broadcast; `depends_on` queues sequential tasks automatically.
4. **The developer owns commits**: twig and agents only maintain the staging area — never commit/push/merge.
5. **Maintainable, fast iteration**: strict layering `mcp/web (protocol) → services (business) → storage (SQL) → domain (pure types)`; all SQL lives in `src/storage/repositories.ts`; templates live in `templates/`. Adding a capability = one service method + registering one CLI command / MCP tool / HTTP route.
6. **Degradable**: when the service is down, agents read the repo archive files directly and backfill registration after recovery — twig is an enhancement, not a hard dependency.

## Where data lives

| Data | Location |
| --- | --- |
| twig local DB (project registry, feature/session/decision indexes, spec versions, sync baselines, locks, check history) | `~/.twig/twig.db` (single SQLite file, WAL; override directory with env var `TWIG_HOME`) |
| Project config (path mapping) | `.twig.json` in each repo (travels with the repo) |
| Spec & archive authoritative carriers | Markdown files under `doc/development/` (default archive_root) in each repo |

Backup = copy the `~/.twig/` directory; moving machines = copy it wholesale + each repo's `.twig.json` is already in the repo + re-run `twig init` in each repo (backfills DB feature records from the `features/` directory and dev index; existing DB records are untouched).

## Migrating from devguard 🔁

This project was formerly named **devguard**. After the rename to twig, legacy usage remains compatible during the transition:

| Old | New | Compatibility behavior |
| --- | --- | --- |
| Command `devguard` | `twig` | Use `twig` after reinstalling the global package; an old global `devguard` binary still points to the same CLI |
| Env var `DEVGUARD_HOME` | `TWIG_HOME` | The old variable still takes effect, with a deprecation warning on stderr |
| Config file `.devguard.json` | `.twig.json` | The old file is still read (deprecation warning); `twig init` renames it to `.twig.json` automatically |
| Local DB `~/.devguard/devguard.db` | `~/.twig/twig.db` | Migrated automatically by a full copy on first launch (only when the data dir is the default and `TWIG_HOME`/`DEVGUARD_HOME` is not explicitly set; old file kept; delete `~/.devguard` yourself once verified) |
| Desktop `devguard.app` / `devguard-cli` | `twig.app` / `twig-cli` | Download the new release and replace |

## Repository layout

```text
assets/
└── logo.svg                 # twig brand mark (branch + sprout; build/icon.icns is generated from it)
src/
├── index.ts / cli.ts        # MCP stdio entry / CLI (commander, 14 subcommands, defaults to serve)
├── version.ts               # package.json version lookup (shared by CLI --version and the MCP server declaration, always in sync with the package)
├── domain/types.ts          # pure types + task type / six-part archive constants
├── storage/
│   ├── db.ts                # better-sqlite3 open + migrations (user_version bumps, v1→v4; twigHome/legacy DB migration only for the default dir)
│   └── repositories.ts      # all SQL (projects/features/sessions/decisions/spec_versions/handoff_runs/file_sync/session_locks)
├── services/
│   ├── projectResolver.ts   # cwd/arg → project (longest root-path prefix match; .twig.json parsing with legacy-name compat)
│   ├── specService.ts       # spec template seeding / versioning / placeholder rendering / LCS line diff / upgrade_spec assistant
│   ├── archiveService.ts    # six-part archive init, append-only write-through, dev index maintenance, best-effort git add
│   ├── branchService.ts     # new-feature temp branch <base>-<key>, base/ref validation, dependency queue
│   ├── featureService.ts    # feature state aggregation + write-through orchestration + session locks
│   ├── syncService.ts       # reverse-sync baselines (sha1) and drift detection
│   └── handoffService.ts    # handoff self-check (hard errors / heuristic warnings / drift)
├── mcp/server.ts            # MCP protocol layer (low-level Server API, 15 tool registrations)
└── web/server.ts            # dashboard HTTP layer (overview/check/sync/spec-upgrade/kickoff/transition APIs + archive file RW, path-traversal guard; write routes validate Origin/Referer same-origin against CSRF, history limit clamped to 1-200)
templates/
├── spec/通用开发工作流规范.md   # generalized spec template ({{archive_root}} placeholder)
├── archive/*.md             # six-part archive templates ({{feature_key}}/{{feature_name}} placeholders)
└── web/                     # dashboard frontend (zero-build native ES Modules, no external deps)
desktop/main.cjs             # Electron shell (lifecycle management; runs CLI via ELECTRON_RUN_AS_NODE)
scripts/twig-cli             # CLI wrapper bundled in the desktop app (no system Node required)
tests/                       # vitest: repositories + handoff/write-through + sync/lock/diff + branch + web API + CLI compat fallbacks + upgrade-spec assistant
```

## Iteration guide

- **Add a check item**: edit `handoffService.ts` (decide error vs warn first) and add a scenario in `tests/handoff.test.ts`.
- **Add an MCP tool**: add a service method → register it in both the tools list and the switch in `mcp/server.ts`; add an equivalent CLI command in `cli.ts`; if the dashboard needs it, add a route in `web/server.ts` and a wrapper in `templates/web/js/api.js`.
- **Change spec content**: only edit `templates/spec/通用开发工作流规范.md`; roll out to existing projects in batches with `upgrade-spec --all` / `upgrade_spec(all=true)` (auto version bump + materialize + diff-summary decision record); compare versions with `diff_spec` / `diff-spec`.
- **Template placeholders**: `{{archive_root}}`, `{{feature_key}}`, `{{feature_name}}`, rendered uniformly in `specService.render`.

## Roadmap

Done:

- [x] Reverse sync (`sync_files` / `twig sync`) with drift hash checking (check_handoff drift warnings)
- [x] Multi-session concurrency locks (acquire/release/force, visible state)
- [x] Spec version diff (`diff_spec` / `twig diff-spec`)
- [x] Web dashboard & desktop app (status overview / check trend chart / archive file editing; Electron shell + release distribution)
- [x] New-feature branch rule (`start_feature --base`: base confirmation + `<base>-<key>` temp branch + dependency queue)
- [x] Rebrand devguard → twig (command / env var / config file / desktop app renamed across the whole chain, with legacy-name compatibility)
- [x] Spec upgrade assistant (`upgrade_spec` / `twig upgrade-spec`: template version bump + materialize to repo + auto-attached diff-summary decision record; `--all` multi-project batch, idempotent "already up to date")
- [x] State rebuild on machine switch (`init` scans `features/` and the dev index to backfill DB metadata — "init = global queue restored", DB wins, idempotent)
- [x] Quality-command loop (`run_quality` / `twig run-quality` / `check --with-quality`: run `qualityCommands`, record results into the check report and dashboard trends)
- [x] Structured acceptance-checklist write-back (`update_checklist` / `twig update-checklist`: check/append items written through to the file; check_handoff warns on unchecked items for M/L-level features)
- [x] Dashboard action entries (`POST /api/start-feature` / `POST /api/update-status` reusing the service layer + kickoff form / per-row transition dropdown — zero command line for kickoff & transitions)
- [x] Lock heartbeat & zombie-lock hints (warn when a main-session lock is held past the threshold, 24h by default: `check` / MCP `check_handoff`, `status`, and a ⚠ marker on the dashboard; `.twig.json` `staleLockHours` overrides; pure query layer, no schema change)

Ideas (ranked by value/cost):

1. **CI merge gate**: run `npx twig check --root .` in a workflow; exit 1 blocks the merge. Turns "agents self-check voluntarily" into a hard pre-merge constraint — costs only one workflow file.
2. **Git hook auto reverse-sync**: a post-commit hook calling `twig sync` removes the common noise of "edited archives manually, forgot to sync → false drift alarms".

## Development

```bash
npm install
npm test          # vitest (includes integration tests with tmp git repos)
npm run typecheck
npm run dev -- status        # run the CLI via tsx
npm run mcp                  # stdio MCP server for client debugging
```

## License

MIT
