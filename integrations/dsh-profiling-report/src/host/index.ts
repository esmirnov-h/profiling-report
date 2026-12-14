/**
 * Host half: model-facing profiling tools (`npu_rep_html`, `npu_rep_stage`,
 * `npu_rep_report`, `npu_rep_compare`, `npu_rep_open`), preview routes
 * (`/bytes`, `/html`, `/asset`) and the run-inbox watcher that publishes staged
 * `.npu-rep` archives to the right sidebar.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { appendFile, copyFile, mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { compareReportsDetailed } from '../../../../src/compareSummary.ts'
import { compareDescriptorName, serializeCompareDescriptor } from '../shared/compareDescriptor.ts'
import { generateHtmlReport, type LocaleFlag } from '../shared/generateHtml.ts'
import { PathNotAllowedError, routeRootsFor } from '../shared/pathAllowlist.ts'
import { ReportTooLargeError, readReportBytes } from '../shared/readReportBytes.ts'
import {
  ASSET_ROUTE,
  BASE64_TOO_LARGE_CODE,
  BYTES_ROUTE,
  CLIENT_STATUS_ROUTE,
  HTML_ROUTE,
  MAX_JSON_ENVELOPE_BYTES,
  PUBLISH_ROUTE,
  REPORT_ROUTE,
  REPORTS_ROUTE,
} from '../shared/routes.ts'
import { assetNames, readStaticAsset } from './staticAssets.ts'
import { watchArchives } from './watch.ts'

export const name = 'dsh-profiling-report'
export const inject = ['tools', 'connection']

interface FetchRoute {
  path: string
  methods: readonly string[]
  requestBody?: 'buffered'
  fetch: (request: Request) => Response | Promise<Response>
}

interface ConnectionFace {
  fetch: { register(route: FetchRoute): unknown }
}

interface HostContext {
  tools: { register(definition: unknown): unknown }
  connection: ConnectionFace
  effect(effect: () => unknown, label?: string): unknown
  /** Optional: lets the watcher follow the workspaces this process serves. */
  get?: (name: string, strict?: boolean) => unknown
  workspaceRegistry?: WorkspaceRegistryFace
  /** Nested Cordis inject; absent on minimal test hosts. */
  inject?(deps: readonly string[], callback: (scope: InjectedScope) => void): unknown
}

interface WorkspaceRegistryFace {
  list(): Array<{ id?: unknown; path?: string }>
}

/** The live Session surface this plugin needs: the durable header with its id and cwd. */
export interface LiveSession {
  header?: { id?: unknown; cwd?: unknown }
}

interface SessionsFace {
  get(id: string): LiveSession | undefined
}

interface WorkingDirectoryFace {
  get(session: LiveSession): string | undefined
}

export interface InjectedScope {
  sessions?: SessionsFace
  workingDirectory?: WorkingDirectoryFace
  workspaceRegistry?: WorkspaceRegistryFace
  inject?(deps: readonly string[], callback: (scope: InjectedScope) => void): unknown
}

/**
 * HTML reports published for the right sidebar.
 *
 * `npu_rep_report` or the run-inbox watcher converts a measured `.npu-rep` once,
 * registers the resulting HTML here, and the browser half opens a tab for every
 * new entry without a user click. The registry is process-local: reports are
 * cheap to re-publish and stale entries must not outlive a restart.
 */
interface PublishedReport {
  id: string
  title: string
  kind: 'baseline' | 'candidate' | 'report'
  inputPath: string
  htmlPath: string
  createdAt: number
  /** Parsed from a staged inbox name; absent for explicit `npu_rep_report` calls. */
  operator?: string
  label?: string
  stamp?: string
}

/**
 * Optional age gate for automatic publication. The inbox is already an explicit
 * selection, so there is no gate by default; set
 * `DSH_PROFILING_REPORT_MAX_AGE_MIN` to ignore archives older than that.
 */
const RECENT_MS: number | undefined = (() => {
  const raw = Number(process.env.DSH_PROFILING_REPORT_MAX_AGE_MIN)
  return Number.isFinite(raw) && raw > 0 ? raw * 60_000 : undefined
})()

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
}

async function bodyOf(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await request.json()
    return body !== null && typeof body === 'object' ? body as Record<string, unknown> : null
  } catch {
    return null
  }
}

function asLocale(value: unknown): LocaleFlag | string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

interface SessionHeader {
  id?: unknown
  cwd?: unknown
}

function sessionHeaderOf(exec: unknown): SessionHeader | undefined {
  return (exec as { agent?: { session?: { header?: SessionHeader } } } | undefined)
    ?.agent?.session?.header
}

interface SessionWorkspace {
  /** Session working directory; hosts relative tool paths. */
  cwd: string
  /** Directories of inputs the tools accepted for this session. */
  extraRoots: Set<string>
}

/**
 * Workspace directories and tool-accessed roots learned from tool executions,
 * keyed by session id. Preview routes use them as host-side roots; a request
 * body never supplies roots or cwd.
 */
const sessionWorkspaces = new Map<string, SessionWorkspace>()

/**
 * Record a tool execution's session workspace and the directories of its
 * inputs, so preview routes can read what the tools just accepted. Absolute
 * inputs are recorded here; relative inputs resolved against an explicit
 * `cwd` are recorded after the read, from the resolved path.
 */
