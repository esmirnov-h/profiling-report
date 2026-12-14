#!/usr/bin/env node
/**
 * Stage a measured `.npu-rep` for the right sidebar.
 *
 * A report tab must belong to exactly one operator run, so every archive is
 * copied into the run inbox with an unambiguous name:
 *
 *   <workspace>/.dsh-profiling-report/inbox/<UTC stamp>-<rand>-<operator>__<label>.npu-rep
 *
 * The plugin watches only that inbox, parses the name, and shows the tab with the
 * operator, timestamp and label. Nothing else in the workspace is ever published.
 *
 * Usage:
 *   node scripts/stage-npu-rep.mjs --input <file.npu-rep> --operator exp \
 *        [--label baseline|candidate|...] [--workspace <dir>] [--note <text>]
 *
 * The workspace defaults to $DSH_WORKSPACE, then to the nearest ancestor that
 * holds a `.dsh-profiling-report`, `.cann-workbench` or `.git` marker, then to cwd.
 */
import { copyFile, mkdir, stat, utimes, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { existsSync } from 'node:fs'

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true'
    out[key] = value
  }
  return out
}

function findWorkspace(explicit) {
  if (explicit) return resolve(explicit)
  if (process.env.DSH_WORKSPACE) return resolve(process.env.DSH_WORKSPACE)
  let dir = resolve(process.cwd())
  for (;;) {
    for (const marker of ['.dsh-profiling-report', '.cann-workbench', '.git']) {
      if (existsSync(join(dir, marker))) return dir
    }
    const parent = dirname(dir)
    if (parent === dir) return resolve(process.cwd())
    dir = parent
  }
}

function slug(value, fallback) {
  const text = String(value ?? '').trim().toLowerCase()
  const cleaned = text.replace(/[^a-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '')
  return cleaned || fallback
}

function utcStamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/gu, '').replace(/\.\d+Z$/u, 'Z')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.input) {
    console.error('stage-npu-rep: --input <file.npu-rep> is required')
    process.exit(2)
  }
  const input = isAbsolute(args.input) ? args.input : resolve(args.input)
  const info = await stat(input).catch(() => null)
  if (!info || !info.isFile()) {
    console.error(`stage-npu-rep: not a file: ${input}`)
    process.exit(2)
  }
  const workspace = findWorkspace(args.workspace)
  const operator = slug(args.operator, 'operator')
  const label = slug(args.label ?? 'report', 'report')
  const stamp = utcStamp()
  const rand = randomBytes(4).toString('hex')
  const name = `${stamp}-${rand}-${operator}__${label}.npu-rep`
  const inbox = join(workspace, '.dsh-profiling-report', 'inbox')
  await mkdir(inbox, { recursive: true })
  const target = join(inbox, name)
  await copyFile(input, target)
  // CopyFileW keeps the source timestamps; the inbox entry is fresh by definition.
  const now = new Date()
  await utimes(target, now, now)
  const meta = {
    schema: 'dsh-profiling-report/staged@1',
    stagedAt: new Date().toISOString(),
    source: input,
    sourceBasename: basename(input),
    operator,
    label,
    note: args.note ?? null,
  }
  await writeFile(`${target}.json`, `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
  console.log(target)
}

main().catch((error) => {
  console.error(`stage-npu-rep: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
