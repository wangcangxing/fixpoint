#!/usr/bin/env node
/**
 * Unit tests for ../../keil-discovery-index.mjs.
 * Uses mock fetchImpl and real temp directories (no real network).
 * Usage: node keil-ide/verify/discovery-index-unit.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  fetchDiscoveryIndex,
  installDiscoveryItem,
  safeFetchBytes,
  validateDiscoveryUrl,
} from '../../keil-discovery-index.mjs'

async function inTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'keil-discovery-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function makeStreamResponse(chunks, { status = 200, headers = {} } = {}) {
  let index = 0
  let cancelled = false
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    body: {
      getReader() {
        return {
          async read() {
            if (index >= chunks.length) return { done: true, value: undefined }
            const value = chunks[index]
            index += 1
            return { done: false, value }
          },
          async cancel() {
            cancelled = true
          },
        }
      },
      async cancel() {
        cancelled = true
      },
      get cancelled() {
        return cancelled
      },
    },
  }
}

/** Build a minimal stored (method 0) ZIP archive matching readZipEntries in keil-skill-install.mjs. */
function buildStoredZip(files) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const { name, content } of files) {
    const nameBuf = Buffer.from(name, 'utf8')
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    const local = Buffer.alloc(30 + nameBuf.length + dataBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(dataBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    nameBuf.copy(local, 30)
    dataBuf.copy(local, 30 + nameBuf.length)
    locals.push(local)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt32LE(dataBuf.length, 20)
    central.writeUInt32LE(dataBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)
    centrals.push(central)

    offset += local.length
  }
  const cdBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cdBuf, eocd])
}

test('validateDiscoveryUrl enforces http/https and rejects credentials and fragments', () => {
  assert.equal(validateDiscoveryUrl('https://example.com/index.json').ok, true)
  assert.equal(validateDiscoveryUrl('http://127.0.0.1:8080/pack.zip').ok, true)

  assert.equal(validateDiscoveryUrl('').ok, false)
  assert.equal(validateDiscoveryUrl('file:///etc/passwd').ok, false)
  assert.equal(validateDiscoveryUrl('ftp://example.com/index.json').ok, false)
  assert.equal(validateDiscoveryUrl('https://user:pass@example.com/index.json').ok, false)
  assert.equal(validateDiscoveryUrl('https://user@example.com/index.json').ok, false)
  assert.equal(validateDiscoveryUrl('https://example.com/index.json#frag').ok, false)
  assert.equal(validateDiscoveryUrl('https://example.com/index.json#').ok, false)
})

test('safeFetchBytes enforces redirect: manual, per-hop validation, and byte cap', async () => {
  const calls = []
  const goodRedirectFetch = async (url, init) => {
    calls.push({ url, redirect: init.redirect })
    if (url === 'https://example.com/start') {
      return makeStreamResponse([], {
        status: 302,
        headers: { location: 'https://cdn.example.com/final.json' },
      })
    }
    return makeStreamResponse([Buffer.from('{"ok":true}')], { status: 200 })
  }

  const okRes = await safeFetchBytes({ url: 'https://example.com/start', fetchImpl: goodRedirectFetch })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.url, 'https://cdn.example.com/final.json')
  assert.equal(calls[0].redirect, 'manual')
  assert.equal(okRes.bytes.toString('utf8'), '{"ok":true}')

  const unsafeRedirectFetch = async () =>
    makeStreamResponse([], { status: 302, headers: { location: 'file:///C:/secret.txt' } })
  const unsafeRes = await safeFetchBytes({ url: 'https://example.com/start', fetchImpl: unsafeRedirectFetch })
  assert.equal(unsafeRes.ok, false)

  const hashRedirectFetch = async () =>
    makeStreamResponse([], { status: 301, headers: { location: 'https://example.com/next#evil' } })
  const hashRes = await safeFetchBytes({ url: 'https://example.com/start', fetchImpl: hashRedirectFetch })
  assert.equal(hashRes.ok, false)

  const loopFetch = async () =>
    makeStreamResponse([], { status: 302, headers: { location: 'https://example.com/start' } })
  const loopRes = await safeFetchBytes({ url: 'https://example.com/start', fetchImpl: loopFetch, maxRedirects: 2 })
  assert.equal(loopRes.ok, false)

  const hugeFetch = async () =>
    makeStreamResponse([Buffer.alloc(60, 0x41), Buffer.alloc(60, 0x42)], { status: 200 })
  const hugeRes = await safeFetchBytes({ url: 'https://example.com/big', fetchImpl: hugeFetch, maxBytes: 100 })
  assert.equal(hugeRes.ok, false)
  assert.match(hugeRes.error, /上限/)
})

