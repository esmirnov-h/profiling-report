/**
 * Automatic report publication.
 *
 * The `npu_rep_report` tool lets an agent publish a measured pair on purpose, but
 * the sidebar must end up with a report even when nobody calls it: as soon as a
 * finished `.npu-rep` lands in a workspace, this watcher converts it and
 * registers it, and the browser half opens the tab by itself.
 *
 * Scanning is deliberately bounded: a small depth, a hard file cap, and the usual
 * heavy directories skipped, so a 5 s tick stays cheap on a real workspace.
 */
import { readdir, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'

export interface WatchedRoots {
  /** Absolute directories to scan. */
  list: () => Promise<string[]>
}

export interface WatchingOptions {
  /** Called for every new or modified archive. Must be idempotent. */
  publish: (input: string) => Promise<void>
  /** Directories to scan; falls back to `DSH_PROFILING_REPORT_WATCH`. */
  roots: WatchedRoots
  intervalMs?: number
  /** Skip archives older than this (ms). `undefined` scans everything. */
  maxAgeMs?: number
  logger?: (message: string) => void
}

const MAX_DEPTH = 6
const MAX_FILES = 120
const MAX_PUBLISH_PER_TICK = 12
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.venv',
  '.cache',
  '__pycache__',
  'dist',
  'build',
  '.next',
  '.pnpm',
  'vendor',
])
const ARCHIVE_SUFFIX = '.npu-rep'

interface Seen {
  mtimeMs: number
  size: number
}

function envRoots(): string[] {
  const raw = process.env.DSH_PROFILING_REPORT_WATCH
  if (!raw || !raw.trim()) return []
  return raw
    .split(sep === '\\' ? ';' : ':')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => resolve(item))
}

async function scanRoot(root: string): Promise<string[]> {
  const found: string[] = []
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
  while (queue.length > 0 && found.length < MAX_FILES) {
    const current = queue.shift()
    if (!current) break
    let entries
    try {
      entries = await readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (found.length >= MAX_FILES) break
      const full = join(current.dir, entry.name)
      if (entry.isDirectory()) {
        if (current.depth >= MAX_DEPTH || SKIP_DIRS.has(entry.name)) continue
        queue.push({ dir: full, depth: current.depth + 1 })
        continue
      }
      if (entry.isFile() && entry.name.toLowerCase().endsWith(ARCHIVE_SUFFIX)) found.push(full)
    }
  }
  return found
}

/**
 * Start the watcher. Returns a disposer; the first scan runs immediately so a
 * task that already produced archives publishes them without waiting a tick.
 */
export function watchArchives(options: WatchingOptions): () => void {
  const seen = new Map<string, Seen>()
  let disposed = false
  let busy = false
  const log = options.logger ?? (() => {})
  const intervalMs = options.intervalMs ?? 5000

  const tick = async (): Promise<void> => {
    if (disposed || busy) return
    busy = true
    try {
      let roots = await options.roots.list()
      if (roots.length === 0) roots = envRoots()
      if (roots.length === 0) return
      let budget = MAX_PUBLISH_PER_TICK
      for (const root of roots) {
        if (disposed || budget <= 0) break
        const archives = await scanRoot(root)
        for (const archive of archives) {
          if (disposed || budget <= 0) break
          let info
          try {
            info = await stat(archive)
          } catch {
            continue
          }
          const previous = seen.get(archive)
          if (previous && previous.mtimeMs === info.mtimeMs && previous.size === info.size) continue
          seen.set(archive, { mtimeMs: info.mtimeMs, size: info.size })
          // Age gate: a task produces fresh archives; everything else in the
          // workspace (fixtures, examples, old experiments) must not open tabs.
          if (options.maxAgeMs !== undefined && Date.now() - info.mtimeMs > options.maxAgeMs) continue
          budget -= 1
          try {
            await options.publish(archive)
            log(`published ${archive}`)
          } catch (error) {
            log(`publish failed for ${archive}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
    } catch (error) {
      log(`scan failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      busy = false
    }
  }

  void tick()
  const timer = setInterval(() => { void tick() }, intervalMs)
  // The watcher must never keep a short-lived host (tests, CLI) alive on its own.
  if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref?: () => void }).unref?.()
  return () => {
    disposed = true
    clearInterval(timer)
  }
}
