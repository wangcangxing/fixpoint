/**
 * Headless Netnode CLI bridge for Fixpoint (`keil-ai-loop`).
 *
 * Pure Node ESM, zero external npm dependencies. Invokes Netnode's standalone
 * CLI (`src/host/cli.mjs`) as a hidden child process — never launches Electron/GUI.
 *
 * Discovery order: explicit arg -> `process.env.NETNODE_DIR` -> sibling `../netnode`
 * -> `D:\program\netnode`.
 *
 * @module keil-netnode-bridge
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

/**
 * Discover a local Netnode installation directory.
 * Passing `explicitDir` checks only that directory (useful for isolated CI tests).
 *
 * @param {string} [explicitDir='']
 * @returns {{ linked: boolean, available: boolean, root: string, cliPath: string, mcpPath: string, source: string, tried: string[] }}
 */
export function discoverNetnode(explicitDir = '') {
  const override = String(explicitDir ?? '').trim()
  const candidates = override
    ? [[override, 'explicit']]
    : [
        [String(process.env.NETNODE_DIR ?? '').trim(), 'env:NETNODE_DIR'],
        [path.resolve(here, '..', 'netnode'), 'sibling'],
        ['D:\\program\\netnode', 'fallback'],
      ].filter(([dir]) => Boolean(dir))

  const tried = []
  const seen = new Set()
  for (const [dir, source] of candidates) {
    const resolved = path.resolve(dir)
    if (seen.has(resolved)) continue
    seen.add(resolved)
    tried.push(resolved)
    const cliPath = path.join(resolved, 'src', 'host', 'cli.mjs')
    if (fs.existsSync(cliPath)) {
      return {
        linked: true,
        available: true,
        root: resolved,
        cliPath,
        mcpPath: path.join(resolved, 'src', 'host', 'mcp-server.mjs'),
        source,
        tried,
      }
    }
  }

  return {
    linked: false,
    available: false,
    root: '',
    cliPath: '',
    mcpPath: '',
    source: '',
    tried,
  }
}

/**
 * Run Netnode's headless CLI (`node src/host/cli.mjs ...args`).
 *
 * @param {string[]} args
 * @param {{ netnodeDir?: string, timeoutMs?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ ok: boolean, exitCode: number|null, stdout: string, stderr: string, data: object|null, root: string, cliPath: string, code?: string, error?: string }>}
 */
export function runNetnodeCli(args = [], options = {}) {
  const info = discoverNetnode(options.netnodeDir)
  if (!info.linked) {
    return Promise.resolve({
      ok: false,
      code: 'NETNODE_UNAVAILABLE',
      error: `Netnode CLI not found. Tried: ${info.tried.join(', ') || '(none)'}`,
      exitCode: null,
      stdout: '',
      stderr: '',
      data: null,
      root: '',
      cliPath: '',
    })
  }

  const timeoutMs = Math.max(1000, Number(options.timeoutMs ?? 30_000) || 30_000)
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [info.cliPath, ...args], {
      cwd: info.root,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let finished = false
    const finish = (result) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolveRun(result)
    }

    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish({
        ok: false,
        code: 'NETNODE_TIMEOUT',
        error: `Netnode CLI timed out after ${timeoutMs}ms`,
        exitCode: null,
        stdout,
        stderr,
        data: null,
        root: info.root,
        cliPath: info.cliPath,
      })
    }, timeoutMs)

    if (options.signal) {
      const onAbort = () => {
        try { child.kill() } catch { /* ignore */ }
        finish({
          ok: false,
          code: 'NETNODE_ABORTED',
          error: 'Netnode CLI aborted',
          exitCode: null,
          stdout,
          stderr,
          data: null,
          root: info.root,
          cliPath: info.cliPath,
        })
      }
      if (options.signal.aborted) {
        onAbort()
        return
      }
      options.signal.addEventListener('abort', onAbort, { once: true })
    }

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (err) => {
      finish({
        ok: false,
        code: 'NETNODE_SPAWN_ERROR',
        error: err?.message || String(err),
        exitCode: null,
        stdout,
        stderr,
        data: null,
        root: info.root,
        cliPath: info.cliPath,
      })
    })
    child.on('close', (exitCode) => {
      let data = null
      const trimmed = stdout.trim()
      if (trimmed) {
        try {
          data = JSON.parse(trimmed)
        } catch {
          data = null
        }
      }
      const ok = exitCode === 0 && (data === null || data.ok !== false)
      finish({
        ok,
        exitCode,
        stdout,
        stderr,
        data,
        root: info.root,
        cliPath: info.cliPath,
        ...(!ok ? { error: data?.error || stderr.trim() || `Netnode CLI exited with code ${exitCode}` } : {}),
      })
    })
  })
}

/**
 * Simulate an Intel HEX firmware file headlessly inside Netnode.
 *
 * @param {{ hexPath: string, preset?: string, cycles?: number, netnodeDir?: string, timeoutMs?: number, signal?: AbortSignal }} options
 */
export async function runHexInNetnode(options = {}) {
  const hexPath = String(options.hexPath ?? '').trim()
  if (!hexPath) {
    return { ok: false, code: 'INVALID_INPUT', error: 'hexPath is required', data: null }
  }
  const preset = String(options.preset ?? 'blink').trim() || 'blink'
  const cycles = Math.max(1, Math.trunc(Number(options.cycles ?? 200_000) || 200_000))
  const res = await runNetnodeCli(
    ['run', '--preset', preset, '--hex', hexPath, '--cycles', String(cycles), '--json'],
    { netnodeDir: options.netnodeDir, timeoutMs: options.timeoutMs, signal: options.signal },
  )
  return res.data && typeof res.data === 'object'
    ? { ...res.data, ok: res.ok && res.data.ok !== false, exitCode: res.exitCode, root: res.root }
    : res
}

/**
 * Compile and simulate a C51 or ASM source file headlessly inside Netnode.
 *
 * @param {{ sourcePath: string, preset?: string, cycles?: number, language?: string, netnodeDir?: string, timeoutMs?: number, signal?: AbortSignal }} options
 */
export async function compileRunInNetnode(options = {}) {
  const sourcePath = String(options.sourcePath ?? '').trim()
  if (!sourcePath) {
    return { ok: false, code: 'INVALID_INPUT', error: 'sourcePath is required', data: null }
  }
  const preset = String(options.preset ?? 'blink').trim() || 'blink'
  const cycles = Math.max(1, Math.trunc(Number(options.cycles ?? 200_000) || 200_000))
  const args = ['compile-run', '--preset', preset, '--source', sourcePath, '--cycles', String(cycles)]
  if (options.language) args.push('--lang', String(options.language))
  args.push('--json')
  const res = await runNetnodeCli(args, {
    netnodeDir: options.netnodeDir,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  })
  return res.data && typeof res.data === 'object'
    ? { ...res.data, ok: res.ok && res.data.ok !== false, exitCode: res.exitCode, root: res.root }
    : res
}
