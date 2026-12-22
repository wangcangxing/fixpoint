#!/usr/bin/env node
/**
 * End-to-end HTTP integration tests for R1 Debug & Serial Monitor routes in `keil-ide/server.mjs`:
 *   - `GET /api/debug/status`, `POST_ROUTES` 405 guards, and input validation (400)
 *   - `GET /api/serial/status` (friendly status message), `POST /api/serial/open|close|send` validation,
 *     and `GET /api/serial/stream` SSE snapshot & clean disconnect
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer as createNetServer } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ideDir = resolve(here, '..')

function getFreePort() {
  return new Promise((res, rej) => {
    const s = createNetServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => res(port))
    })
    s.on('error', rej)
  })
}

async function waitForHealth(base, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`)
      if (res.ok) return true
    } catch {
      // starting
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`server did not become healthy at ${base}`)
}

async function startHost({ settingsPath, credentialsPath }) {
  const port = await getFreePort()
  const base = `http://127.0.0.1:${port}`
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ideDir,
    env: {
      ...process.env,
      KEIL_IDE_PORT: String(port),
      KEIL_IDE_SETTINGS: settingsPath,
      KEIL_IDE_CREDENTIALS: credentialsPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  child.stdout.on('data', (c) => { logs += c.toString() })
  child.stderr.on('data', (c) => { logs += c.toString() })
  try {
    await waitForHealth(base)
  } catch (err) {
    child.kill()
    throw new Error(`${err.message}\n${logs}`)
  }
  return {
    base,
    async stop() {
      if (child.exitCode === null) {
        child.kill()
        await new Promise((r) => child.once('exit', r))
      }
    },
  }
}

test('debug and serial HTTP routes enforce POST_ROUTES, status contracts, validation, and SSE stream', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-dbg-serial-http-'))
  const settingsPath = join(dir, 'settings.json')
  const credsPath = join(dir, '.credentials.json')
  await writeFile(settingsPath, '{}\n', 'utf8')

  const host = await startHost({ settingsPath, credentialsPath: credsPath })
  try {
    // 1) POST_ROUTES must reject GET with 405
    const postOnlyRoutes = [
      '/api/debug/connect',
      '/api/debug/disconnect',
      '/api/debug/enter',
      '/api/debug/exit',
      '/api/debug/control',
      '/api/debug/breakpoint/set',
      '/api/debug/breakpoint/clear',
      '/api/debug/read',
      '/api/debug/write',
      '/api/serial/open',
      '/api/serial/close',
      '/api/serial/send',
    ]
    for (const path of postOnlyRoutes) {
      const r = await fetch(`${host.base}${path}`)
      assert.equal(r.status, 405, `expected 405 on GET ${path}`)
    }

    // 2) GET /api/debug/status
    const dbgStatusRes = await fetch(`${host.base}/api/debug/status`)
    assert.equal(dbgStatusRes.status, 200)
    const dbgStatus = await dbgStatusRes.json()
    assert.equal(dbgStatus.ok, true)
    assert.equal(typeof dbgStatus.available, 'boolean')
    assert.equal(typeof dbgStatus.mcp?.found, 'boolean')
    assert.equal(dbgStatus.connected, false)
    assert.ok(Array.isArray(dbgStatus.breakpoints))
    assert.ok(typeof dbgStatus.friendlyMessage === 'string' && dbgStatus.friendlyMessage.length > 0)

    const dbgStatusPost = await fetch(`${host.base}/api/debug/status`, { method: 'POST' })
    assert.equal(dbgStatusPost.status, 405)

    // 3) Debug route input validations (400)
    const badMode = await fetch(`${host.base}/api/debug/connect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'invalid-mode' }),
    })
    assert.equal(badMode.status, 400)

    const badPort = await fetch(`${host.base}/api/debug/connect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'attach', port: 99999 }),
    })
    assert.equal(badPort.status, 400)

    const badAction = await fetch(`${host.base}/api/debug/control`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'explode' }),
    })
    assert.equal(badAction.status, 400)

    const emptyBp = await fetch(`${host.base}/api/debug/breakpoint/set`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expression: '   ' }),
    })
    assert.equal(emptyBp.status, 400)

    const badClearBp = await fetch(`${host.base}/api/debug/breakpoint/clear`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tickMark: 'abc' }),
    })
    assert.equal(badClearBp.status, 400)

    const badReadKind = await fetch(`${host.base}/api/debug/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'unknown' }),
    })
    assert.equal(badReadKind.status, 400)

    const badWriteKind = await fetch(`${host.base}/api/debug/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'unknown' }),
    })
    assert.equal(badWriteKind.status, 400)

    // 4) Serial monitor routes
    const serialStatusRes = await fetch(`${host.base}/api/serial/status`)
    assert.equal(serialStatusRes.status, 200)
    const serialStatus = await serialStatusRes.json()
    assert.equal(serialStatus.ok, true)
    assert.ok(Array.isArray(serialStatus.ports))
    assert.equal(serialStatus.connected, false)
    assert.equal(serialStatus.busyFlash, false)
    assert.ok(serialStatus.statusCode === 'ready' || serialStatus.statusCode === 'no-hardware')
    assert.ok(typeof serialStatus.friendlyMessage === 'string' && serialStatus.friendlyMessage.length > 0)

    const badSerialPort = await fetch(`${host.base}/api/serial/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ port: 'NOT_A_PORT', baudRate: 115200 }),
    })
    assert.equal(badSerialPort.status, 400)

    const badSerialBaud = await fetch(`${host.base}/api/serial/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ port: 'COM9', baudRate: 10 }),
    })
    assert.equal(badSerialBaud.status, 400)

    const sendWhileClosed = await fetch(`${host.base}/api/serial/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'AT\r\n' }),
    })
    assert.equal(sendWhileClosed.status, 400)

    const closeIdle = await fetch(`${host.base}/api/serial/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(closeIdle.status, 200)
    assert.equal((await closeIdle.json()).connected, false)

    // 5) GET /api/serial/stream emits snapshot SSE frame and disconnects cleanly
    const sseAbort = new AbortController()
    const streamRes = await fetch(`${host.base}/api/serial/stream`, {
      signal: sseAbort.signal,
    })
    assert.equal(streamRes.status, 200)
    assert.match(streamRes.headers.get('content-type') || '', /text\/event-stream/)
    const reader = streamRes.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (!buffer.includes('\n\n')) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
    }
    const line = buffer.split('\n').find((l) => l.startsWith('data:'))
    assert.ok(line, `expected SSE snapshot frame, got: ${buffer}`)
    const frame = JSON.parse(line.slice(5).trim())
    assert.equal(frame.type, 'snapshot')
    assert.equal(frame.connected, false)
    sseAbort.abort()
    await reader.cancel().catch(() => {})
  } finally {
    await host.stop()
    await rm(dir, { recursive: true, force: true })
  }
})
