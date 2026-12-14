/**
 * Browser half: register a `.npu-rep` document previewer that loads report
 * bytes and mounts the Vite Vue viewer (native). Legacy HTML iframe convert
 * remains behind `window.__DSH_NPU_REP_PREVIEW__ = 'iframe'`.
 *
 * Runtime value imports are limited to the platform seed table (see dsh-web
 * `PLATFORM_MODULES`: react / react-dom / cordis / slots / …). Do NOT import
 * `@deepseek-ai/dsh-util-crypto` — it is not seeded; materialize() would throw
 * and the Cordis fiber never reaches apply(). The Vue library is never imported
 * here — it loads as a separate IIFE from /api/dsh-profiling-report/assets/.
 */
import { createElement, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { COMPARE_DESCRIPTOR_EXTENSION, parseCompareDescriptor, type CompareDescriptor } from '../shared/compareDescriptor.ts'
import { durationSummaryText, type CompareDurationSummary } from './compareDuration.ts'
import { fetchReportBytes } from './fetchReportBytes.ts'
import { DICTS, formatMessage, NS, type Translate } from './i18n.ts'
import { basename } from './pathBrowser.ts'
import { NpuRepPreview } from './NpuRepPreview.tsx'
import { registerReportTab, startReportAutoOpen, type ReportTabsContext } from './ReportTabs.tsx'
import { sessionRemoteOf, type SessionRemoteBridge } from './remoteSession.ts'
import css from './styles.css'

function mintRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `dpr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

interface LocaleService {
  register(ns: string, dicts: Record<string, Record<string, string>>): () => void
  bind(ns: string): Translate
  /** Active UI locale when the host exposes it (e.g. zh-CN / en). */
  locale?: string | (() => string)
}

interface DocumentPreviewRegistration {
  id: string
  extensions: string[]
  binaryExtensions?: string[]
  priority?: string
  title: string | (() => string)
  loading: 'renderer'
  wrap?: boolean
}

interface DocumentPreviewsService {
  register(registration: DocumentPreviewRegistration): unknown
}

interface FileResourceMeta {
  absolutePath?: string
  path?: string
  version?: string
}

interface SlotComponentProps {
  /** Session that owns this session-scoped document tab. */
  sessionId?: string
  /** `dsh-resource://file/…` address string from DocumentBodyOwner. */
  resourceAddress?: string
  content?: {
    kind?: string
    loaded?: (version?: string) => void
    failed?: () => void
    reload?: () => void
    revision?: number
  }
  useTabInfo?: () => { tab?: { sessionId?: string; contentId?: string } }
  /** Standard resource hook: pass the file address, read metadata. */
  useResource?: (address: string) => { value?: FileResourceMeta; status?: string }
}

interface SlotsService {
  inject(name: string, callback: () => unknown): unknown
  register(
    registration: { name: string; key?: string; locale?: string },
    component: (props: SlotComponentProps) => unknown,
  ): unknown
}

interface ClientContext {
  locale: LocaleService
  slots: SlotsService
  documentPreviews?: DocumentPreviewsService
  get?(name: string, strict?: boolean): unknown
  on?(event: string, listener: (...args: unknown[]) => void): () => void
  effect(effect: () => unknown, label?: string): unknown
  /** Nested Cordis inject — waits for services without blocking the outer fiber. */
  inject?(deps: string[], callback: (scope: ClientContext) => void): unknown
}

const PREVIEW_ID = 'dsh-profiling-report-npu-rep'
const COMPARE_PREVIEW_ID = 'dsh-profiling-report-npu-rep-compare'
const COMPARE_TOOL_NAME = 'npu_rep_compare'
const COMPARE_MARKER = '[npu-rep-compare]'
const OPEN_TOOL_NAME = 'npu_rep_open'
const OPEN_MARKER = '[npu-rep-open]'
const DOC_SLOT = 'sidebar.right.tab.document'
const STYLE_ID = 'dsh-profiling-report-style'

