/**
 * Right-sidebar profiling reports.
 *
 * Profiling reports for a CANN Workbench task are rendered inside the task's
 * Performance analysis page. The old right-sidebar report tabs are never opened
 * automatically; any restored tabs from an earlier session are closed so the
 * CANN Workbench task page is what remains visible.
 *
 * Every service lookup is optional: the sidebar surfaces are host-provided and
 * differ between the shipped bundles, so a missing service degrades this module
 * to a no-op instead of parking the plugin fiber.
 */
import { createElement, useEffect, useState } from 'react'
import type { Translate } from './i18n.ts'
import { NS } from './i18n.ts'
import { CLIENT_STATUS_ROUTE, REPORT_ROUTE } from '../shared/routes.ts'

export const REPORT_TAB_ID = 'dsh-profiling-report-report'
const REPORT_TAB_KIND = 'dsh-profiling-report-report'
const TASK_TAB_KIND = 'cannTask'

interface OpenTabRecord {
  readonly sessionId: string
  readonly tabId: string
  readonly kind: string
  readonly contentId: string
}

interface SidebarRightFace {
  openTab?: (id: string, options?: unknown) => unknown
  openTabIn?: (sessionId: string, id: string, options?: unknown) => unknown
  openResource?: (address: string, options?: unknown) => unknown
  closeIn?: (sessionId: string, tabId: string) => unknown
  close?: (tabId: string) => unknown
  mounted?: { getSnapshot?: () => string | undefined }
  openTabs?: {
    getSnapshot?: () => readonly OpenTabRecord[]
    subscribe?: (listener: () => void) => () => void
  }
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

export interface ReportTabsContext {
  slots: SlotsFace
  get?: (name: string, strict?: boolean) => unknown
  on?: (event: string, listener: (...args: unknown[]) => void) => (() => void) | void
  inject?: (deps: string[], callback: (scope: ReportTabsContext) => void) => unknown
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
 * Wire report tabs into the right sidebar, waiting for the sidebar services to
 * be provided.
 *
 * Plugin apply order is not guaranteed: the stock shell provides
 * `sidebarRightTabs` and `sidebarRight` from its own plugin, which may apply
 * after this one. A one-shot lookup at apply time finds nothing and silently
 * disables report tabs forever (client-status: tabs:false, right:false). Wait
 * through nested inject and the internal/service event, with a short poll
 * fallback, then register exactly once.
 */
export function setupReportTabs(ctx: ReportTabsContext, t: Translate): void {
  const readTabs = (): SidebarTabsFace | undefined => {
    const tabs = lookup<SidebarTabsFace>(ctx, 'sidebarRightTabs')
    return tabs && typeof tabs.register === 'function' ? tabs : undefined
  }
  const readRight = (): SidebarRightFace | undefined => {
    const right = lookup<SidebarRightFace>(ctx, 'sidebarRight')
    return right && (typeof right.openTab === 'function' || typeof right.openTabIn === 'function')
      ? right : undefined
  }

  let registered = false
  const register = (): boolean => {
    if (registered) return true
    const tabs = readTabs()
    const right = readRight()
    if (!tabs || !right) return false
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
    registered = true
    void postStatus({ phase: 'register', tabs: true, right: true })
    dismissReportTabs(ctx)
    return true
  }

  if (register()) return
  void postStatus({ phase: 'waiting', tabs: Boolean(readTabs()), right: Boolean(readRight()) })

  let done = false
  let timer: number | undefined
  let offService: (() => void) | undefined
  const cleanup = (): void => {
    if (timer !== undefined) {
      window.clearInterval(timer)
      timer = undefined
    }
    offService?.()
    offService = undefined
  }
  const settle = (): boolean => {
    if (done) return true
    if (!register()) return false
    done = true
    cleanup()
    return true
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['sidebarRightTabs', 'sidebarRight'], () => { settle() })
    if (done) return
  }
  if (typeof ctx.on === 'function') {
    const disposer = ctx.on('internal/service', (name: unknown) => {
      if (name === 'sidebarRightTabs' || name === 'sidebarRight' || name === 'remote') settle()
    })
    if (typeof disposer === 'function') offService = disposer
    if (done) return
  }
  let attempts = 0
  timer = window.setInterval(() => {
    attempts += 1
    if (settle()) return
    if (attempts >= 200) {
      if (timer !== undefined) {
        window.clearInterval(timer)
        timer = undefined
      }
      void postStatus({ phase: 'unavailable', tabs: Boolean(readTabs()), right: Boolean(readRight()) })
    }
  }, 50)
  ctx.effect(() => () => {
    done = true
    cleanup()
  }, `${NS}: sidebar services wait`)
}

/**
 * Close any restored right-sidebar report tabs and reveal the CANN Workbench
 * task page that they may have hidden. Reports stay inside Performance analysis.
 */
export function dismissReportTabs(ctx: ReportTabsContext): void {
  ctx.effect(() => {
    let disposed = false
    let busy = false
    let unsubscribe: (() => void) | undefined

    const tick = (): void => {
      if (disposed || busy) return
      const right = lookup<SidebarRightFace>(ctx, 'sidebarRight')
      const inventory = right?.openTabs
      if (!right || !inventory || typeof inventory.getSnapshot !== 'function') return
      const tabs = inventory.getSnapshot()
      if (!Array.isArray(tabs)) return
      const reports = tabs.filter(tab => tab.kind === REPORT_TAB_KIND)
      if (reports.length === 0) return
      busy = true
      try {
        for (const tab of reports) {
          try {
            if (typeof right.closeIn === 'function') right.closeIn(tab.sessionId, tab.tabId)
            else if (typeof right.close === 'function') right.close(tab.tabId)
          } catch {
            /* the tab may already be closing */
          }
        }
        const mounted = typeof right.mounted?.getSnapshot === 'function'
          ? right.mounted.getSnapshot() : undefined
        const taskTab = tabs.find(tab =>
          tab.kind === TASK_TAB_KIND && (mounted === undefined || tab.sessionId === mounted))
        if (taskTab && typeof right.openResource === 'function') {
          try { right.openResource(taskTab.contentId, { kind: taskTab.kind }) } catch {
            /* the task page may not be restorable in this session */
          }
        }
        void postStatus({ phase: 'dismiss', closed: reports.length })
      } finally {
        busy = false
      }
    }

    const subscribe = (): void => {
      const inventory = lookup<SidebarRightFace>(ctx, 'sidebarRight')?.openTabs
      if (!unsubscribe && inventory && typeof inventory.subscribe === 'function') {
        unsubscribe = inventory.subscribe(tick)
      }
    }

    tick()
    subscribe()
    const offService = typeof ctx.on === 'function'
      ? ctx.on('internal/service', () => { subscribe() })
      : undefined
    const timer = window.setInterval(tick, 1000)
    return () => {
      disposed = true
      window.clearInterval(timer)
      unsubscribe?.()
      if (typeof offService === 'function') offService()
    }
  }, `${NS}: dismiss report tabs`)
}
