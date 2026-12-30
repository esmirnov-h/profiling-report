/**
 * Optional `remote.session` bridge used by the preview.
 *
 * Cordis guards property access on a service that is not part of the current
 * inject set: reading `ctx.get('remote').session` throws
 * `cannot get property "remote.session" without inject` and aborts the whole
 * client activation, so the document preview never registers. Nested inject
 * waits for `remote` and its `remote.session` capability without parking the outer fiber; the returned getter
 * keeps the bridge available once the scope resolves.
 */
import type { PromptSession } from './NpuRepPreview.tsx'

/** One pending live-Agent inbox item; `rpcId` correlates a queued prompt. */
export interface QueuedSessionItem {
  rpcId?: string
}

/** Passive session state carried by a stopping `session/wait` result. */
export interface SessionWaitState {
  running: boolean
  active: boolean
  queue?: readonly QueuedSessionItem[] | null
  /** Pending approval/question requests; non-empty blocks the queued turn. */
  pendingInput?: readonly string[] | null
}

/** `session/wait` stopping condition and the state it stopped in. */
export interface SessionWaitValue {
  reason: 'idle' | 'input-required' | 'timeout'
  state: SessionWaitState
}

export interface SessionWaitRequest {
  sessionId: string
  timeoutMs?: number
}

/** Remote call result; transport errors surface as `{ ok: false, error }`. */
export type SessionWaitResult =
  | { ok: true; value: SessionWaitValue }
  | { ok: false; error: { code: string; message: string } }

export type WaitForSession = (
  request: SessionWaitRequest,
  signal?: AbortSignal,
) => Promise<SessionWaitResult>

/** The subset of the `remote` service consumed by the preview. */
export interface SessionPromptFace {
  prompt: (request: Parameters<PromptSession>[0]) => ReturnType<PromptSession>
  /** Resolves on the next stopping condition; present since DSH 0.2.2-rc.1. */
  wait?: WaitForSession
}

/** Both prompt and completion tracking, resolved lazily from `remote.session`. */
export interface SessionRemoteBridge {
  prompt: PromptSession
  wait?: WaitForSession
}

interface RemoteService {
  session?: SessionPromptFace
}

/** Minimal context surface needed to resolve the optional `remote` service. */
export interface RemoteSessionContext {
  inject?(deps: string[], callback: (scope: RemoteSessionContext) => void): unknown
  get?(name: string, strict?: boolean): unknown
}

/**
 * Resolve the session bridge lazily.
 * @param ctx - client context that may expose nested inject and services.
 * @returns a getter for the current bridge, or `undefined` while unavailable.
 */
export function sessionRemoteOf(ctx: RemoteSessionContext): () => SessionRemoteBridge | undefined {
  let bridge: SessionRemoteBridge | undefined
  const set = (session: SessionPromptFace | undefined): void => {
    if (!session || typeof session.prompt !== 'function') {
      bridge = undefined
      return
    }
    const wait = session.wait
    bridge = {
      prompt: (request) => session.prompt(request),
      ...(typeof wait === 'function'
        ? { wait: (request: SessionWaitRequest, signal?: AbortSignal) => wait.call(session, request, signal) }
        : {}),
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['remote', 'remote.session'], (scope) => {
      const remote = (scope as RemoteSessionContext & { remote?: RemoteService }).remote
      set(remote && typeof remote.session?.prompt === 'function' ? remote.session : undefined)
    })
  } else {
    try {
      const remote = ctx.get?.('remote') as RemoteService | undefined
      set(remote && typeof remote.session?.prompt === 'function' ? remote.session : undefined)
    } catch {
      // `remote` is optional; the native preview does not need it.
    }
  }

  return () => bridge
}