/**
 * Decode a `dsh-resource://file/{session|absolute}/…` address into a host path.
 * Kept local — `@deepseek-ai/dsh-util-workspace-path` is not a platform seed.
 */
function pathFromResourceAddress(address: string | undefined): string | undefined {
  if (typeof address !== 'string' || !address.startsWith('dsh-resource://file/')) return undefined
  const body = address.slice('dsh-resource://file/'.length).split(/[?#]/u)[0] ?? ''
  const parts = body.split('/')
  const scope = parts[0]
  try {
    if (scope === 'session' && parts.length >= 3) {
      const path = parts.slice(2).map((segment) => decodeURIComponent(segment)).join('/')
      return path.trim() || undefined
    }
    if (scope === 'absolute' && parts.length >= 2) {
      const rest = parts.slice(1).map((segment) => decodeURIComponent(segment)).join('/')
      // Absolute addresses drop the leading `/` (UNC keeps an empty first segment).
      if (rest.startsWith('/')) return rest
      if (/^[A-Za-z]:\//u.test(rest)) return rest
      return `/${rest}`
    }
  } catch {
    return undefined
  }
  return undefined
}

function filePathOf(props: SlotComponentProps, meta: FileResourceMeta | undefined): string | undefined {
  const absolute = meta?.absolutePath || meta?.path || pathFromResourceAddress(props.resourceAddress)
  return typeof absolute === 'string' && absolute.trim() ? absolute.trim() : undefined
}

function hostLocaleOf(locale: LocaleService): string | undefined {
  const value = typeof locale.locale === 'function' ? locale.locale() : locale.locale
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function PreviewBody(props: SlotComponentProps & {
  t: Translate
  sessionRemote?: SessionRemoteBridge
  uiLocale?: string
}) {
  const address = typeof props.resourceAddress === 'string' ? props.resourceAddress : undefined
  const meta = address && props.useResource ? props.useResource(address).value : undefined
  const path = filePathOf(props, meta)
  const content = props.content
  // `useTabInfo` is a slot helper: call it unconditionally so the hook count
  // never depends on whether the slot supplied `sessionId`.
  const tabSessionId = props.useTabInfo?.()?.tab?.sessionId
  const sessionId = props.sessionId ?? tabSessionId
  const onLoaded = useCallback((version?: unknown) => {
    content?.loaded?.(typeof version === 'string' ? version : meta?.version ?? 'npu-rep')
  }, [content, meta?.version])
  const onFailed = useCallback(() => {
    content?.failed?.()
  }, [content])

  return createElement('div', { className: 'dpr-root' }, createElement(NpuRepPreview, {
    filePath: path,
    sessionId,
    locale: props.uiLocale,
    mintRequestId,
    promptSession: props.sessionRemote?.prompt,
    waitForSession: props.sessionRemote?.wait,
    t: props.t,
    revision: content?.revision,
    onLoaded,
    onFailed,
  }))
}

type CompareState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; descriptor: CompareDescriptor }

function ComparePreviewBody(props: SlotComponentProps & {
  t: Translate
  sessionRemote?: SessionRemoteBridge
  uiLocale?: string
}) {
  const address = typeof props.resourceAddress === 'string' ? props.resourceAddress : undefined
  const meta = address && props.useResource ? props.useResource(address).value : undefined
  const descriptorPath = filePathOf(props, meta)
  const content = props.content
  const revision = content?.revision
  // `useTabInfo` is a slot helper: call it unconditionally so the hook count
  // never depends on whether the slot supplied `sessionId`.
  const tabSessionId = props.useTabInfo?.()?.tab?.sessionId
  const sessionId = props.sessionId ?? tabSessionId
  const [state, setState] = useState<CompareState>({ kind: 'loading' })

  useEffect(() => {
    let cancelled = false
    const abort = new AbortController()
    if (!descriptorPath) {
      setState({ kind: 'error', message: props.t('missingPath') })
      content?.failed?.()
      return () => {
        cancelled = true
        abort.abort()
      }
    }
    setState({ kind: 'loading' })
    void (async () => {
      try {
        const file = await fetchReportBytes(descriptorPath, sessionId, abort.signal)
        if (cancelled) return
        const descriptor = parseCompareDescriptor(new TextDecoder().decode(file.buffer), descriptorPath)
        if (!descriptor) throw new Error(props.t('compareInvalid'))
        if (!cancelled) setState({ kind: 'ready', descriptor })
      } catch (error) {
        if (cancelled) return
        setState({
          kind: 'error',
          message: error instanceof Error ? error.message : String(error),
        })
        content?.failed?.()
      }
    })()
    return () => {
      cancelled = true
      abort.abort()
    }
  }, [content, descriptorPath, props.t, revision, sessionId])

  const onLoaded = useCallback((version?: unknown) => {
    content?.loaded?.(typeof version === 'string' ? version : meta?.version ?? 'npu-rep')
  }, [content, meta?.version])
  const onFailed = useCallback(() => {
    content?.failed?.()
  }, [content])

  if (state.kind === 'error') {
    return createElement('div', { className: 'dpr-compare-state dpr-compare-state--error' }, state.message)
  }
  if (state.kind !== 'ready') {
    return createElement('div', { className: 'dpr-compare-state' }, props.t('comparePreparing'))
  }

  return createElement('div', { className: 'dpr-root' }, createElement(NpuRepPreview, {
    filePath: state.descriptor.current,
    baselinePath: state.descriptor.baseline,
    baselineOperatorId: state.descriptor.operator,
    sessionId,
    locale: props.uiLocale,
    mintRequestId,
    promptSession: props.sessionRemote?.prompt,
    waitForSession: props.sessionRemote?.wait,
    t: props.t,
    revision,
    onLoaded,
    onFailed,
  }))
}

interface CompareToolContentItem {
  type?: string
  text?: string
}

interface CompareToolBlock {
  argsRaw?: string
  call?: { argsRaw?: string }
  content?: readonly CompareToolContentItem[]
  isError?: boolean
  error?: { name?: string; code?: string }
}

interface CompareToolProps {
  callId?: string
  phase?: 'preparing' | 'start' | 'result'
  block?: CompareToolBlock
  openFile?: (path: string, options?: { line?: number }) => void | Promise<void>
  t?: Translate
}

function toolArgsOf(props: CompareToolProps): Record<string, unknown> {
  const raw = props.block?.call?.argsRaw ?? props.block?.argsRaw ?? ''
  try {
    const value: unknown = JSON.parse(raw)
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function toolResultJson(props: CompareToolProps, marker: string): Record<string, unknown> | null {
  const text = (props.block?.content ?? [])
    .map((item) => (typeof item?.text === 'string' ? item.text : ''))
    .join('\n')
  const at = text.lastIndexOf(marker)
  if (at < 0) return null
  const json = (text.slice(at + marker.length).trim().split('\n')[0] ?? '').trim()
  try {
    const value: unknown = JSON.parse(json)
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

function descriptorPathOf(props: CompareToolProps): string | undefined {
  const value = toolResultJson(props, COMPARE_MARKER)
  const path = value?.descriptorPath
  return typeof path === 'string' && path.trim() ? path.trim() : undefined
}

function openPathOf(props: CompareToolProps): string | undefined {
  const value = toolResultJson(props, OPEN_MARKER)
  const path = value?.path
  return typeof path === 'string' && path.trim() ? path.trim() : undefined
}

function toolCardRow(label: string, value: string): ReactNode {
  return createElement('div', { className: 'dpr-tool-card__row' },
    createElement('span', { className: 'dpr-tool-card__label' }, label),
    createElement('span', { className: 'dpr-tool-card__value', title: value },
      basename(value) || value))
}

function CompareToolRow(props: CompareToolProps): ReactNode {
  const descriptorPath = descriptorPathOf(props)
  const args = toolArgsOf(props)
  const current = typeof args.current === 'string' ? args.current : ''
  const baseline = typeof args.baseline === 'string' ? args.baseline : ''
  const operator = typeof args.operator === 'string' ? args.operator : ''
  const summary = (toolResultJson(props, COMPARE_MARKER)?.summary ?? null) as CompareDurationSummary | null
  const duration = durationSummaryText(summary)
  const isError = props.block?.isError === true
  const openFile = props.openFile
  const callId = props.callId
  const opened = useRef(false)
  const t = props.t

  const open = useCallback(() => {
    if (!descriptorPath || typeof openFile !== 'function') return
    void Promise.resolve(openFile(descriptorPath)).catch(() => undefined)
  }, [descriptorPath, openFile])

  useEffect(() => {
    if (!descriptorPath || isError || opened.current || typeof openFile !== 'function') return
    const storageKey = `dsh-profiling-report:compare:${callId ?? descriptorPath}`
    try {
      if (window.sessionStorage.getItem(storageKey)) {
        opened.current = true
        return
      }
    } catch {
      // Session storage is optional; a missing store only weakens replay de-duplication.
    }
    opened.current = true
    try {
      window.sessionStorage.setItem(storageKey, '1')
    } catch {
      // Ignore storage failures; the in-memory guard still covers this mount.
    }
    void Promise.resolve(openFile(descriptorPath)).catch(() => {
      opened.current = false
      try {
        window.sessionStorage.removeItem(storageKey)
      } catch {
        // Ignore storage failures.
      }
    })
  }, [callId, descriptorPath, isError, openFile])

  const state = props.phase === 'result' ? (isError ? 'error' : 'ok') : 'running'
  const label = state === 'error'
    ? t?.('compareFailed') ?? 'Comparison failed'
    : state === 'ok'
      ? t?.('compareOpened') ?? 'Comparison opened in the sidebar'
      : t?.('comparePreparing') ?? 'Preparing comparison…'

  return createElement('div', {
    className: 'dpr-tool-card',
    'data-tool': COMPARE_TOOL_NAME,
    'data-state': state,
  },
  createElement('div', { className: 'dpr-tool-card__head' },
    createElement('span', { className: 'dpr-tool-card__glyph', 'aria-hidden': 'true' }, 'A/B'),
    createElement('span', { className: 'dpr-tool-card__title' },
      t?.('compareTitle') ?? 'Report comparison'),
    createElement('span', { className: `dpr-tool-card__state dpr-tool-card__state--${state}` }, label)),
  createElement('div', { className: 'dpr-tool-card__rows' },
    toolCardRow(t?.('compareCurrent') ?? 'Current', current),
    toolCardRow(t?.('compareBaseline') ?? 'Baseline', baseline),
    duration ? toolCardRow(t?.('compareDuration') ?? 'Duration', duration) : null,
    operator ? toolCardRow(t?.('compareOperator') ?? 'Operator', operator) : null),
  createElement('div', { className: 'dpr-tool-card__actions' },
    createElement('button', {
      type: 'button',
      className: 'dpr-tool-card__button',
      disabled: !descriptorPath,
      onClick: open,
    }, t?.('compareOpenAgain') ?? 'Open in sidebar')))
}

function OpenToolRow(props: CompareToolProps): ReactNode {
  const path = openPathOf(props) ?? (() => {
    const args = toolArgsOf(props)
    return typeof args.path === 'string' ? args.path : undefined
  })()
  const isError = props.block?.isError === true
  const openFile = props.openFile
  const callId = props.callId
  const opened = useRef(false)
  const t = props.t

  const open = useCallback(() => {
    if (!path || typeof openFile !== 'function') return
    void Promise.resolve(openFile(path)).catch(() => undefined)
  }, [openFile, path])

  useEffect(() => {
    if (!path || isError || opened.current || typeof openFile !== 'function') return
    const storageKey = `dsh-profiling-report:open:${callId ?? path}`
    try {
      if (window.sessionStorage.getItem(storageKey)) {
        opened.current = true
        return
      }
    } catch {
      // Session storage is optional; a missing store only weakens replay de-duplication.
    }
    opened.current = true
    try {
      window.sessionStorage.setItem(storageKey, '1')
    } catch {
      // Ignore storage failures; the in-memory guard still covers this mount.
    }
    void Promise.resolve(openFile(path)).catch(() => {
      opened.current = false
      try {
        window.sessionStorage.removeItem(storageKey)
      } catch {
        // Ignore storage failures.
      }
    })
  }, [callId, isError, openFile, path])

  const state = props.phase === 'result' ? (isError ? 'error' : 'ok') : 'running'
  const label = state === 'error'
    ? t?.('openFailed') ?? 'Could not open the report'
    : state === 'ok'
      ? t?.('openOpened') ?? 'Opened in the sidebar'
      : t?.('loadingNative') ?? 'Opening profiling report…'

  return createElement('div', {
    className: 'dpr-tool-card',
    'data-tool': OPEN_TOOL_NAME,
    'data-state': state,
  },
  createElement('div', { className: 'dpr-tool-card__head' },
    createElement('span', { className: 'dpr-tool-card__glyph', 'aria-hidden': 'true' }, 'REP'),
    createElement('span', { className: 'dpr-tool-card__title' },
      t?.('openTitle') ?? 'Profiling report'),
    createElement('span', { className: `dpr-tool-card__state dpr-tool-card__state--${state}` }, label)),
  createElement('div', { className: 'dpr-tool-card__rows' },
    toolCardRow(t?.('openPathLabel') ?? 'Report', path ?? '')),
  createElement('div', { className: 'dpr-tool-card__actions' },
    createElement('button', {
      type: 'button',
      className: 'dpr-tool-card__button',
      disabled: !path,
      onClick: open,
    }, t?.('openAgain') ?? 'Open again')))
}

function registerSlot(ctx: ClientContext, t: Translate, sessionRemote: () => SessionRemoteBridge | undefined): void {
  const uiLocale = hostLocaleOf(ctx.locale)

  // Slot key must equal DocumentPreviewDefinition.id (stock previewers use `key`, not `id`).
  ctx.slots.inject(DOC_SLOT, () => ctx.slots.register(
    { name: DOC_SLOT, key: PREVIEW_ID, locale: NS },
    (props) => createElement(PreviewBody, { ...props, t, sessionRemote: sessionRemote(), uiLocale }),
  ))
}

function registerMeta(ctx: ClientContext, documentPreviews: DocumentPreviewsService, t: Translate): void {
  ctx.effect(() => documentPreviews.register({
    id: PREVIEW_ID,
    extensions: ['npu-rep', 'rep', 'ncrep'],
    binaryExtensions: ['npu-rep', 'rep', 'ncrep'],
    priority: 'extension',
    title: () => t('previewTitle'),
    loading: 'renderer',
    wrap: false,
  }), `${NS}: document preview meta`)
}

function registerCompareSlot(ctx: ClientContext, t: Translate, sessionRemote: () => SessionRemoteBridge | undefined): void {
  const uiLocale = hostLocaleOf(ctx.locale)
  ctx.slots.inject(DOC_SLOT, () => ctx.slots.register(
    { name: DOC_SLOT, key: COMPARE_PREVIEW_ID, locale: NS },
    (props) => createElement(ComparePreviewBody, { ...props, t, sessionRemote: sessionRemote(), uiLocale }),
  ))
}

function registerCompareMeta(ctx: ClientContext, documentPreviews: DocumentPreviewsService, t: Translate): void {
  ctx.effect(() => documentPreviews.register({
    id: COMPARE_PREVIEW_ID,
    extensions: [COMPARE_DESCRIPTOR_EXTENSION, 'npu-rep-compare'],
    priority: 'extension',
    title: () => t('compareTitle'),
    loading: 'renderer',
    wrap: false,
  }), `${NS}: compare preview meta`)
}

function registerCompareToolView(ctx: ClientContext, t: Translate): void {
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register(
    { name: 'tool.call.toolview', key: COMPARE_TOOL_NAME, locale: NS },
    (props) => createElement(CompareToolRow, { ...(props as unknown as CompareToolProps), t }),
  ))
}

function registerOpenToolView(ctx: ClientContext, t: Translate): void {
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register(
    { name: 'tool.call.toolview', key: OPEN_TOOL_NAME, locale: NS },
    (props) => createElement(OpenToolRow, { ...(props as unknown as CompareToolProps), t }),
  ))
}

/**
 * `documentPreviews` is provided by the stock documentpreview fiber. Declaring
 * it in top-level `inject` parks this plugin forever on pages where the Cordis
 * isolate map does not yet expose that name to siblings. Resolve it via
 * `ctx.get` (no inject required) and fall back to nested `ctx.inject` / the
 * `internal/service` event so registration still happens once the provider is live.
 */
function whenDocumentPreviews(ctx: ClientContext, run: (service: DocumentPreviewsService) => void): void {
  const read = (): DocumentPreviewsService | undefined => {
    if (typeof ctx.get !== 'function') return undefined
    // strict=false: accept a provider still finishing LOADING.
    const service = ctx.get('documentPreviews', false) as DocumentPreviewsService | undefined
    return service && typeof service.register === 'function' ? service : undefined
  }

  const ready = read()
  if (ready) {
    run(ready)
    return
  }

  let done = false
  const finish = (service: DocumentPreviewsService): void => {
    if (done) return
    done = true
    run(service)
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['documentPreviews'], (scope) => {
      const service = scope.documentPreviews
        ?? (typeof scope.get === 'function'
          ? scope.get('documentPreviews', false) as DocumentPreviewsService | undefined
          : undefined)
      if (service && typeof service.register === 'function') finish(service)
    })
  }

  // Event + short poll cover hosts where nested inject never wakes.
  const onService = typeof ctx.on === 'function'
    ? ctx.on('internal/service', (name: unknown) => {
      if (name !== 'documentPreviews') return
      const service = read()
      if (service) finish(service)
    })
    : undefined

  let attempts = 0
  const timer = window.setInterval(() => {
    attempts += 1
    const service = read()
    if (service) {
      window.clearInterval(timer)
      onService?.()
      finish(service)
      return
    }
    if (attempts >= 100) {
      window.clearInterval(timer)
      onService?.()
      console.error(`[${NS}] documentPreviews never became available`)
    }
  }, 50)

  ctx.effect(() => () => {
    window.clearInterval(timer)
    onService?.()
  }, `${NS}: documentPreviews wait`)
}

function apply(ctx: ClientContext): void {
  ctx.effect(() => {
    document.getElementById(STYLE_ID)?.remove()
    const tag = document.createElement('style')
    tag.id = STYLE_ID
    tag.dataset.plugin = NS
    tag.textContent = css
    document.head.append(tag)
    return () => { tag.remove() }
  }, `${NS}: stylesheet`)

  ctx.effect(() => ctx.locale.register(NS, DICTS), `${NS}: dictionaries`)
  // The platform bind ignores params; wrap it so `t(key, { n })` interpolates.
  const translate = ctx.locale.bind(NS)
  const t: Translate = (key, params) => formatMessage(translate(key), params)
  const sessionRemote = sessionRemoteOf(ctx)
  registerSlot(ctx, t, sessionRemote)
  registerCompareSlot(ctx, t, sessionRemote)
  registerCompareToolView(ctx, t)
  registerOpenToolView(ctx, t)
  whenDocumentPreviews(ctx, (documentPreviews) => {
    registerMeta(ctx, documentPreviews, t)
    registerCompareMeta(ctx, documentPreviews, t)
  })

  // Profiling reports published by `npu_rep_stage` / `npu_rep_report` open
  // themselves in the right sidebar; when the host exposes no sidebar-right
  // surface this is a no-op.
  const reportTabs = registerReportTab(ctx as unknown as ReportTabsContext, t)
  startReportAutoOpen(ctx as unknown as ReportTabsContext, reportTabs)
}

module.exports = {
  name: NS,
  // Cordis service names. Do NOT list documentPreviews here — it parks the fiber.
  // Package load order (documentpreview before us) is dsh.client.inject.
  inject: ['slots', 'locale'],
  apply,
}