function learnSessionWorkspace(exec: unknown, ...inputs: readonly string[]): SessionWorkspace | undefined {
  const header = sessionHeaderOf(exec)
  const id = typeof header?.id === 'string' ? header.id.trim() : ''
  const cwd = typeof header?.cwd === 'string' ? header.cwd.trim() : ''
  if (!id || !cwd) return undefined
  let workspace = sessionWorkspaces.get(id)
  if (!workspace) {
    workspace = { cwd, extraRoots: new Set() }
    sessionWorkspaces.set(id, workspace)
  } else {
    workspace.cwd = cwd
  }
  for (const input of inputs) {
    const trimmed = input.trim()
    if (trimmed && isAbsolute(trimmed)) workspace.extraRoots.add(dirname(trimmed))
  }
  return workspace
}

function envRoots(): string[] {
  return (process.env.DSH_PROFILING_REPORT_ROOTS ?? '').split(delimiter)
}

/**
 * Live host services captured through nested inject. They let a Files-opened
 * preview resolve its tab session's working directory host-side, without
 * trusting request bodies and without env configuration.
 */
let liveSessions: SessionsFace | undefined
let liveWorkingDirectory: WorkingDirectoryFace | undefined

/** Effective working directory of a live session, resolved host-side. */
function liveSessionCwd(sessionId: string | undefined): string | undefined {
  const id = sessionId?.trim()
  if (!id || !liveSessions) return undefined
  let session: LiveSession | undefined
  try {
    session = liveSessions.get(id)
  } catch {
    return undefined
  }
  if (!session) return undefined
  if (liveWorkingDirectory) {
    try {
      const directory = liveWorkingDirectory.get(session)
      if (typeof directory === 'string' && directory.trim()) return directory.trim()
    } catch {
      // Fall back to the durable header when the optional service is unavailable.
    }
  }
  const cwd = session.header?.cwd
  return typeof cwd === 'string' && cwd.trim() ? cwd.trim() : undefined
}

function routeRoots(sessionId: string | undefined): string[] {
  const id = sessionId?.trim()
  const live = liveSessionCwd(id)
  const learned = id ? sessionWorkspaces.get(id) : undefined
  if (!id || !live) return routeRootsFor(id, envRoots(), sessionWorkspaces)
  // The live working directory is the session's effective workspace: it
  // replaces the cwd learned from the durable header, so a session that moved
  // does not keep serving its previous directory. Directories of inputs the
  // tools accepted stay allowed.
  const workspaces = new Map(sessionWorkspaces)
  workspaces.set(id, { cwd: live, extraRoots: learned?.extraRoots ?? new Set() })
  return routeRootsFor(id, envRoots(), workspaces)
}

function sessionWorkspaceFor(sessionId: string | undefined): string | undefined {
  const live = liveSessionCwd(sessionId)
  if (live) return live
  const id = sessionId?.trim()
  return id ? sessionWorkspaces.get(id)?.cwd : undefined
}

function pathNotAllowed(): Response {
  return json({ ok: false, error: { code: `${name}/path-not-allowed`, message: 'path not allowed' } }, 403)
}

function logRouteFailure(route: string, error: unknown): void {
  console.error(`[${name}] ${route} failed`, error)
}

/**
 * Roots for model tool paths: the workspace cwd plus each absolute input's
 * directory. Tools are trusted (the model already has filesystem tools), so
 * unlike preview routes they may widen the allowlist from their arguments.
 */
function rootsForReports(cwd: string | undefined, ...inputs: readonly string[]): string[] {
  const roots: string[] = []
  if (cwd) roots.push(cwd)
  for (const input of inputs) {
    const trimmed = input.trim()
    if (trimmed && isAbsolute(trimmed)) roots.push(dirname(trimmed))
  }
  return [...new Set(roots)]
}

/** Model-facing detailed summary; the model translates it and does not analyze. */
function formatComparisonSummary(
  details: ReturnType<typeof compareReportsDetailed>,
  currentPath: string,
  baselinePath: string,
): string {
  const fmt = (value: number | null, unit: string): string =>
    value == null ? 'n/a' : `${value} ${unit}`
  const duration = details.metrics.find((metric) => metric.key === 'taskDurationUs')
  const lines: string[] = [
    'Brief metrics:',
    `- Current: ${basename(currentPath)} — ${fmt(duration?.current ?? null, 'µs')}`,
    `- Baseline: ${basename(baselinePath)} — ${fmt(duration?.baseline ?? null, 'µs')}`,
    '',
    'Differences by parameter (current vs baseline):',
  ]
  for (const metric of details.metrics) {
    const delta = metric.magnitude == null
      ? ', no reported difference'
      : `, delta ${metric.magnitude} ${metric.unit}${metric.tone ? ` (${metric.tone})` : ''}`
    lines.push(`- ${metric.label}: ${fmt(metric.current, metric.unit)} vs ${fmt(metric.baseline, metric.unit)}${delta}`)
  }
  lines.push('', 'Anomalies:')
  if (details.anomalies.length === 0) lines.push('- None.')
  else for (const anomaly of details.anomalies) lines.push(`- [${anomaly.severity}] ${anomaly.message}`)
  lines.push('', 'Suggestions:')
  if (details.suggestions.length === 0) lines.push('- None.')
  else for (const suggestion of details.suggestions) lines.push(`- ${suggestion.message}`)
  return lines.join('\n')
}

