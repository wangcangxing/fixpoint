#!/usr/bin/env node
import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getMachineId, signLicense, verifyLicense } from '../../keil-license.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const ideDir = resolve(here, '..')
const rootDir = resolve(ideDir, '..')

test('getMachineId returns a stable FP-XXXX-XXXX-XXXX-XXXX identifier', async () => {
  const a = await getMachineId()
  const b = await getMachineId()
  assert.equal(a, b)
  assert.match(a, /^FP-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/)
})

test('Ed25519 signLicense and verifyLicense enforce signature, machine binding and expiry', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  const mid = 'FP-1111-2222-3333-4444'
  const token = signLicense({
    machineId: mid,
    licensee: 'Alice',
    plan: 'pro',
    expiresAt: new Date(Date.now() + 86400_000).toISOString(),
  }, privateKey)

  const ok = verifyLicense(token, { machineId: mid, publicKeyPem: publicKey })
  assert.equal(ok.valid, true)
  assert.equal(ok.status, 'valid')
  assert.equal(ok.licensee, 'Alice')

  // Tampered payload
  const [prefix, body, sig] = token.split('.')
  const tampered = `${prefix}.${Buffer.from(JSON.stringify({ v: 1, machineId: '*', licensee: 'Bob' })).toString('base64url')}.${sig}`
  assert.equal(verifyLicense(tampered, { machineId: mid, publicKeyPem: publicKey }).status, 'invalid')

  // Machine mismatch
  assert.equal(verifyLicense(token, { machineId: 'FP-AAAA-BBBB-CCCC-DDDD', publicKeyPem: publicKey }).status, 'mismatch')

  // Expired
  const expired = signLicense({ machineId: mid, expiresAt: '2020-01-01T00:00:00.000Z' }, privateKey)
  assert.equal(verifyLicense(expired, { machineId: mid, publicKeyPem: publicKey }).status, 'expired')

  // Wildcard machine
  const wild = signLicense({ machineId: '*', licensee: 'Corp' }, privateKey)
  assert.equal(verifyLicense(wild, { machineId: 'FP-AAAA-BBBB-CCCC-DDDD', publicKeyPem: publicKey }).valid, true)
})

test('HTTP /api/license activate and clear round-trip with real server', async () => {
  const freePort = await new Promise((res, rej) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => res(port))
    })
    s.on('error', rej)
  })
  const tmp = mkdtempSync(join(tmpdir(), 'fp-lic-test-'))
  const settingsPath = join(tmp, 'settings.json')
  const licPath = join(tmp, 'license.lic')
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  const srv = spawn('node', [join(ideDir, 'server.mjs')], {
    cwd: ideDir,
    env: {
      ...process.env,
      KEIL_IDE_PORT: String(freePort),
      KEIL_IDE_SETTINGS: settingsPath,
      KEIL_IDE_LICENSE: licPath,
      FIXPOINT_LICENSE_PUBKEY: publicKey,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  try {
    const port = await new Promise((resolvePort, reject) => {
      let buf = ''
      const timer = setTimeout(() => reject(new Error('server timeout: ' + buf)), 10000)
      srv.stdout.on('data', (d) => {
        buf += d.toString()
        const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)/)
        if (m) { clearTimeout(timer); resolvePort(Number(m[1])) }
      })
    })
    const base = `http://127.0.0.1:${port}`

    const initial = await (await fetch(`${base}/api/license`)).json()
    assert.equal(initial.valid, false)
    assert.equal(initial.status, 'unlicensed')
    assert.ok(initial.currentMachineId)

    const bad = await fetch(`${base}/api/license/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'FP1.invalid.sig' }),
    })
    assert.equal(bad.status, 400)

    const token = signLicense({ machineId: initial.currentMachineId, licensee: 'TestCorp', plan: 'commercial' }, privateKey)
    const good = await (await fetch(`${base}/api/license/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    })).json()
    assert.equal(good.ok, true)
    assert.equal(good.valid, true)
    assert.equal(good.licensee, 'TestCorp')

    const after = await (await fetch(`${base}/api/license`)).json()
    assert.equal(after.valid, true)
    assert.equal(after.licensee, 'TestCorp')

    const cleared = await (await fetch(`${base}/api/license/clear`, { method: 'POST', body: '{}' })).json()
    assert.equal(cleared.ok, true)
    assert.equal(cleared.valid, false)
  } finally {
    srv.kill()
    try { rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
})
