import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sessionRemoteOf, type RemoteSessionContext } from '../src/client/remoteSession.ts'

const request = {
  requestId: 'r',
  sessionId: 's',
  mode: 'queue' as const,
  content: [{ type: 'text' as const, text: 'hi' }],
}

const waitRequest = { sessionId: 's', timeoutMs: 30_000 }

test('resolves remote through nested inject instead of a guarded direct read', async () => {
  let resolveScope: ((scope: RemoteSessionContext) => void) | undefined
  const ctx: RemoteSessionContext = {
    inject(deps, callback) {
      assert.deepEqual(deps, ['remote', 'remote.session'])
      resolveScope = callback
    },
    get() {
      throw new Error('ctx.get must not be used when nested inject exists')
    },
  }

  const getRemote = sessionRemoteOf(ctx)
  assert.equal(getRemote(), undefined)

  const session = {
    prompt: async (input: typeof request) => ({ ok: true as const, value: { accepted: true as const }, input }),
  }
  resolveScope!({ ...ctx, remote: { session } } as RemoteSessionContext)
  const remote = getRemote()
  assert.equal(typeof remote?.prompt, 'function')
  assert.deepEqual(await remote!.prompt(request), { ok: true, value: { accepted: true }, input: request })
})

test('exposes session/wait and forwards the abort signal', async () => {
  const calls: Array<{ request: unknown; signal?: AbortSignal }> = []
  let resolveScope: ((scope: RemoteSessionContext) => void) | undefined
  const ctx: RemoteSessionContext = {
    inject(_deps, callback) {
      resolveScope = callback
    },
  }
  const getRemote = sessionRemoteOf(ctx)
  const signal = new AbortController().signal
  const session = {
    prompt: async () => ({ ok: true as const, value: { accepted: true as const } }),
    wait: async (input: unknown, waitSignal?: AbortSignal) => {
      calls.push({ request: input, signal: waitSignal })
      return { ok: true as const, value: { reason: 'idle' as const, state: { running: false, active: false } } }
    },
  }
  resolveScope!({ ...ctx, remote: { session } } as RemoteSessionContext)
  const remote = getRemote()
  assert.equal(typeof remote?.wait, 'function')
  const result = await remote!.wait!(waitRequest, signal)
  assert.equal(result.ok, true)
  assert.deepEqual(calls, [{ request: waitRequest, signal }])
})

test('ignores remote values without a prompt function', () => {
  let resolveScope: ((scope: RemoteSessionContext) => void) | undefined
  const ctx: RemoteSessionContext = {
    inject(_deps, callback) {
      resolveScope = callback
    },
  }

  const getRemote = sessionRemoteOf(ctx)
  resolveScope!({ ...ctx, remote: {} } as RemoteSessionContext)
  assert.equal(getRemote(), undefined)

  resolveScope!({ ...ctx, remote: { session: { prompt: 42 } } } as unknown as RemoteSessionContext)
  assert.equal(getRemote(), undefined)
})

test('a guarded direct read without inject is optional, never fatal', () => {
  const guarded = new Proxy({}, {
    get() {
      throw new Error('cannot get property "remote.session" without inject')
    },
  })
  const getRemote = sessionRemoteOf({ get: () => guarded })
  assert.equal(getRemote(), undefined)
})

test('falls back to a direct read when nested inject is unavailable', async () => {
  const session = {
    prompt: async () => ({ ok: true as const, value: { accepted: true as const } }),
  }
  const getRemote = sessionRemoteOf({ get: () => ({ session }) })
  const remote = getRemote()
  assert.equal(typeof remote?.prompt, 'function')
  assert.equal(remote?.wait, undefined)
  assert.deepEqual(await remote!.prompt(request), { ok: true, value: { accepted: true } })
})