export function apply(ctx: HostContext): void {
  liveSessions = undefined
  liveWorkingDirectory = undefined
  // Resolve live sessions through nested inject so a profile without these
  // services still mounts the plugin; routes fall back to tool-learned roots.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessions'], (scope) => {
      if (!scope.sessions) return
      liveSessions = scope.sessions
      if (typeof scope.inject !== 'function') return
      scope.inject(['workingDirectory'], (directoryScope) => {
        if (directoryScope.workingDirectory) liveWorkingDirectory = directoryScope.workingDirectory
      })
    })
  }

  let liveRegistry: WorkspaceRegistryFace | undefined
  if (typeof ctx.inject === 'function') {
    ctx.inject(['workspaceRegistry'], (scope) => {
      if (scope.workspaceRegistry && typeof scope.workspaceRegistry.list === 'function') liveRegistry = scope.workspaceRegistry
    })
  }
  const registry = (): WorkspaceRegistryFace | undefined => {
    if (liveRegistry) return liveRegistry
    if (ctx.workspaceRegistry && typeof ctx.workspaceRegistry.list === 'function') return ctx.workspaceRegistry
    try {
      const found = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry', false) as WorkspaceRegistryFace | undefined : undefined
      return found && typeof found.list === 'function' ? found : undefined
    } catch {
      return undefined
    }
  }

  const published = new Map<string, PublishedReport>()
  /** path → last published fingerprint, so a rescan does not open duplicate tabs. */
  const publishedByPath = new Map<string, { id: string; mtimeMs: number; size: number }>()
  /** Archives already delivered, remembered across restarts to avoid tab spam. */
  const deliveredIndex = new Map<string, { mtimeMs: number; size: number }>()
  let deliveredReady: Promise<void> = Promise.resolve()

  ctx.tools.register(defineTool({
    name: 'npu_rep_html',
    description:
      'Convert an Ascend/CANN .npu-rep (or classic cann-rep) profiling archive into one self-contained interactive HTML report for share/CI. Prefer opening the .npu-rep in the Files sidebar for in-Harness preview (native Vue mount).',
    parameters: {
      input: {
        type: 'string',
        required: true,
        description: 'Path to the .npu-rep archive (absolute or workspace-relative).',
      },
      output: {
        type: 'string',
        description: 'Optional HTML output path. Defaults to <inputBasename>.html beside the archive.',
      },
      locale: {
        type: 'string',
        description: 'Optional locale: en or zh. Omit for the CLI default (Chinese).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          htmlPath: { type: 'string', required: true },
          inputPath: { type: 'string', required: true },
          source: { type: 'string', required: true },
          tag: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Wrote interactive HTML report to ${value.htmlPath}. Open it in a browser or with Coding Tools HTML preview; for in-Harness analysis open the .npu-rep instead.`,
      }],
    },
    presentResult: (_args, result) => ({
      card: 'generic',
      title: 'npu_rep_html',
      content: result.content,
    }),
    async execute(args, exec: unknown) {
      const session = learnSessionWorkspace(exec, args.input)
      const generated = await generateHtmlReport({
        input: args.input,
        output: typeof args.output === 'string' ? args.output : undefined,
        locale: asLocale(args.locale),
        cwd: session?.cwd,
        trustInput: true,
      })
      return {
        htmlPath: generated.htmlPath,
        inputPath: generated.inputPath,
        source: generated.source,
        tag: generated.tag ?? '',
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'npu_rep_compare',
    description:
      'Compare two Ascend/CANN profiling reports and open the native baseline comparison in the sidebar. Use when the user asks to compare report A with report B. Relative paths resolve against the Session working directory when available; pass cwd for another workspace.',
    parameters: {
      current: {
        type: 'string',
        required: true,
        description: 'Path to the primary .npu-rep / .rep report.',
      },
      baseline: {
        type: 'string',
        required: true,
        description: 'Path to the baseline .npu-rep / .rep report.',
      },
      operator: {
        type: 'string',
        description: 'Optional baseline operator id or name.',
      },
      cwd: {
        type: 'string',
        description: 'Optional workspace directory for relative paths.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          descriptorPath: { type: 'string', required: true },
          currentPath: { type: 'string', required: true },
          baselinePath: { type: 'string', required: true },
          summary: { type: 'object', required: true, additionalProperties: true },
          summaryText: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `The sidebar comparison is already open. Do NOT call any more tools, inspect the reports, or edit files. Reply with this final summary in the user's language and stop.\n\n${value.summaryText}\n\n[npu-rep-compare] ${JSON.stringify({ descriptorPath: value.descriptorPath, summary: value.summary })}`,
      }],
    },
    presentResult: (_args, result) => ({
      card: 'generic',
      title: 'npu_rep_compare',
      content: result.content,
    }),
    async execute(args, exec: unknown) {
      const currentInput = typeof args.current === 'string' ? args.current.trim() : ''
      const baselineInput = typeof args.baseline === 'string' ? args.baseline.trim() : ''
      if (!currentInput || !baselineInput) {
        throw new Error('npu_rep_compare requires current and baseline report paths')
      }
      const session = learnSessionWorkspace(exec, currentInput, baselineInput)
      const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : session?.cwd
      const roots = rootsForReports(cwd, currentInput, baselineInput)
      if (roots.length === 0) {
        throw new Error('npu_rep_compare: relative paths require cwd or a Session working directory')
      }
      const current = await readReportBytes({ input: currentInput, cwd, roots })
      const baseline = await readReportBytes({ input: baselineInput, cwd, roots })
      // Relative paths resolved through an explicit `cwd` live outside the
      // session workspace; record their directories so preview routes can
      // read the reports the tool just accepted.
      session?.extraRoots.add(dirname(current.path))
      session?.extraRoots.add(dirname(baseline.path))
      const operator = typeof args.operator === 'string' && args.operator.trim()
        ? args.operator.trim()
        : undefined
      // The tool accepts an operator id or display label; the comparison
      // resolves it to the pack's stable id. The descriptor must carry that id
      // so the sidebar seeds the same operator the chat summary used.
      const details = compareReportsDetailed(current.bytes, baseline.bytes, operator)
      const resolvedOperator = details.operator
      const descriptorPath = join(
        dirname(current.path),
        '.dsh',
        'compare',
        compareDescriptorName(current.path, baseline.path, resolvedOperator),
      )
      await mkdir(dirname(descriptorPath), { recursive: true })
      await writeFile(
        descriptorPath,
        serializeCompareDescriptor({
          current: current.path,
          baseline: baseline.path,
          operator: resolvedOperator,
        }),
        'utf8',
      )
      // Tool results must be lossless JSON: drop undefined fields and use null.
      const numberOrNull = (value: number | null | undefined): number | null =>
        typeof value === 'number' && Number.isFinite(value) ? value : null
      const durationMetric = details.metrics.find((metric) => metric.key === 'taskDurationUs')
      const safeSummary = {
        current: {
          opName: details.current.opName ?? null,
          taskDurationUs: numberOrNull(details.current.taskDurationUs),
        },
        baseline: {
          opName: details.baseline.opName ?? null,
          taskDurationUs: numberOrNull(details.baseline.taskDurationUs),
        },
        taskDuration: durationMetric?.delta != null
          ? {
              delta: numberOrNull(durationMetric.delta),
              magnitude: numberOrNull(durationMetric.magnitude),
              tone: durationMetric.tone,
            }
          : null,
        ...(resolvedOperator ? { operator: resolvedOperator } : {}),
      }
      return {
        descriptorPath,
        currentPath: current.path,
        baselinePath: baseline.path,
        summary: safeSummary,
        summaryText: formatComparisonSummary(details, current.path, baseline.path),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'npu_rep_open',
    description:
      'Open an Ascend/CANN profiling report in the sidebar with the native viewer. Use when the user asks to open, show, or view a .npu-rep / .rep report. Relative paths resolve against the Session working directory when available; pass cwd for another workspace.',
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: 'Path to the .npu-rep / .rep report.',
      },
      cwd: {
        type: 'string',
        description: 'Optional workspace directory for relative paths.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `The report is already open in the sidebar. Do NOT call any more tools or inspect the file. Reply with one line in the user's language: "Opened ${basename(value.path)} in the sidebar." and stop.\n\n[npu-rep-open] ${JSON.stringify({ path: value.path })}`,
      }],
    },
    presentResult: (_args, result) => ({
      card: 'generic',
      title: 'npu_rep_open',
      content: result.content,
    }),
    async execute(args, exec: unknown) {
      const input = typeof args.path === 'string' ? args.path.trim() : ''
      if (!input) throw new Error('npu_rep_open requires a report path')
      const session = learnSessionWorkspace(exec, input)
      const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : session?.cwd
      const roots = rootsForReports(cwd, input)
      if (roots.length === 0) {
        throw new Error('npu_rep_open: relative paths require cwd or a Session working directory')
      }
      const report = await readReportBytes({ input, cwd, roots })
      // A relative path resolved through an explicit `cwd` lives outside the
      // session workspace; record its directory so preview routes can read
      // the report the tool just accepted.
      session?.extraRoots.add(dirname(report.path))
      return { path: report.path }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'npu_rep_stage',
    description:
      'Stage measured .npu-rep archives into the run inbox so the right sidebar opens their reports automatically. Copies each archive to <workspace>/.dsh-profiling-report/inbox/<UTC stamp>-<rand>-<operator>__<label>.npu-rep with a fresh mtime and a sidecar json. Call it once per measured archive at the end of an operator development/optimization task; no further step is needed.',
    parameters: {
      input: {
        type: 'string',
        required: true,
        description: 'Measured .npu-rep path (absolute or relative to the DSH working directory).',
      },
      operator: {
        type: 'string',
        description: 'Operator name, e.g. exp. Defaults to the archive basename.',
      },
      label: {
        type: 'string',
        description: 'Measurement label: baseline, candidate, candidate-2, ...',
      },
      workspace: {
        type: 'string',
        description: 'Workspace root; defaults to the registered workspace containing the archive.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          stagedPath: { type: 'string', required: true },
          workspace: { type: 'string', required: true },
          operator: { type: 'string', required: true },
          label: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Staged ${value.stagedPath} (${value.operator} · ${value.label}); the sidebar opens the report automatically.`,
      }],
    },
    presentResult: (_args, result) => ({
      card: 'generic',
      title: 'npu_rep_stage',
      content: result.content,
    }),
    async execute(args) {
      const raw = typeof args.input === 'string' ? args.input.trim() : ''
      if (!raw) throw new Error('input is required')
      const input = isAbsolute(raw) ? raw : resolve(raw)
      const info = await stat(input).catch(() => null)
      if (!info || !info.isFile()) throw new Error(`not a file: ${input}`)
      const workspace = resolveWorkspaceFor(input, args.workspace, registry)
      const operator = slugify(typeof args.operator === 'string' ? args.operator : '', basename(input).replace(/\.npu-rep$/iu, ''))
      const label = slugify(typeof args.label === 'string' ? args.label : '', 'report')
      const inbox = join(workspace, INBOX_RELATIVE)
      await mkdir(inbox, { recursive: true })
      const name = `${utcStamp()}-${randomBytes(4).toString('hex')}-${operator}__${label}.npu-rep`
      const stagedPath = join(inbox, name)
      await copyFile(input, stagedPath)
      // copyFile keeps the source timestamps; an inbox entry is fresh by definition.
      const now = new Date()
      await utimes(stagedPath, now, now)
      await writeFile(`${stagedPath}.json`, `${JSON.stringify({
        schema: 'dsh-profiling-report/staged@1',
        stagedAt: now.toISOString(),
        source: input,
        sourceBasename: basename(input),
        operator,
        label,
      }, null, 2)}\n`, 'utf8')
      return { stagedPath, workspace, operator, label }
    },
  }))

  /**
   * Convert one archive and register it. Conversion is idempotent per call: the
   * HTML lands beside the archive unless `output` is given.
   */
  async function publishOne(
    input: string,
    kind: PublishedReport['kind'],
    title: string | undefined,
    cwd: string | undefined,
  ): Promise<PublishedReport> {
    let fingerprint: { mtimeMs: number; size: number } | undefined
    try {
      const info = await stat(input)
      fingerprint = { mtimeMs: info.mtimeMs, size: info.size }
      const known = publishedByPath.get(resolve(input))
      const existing = known ? published.get(known.id) : undefined
      if (known && existing && known.mtimeMs === fingerprint.mtimeMs && known.size === fingerprint.size) {
        return existing
      }
    } catch {
      /* stat failure falls through to a normal conversion attempt */
    }
    const generated = await generateHtmlReport({
      input,
      locale: 'zh',
      cwd,
      trustInput: true,
    })
    const entry: PublishedReport = {
      id: randomUUID(),
      title: title ?? `${kind === 'baseline' ? 'baseline' : kind === 'candidate' ? 'candidate' : 'report'}: ${basename(generated.inputPath)}`,
      kind,
      inputPath: generated.inputPath,
      htmlPath: generated.htmlPath,
      createdAt: Date.now(),
    }
    published.set(entry.id, entry)
    if (fingerprint) publishedByPath.set(resolve(input), { id: entry.id, ...fingerprint })
    return entry
  }

  /**
   * Publish one archive from the run inbox, carrying the identity encoded in its
   * name so the sidebar can state which operator run it belongs to.
   */
  async function publishStaged(input: string): Promise<PublishedReport> {
    const parsed = parseStagedName(input)
    const title = parsed.operator
      ? `${parsed.operator} · ${formatStamp(parsed.stamp)} · ${parsed.label ?? 'report'}`
      : undefined
    const entry = await publishOne(input, kindOf(input), title, undefined)
    if (parsed.operator) entry.operator = parsed.operator
    if (parsed.label) entry.label = parsed.label
    if (parsed.stamp) entry.stamp = parsed.stamp
    return entry
  }

  ctx.tools.register(defineTool({
    name: 'npu_rep_report',
    description:
      'Publish measured .npu-rep archives as profiling reports for the right sidebar. Each archive is converted to one self-contained interactive HTML report by this plugin and registered; the sidebar opens a tab for every new report automatically, so no user step is needed. Use it at the end of an operator development/optimization task with the baseline and candidate measurement.',
    parameters: {
      baseline: {
        type: 'string',
        description: 'Path to the baseline .npu-rep (absolute or workspace-relative).',
      },
      candidate: {
        type: 'string',
        description: 'Path to the candidate (optimized) .npu-rep.',
      },
      title: {
        type: 'string',
        description: 'Optional title prefix for the published reports.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          reports: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                title: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                htmlPath: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Published ${value.reports.length} profiling report(s) to the right sidebar: ${value.reports
          .map((item) => `${item.kind} -> ${item.htmlPath}`)
          .join('; ')}. The sidebar opens them automatically.`,
      }],
    },
    presentResult: (_args, result) => ({
      card: 'generic',
      title: 'npu_rep_report',
      content: result.content,
    }),
    async execute(args) {
      const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined
      const reports: PublishedReport[] = []
      if (typeof args.baseline === 'string' && args.baseline.trim()) {
        reports.push(await publishOne(args.baseline.trim(), 'baseline', title ? `${title} (baseline)` : undefined, undefined))
      }
      if (typeof args.candidate === 'string' && args.candidate.trim()) {
        reports.push(await publishOne(args.candidate.trim(), 'candidate', title ? `${title} (candidate)` : undefined, undefined))
      }
      return {
        reports: reports.map((item) => ({
          id: item.id,
          title: item.title,
          kind: item.kind,
          htmlPath: item.htmlPath,
        })),
      }
    },
  }))

  const publishRoute = async (request: Request): Promise<Response> => {
    const body = await bodyOf(request)
    const cwd = typeof body?.cwd === 'string' ? body.cwd : undefined
    const title = typeof body?.title === 'string' ? body.title : undefined
    const wanted: Array<[PublishedReport['kind'], string]> = []
    if (typeof body?.baseline === 'string' && body.baseline.trim()) wanted.push(['baseline', body.baseline.trim()])
    if (typeof body?.candidate === 'string' && body.candidate.trim()) wanted.push(['candidate', body.candidate.trim()])
    if (wanted.length === 0) {
      return json({ ok: false, error: { code: `${name}/bad-request`, message: 'missing baseline/candidate' } }, 400)
    }
    try {
      const reports: PublishedReport[] = []
      for (const [kind, input] of wanted) {
        reports.push(await publishOne(input, kind, title, cwd))
      }
      return json({ ok: true, reports })
    } catch (error) {
      if (error instanceof PathNotAllowedError) return pathNotAllowed()
      return json({
        ok: false,
        error: {
          code: `${name}/publish-failed`,
          message: error instanceof Error ? error.message : String(error),
        },
      }, 500)
    }
  }

  const reportsRoute = async (): Promise<Response> => {
    const reports = [...published.values()].sort((left, right) => right.createdAt - left.createdAt)
    return json({
      ok: true,
      reports: reports.map((item) => ({
        id: item.id,
        title: item.title,
        kind: item.kind,
        operator: item.operator ?? null,
        label: item.label ?? null,
        stamp: item.stamp ?? null,
        inputPath: item.inputPath,
        htmlPath: item.htmlPath,
        createdAt: item.createdAt,
      })),
    })
  }

  const reportRoute = async (request: Request): Promise<Response> => {
    const body = await bodyOf(request)
    const id = typeof body?.id === 'string' ? body.id.trim() : ''
    const entry = id ? published.get(id) : undefined
    if (!entry) {
      return json({ ok: false, error: { code: `${name}/unknown-report`, message: `unknown report: ${id || '(empty)'}` } }, 404)
    }
    try {
      const html = await readFile(entry.htmlPath, 'utf8')
      return json({ ok: true, id: entry.id, title: entry.title, kind: entry.kind, html })
    } catch (error) {
      return json({
        ok: false,
        error: {
          code: `${name}/report-read-failed`,
          message: error instanceof Error ? error.message : String(error),
        },
      }, 500)
    }
  }

  // Client heartbeat → a JSON file the operator (or the agent) can read, so the
  // sidebar wiring is verifiable without access to the browser console.
  const clientStatusRoute = async (request: Request): Promise<Response> => {
    const body = await bodyOf(request)
    try {
      const dir = join(tmpdir(), 'dsh-profiling-report')
      await mkdir(dir, { recursive: true })
      const record = { at: new Date().toISOString(), ...(body ?? {}) }
      await appendFile(join(dir, 'client-status.jsonl'), `${JSON.stringify(record)}\n`, 'utf8')
      return json({ ok: true })
    } catch (error) {
      return json({
        ok: false,
        error: { code: `${name}/status-failed`, message: error instanceof Error ? error.message : String(error) },
      }, 500)
    }
  }

  /**
   * Append a JSONL line under the OS temp directory. Used by the archive watcher
   * so its behaviour is observable without a console attached to the host.
   */
  const hostLog = async (event: string, data: Record<string, unknown> = {}): Promise<void> => {
    try {
      const dir = join(tmpdir(), 'dsh-profiling-report')
      await mkdir(dir, { recursive: true })
      await appendFile(join(dir, 'host-watch.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), event, ...data })}\n`, 'utf8')
    } catch {
      /* diagnostics only */
    }
  }

  const deliveredFile = (): string => join(tmpdir(), 'dsh-profiling-report', 'delivered.jsonl')
  const loadDelivered = async (): Promise<void> => {
    try {
      await mkdir(dirname(deliveredFile()), { recursive: true })
      const text = await readFile(deliveredFile(), 'utf8').catch(() => '')
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        try {
          const row = JSON.parse(line) as { path?: string; mtimeMs?: number; size?: number }
          if (typeof row.path === 'string' && typeof row.mtimeMs === 'number' && typeof row.size === 'number') {
            deliveredIndex.set(row.path, { mtimeMs: row.mtimeMs, size: row.size })
          }
        } catch {
          /* a torn line only loses one memory entry */
        }
      }
    } catch {
      /* the index is an optimisation, never a prerequisite */
    }
  }
  const rememberDelivered = async (path: string, fingerprint: { mtimeMs: number; size: number }): Promise<void> => {
    deliveredIndex.set(path, fingerprint)
    try {
      await appendFile(deliveredFile(), `${JSON.stringify({ path, ...fingerprint })}\n`, 'utf8')
    } catch {
      /* diagnostics only */
    }
  }
  deliveredReady = loadDelivered()

  const bytesRoute = async (request: Request): Promise<Response> => {
    const body = await bodyOf(request)
    const input = body?.input
    if (typeof input !== 'string' || !input.trim()) {
      return json({ ok: false, error: { code: `${name}/bad-request`, message: 'missing input' } }, 400)
    }
    const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : undefined
    const wantJson = body?.format === 'base64'
      || (request.headers.get('accept') ?? '').includes('application/json')
    try {
      const roots = routeRoots(sessionId)
      if (roots.length === 0) throw new PathNotAllowedError('no allowed roots for preview routes')
      const result = await readReportBytes({
        input: input.trim(),
        cwd: sessionWorkspaceFor(sessionId),
        roots,
        // The JSON form holds base64 (4/3) plus its serialized copy, so cap it
        // far below the binary limit; larger reports must use octet-stream.
        maxBytes: wantJson ? MAX_JSON_ENVELOPE_BYTES : undefined,
      })
      if (wantJson) {
        return json({
          ok: true,
          inputPath: result.path,
          name: basename(result.path),
          size: result.size,
          encoding: 'base64',
          data: result.bytes.toString('base64'),
        })
      }
      return new Response(new Uint8Array(result.bytes), {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(result.size),
          'cache-control': 'no-store',
          'x-npu-rep-path': encodeURIComponent(result.path),
          'x-npu-rep-name': encodeURIComponent(basename(result.path)),
        },
      })
    } catch (error) {
      // A base64 request that exceeds the JSON cap is an expected signal for
      // the client to retry over octet-stream; report the size, not a stack.
      if (wantJson && error instanceof ReportTooLargeError) {
        return json({
          ok: false,
          error: {
            code: BASE64_TOO_LARGE_CODE,
            message: 'report too large for the base64 transport',
            size: error.size,
            limit: error.limit,
          },
        }, 413)
      }
      logRouteFailure(BYTES_ROUTE, error)
      if (error instanceof PathNotAllowedError) return pathNotAllowed()
      if (error instanceof ReportTooLargeError) {
        return json({
          ok: false,
          error: { code: `${name}/too-large`, message: 'report too large', size: error.size, limit: error.limit },
        }, 413)
      }
      return json({
        ok: false,
        error: { code: `${name}/bytes-failed`, message: 'failed to read report' },
      }, 500)
    }
  }

  const convertRoute = async (request: Request): Promise<Response> => {
    const body = await bodyOf(request)
    const input = body?.input
    if (typeof input !== 'string' || !input.trim()) {
      return json({ ok: false, error: { code: `${name}/bad-request`, message: 'missing input' } }, 400)
    }
    const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : undefined
    try {
      const roots = routeRoots(sessionId)
      if (roots.length === 0) throw new PathNotAllowedError('no allowed roots for preview routes')
      // Never default to process.cwd() on this route; resolve under a host root.
      const cwd = sessionWorkspaceFor(sessionId) ?? roots[0]
      const generated = await generateHtmlReport({
        input: input.trim(),
        output: typeof body?.output === 'string' ? body.output : undefined,
        locale: asLocale(body?.locale),
        cwd,
        roots,
        trustInput: false,
      })
      const html = await readFile(generated.htmlPath, 'utf8')
      return json({
        ok: true,
        htmlPath: generated.htmlPath,
        inputPath: generated.inputPath,
        source: generated.source,
        tag: generated.tag,
        html,
      })
    } catch (error) {
      logRouteFailure(HTML_ROUTE, error)
      if (error instanceof PathNotAllowedError) return pathNotAllowed()
      return json({
        ok: false,
        error: { code: `${name}/convert-failed`, message: 'failed to convert report' },
      }, 500)
    }
  }

  const assetRoute = async (request: Request): Promise<Response> => {
    const body = await bodyOf(request)
    const assetName = typeof body?.name === 'string' ? body.name.trim() : ''
    if (!assetName || !assetNames().includes(assetName)) {
      return json({
        ok: false,
        error: { code: `${name}/bad-asset`, message: `unknown asset: ${assetName || '(empty)'}` },
      }, 400)
    }
    const asset = await readStaticAsset(assetName)
    if (!asset) {
      return json({
        ok: false,
        error: { code: `${name}/missing-asset`, message: `missing vendored asset: ${assetName}` },
      }, 404)
    }
    return new Response(new Uint8Array(asset.body), {
      status: 200,
      headers: {
        'content-type': asset.type,
        'cache-control': 'no-store',
        'x-npu-rep-asset': assetName,
      },
    })
  }

  ctx.effect(
    () => ctx.connection.fetch.register({
      path: `/${BYTES_ROUTE}`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: bytesRoute,
    }),
    `${name}: ${BYTES_ROUTE}`,
  )

  ctx.effect(
    () => ctx.connection.fetch.register({
      path: `/${HTML_ROUTE}`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: convertRoute,
    }),
    `${name}: ${HTML_ROUTE}`,
  )

  ctx.effect(
    () => ctx.connection.fetch.register({
      path: `/${ASSET_ROUTE}`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: assetRoute,
    }),
    `${name}: ${ASSET_ROUTE}`,
  )

  ctx.effect(
    () => ctx.connection.fetch.register({
      path: `/${PUBLISH_ROUTE}`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: publishRoute,
    }),
    `${name}: ${PUBLISH_ROUTE}`,
  )

  ctx.effect(
    () => ctx.connection.fetch.register({
      path: `/${REPORTS_ROUTE}`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: reportsRoute,
    }),
    `${name}: ${REPORTS_ROUTE}`,
  )

  ctx.effect(
    () => ctx.connection.fetch.register({
      path: `/${REPORT_ROUTE}`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: reportRoute,
    }),
    `${name}: ${REPORT_ROUTE}`,
  )

  ctx.effect(
    () => ctx.connection.fetch.register({
      path: `/${CLIENT_STATUS_ROUTE}`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: clientStatusRoute,
    }),
    `${name}: ${CLIENT_STATUS_ROUTE}`,
  )

  /**
   * Publish every finished `.npu-rep` staged in the run inbox without waiting for
   * a tool call, so the sidebar report appears on its own once a measurement lands.
   * `DSH_PROFILING_REPORT_WATCH` (path-separator separated) covers setups where no
   * workspace registry is reachable.
   */
  ctx.effect(() => watchArchives({
    maxAgeMs: RECENT_MS,
    roots: {
      list: async () => {
        try {
          const roots = (registry()?.list() ?? [])
            .map((item) => item?.path)
            .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
          // Only the run inbox is watched: everything else in a workspace may
          // belong to another operator, session or experiment.
          const unique = [...new Set(roots.map((item) => resolve(join(item, INBOX_RELATIVE))))]
          void hostLog('roots', { registry: Boolean(registry()), count: unique.length, first: unique[0] ?? null })
          return unique
        } catch (error) {
          void hostLog('roots-error', { error: error instanceof Error ? error.message : String(error) })
          return []
        }
      },
    },
    publish: async (input) => {
      await deliveredReady
      const key = resolve(input)
      let fingerprint: { mtimeMs: number; size: number } | undefined
      try {
        const info = await stat(input)
        fingerprint = { mtimeMs: info.mtimeMs, size: info.size }
      } catch {
        /* stat failure falls through to a normal publish attempt */
      }
      const known = deliveredIndex.get(key)
      if (known && fingerprint && known.mtimeMs === fingerprint.mtimeMs && known.size === fingerprint.size) {
        void hostLog('skipped-delivered', { input })
        return
      }
      try {
        const entry = await publishStaged(input)
        if (fingerprint) await rememberDelivered(key, fingerprint)
        void hostLog('published', { input, id: entry.id, kind: entry.kind, operator: entry.operator ?? null, label: entry.label ?? null })
      } catch (error) {
        void hostLog('publish-error', { input, error: error instanceof Error ? error.message : String(error) })
        throw error
      }
    },
    logger: (message) => { void hostLog('scan', { message }) },
  }), `${name}: archive watcher`)
}

