#!/usr/bin/env node
/**
 * Smoke against a real .npu-rep without booting the full Harness GUI:
 * resolve CLI → generate HTML → assert interactive markers.
 *
 * Optional: if `dsh` is on PATH, also install the plugin into a throwaway
 * web profile and dump-config for the bundle layer.
 */
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = join(root, '../..')
const fixture = join(repoRoot, 'data/gelu.npu-rep')

function run(command, args, env = process.env) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (c) => { stdout += c })
    child.stderr.on('data', (c) => { stderr += c })
    child.on('error', reject)
    child.on('close', (code) => resolvePromise({ code: code ?? 1, stdout, stderr }))
  })
}

await access(fixture)

const { readReportBytes } = await import(pathToFileURL(join(root, 'src/shared/readReportBytes.ts')).href)
const bytes = await readReportBytes({ input: fixture, roots: [repoRoot] })
if (bytes.size < 1000) throw new Error(`native bytes too small: ${bytes.size}`)
console.log(`e2e-smoke: native bytes ok size=${bytes.size} path=${bytes.path}`)

const viewerJs = join(root, 'vendor/viewer/viewer.js')
const viewerCss = join(root, 'vendor/viewer/viewer.css')
await access(viewerJs)
await access(viewerCss)
const css = await readFile(viewerCss, 'utf8')
if (/(^|[^a-zA-Z-]):root\b/.test(css) || css.startsWith(':root')) {
  throw new Error('viewer.css still contains :root (Harness CSS pollution)')
}
const js = await readFile(viewerJs, 'utf8')
if (!js.includes('__DshNpuRepViewer__') || !js.includes('mountProfilingReport')) {
  throw new Error('viewer.js missing mount API')
}
console.log('e2e-smoke: viewer artifacts ok')

const { generateHtmlReport } = await import(pathToFileURL(join(root, 'src/shared/generateHtml.ts')).href)

const dir = await mkdtemp(join(tmpdir(), 'dpr-e2e-'))
const out = join(dir, 'gelu.html')
try {
  const result = await generateHtmlReport({ input: fixture, output: out, locale: 'en' })
  const html = await readFile(result.htmlPath, 'utf8')
  if (!html.includes('__NPU_REP_B64__') || !/<script/i.test(html)) {
    throw new Error('generated HTML missing interactive markers')
  }
  console.log('e2e-smoke: HTML export ok')
  console.log(`  htmlPath=${result.htmlPath}`)
  console.log(`  cliSource=${result.source} tag=${result.tag ?? '(env)'}`)
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  if (/GitCode|download|ENOTFOUND|ECONN|fetch failed/i.test(message)) {
    console.warn(`e2e-smoke: skip HTML convert (${message})`)
  } else {
    throw error
  }
}

async function dsh(args, env) {
  try {
    const local = await run('dsh', args, env)
    if (local.code === 0) return local
  } catch {
    // no local dsh binary
  }
  return run('npx', ['--yes', '@deepseek-ai/dsh@0.3.0-rc.4', ...args], env)
}

let hasDsh = false
try {
  const ver = await dsh(['--version'], process.env)
  hasDsh = ver.code === 0
  if (!hasDsh) console.warn(`e2e-smoke: dsh version check failed:\n${ver.stderr || ver.stdout}`)
} catch (error) {
  console.warn(`e2e-smoke: dsh CLI not available; skip profile install check (${error instanceof Error ? error.message : error})`)
}

if (!hasDsh) {
  if (process.env.DEBUG_KEEP !== '1') await rm(dir, { recursive: true, force: true })
  process.exit(0)
}

const dshHome = await mkdtemp(join(tmpdir(), 'dsh-home-npu-'))
const env = { ...process.env, DSH_HOME: dshHome }
try {
  // Build first so prepare is a no-op / uses current lib.
  const build = await run('node', ['scripts/build.mjs'], env)
  if (build.code !== 0) throw new Error(`build failed: ${build.stderr || build.stdout}`)

  const add = await dsh(['plugin', '--profile', 'web', 'add', root], env)
  if (add.code !== 0) {
    console.warn(`e2e-smoke: plugin add failed (may need allowBuilds / network):\n${add.stderr || add.stdout}`)
  } else {
    const dump = await dsh(['--profile', 'web', '--dump-config'], env)
    const text = `${dump.stdout}\n${dump.stderr}`
    if (!text.includes('dsh-profiling-report')) {
      console.warn('e2e-smoke: dump-config missing dsh-profiling-report layer')
      console.warn(text.slice(0, 2000))
    } else {
      console.log('e2e-smoke: profile layer ok')
    }
  }
} finally {
  if (process.env.DEBUG_KEEP !== '1') {
    await rm(dir, { recursive: true, force: true })
    await rm(dshHome, { recursive: true, force: true })
  }
}
