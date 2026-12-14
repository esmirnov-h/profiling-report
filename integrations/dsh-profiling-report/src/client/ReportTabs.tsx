/**
 * Right-sidebar profiling reports.
 *
 * The host half converts a measured `.npu-rep` into self-contained HTML and
 * registers it (`npu_rep_report` / PUBLISH_ROUTE). This half subscribes to the
 * registry and opens one tab per new report by itself, so a finished operator
 * task lands its baseline/candidate reports in the sidebar without the user
 * opening anything.
 *
 * Every service lookup is optional: the sidebar surfaces are host-provided and
 * differ between the shipped bundles, so a missing service degrades this module
 * to a no-op instead of parking the plugin fiber.
 */
import { createElement, useEffect, useState } from 'react'
import type { Translate } from './i18n.ts'
import { NS } from './i18n.ts'
import { CLIENT_STATUS_ROUTE, REPORT_ROUTE, REPORTS_ROUTE } from '../shared/routes.ts'

export const REPORT_TAB_ID = 'dsh-profiling-report-report'
const REPORT_TAB_KIND = 'dsh-profiling-report-report'
const OPENED_KEY = `${NS}.opened-reports`
const POLL_MS = 4000

interface SidebarRightFace {
  openTab?: (id: string, options?: unknown) => unknown
  openTabIn?: (sessionId: string, id: string, options?: unknown) => unknown
}

interface SidebarTabsFace {
  register: (registration: Record<string, unknown>) => unknown
}

interface SlotsFace {
  inject: (name: string, callback: () => unknown) => unknown
  register: (
    registration: { name: string; key?: string; locale?: string },
    component: (props: ReportTabProps) => unknown,
  ) => unknown
}

interface ReportTabProps {
  useTabInfo?: () => { tab?: { sessionId?: string; navigation?: { params?: { reportId?: string } } } }
}

interface ReportMeta {
  id: string
  title: string
  kind: string
}

export interface ReportTabsContext {
  slots: SlotsFace
  get?: (name: string, strict?: boolean) => unknown
  effect: (effect: () => unknown, label?: string) => unknown
}

function lookup<T>(ctx: ReportTabsContext, serviceName: string): T | undefined {
  const read = (key: string): unknown => {
    try {
      return typeof ctx.get === 'function' ? ctx.get(key, false) : undefined
    } catch {
      return undefined
    }
  }
  const direct = read(serviceName) as T | undefined
  if (direct) return direct
  const remote = read('remote') as { client?: Record<string, unknown> } | undefined
  return (remote?.client?.[serviceName] as T | undefined) ?? undefined
}

function openedIds(): Set<string> {
  const set = new Set<string>()
  try {
    const raw = window.localStorage.getItem(OPENED_KEY)
    if (raw) for (const id of JSON.parse(raw) as unknown[]) if (typeof id === 'string') set.add(id)
  } catch {
    /* private mode — fall back to the in-memory set only */
  }
  return set
}

function rememberOpened(ids: Set<string>): void {
  try {
    window.localStorage.setItem(OPENED_KEY, JSON.stringify([...ids].slice(-200)))
  } catch {
    /* ignore quota/private-mode failures */
  }
}

async function fetchReports(): Promise<ReportMeta[]> {
  const res = await fetch(`/${REPORTS_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })
  const body = await res.json() as { ok?: boolean; reports?: ReportMeta[] }
  return body?.ok && Array.isArray(body.reports) ? body.reports : []
}

async function fetchReportHtml(id: string): Promise<string> {
  const res = await fetch(`/${REPORT_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id }),
  })
  const body = await res.json() as { ok?: boolean; html?: string; error?: { message?: string } }
  if (!body?.ok || typeof body.html !== 'string') {
    throw new Error(body?.error?.message || `report failed (HTTP ${res.status})`)
  }
  return body.html
}