test('fetchDiscoveryIndex normalizes mixed entries and filters unsafe item URLs', async () => {
  const payload = JSON.stringify({
    name: 'Test Catalog',
    skills: [
      { id: 'uart-helper', name: 'uart-helper', version: '1.0.0', url: 'https://example.com/uart.md' },
      { id: 'bad-cred', name: 'bad-cred', url: 'https://u:p@example.com/bad.md' },
    ],
    devices: [
      { id: 'stc8h-pack', name: 'STC8H Pack', url: 'https://example.com/stc8h.json' },
    ],
    items: [
      { id: 'lint-extra', kind: 'plugin', name: 'lint-extra', url: 'https://example.com/lint-extra.mjs' },
      { id: 'bad-frag', kind: 'plugin', name: 'bad-frag', url: 'https://example.com/x.mjs#1' },
    ],
  })

  const res = await fetchDiscoveryIndex({
    url: 'https://example.com/index.json',
    fetchImpl: async () => makeStreamResponse([Buffer.from(payload)]),
  })
  assert.equal(res.ok, true)
  assert.equal(res.name, 'Test Catalog')
  assert.equal(res.items.length, 3)
  assert.equal(res.skipped.length, 2)
  assert.deepEqual(res.items.map((x) => `${x.kind}:${x.id}`), [
    'plugin:lint-extra',
    'skill:uart-helper',
    'device:stc8h-pack',
  ])
})

test('installDiscoveryItem verifies sha256 and installs skill (.md & zip magic), device, and plugin', async () => {
  await inTempDir(async (dir) => {
    const home = join(dir, 'home')
    const project = join(dir, 'proj')

    const skillMd = Buffer.from('---\nname: uart-helper\ndescription: UART helper\n---\nUse SCON=0x50.\n', 'utf8')
    const skillSha = createHash('sha256').update(skillMd).digest('hex')

    const badShaRes = await installDiscoveryItem({
      item: { id: 'uart-helper', kind: 'skill', name: 'uart-helper', url: 'https://example.com/uart.md', sha256: '0'.repeat(64) },
      userHome: home,
      fetchImpl: async () => makeStreamResponse([skillMd]),
    })
    assert.equal(badShaRes.ok, false)
    assert.match(badShaRes.error, /sha256/)

    const mdRes = await installDiscoveryItem({
      item: { id: 'uart-helper', kind: 'skill', name: 'uart-helper', url: 'https://example.com/uart.md', sha256: skillSha },
      scope: 'user',
      userHome: home,
      fetchImpl: async () => makeStreamResponse([skillMd]),
    })
    assert.equal(mdRes.ok, true)
    assert.equal(mdRes.form, 'flat')
    assert.equal(mdRes.path, join(home, '.keil-ai', 'skills', 'uart-helper.md'))

    // Skill zip delivered from an extensionless URL -> inferred via PK\x03\x04 magic bytes.
    const zipBuf = buildStoredZip([
      {
        name: 'spi-bundle/SKILL.md',
        content: '---\nname: spi-bundle\ndescription: SPI bundle\n---\nSPI rules\n',
      },
    ])
    const zipRes = await installDiscoveryItem({
      item: { id: 'spi-bundle', kind: 'skill', name: 'spi-bundle', url: 'https://example.com/download?id=spi' },
      scope: 'project',
      projectRoot: project,
      userHome: home,
      fetchImpl: async () => makeStreamResponse([zipBuf]),
    })
    assert.equal(zipRes.ok, true)
    assert.equal(zipRes.form, 'bundle')
    assert.equal(zipRes.path, join(project, '.keil-ide', 'skills', 'spi-bundle'))

    // Device pack install + invalid filename rejection.
    const devPayload = Buffer.from(JSON.stringify([{ name: 'STC8H8K64U', vendor: 'STC' }]), 'utf8')
    const devRes = await installDiscoveryItem({
      item: { id: 'stc8h-custom', kind: 'device', name: 'STC8H', url: 'https://example.com/stc8h.json' },
      scope: 'project',
      projectRoot: project,
      userHome: home,
      fetchImpl: async () => makeStreamResponse([devPayload]),
    })
    assert.equal(devRes.ok, true)
    assert.equal(devRes.path, join(project, '.keil-ide', 'devices', 'stc8h-custom.json'))
    assert.match(await readFile(devRes.path, 'utf8'), /STC8H8K64U/)

    const badDevRes = await installDiscoveryItem({
      item: { id: '../escape', kind: 'device', name: 'bad', url: 'https://example.com/bad.json' },
      userHome: home,
      fetchImpl: async () => makeStreamResponse([devPayload]),
    })
    assert.equal(badDevRes.ok, false)

    // Plugin install + filename validation.
    const pluginBuf = Buffer.from('export default { name: "custom-lint", apply() {} }\n', 'utf8')
    const pluginRes = await installDiscoveryItem({
      item: { id: 'custom-lint', kind: 'plugin', name: 'custom-lint', url: 'https://example.com/custom-lint.mjs' },
      userHome: home,
      fetchImpl: async () => makeStreamResponse([pluginBuf]),
    })
    assert.equal(pluginRes.ok, true)
    assert.equal(pluginRes.path, join(home, '.keil-ai', 'plugins', 'custom-lint.mjs'))

    const badPluginRes = await installDiscoveryItem({
      item: { id: 'BadPlugin', kind: 'plugin', name: 'BadPlugin', url: 'https://example.com/BadPlugin.mjs' },
      userHome: home,
      fetchImpl: async () => makeStreamResponse([pluginBuf]),
    })
    assert.equal(badPluginRes.ok, false)
  })
})
