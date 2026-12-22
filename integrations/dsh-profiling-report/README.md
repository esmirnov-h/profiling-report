# dsh-profiling-report

DeepSeek Harness (`dsh`) plugin: open Ascend / CANN **`.npu-rep`** (and classic cann-rep) archives **natively** in the web sidebar (Vue `@huawei/profiling-report` mounted from thin React chrome). HTML convert remains for share/CI only.

The Cordis React client stays purity-clean (`react` only). The Vue library ships as a separate Vite IIFE under `vendor/viewer/`, loaded at preview time.

| Surface | Behavior |
|---|---|
| Sidebar preview | Open a `.npu-rep` / `.rep` / `.ncrep` in Files → host `/bytes` → Vue `ProfilingReport` mount (baseline comparison included) |
| Tool `npu_rep_open` | Model-callable open of a report in the sidebar (native viewer), triggered by "open <report>" |
| Tool `npu_rep_compare` | Model-callable A/B comparison: opens the native sidebar with the baseline seeded and renders a comparison card in the chat. Optional `operator` accepts a baseline operator id or display label; unknown operators are rejected. |
| Tool `npu_rep_html` | Model-callable convert to a sibling `.html` file (share/export) |
| Tool `npu_rep_stage` | Stage each measured `.npu-rep` into `<workspace>/.dsh-profiling-report/inbox/`; the watcher converts it for the report registry |
| Tool `npu_rep_report` | Publish an ad-hoc baseline/candidate pair explicitly |
| CannWork bridge | Report buttons → confirm → `remote.session.prompt` (queue) |
| Bundled skill | `skills/npu-rep-html/` (optional; **not** installed by `dsh plugin add`) |

Sidebar chrome and tool cards ship en / zh / ru dictionaries; the report viewer follows the library locale.

**Preview tip:** click the **`.npu-rep` / `.rep`** in the Files sidebar. Do not convert to HTML first. Emergency rollback: `window.__DSH_NPU_REP_PREVIEW__ = 'iframe'` (HTML convert + sandboxed iframe).

**Baseline comparison (对比基线).** The native sidebar preview carries the same host contract as the exported HTML shell: the report toolbar's add-baseline control → **Add report file** → pick a `.npu-rep` / `.rep` baseline → **Compare baselines**. A browsed baseline is compared exactly as measured (its own metrics and operator list); the demo fixture seeding applies only to the web hosts' `/data/*` demo list.

## Run-inbox reports

A report tab must belong to exactly one operator run, so the plugin does **not** scan whole
workspaces. It watches a per-workspace run inbox and publishes what is staged there:

```
<workspace>/.dsh-profiling-report/inbox/<UTC stamp>-<rand>-<operator>__<label>.npu-rep
       e.g. 20261210T164520Z-5090a5fb-exp__candidate.npu-rep
```

Agents stage through the `npu_rep_stage` tool (`input`, `operator`, `label`, optional `workspace`);
humans can run the bundled helper, which does the same (copies, stamps a fresh mtime, writes the
canonical name and a sidecar `.json` with the source path):

```sh
node scripts/stage-npu-rep.mjs --input measurement.npu-rep --operator exp --label candidate
# -> <workspace>/.dsh-profiling-report/inbox/20261210T164520Z-5090a5fb-exp__candidate.npu-rep
```

Within about five seconds the host converts that archive to a self-contained HTML report beside it
and registers it. When used inside CANN Workbench the browser half does not open new right-sidebar
report tabs automatically; restored report tabs are closed so the task's Performance analysis →
Report view remains visible. Registering a report still keeps the operator, time and label in its
identity, so reports never mix between operators or sessions.

- **What is watched:** only `<workspace>/.dsh-profiling-report/inbox/` for workspaces in DSH's
  registry. Nothing else in a workspace is published — not fixtures, not other operators'
  archives, not another session's output. `DSH_PROFILING_REPORT_WATCH` (path-separator separated)
  adds explicit inbox directories when no registry is reachable.
- **Name contract:** `<YYYYMMDDTHHMMSSZ>-<8 hex>-<operator>__<label>.npu-rep`. Archives that do not
  match still publish, but without operator/label metadata in the title.
- **Triggers:** first scan at plugin start, then every 5 s; a file is republished only when its size
  or mtime changed, and `delivered.jsonl` remembers what was already shown across restarts.
- **Optional age gate:** `DSH_PROFILING_REPORT_MAX_AGE_MIN` skips archives older than that; there is
  no gate by default because the inbox is already an explicit selection.
