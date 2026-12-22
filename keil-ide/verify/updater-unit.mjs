#!/usr/bin/env node
/** Pure-Node mock unit tests for keil-updater.mjs (R4 Auto-Updater Engine). */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  DEFAULT_UPDATER_CONFIG,
  createUpdaterManager,
  validateUpdaterFeedUrl,
} from '../../keil-updater.mjs'

function createMockAutoUpdater({
  onCheck,
  onDownload,
  onQuitAndInstall,
} = {}) {
  const emitter = new EventEmitter()
  emitter.autoDownload = false
  emitter.channel = 'latest'
  emitter.feedConfigs = []
  emitter.checkCalls = 0
  emitter.downloadCalls = 0
  emitter.quitCalls = []

  emitter.setFeedURL = (cfg) => {
    emitter.feedConfigs.push(cfg)
  }

  emitter.checkForUpdates = async () => {
    emitter.checkCalls += 1
    if (onCheck) return onCheck(emitter)
    return null
  }

  emitter.downloadUpdate = async () => {
    emitter.downloadCalls += 1
    if (onDownload) return onDownload(emitter)
    return []
  }

  emitter.quitAndInstall = (isSilent, isForceRunAfter) => {
    emitter.quitCalls.push({ isSilent, isForceRunAfter })
    if (onQuitAndInstall) return onQuitAndInstall(isSilent, isForceRunAfter)
  }

  return emitter
}

test('validateUpdaterFeedUrl: accepts empty, http:, and https: URLs', () => {
  assert.deepEqual(validateUpdaterFeedUrl(''), { ok: true, url: '' })
  assert.deepEqual(validateUpdaterFeedUrl('   '), { ok: true, url: '' })
  assert.deepEqual(validateUpdaterFeedUrl(null), { ok: true, url: '' })
  assert.deepEqual(validateUpdaterFeedUrl(undefined), { ok: true, url: '' })

  const httpsRes = validateUpdaterFeedUrl('https://updates.example.com/fixpoint/win32')
  assert.equal(httpsRes.ok, true)
  assert.equal(httpsRes.url, 'https://updates.example.com/fixpoint/win32')

  const httpRes = validateUpdaterFeedUrl('http://127.0.0.1:8080/releases/')
  assert.equal(httpRes.ok, true)
  assert.equal(httpRes.url, 'http://127.0.0.1:8080/releases/')
})

test('validateUpdaterFeedUrl: rejects file://, credentials, #, malformed, and non-string', () => {
  for (const bad of [
    'file:///C:/updates/latest.yml',
    'ftp://updates.example.com/latest.yml',
    'javascript:alert(1)',
    'https://user:secret@updates.example.com/feed',
    'https://user@updates.example.com/feed',
    'https://:secret@updates.example.com/feed',
    'https://updates.example.com/feed#section',
    'https://updates.example.com/feed#',
    'not-a-valid-url',
    12345,
    { url: 'https://updates.example.com' },
  ]) {
    const res = validateUpdaterFeedUrl(bad)
    assert.equal(res.ok, false, `expected rejection for ${String(bad)}`)
    assert.ok(typeof res.error === 'string' && res.error.length > 0)
  }
})

test('createUpdaterManager: unpackaged default returns unavailable cleanly without crashing', async () => {
  const manager = createUpdaterManager({ currentVersion: '0.2.8', isPackaged: false })
  const initial = manager.getStatus()
  assert.equal(initial.status, 'idle')
  assert.equal(initial.available, false)
  assert.equal(initial.currentVersion, '0.2.8')
  assert.equal(initial.latestVersion, null)
  assert.equal(initial.releaseNotes, null)
  assert.equal(initial.progress, null)
  assert.equal(initial.lastCheckedAt, null)
  assert.equal(initial.error, null)
  assert.deepEqual(initial.config, DEFAULT_UPDATER_CONFIG)

  const check = await manager.checkForUpdates()
  assert.equal(check.ok, false)
  assert.equal(check.available, false)
  assert.equal(check.status, 'unavailable')
  assert.equal(check.reason, 'updater-unavailable')
  assert.ok(check.message)

  const after = manager.getStatus()
  assert.equal(after.status, 'unavailable')
  assert.equal(after.available, false)

  const quit = manager.quitAndInstall()
  assert.equal(quit.ok, false)
  assert.equal(quit.status, 'unavailable')
  assert.equal(quit.reason, 'updater-unavailable')
})

