#!/usr/bin/env node
/**
 * End-to-end HTTP integration tests for R4 Auto-Updater routes in `keil-ide/server.mjs`:
 *   - `GET /api/updater/status`
 *   - `POST_ROUTES` 405 guards on `/api/updater/check` & `/api/updater/config`
 *   - `POST /api/updater/config` & `POST /api/settings` validation (`feedUrl` forbidding `file://`, credentials, `#`)
 *   - `POST /api/updater/check` unpackaged graceful `unavailable` fallback without network calls
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer as createNetServer } from 'node:net'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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

test('updater HTTP routes validate config, persist settings, enforce POST_ROUTES, and return unavailable cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-updater-http-'))
  const settingsPath = join(dir, 'settings.json')
  const credsPath = join(dir, '.credentials.json')
  await writeFile(settingsPath, '{}\n', 'utf8')

  const pkg = JSON.parse(await readFile(join(ideDir, 'package.json'), 'utf8'))
  const host = await startHost({ settingsPath, credentialsPath: credsPath })
  try {
    // 1) POST_ROUTES guards
    assert.equal((await fetch(`${host.base}/api/updater/check`)).status, 405)
    assert.equal((await fetch(`${host.base}/api/updater/config`)).status, 405)
    assert.equal((await fetch(`${host.base}/api/updater/status`, { method: 'POST' })).status, 405)

    // 2) Initial GET /api/updater/status
    const stRes = await fetch(`${host.base}/api/updater/status`)
    assert.equal(stRes.status, 200)
    const st = await stRes.json()
    assert.equal(st.ok, true)
    assert.equal(st.status, 'idle')
    assert.equal(st.currentVersion, pkg.version)
    assert.deepEqual(st.config, {
      enabled: false,
      autoDownload: false,
      channel: 'latest',
      feedUrl: '',
    })

    // 3) Invalid updater configs rejected with 400 on both /api/updater/config and /api/settings
    for (const badPatch of [
      { feedUrl: 'file:///C:/updates/latest.yml' },
      { feedUrl: 'https://user:pass@updates.example.com/feed' },
      { feedUrl: 'https://updates.example.com/feed#frag' },
      { channel: '../escape' },
      { enabled: 'yes' },
    ]) {
      const rCfg = await fetch(`${host.base}/api/updater/config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(badPatch),
      })
      assert.equal(rCfg.status, 400, `expected 400 on /api/updater/config for ${JSON.stringify(badPatch)}`)

      const rSet = await fetch(`${host.base}/api/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ updater: badPatch }),
      })
      assert.equal(rSet.status, 400, `expected 400 on /api/settings for ${JSON.stringify(badPatch)}`)
    }

    // 4) Valid config update via /api/updater/config persists to settings.json
    const goodRes = await fetch(`${host.base}/api/updater/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        autoDownload: false,
        channel: 'beta',
        feedUrl: 'https://updates.example.com/fixpoint',
      }),
    })
    assert.equal(goodRes.status, 200)
    const goodBody = await goodRes.json()
    assert.equal(goodBody.ok, true)
    assert.deepEqual(goodBody.config, {
      enabled: true,
      autoDownload: false,
      channel: 'beta',
      feedUrl: 'https://updates.example.com/fixpoint',
    })

    const persisted = JSON.parse(await readFile(settingsPath, 'utf8'))
    assert.deepEqual(persisted.updater, goodBody.config)

    const afterStatus = await (await fetch(`${host.base}/api/updater/status`)).json()
    assert.deepEqual(afterStatus.config, goodBody.config)

    // 5) POST /api/updater/check returns clean unavailable response in unpackaged Node host
    const checkRes = await fetch(`${host.base}/api/updater/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(checkRes.status, 200)
    const checkBody = await checkRes.json()
    assert.equal(checkBody.ok, false)
    assert.equal(checkBody.available, false)
    assert.equal(checkBody.status, 'unavailable')
    assert.equal(checkBody.reason, 'updater-unavailable')
  } finally {
    await host.stop()
    await rm(dir, { recursive: true, force: true })
  }
})