function kindOf(input: string): PublishedReport['kind'] {
  const fileName = basename(input).toLowerCase()
  if (/baseline|before|base[._-]/u.test(fileName)) return 'baseline'
  if (/candidate|after|fixed|optim/u.test(fileName)) return 'candidate'
  return 'report'
}

/** Workspace-relative inbox that the watcher owns. */
const INBOX_RELATIVE = join('.dsh-profiling-report', 'inbox')

const STAGED_NAME = /^(\d{8}T\d{6}Z)-([0-9a-f]{8})-(.+?)__(.+)$/u

/** Parse `<stamp>-<rand>-<operator>__<label>` from a staged archive name. */
function parseStagedName(input: string): { operator?: string; label?: string; stamp?: string } {
  const stem = basename(input).replace(/\.npu-rep$/iu, '')
  const match = STAGED_NAME.exec(stem)
  if (!match) return {}
  return { stamp: match[1], operator: match[3], label: match[4] }
}

/** `20261210T164500Z` → `2026-12-10 16:45:00Z`. */
function formatStamp(stamp: string | undefined): string {
  if (!stamp || stamp.length !== 16) return 'unknown time'
  return `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)} ${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`
}

/** Lower-case, filesystem-safe token for operator and label. */
function slugify(value: string, fallback: string): string {
  const text = value.trim().toLowerCase().replace(/[^a-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '')
  return text || fallback
}

/** UTC stamp used in staged archive names. */
function utcStamp(date: Date = new Date()): string {
  return date.toISOString().replace(/[-:]/gu, '').replace(/\.\d+Z$/u, 'Z')
}

/**
 * Pick the workspace that owns an archive: explicit argument, then the registered
 * workspace containing the path, then `DSH_WORKSPACE`, then the archive directory.
 */
function resolveWorkspaceFor(
  input: string,
  explicit: unknown,
  registry: () => WorkspaceRegistryFace | undefined,
): string {
  if (typeof explicit === 'string' && explicit.trim()) return resolve(explicit.trim())
  try {
    const roots = (registry()?.list() ?? [])
      .map((item) => item?.path)
      .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      .map((item) => resolve(item))
    const containing = roots
      .filter((root) => input === root || input.startsWith(`${root}${sep}`))
      .sort((left, right) => right.length - left.length)[0]
    if (containing) return containing
  } catch {
    /* fall through to the remaining strategies */
  }
  if (process.env.DSH_WORKSPACE) return resolve(process.env.DSH_WORKSPACE)
  return dirname(input)
}