test('createUpdaterManager: missing electron-updater when packaged falls back gracefully', async () => {
  const manager = createUpdaterManager({
    currentVersion: '0.2.8',
    isPackaged: true,
    loader: async () => {
      const err = new Error("Cannot find package 'electron-updater'")
      err.code = 'ERR_MODULE_NOT_FOUND'
      throw err
    },
  })

  const res = await manager.checkForUpdates()
  assert.equal(res.ok, false)
  assert.equal(res.available, false)
  assert.equal(res.status, 'unavailable')
  assert.equal(res.reason, 'updater-unavailable')
  assert.match(res.message, /electron-updater/)
  assert.equal(manager.getStatus().status, 'unavailable')
  assert.equal(manager.getStatus().error, null)
})

test('createUpdaterManager: empty module from loader falls back gracefully', async () => {
  const manager = createUpdaterManager({
    currentVersion: '0.2.8',
    isPackaged: true,
    loader: async () => ({}),
  })
  const res = await manager.checkForUpdates()
  assert.equal(res.ok, false)
  assert.equal(res.status, 'unavailable')
  assert.equal(res.reason, 'updater-unavailable')
})

test('mocked autoUpdater: available -> download-progress -> downloaded -> quitAndInstall lifecycle', async () => {
  const mock = createMockAutoUpdater({
    onCheck: (emitter) => {
      emitter.emit('checking-for-update')
      emitter.emit('update-available', {
        version: '0.3.0',
        releaseNotes: [
          { version: '0.3.0', note: 'Added SDCC & UVSOCK debugging' },
        ],
      })
      return { updateInfo: { version: '0.3.0' } }
    },
  })

  const transitions = []
  const manager = createUpdaterManager({
    currentVersion: '0.2.8',
    config: {
      enabled: true,
      autoDownload: false,
      channel: 'beta',
      feedUrl: 'https://updates.example.com/fixpoint',
    },
    loader: async () => ({ default: { autoUpdater: mock } }),
  })
  const unsubscribe = manager.subscribe((snap) => transitions.push(snap.status))

  const res = await manager.checkForUpdates()
  assert.equal(res.ok, true)
  assert.equal(res.available, true)
  assert.equal(res.status, 'available')
  assert.equal(res.latestVersion, '0.3.0')
  assert.match(res.releaseNotes, /Added SDCC & UVSOCK debugging/)
  assert.ok(res.lastCheckedAt)
  assert.equal(mock.autoDownload, false)
  assert.equal(mock.channel, 'beta')
  assert.deepEqual(mock.feedConfigs, [
    { provider: 'generic', url: 'https://updates.example.com/fixpoint', channel: 'beta' },
  ])

  // Cannot quitAndInstall before downloaded
  const earlyQuit = manager.quitAndInstall()
  assert.equal(earlyQuit.ok, false)
  assert.equal(earlyQuit.reason, 'not-downloaded')
  assert.equal(mock.quitCalls.length, 0)

  // Simulate download progress and completion
  mock.emit('download-progress', {
    percent: 42.5,
    transferred: 4250,
    total: 10000,
    bytesPerSecond: 1024,
  })
  let snap = manager.getStatus()
  assert.equal(snap.status, 'downloading')
  assert.deepEqual(snap.progress, {
    percent: 42.5,
    transferred: 4250,
    total: 10000,
    bytesPerSecond: 1024,
  })

  mock.emit('update-downloaded', { version: '0.3.0', releaseNotes: 'Ready to install' })
  snap = manager.getStatus()
  assert.equal(snap.status, 'downloaded')
  assert.equal(snap.available, true)
  assert.equal(snap.progress.percent, 100)
  assert.equal(snap.releaseNotes, 'Ready to install')

  const quitOk = manager.quitAndInstall(true, false)
  assert.equal(quitOk.ok, true)
  assert.deepEqual(mock.quitCalls, [{ isSilent: true, isForceRunAfter: false }])

  assert.ok(transitions.includes('checking'))
  assert.ok(transitions.includes('available'))
  assert.ok(transitions.includes('downloading'))
  assert.ok(transitions.includes('downloaded'))

  unsubscribe()
  manager.dispose()
})