async function postStatus(payload: Record<string, unknown>): Promise<void> {
  try {
    await fetch(`/${CLIENT_STATUS_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
  } catch {
    /* status is diagnostics only */
  }
}

function ReportTabBody({ props, t }: { props: ReportTabProps; t: Translate }) {
  const reportId = props.useTabInfo?.()?.tab?.navigation?.params?.reportId
  const [html, setHtml] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!reportId) return
    let disposed = false
    fetchReportHtml(reportId)
      .then((value) => { if (!disposed) setHtml(value) })
      .catch((reason: unknown) => {
        if (!disposed) setError(reason instanceof Error ? reason.message : String(reason))
      })
    return () => { disposed = true }
  }, [reportId])

  if (!reportId) {
    return createElement('div', { className: 'dpr-root dpr-report-empty' }, t('reportTabMissing'))
  }
  if (error) {
    return createElement('div', { className: 'dpr-root dpr-report-empty' }, `${t('loadFailed')}: ${error}`)
  }
  if (!html) {
    return createElement('div', { className: 'dpr-root dpr-report-empty' }, t('reportTabLoading'))
  }
  return createElement('iframe', {
    className: 'dpr-report-frame',
    title: reportId,
    srcDoc: html,
    sandbox: 'allow-scripts allow-same-origin allow-popups allow-downloads',
  })
}

/**
 * Register the report tab type and its body component. Returns false when this
 * bundle exposes no sidebar-right surface, so the caller can skip polling.
 */
export function registerReportTab(ctx: ReportTabsContext, t: Translate): boolean {
  const tabs = lookup<SidebarTabsFace>(ctx, 'sidebarRightTabs')
  const right = lookup<SidebarRightFace>(ctx, 'sidebarRight')
  void postStatus({
    phase: 'register',
    tabs: Boolean(tabs && typeof tabs.register === 'function'),
    right: Boolean(right && (typeof right.openTab === 'function' || typeof right.openTabIn === 'function')),
  })
  if (!tabs || typeof tabs.register !== 'function') return false

  try {
    ctx.effect(() => tabs.register({
      id: REPORT_TAB_ID,
      kind: REPORT_TAB_KIND,
      multiple: true,
      patterns: ['dsh-resource://dsh-profiling-report/**'],
      canOpen: () => true,
      priority: 'extension',
      title: () => t('reportTabTitle'),
    }), `${NS}: report tab type`)
  } catch {
    return false
  }

  try {
    ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
      { name: 'sidebar.right.pane.tab', key: REPORT_TAB_ID, locale: NS },
      (props) => createElement(ReportTabBody, { props, t }),
    ))
  } catch {
    /* the tab type still opens with the stock body */
  }
  return true
}

/**
 * Open a tab for every report the host published and this browser has not shown
 * yet. Runs until the plugin unloads; a transient host error is retried on the
 * next tick rather than disabling the feature.
 */
export function startReportAutoOpen(ctx: ReportTabsContext, enabled: boolean): void {
  if (!enabled) return
  ctx.effect(() => {
    const opened = openedIds()
    let disposed = false
    let busy = false

    const tick = async (): Promise<void> => {
      if (disposed || busy || document.hidden) return
      const right = lookup<SidebarRightFace>(ctx, 'sidebarRight')
      if (!right || (typeof right.openTab !== 'function' && typeof right.openTabIn !== 'function')) return
      busy = true
      try {
        const reports = await fetchReports()
        let openedNow = 0
        for (const report of [...reports].reverse()) {
          if (disposed || opened.has(report.id)) continue
          opened.add(report.id)
          rememberOpened(opened)
          if (typeof right.openTab === 'function') {
            right.openTab(REPORT_TAB_ID, { params: { reportId: report.id } })
            openedNow += 1
          }
        }
        if (reports.length > 0) {
          void postStatus({ phase: 'tick', reports: reports.length, openedNow, openedTotal: opened.size })
        }
      } catch {
        /* host not ready or route not mounted yet — retry next tick */
      } finally {
        busy = false
      }
    }

    void tick()
    const timer = window.setInterval(() => { void tick() }, POLL_MS)
    document.addEventListener('visibilitychange', tick)
    return () => {
      disposed = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, `${NS}: report auto-open`)
}
