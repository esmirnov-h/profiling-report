import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { REPORT_TAB_ID, setupReportTabs, type ReportTabsContext } from '../src/client/ReportTabs.tsx'

function createHarness(initial: Record<string, unknown> = {}) {
  const services: Record<string, unknown> = { ...initial }
  const status: Record<string, unknown>[] = []
  const opened: Array<{ id: string; options?: unknown }> = []
  const closed: Array<{ sessionId: string; tabId: string }> = []
  const revealed: Array<{ address: string; options?: unknown }> = []
  const registeredTabs: Record<string, unknown>[] = []
  const registeredSlots: Record<string, unknown>[] = []
  const disposers: Array<() => void> = []
  const listeners = new Map<string, (...args: unknown[]) => void>()

  const ctx: ReportTabsContext = {
    slots: {
      inject: (_name, cb) => { cb(); return undefined },
      register: (registration) => { registeredSlots.push(registration); return undefined },
    },
    get: (name) => services[name],
    on: (event, listener) => {
      listeners.set(event, listener)
      return () => { listeners.delete(event) }
    },
    inject: (_deps, _cb) => undefined,
    effect: (fn) => {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer as () => void)
      return () => {}
    },
  }
  return { ctx, t: (key: string) => key, services, status, opened, closed, revealed, registeredTabs, registeredSlots, disposers, listeners }
}

function createSidebarRight(h: ReturnType<typeof createHarness>) {
  return {
    openTab: (id: string, options?: unknown) => { h.opened.push({ id, options }) },
    openResource: (address: string, options?: unknown) => { h.revealed.push({ address, options }) },
    closeIn: (sessionId: string, tabId: string) => { h.closed.push({ sessionId, tabId }) },
    mounted: { getSnapshot: () => 'session-1' },
    openTabs: {
      getSnapshot: () => [
        { sessionId: 'session-1', tabId: 'report-tab', kind: REPORT_TAB_ID, contentId: 'report-content' },
        { sessionId: 'session-1', tabId: 'task-tab', kind: 'cannTask', contentId: 'dsh-resource://cann-task/ws/task' },
      ],
      subscribe: () => () => {},
    },
  }
}

function installGlobals(status: Record<string, unknown>[]) {
  const store = new Map<string, string>()
  const g = globalThis as Record<string, any>
  const originalWindow = g.window
  const originalDocument = g.document
  const originalFetch = g.fetch
  g.window = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value) },
    },
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
    clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
  }
  g.document = {
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  g.fetch = async (url: unknown, init?: { body?: string }) => {
    const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : {}
    if (String(url).includes('/client-status')) {
      status.push(body)
      return { json: async () => ({ ok: true }) }
    }
    return { json: async () => ({ ok: false }) }
  }
  return () => {
    g.window = originalWindow
    g.document = originalDocument
    g.fetch = originalFetch
  }
}

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms))

describe('report tabs sidebar registration', () => {
  it('waits for sidebar services and closes restored report tabs instead of opening them', async () => {
    const h = createHarness()
    const restore = installGlobals(h.status)
    try {
      setupReportTabs(h.ctx, h.t)
      assert.equal(h.registeredTabs.length, 0)
      assert.ok(h.status.some((item) => item.phase === 'waiting'))

      // The stock sidebar plugin applies later and provides its faces.
      h.services.sidebarRightTabs = {
        register: (reg: Record<string, unknown>) => { h.registeredTabs.push(reg); return () => {} },
      }
      h.services.sidebarRight = createSidebarRight(h)
      h.listeners.get('internal/service')?.('sidebarRightTabs')
      await tick()

      assert.equal(h.registeredTabs.length, 1)
      assert.equal(h.registeredTabs[0].id, REPORT_TAB_ID)
      assert.ok(h.registeredSlots.some((slot) => slot.key === REPORT_TAB_ID))
      assert.ok(h.status.some((item) => item.phase === 'register' && item.tabs === true && item.right === true))
      assert.equal(h.opened.length, 0)
      assert.deepEqual(h.closed, [{ sessionId: 'session-1', tabId: 'report-tab' }])
      assert.deepEqual(h.revealed, [{ address: 'dsh-resource://cann-task/ws/task', options: { kind: 'cannTask' } }])
      assert.ok(h.status.some((item) => item.phase === 'dismiss' && item.closed === 1))
    } finally {
      h.disposers.forEach((dispose) => dispose())
      restore()
    }
  })

  it('registers immediately when sidebar services already exist', async () => {
    const h = createHarness({
      sidebarRightTabs: {
        register: (reg: Record<string, unknown>) => { h.registeredTabs.push(reg); return () => {} },
      },
    })
    h.services.sidebarRight = createSidebarRight(h)
    const restore = installGlobals(h.status)
    try {
      setupReportTabs(h.ctx, h.t)
      await tick()
      assert.equal(h.registeredTabs.length, 1)
      assert.equal(h.opened.length, 0)
      assert.equal(h.closed.length, 1)
      assert.equal(h.revealed.length, 1)
      assert.ok(!h.status.some((item) => item.phase === 'waiting'))
    } finally {
      h.disposers.forEach((dispose) => dispose())
      restore()
    }
  })
})
