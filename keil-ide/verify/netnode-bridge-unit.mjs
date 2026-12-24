#!/usr/bin/env node
/**
 * Unit & headless integration tests for `keil-netnode-bridge.mjs` and
 * `keil-ide/routes/netnode-routes.mjs`.
 *
 * Passes on standalone CI even when sibling `../netnode` is absent; when Netnode
 * is present locally, also verifies real headless CLI simulation of `demo/Objects/led.hex`
 * and live HTTP `/api/netnode/{status,run}`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  compileRunInNetnode,
  discoverNetnode,
  runHexInNetnode,
} from '../../keil-netnode-bridge.mjs'
import { handleNetnodeRoute } from '../routes/netnode-routes.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..')
const serverScript = resolve(here, '..', 'server.mjs')
const demoHex = join(repoRoot, 'demo', 'Objects', 'led.hex')
const demoSource = join(repoRoot, 'demo', 'main.c')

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

test('discoverNetnode and run/compile-run degrade gracefully when Netnode is absent', async () => {
  const missingDir = await mkdtemp(join(tmpdir(), 'fp-no-netnode-'))
  try {
    const disc = discoverNetnode(missingDir)
    assert.equal(disc.linked, false)
    assert.equal(disc.available, false)
    assert.equal(disc.cliPath, '')

    const runRes = await runHexInNetnode({ hexPath: demoHex, netnodeDir: missingDir })
    assert.equal(runRes.ok, false)
    assert.equal(runRes.code, 'NETNODE_UNAVAILABLE')

    const crRes = await compileRunInNetnode({ sourcePath: demoSource, netnodeDir: missingDir })
    assert.equal(crRes.ok, false)
    assert.equal(crRes.code, 'NETNODE_UNAVAILABLE')

    // Route returns 503 cleanly when unavailable and 400/405 on bad inputs
    const call = async (method, path, body) => {
      let out
      const handled = await handleNetnodeRoute({
        req: { method },
        res: {},
        url: new URL(`http://127.0.0.1${path}`),
        settings: { netnode: { dir: missingDir } },
        readBody: async () => body,
        sendJson: (_r, status, data) => { out = { status, data } },
      })
      assert.equal(handled, true)
      return out
    }
    const st = await call('GET', '/api/netnode/status')
    assert.equal(st.status, 200)
    assert.equal(st.data.linked, false)
    assert.equal((await call('POST', '/api/netnode/status')).status, 405)
    assert.equal((await call('POST', '/api/netnode/run', {})).status, 400)
    assert.equal((await call('POST', '/api/netnode/run', { hexPath: demoHex })).status, 503)
    assert.equal((await call('POST', '/api/netnode/compile-run', { sourcePath: demoSource })).status, 503)
  } finally {
    await rm(missingDir, { recursive: true, force: true })
  }
})

test('headless Netnode bridge runs demo/Objects/led.hex and live HTTP /api/netnode/* when present', async () => {
  const disc = discoverNetnode()
  const hasHex = Boolean(await stat(demoHex).then((s) => s.isFile(), () => false))
  if (!disc.linked || !hasHex) {
    // Graceful pass on standalone GitHub Actions CI where sibling ../netnode is absent.
    assert.equal(typeof disc.linked, 'boolean')
    return
  }

  assert.equal(disc.available, true)
  const hexRes = await runHexInNetnode({ hexPath: demoHex, preset: 'blink', cycles: 200_000 })
  assert.equal(hexRes.ok, true)
  assert.ok(hexRes.logicAnalyzer.stats[0].transitions > 0, 'expected P1.0 transitions from led.hex')

  const crRes = await compileRunInNetnode({ sourcePath: demoSource, preset: 'blink', cycles: 200_000 })
  assert.equal(crRes.ok, true)
  assert.ok(crRes.logicAnalyzer.stats[0].transitions > 0)

  // Live HTTP server smoke test (isolated temp settings & log file)
  const dir = await mkdtemp(join(tmpdir(), 'fp-nn-http-'))
  const port = await findFreePort()
  const base = `http://127.0.0.1:${port}`
  const child = spawn(process.execPath, [serverScript], {
    env: {
      ...process.env,
      KEIL_IDE_PORT: String(port),
      KEIL_IDE_SETTINGS: join(dir, 'settings.json'),
      FIXPOINT_LOG_FILE: join(dir, 'fixpoint.log'),
    },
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

    const status = await (await fetch(`${base}/api/netnode/status`)).json()
    assert.equal(status.ok, true)
    assert.equal(status.linked, true)

    const ran = await (await fetch(`${base}/api/netnode/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hexPath: demoHex, preset: 'blink', cycles: 200_000 }),
    })).json()
    assert.equal(ran.ok, true)
    assert.ok(ran.logicAnalyzer.stats[0].transitions > 0)
  } finally {
    child.kill()
    await new Promise((r) => child.once('exit', r))
    await rm(dir, { recursive: true, force: true })
  }
})