test('mocked autoUpdater: update-not-available clears available/releaseNotes/progress', async () => {
  const mock = createMockAutoUpdater({
    onCheck: (emitter) => {
      emitter.emit('checking-for-update')
      emitter.emit('update-not-available', { version: '0.2.8' })
      return { updateInfo: { version: '0.2.8' } }
    },
  })

  const manager = createUpdaterManager({
    currentVersion: '0.2.8',
    loader: async () => ({ autoUpdater: mock }),
  })

  const res = await manager.checkForUpdates()
  assert.equal(res.ok, true)
  assert.equal(res.available, false)
  assert.equal(res.status, 'not-available')
  assert.equal(res.latestVersion, '0.2.8')
  assert.equal(res.releaseNotes, null)
  assert.equal(res.progress, null)
  assert.equal(res.error, null)
})

test('mocked autoUpdater: handles error events and rejected checkForUpdates cleanly', async () => {
  const mock = createMockAutoUpdater({
    onCheck: async (emitter) => {
      emitter.emit('checking-for-update')
      throw new Error('ECONNREFUSED 127.0.0.1:9999')
    },
  })

  const manager = createUpdaterManager({
    currentVersion: '0.2.8',
    loader: async () => ({ autoUpdater: mock }),
  })

  const res = await manager.checkForUpdates()
  assert.equal(res.ok, false)
  assert.equal(res.status, 'error')
  assert.equal(res.available, false)
  assert.match(res.error, /ECONNREFUSED/)
  assert.equal(manager.getStatus().status, 'error')

  // Subsequent error event directly from autoUpdater
  mock.emit('error', new Error('checksum mismatch'))
  assert.equal(manager.getStatus().status, 'error')
  assert.equal(manager.getStatus().error, 'checksum mismatch')
})

test('mocked autoUpdater: resolves updateInfo without emitting events and deduplicates listeners', async () => {
  const mock = createMockAutoUpdater({
    onCheck: async () => ({
      updateInfo: {
        version: '0.2.9',
        releaseNotes: 'Patch release',
      },
    }),
  })

  const manager = createUpdaterManager({
    currentVersion: '0.2.8',
    loader: async () => ({ autoUpdater: mock }),
  })

  const first = await manager.checkForUpdates()
  assert.equal(first.ok, true)
  assert.equal(first.status, 'available')
  assert.equal(first.available, true)
  assert.equal(first.latestVersion, '0.2.9')

  await manager.checkForUpdates()
  assert.equal(mock.listenerCount('update-available'), 1)
  assert.equal(mock.listenerCount('error'), 1)
  manager.dispose()
  assert.equal(mock.listenerCount('update-available'), 0)
})

test('configure(): validates feedUrl, channel, enabled, autoDownload and preserves persistence shape', async () => {
  const mock = createMockAutoUpdater()
  const manager = createUpdaterManager({
    currentVersion: '0.2.8',
    loader: async () => ({ autoUpdater: mock }),
  })

  // Trigger lazy load so configure() also updates loaded autoUpdater
  await manager.checkForUpdates()

  const valid = manager.configure({
    enabled: true,
    autoDownload: true,
    channel: 'rc-1',
    feedUrl: 'https://releases.example.com/fixpoint/',
  })
  assert.equal(valid.ok, true)
  assert.deepEqual(valid.config, {
    enabled: true,
    autoDownload: true,
    channel: 'rc-1',
    feedUrl: 'https://releases.example.com/fixpoint/',
  })
  assert.equal(mock.autoDownload, true)
  assert.equal(mock.channel, 'rc-1')
  assert.deepEqual(mock.feedConfigs.at(-1), {
    provider: 'generic',
    url: 'https://releases.example.com/fixpoint/',
    channel: 'rc-1',
  })

  // Rejections must not mutate prior valid config
  for (const invalidPatch of [
    null,
    'invalid',
    { enabled: 'yes' },
    { autoDownload: 1 },
    { channel: '' },
    { channel: '../escape' },
    { feedUrl: 'file:///C:/evil' },
    { feedUrl: 'https://tok:pass@releases.example.com/feed' },
    { feedUrl: 'https://releases.example.com/feed#frag' },
  ]) {
    const bad = manager.configure(invalidPatch)
    assert.equal(bad.ok, false)
    assert.ok(bad.error)
    assert.deepEqual(manager.getStatus().config, valid.config)
  }

  // Allowing empty feedUrl resets back to default provider
  const cleared = manager.configure({ feedUrl: '' })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.config.feedUrl, '')
})