- **Explicit publishing** stays available through `npu_rep_report` for an ad-hoc pair.
- **Lifetime:** the registry is process-local; after a restart the first scan republishes the inbox.
- **Load boundaries:** the host half (watcher, routes, tool) loads when the profile starts — a
  rebuild needs a profile restart. The browser half (document preview and sidebar wiring) loads
  with the page — refresh once after a rebuild.
Diagnostics for both halves land in `<tmp>/dsh-profiling-report/`: `host-watch.jsonl` records the
resolved roots, scans and publications; `client-status.jsonl` records whether the browser found the
sidebar services (`{"phase":"register","tabs":true,"right":true}`).

## Requirements

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) CLI **`dsh` ≥ 0.2.2-rc.1** (`dsh --version`)
- Node **20.18+ / 22.19+ / 24+**
- **Web** profile (`dsh web`) or the **desktop** app. The desktop profile is Electron-managed: install into it with `dsh plugin --profile desktop add <tarball>` while the app is closed, then start the app again.

## Install (local / linked)

From this package directory:

```sh
cd integrations/dsh-profiling-report   # or: cd /path/to/dsh-profiling-report
pnpm install                           # if node_modules missing
pnpm run build:all                     # Vite viewer + Cordis host/client
dsh plugin --profile web add .
dsh web
```

### Deployable tarball (one file for DSH)

DSH installs **npm bundles**, not a single `.js`. Pack this plugin into one `.tgz` (includes `lib/`, `vendor/viewer/`, wasm/Sudu, `npu-rep-html`, patch):

```sh
cd integrations/dsh-profiling-report
pnpm install
pnpm run pack:bundle    # → ./dsh-profiling-report-<version>.tgz (prepare runs build:all)
dsh plugin --profile web add ./dsh-profiling-report-*.tgz
dsh web                 # restart profile after install
```

The `*.tgz` glob keeps the install line version-independent. Remove older `dsh-profiling-report-*.tgz` files first so it resolves to the tarball you just packed.

Not a literal single JS file: Cordis needs host + client + `cordis.patch.yml` + vendored viewer assets. The `.tgz` is the deployable unit.

What that does:

1. Builds `vendor/viewer/` (Vue IIFE + CSS), `vendor/assets/` (sql.js WASM + Sudu worker), `lib/index.js` (host), `lib/client.js` (browser).
2. `dsh plugin --profile web add .` runs pnpm in `~/.dsh/profiles/web`, adds a `link:` dependency, and appends `dsh-profiling-report` to `dsh.profile.bundles`.
3. `dsh web` boots the profile (default http://127.0.0.1:3080).

### Install from an absolute path

```sh
dsh plugin --profile web add /absolute/path/to/dsh-profiling-report
dsh web
```

Build that package first (`pnpm run build:all` there) so `lib/` and `vendor/` exist.

### After code changes

```sh
pnpm run build:all   # refresh viewer + lib/
dsh web              # restart (or hard-refresh the browser if only the client half changed)
```

You do **not** need to re-run `dsh plugin add` unless `package.json` / `cordis.patch.yml` / the package name changed.

Desktop: rebuild, raise the package `version`, repack, reinstall with `dsh plugin --profile desktop add <tarball>`, and restart the app. The version bump changes the client bundle URL `rev`; reusing a version can leave the renderer on a cached client bundle.

### Uninstall

```sh
dsh plugin --profile web remove dsh-profiling-report
```

### Optional: install the agent skill

`dsh plugin add` does **not** register skills. To make `npu-rep-html` discoverable:

```sh
mkdir -p .agents/skills
cp -R integrations/dsh-profiling-report/skills/npu-rep-html .agents/skills/
```

## Verify

1. Start `dsh web` (or the desktop app) and open the UI.
2. In Files, open a `.npu-rep` (e.g. monorepo `data/gelu.npu-rep`).
3. The right sidebar should show the interactive report (native Vue mount — not “preview unavailable”).
4. Desktop: the client bundle must activate without a `dsh-profiling-report: failed` console message; the `#dsh-profiling-report-style` element and the native viewer are the visible checks.

Checks in this package:

```sh
pnpm test
pnpm run verify:skill
pnpm run e2e:smoke
```

CI runs `pnpm install --frozen-lockfile --ignore-scripts` (so `prepare` cannot overwrite the committed viewer bundle), `pnpm run typecheck`, `pnpm test`, and `pnpm run vendor:check` in this directory. The smoke and test commands load TypeScript through `tsx`, which works on the minimum Node 20 runtime.

## Preview modes

| Mode | How | Notes |
|---|---|---|
| **native** (default) | `POST /api/dsh-profiling-report/bytes` → `mountProfilingReport` | Playground/MSTT contract |
| **iframe** | `POST /api/dsh-profiling-report/html` → sandboxed iframe | Set `window.__DSH_NPU_REP_PREVIEW__ = 'iframe'` |

`/bytes` returns an octet-stream body up to 512 MiB. The base64 JSON fallback is capped at 32 MiB (`MAX_JSON_ENVELOPE_BYTES`) because the envelope also holds the base64 text and its serialized copy; above that the client retries the binary route and otherwise reports the size. A non-JSON gateway page on the fallback surfaces as `bytes failed (HTTP <status>)`, not as a JSON parse error.

## CLI resolve order (HTML export only)

`NPU_REP_HTML` → packaged `vendor/npu-rep-html.mjs` → `~/.cache/npu-rep-html/<tag>/` → GitCode download.

```sh
export NPU_REP_HTML=/path/to/npu-rep-html.mjs   # optional pin (absolute, or relative to the host cwd)
```

A relative `NPU_REP_HTML` is resolved against the host working directory before the converter is spawned; the child runs with the report directory as its cwd.

## CannWork ↔ DSH

Native path: library emits → React confirm → `remote.session.prompt` (queue). The preview then tracks the queued turn with `remote.session.wait`: the section stays running until its request left the inbox queue and the session is idle with no pending input, and settles to completed then; `input-required` (approval/question) is polled at a 1 s floor.  
Iframe fallback still uses `postMessage` (`source: npu-rep-html` ↔ `dsh-profiling-report`).

| Emit | DSH client |
|---|---|
| `cannbot-request` | Confirm → queue full payload JSON |
| `open-cannbot-stop` | Local status `stopped` + sessions update |
| `perform-optimization` | Confirm → optimize lead-in + `{ report_path, op_name }` |
| `open-cannwork` | Confirm → short “continue analysis” text |

## Coexistence with ops-tune-workbench

Safe beside [ops-tune-workbench](https://gitcode.com/jinyingqi/ops-tune-workbench): different Cordis ids and surfaces. Ops-tune owns unpacked product dirs; this plugin owns direct `.npu-rep` open + Vue viz.

## Develop

**Client activation invariants.** Cordis throws `cannot get property "remote.session" without inject` when a service property is read outside the plugin's inject set. That exception aborts the whole client activation, so the document preview never registers. Resolve optional services such as `remote` through nested `ctx.inject([...])` (see `src/client/remoteSession.ts`); keep `documentPreviews` out of the top-level `inject` list and poll/nested-inject it so a sibling service's visibility cannot park the fiber.

**Full GUI:** `pnpm run build:all && dsh plugin --profile web add . && dsh web`

Viewer-only:

```sh
pnpm run build:viewer
```

The plugin's devDependencies carry the viewer toolchain (vite, Vue, sql.js, Sudu) at pinned versions, so the build works from this package directory alone: both build scripts and the Vite config resolve the toolchain from this install first and use a repo-root `node_modules` only when a package is not installed here. `pnpm-workspace.yaml` keeps this package out of a parent workspace and pins vite's esbuild (0.28.1) so the committed viewer bundle stays reproducible. The full gate (`pnpm run check`) also runs from this install alone: `tsconfig.json` maps the `sql.js` types needed by the shared repo-root `src/` sources to this package's `@types/sql.js`, so typecheck does not need a repo-root `node_modules`.

## Layout

```text
src/shared/     path allowlist, bytes reader, routes, preview mode
src/host/       npu_rep_html tool + /bytes + /html + /assets/*
src/client/     .npu-rep preview (native mount + iframe fallback) + CannWork
viewer/         Vite Vue host (mountProfilingReport IIFE)
vendor/viewer/  built viewer.js + viewer.css
vendor/assets/  sql-wasm.wasm + sudu-worker.js
vendor/         npu-rep-html.mjs (share/export CLI)
skills/         npu-rep-html SKILL.md
```

## Related

- Parent library: [../../Readme.md](../../Readme.md)
- HTML skill: [../../.agents/skills/npu-rep-html/SKILL.md](../../.agents/skills/npu-rep-html/SKILL.md)
- Plugin template: https://github.com/kun2-5code/dsh-plugin-template
