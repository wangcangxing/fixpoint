#!/usr/bin/env node
/**
 * Unit & HTTP integration tests for `keil-logger.mjs` and `keil-ide/routes/logs-routes.mjs`.
 * Pure Node ESM, zero external deps.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLogger, getDefaultLogPath, resetSharedLogger } from '../../keil-logger.mjs'
import { handleLogsRoute } from '../routes/logs-routes.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const serverScript = resolve(here, '..', 'server.mjs')

function findFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', rejectPort)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = addr && typeof addr === 'object' ? addr.port : 0
      srv.close((err) => (err ? rejectPort(err) : resolvePort(port)))
    })
  })
}

test('createLogger persists JSONL, rotates at maxBytes, caps ring buffer, filters, truncates, and handles unwritable paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-logger-'))
  const prevEnv = process.env.FIXPOINT_LOG_FILE
  try {
    process.env.FIXPOINT_LOG_FILE = join(dir, 'custom.log')
    assert.equal(getDefaultLogPath(), join(dir, 'custom.log'))

    const logFile = join(dir, 'fixpoint.log')
    const logger = createLogger({ filePath: logFile, maxEntries: 4, maxBytes: 400 })
    assert.equal(logger.getLogPath(), logFile)

    logger.info('main', 'boot 1', 'x'.repeat(180))
    logger.warn('server', 'warn 2', 'y'.repeat(180))
    logger.error('engine', 'err 3', 'z'.repeat(180))
    logger.info('renderer', 'msg 4', 'a'.repeat(100))
    logger.error('renderer', 'err 5', 'd'.repeat(5000))

    assert.deepEqual(logger.counts(), { total: 4, warn: 1, error: 2 })
    const all = logger.list()
    assert.equal(all.length, 4)
    assert.equal(all[0].message, 'err 5')
    assert.equal(all[0].detail.length, 4000)
    assert.equal(logger.list({ level: 'error' }).length, 2)
    assert.equal(logger.list({ source: 'renderer', limit: 1 })[0].message, 'err 5')

    const rotated = await stat(`${logFile}.1`)
    assert.ok(rotated.size > 0)
    const active = await readFile(logFile, 'utf8')
    assert.doesNotThrow(() => active.trim().split('\n').forEach((line) => JSON.parse(line)))

    const cleared = logger.clear()
    assert.deepEqual(cleared, { total: 0, warn: 0, error: 0 })
    assert.equal(await readFile(logFile, 'utf8'), '')

    // Unwritable path must never crash
    const safeBad = createLogger({ filePath: join(dir, 'bad\0path', 'x.log') })
    assert.doesNotThrow(() => safeBad.error('main', 'safe error'))

    // Singleton reset helper
    const shared = resetSharedLogger({ filePath: join(dir, 'shared.log') })
    shared.info('main', 'singleton')
    assert.equal(shared.counts().total, 1)
  } finally {
    if (prevEnv === undefined) delete process.env.FIXPOINT_LOG_FILE
    else process.env.FIXPOINT_LOG_FILE = prevEnv
    await rm(dir, { recursive: true, force: true })
  }
})

test('handleLogsRoute validates inputs, filters entries, and clears', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-logs-rt-'))
  try {
    const logger = createLogger({ filePath: join(dir, 'rt.log') })
    const call = async (method, path, body) => {
      let out
      const handled = await handleLogsRoute({
        req: { method },
        res: {},
        url: new URL(`http://127.0.0.1${path}`),
        readBody: async () => body,
        sendJson: (_r, status, data) => { out = { status, data } },
        logger,
      })
      assert.equal(handled, true)
      return out
    }

    assert.equal((await call('POST', '/api/logs')).status, 405)
    assert.equal((await call('POST', '/api/logs/client', { level: 'error', message: '   ' })).status, 400)

    const posted = await call('POST', '/api/logs/client', {
      level: 'error',
      source: 'renderer',
      message: 'ui crash',
      detail: 'stack line',
    })
    assert.equal(posted.status, 200)
    assert.equal(posted.data.ok, true)
    assert.equal(posted.data.counts.error, 1)

    const listed = await call('GET', '/api/logs?level=error&source=renderer&limit=5')
    assert.equal(listed.status, 200)
    assert.equal(listed.data.entries.length, 1)
    assert.equal(listed.data.entries[0].message, 'ui crash')

    const cleared = await call('POST', '/api/logs/clear', {})
    assert.equal(cleared.status, 200)
    assert.deepEqual(cleared.data.counts, { total: 0, warn: 0, error: 0 })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('live server.mjs exposes /api/logs*, persists JSONL, and captures 4xx responses', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-logs-http-'))
  const logFile = join(dir, 'fixpoint.log')
  const settingsFile = join(dir, 'settings.json')
  const port = await findFreePort()
  const base = `http://127.0.0.1:${port}`
  const child = spawn(process.execPath, [serverScript], {
    env: { ...process.env, KEIL_IDE_PORT: String(port), KEIL_IDE_SETTINGS: settingsFile, FIXPOINT_LOG_FILE: logFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  try {
    let ready = false
    for (let i = 0; i < 40; i += 1) {
      try {
        if ((await fetch(`${base}/api/health`)).ok) { ready = true; break }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.equal(ready, true, 'server.mjs failed to start')

    // Trigger 404/405
    const bad = await fetch(`${base}/api/nonexistent-route-check`)
    assert.ok(bad.status >= 400)

    // Client error
    const cli = await fetch(`${base}/api/logs/client`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ level: 'error', source: 'renderer', message: 'client boom', detail: 'trace' }),
    })
    assert.equal(cli.status, 200)

    const logs = await (await fetch(`${base}/api/logs`)).json()
    assert.equal(logs.ok, true)
    assert.equal(logs.logPath, logFile)
    assert.ok(logs.entries.some((e) => e.source === 'server' && /Fixpoint server started/.test(e.message)))
    assert.ok(logs.entries.some((e) => e.source === 'renderer' && e.message === 'client boom'))
    assert.ok(logs.entries.some((e) => e.source === 'server' && /nonexistent-route-check/.test(e.message)))

    const disk = await readFile(logFile, 'utf8')
    assert.ok(disk.trim().split('\n').length >= 3)

    const cleared = await (await fetch(`${base}/api/logs/clear`, { method: 'POST' })).json()
    assert.equal(cleared.ok, true)
    assert.deepEqual(cleared.counts, { total: 0, warn: 0, error: 0 })
  } finally {
    child.kill()
    await new Promise((r) => child.once('exit', r))
    await rm(dir, { recursive: true, force: true })
  }
})
