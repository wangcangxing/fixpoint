#!/usr/bin/env node
/**
 * Unit tests for ../../keil-credentials.mjs.
 * Usage: node keil-ide/verify/credentials-unit.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSettingsStore } from '../../keil-settings-store.mjs'
import {
  createCredentialsStore,
  extractLegacyCredentials,
  migrateAndLoadCredentials,
  saveCredentialsPatch,
} from '../../keil-credentials.mjs'

async function inTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'keil-creds-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const DEFAULTS = {
  project: '',
  ai: { apiKey: '', inline: { enabled: true } },
  models: [],
  activeModelId: 'default',
}

function makeQueue() {
  let tail = Promise.resolve()
  return (op) => {
    const res = tail.then(op, op)
    tail = res.then(() => undefined, () => undefined)
    return res
  }
}

test('createCredentialsStore does not create file on missing load and writes atomically', async () => {
  await inTempDir(async (dir) => {
    const file = join(dir, '.credentials.json')
    const store = createCredentialsStore({ file })

    const missing = await store.load()
    assert.equal(missing.missing, true)
    assert.equal(missing.corrupt, false)
    assert.deepEqual(await readdir(dir), [])

    const saved = await store.save({
      version: 1,
      ai: { apiKey: 'sk-main', inlineApiKey: 'sk-inline' },
      models: { m1: 'sk-m1' },
    })
    assert.equal(saved.ai.apiKey, 'sk-main')
    assert.deepEqual(await readdir(dir), ['.credentials.json'])

    if (process.platform !== 'win32') {
      const st = await stat(file)
      assert.equal(st.mode & 0o777, 0o600)
    }
  })
})

test('extractLegacyCredentials distinguishes empty keys from real secrets', () => {
  const clean = extractLegacyCredentials({
    ai: { apiKey: '', inline: { apiKey: '' } },
    models: [{ id: 'm1', model: 'deepseek-chat' }],
  })
  assert.equal(clean.hasLegacyKeys, false)

  const legacy = extractLegacyCredentials({
    ai: { apiKey: 'sk-chat', inline: { apiKey: 'sk-fim' } },
    models: [
      { id: 'm1', model: 'deepseek-chat', apiKey: 'sk-m1' },
      { id: 'm2', model: 'local-ollama', apiKey: '' },
    ],
  })
  assert.equal(legacy.hasLegacyKeys, true)
  assert.equal(legacy.extracted.ai.apiKey, 'sk-chat')
  assert.equal(legacy.extracted.ai.inlineApiKey, 'sk-fim')
  assert.deepEqual(legacy.extracted.models, { m1: 'sk-m1' })
  assert.equal(legacy.cleanedSettings.ai.apiKey, '')
  assert.equal(legacy.cleanedSettings.ai.inline.apiKey, '')
  assert.equal('apiKey' in legacy.cleanedSettings.models[0], false)
  assert.equal('apiKey' in legacy.cleanedSettings.models[1], false)
})

test('migrateAndLoadCredentials does NOT rewrite settings.json when hasLegacyKeys is false', async () => {
  await inTempDir(async (dir) => {
    const settingsFile = join(dir, 'settings.json')
    const credsFile = join(dir, '.credentials.json')
    const rawOriginal = '{\n  "project": "C:\\\\missing\\\\demo.uvproj",\n  "ai": { "apiKey": "", "inline": { "enabled": true } }\n}\n'
    await writeFile(settingsFile, rawOriginal, 'utf8')

    const settingsStore = createSettingsStore({ file: settingsFile, defaults: DEFAULTS })
    const credentialsStore = createCredentialsStore({ file: credsFile })
    const enqueue = makeQueue()

    const loaded = await migrateAndLoadCredentials({ settingsStore, credentialsStore, enqueue })
    assert.equal(loaded.migrated, false)
    assert.equal(loaded.settings.ai.apiKey, '')
    assert.equal(await readFile(settingsFile, 'utf8'), rawOriginal)
    assert.deepEqual(await readdir(dir), ['settings.json'])
  })
})

test('migrateAndLoadCredentials migrates legacy keys once and strips settings.json on disk', async () => {
  await inTempDir(async (dir) => {
    const settingsFile = join(dir, 'settings.json')
    const credsFile = join(dir, '.credentials.json')
    await writeFile(
      settingsFile,
      JSON.stringify({
        project: '',
        ai: { apiKey: 'sk-legacy-chat', inline: { enabled: true, apiKey: 'sk-legacy-inline' } },
        models: [
          { id: 'ds', model: 'deepseek-chat', apiKey: 'sk-legacy-ds' },
          { id: 'ol', model: 'qwen', apiKey: '' },
        ],
        activeModelId: 'ds',
      }),
      'utf8',
    )

    const settingsStore = createSettingsStore({ file: settingsFile, defaults: DEFAULTS })
    const credentialsStore = createCredentialsStore({ file: credsFile })
    const enqueue = makeQueue()

    const first = await migrateAndLoadCredentials({ settingsStore, credentialsStore, enqueue })
    assert.equal(first.migrated, true)
    assert.equal(first.settings.ai.apiKey, 'sk-legacy-chat')
    assert.equal(first.settings.ai.inline.apiKey, 'sk-legacy-inline')
    assert.equal(first.settings.models[0].apiKey, 'sk-legacy-ds')

    const diskSettings = JSON.parse(await readFile(settingsFile, 'utf8'))
    assert.equal(diskSettings.ai.apiKey, '')
    assert.equal(diskSettings.ai.inline.apiKey, '')
    assert.equal('apiKey' in diskSettings.models[0], false)

    const diskCreds = JSON.parse(await readFile(credsFile, 'utf8'))
    assert.equal(diskCreds.ai.apiKey, 'sk-legacy-chat')
    assert.equal(diskCreds.ai.inlineApiKey, 'sk-legacy-inline')
    assert.deepEqual(diskCreds.models, { ds: 'sk-legacy-ds' })

    const second = await migrateAndLoadCredentials({ settingsStore, credentialsStore, enqueue })
    assert.equal(second.migrated, false)
    assert.equal(second.settings.models[0].apiKey, 'sk-legacy-ds')
  })
})

test('saveCredentialsPatch routes keys to .credentials.json, prunes deleted models, and supports clearApiKey', async () => {
  await inTempDir(async (dir) => {
    const settingsFile = join(dir, 'settings.json')
    const credsFile = join(dir, '.credentials.json')
    const settingsStore = createSettingsStore({ file: settingsFile, defaults: DEFAULTS })
    const credentialsStore = createCredentialsStore({ file: credsFile })
    const enqueue = makeQueue()

    await migrateAndLoadCredentials({ settingsStore, credentialsStore, enqueue })

    const saved1 = await saveCredentialsPatch({
      settingsStore,
      credentialsStore,
      enqueue,
      patch: {
        ai: { apiKey: 'sk-chat-1', inline: { apiKey: 'sk-fim-1' } },
        models: [
          { id: 'm1', model: 'deepseek-chat', apiKey: 'sk-m1' },
          { id: 'm2', model: 'deepseek-reasoner', apiKey: 'sk-m2' },
        ],
        activeModelId: 'm1',
      },
    })
    assert.equal(saved1.ai.apiKey, 'sk-chat-1')
    assert.equal(saved1.ai.inline.apiKey, 'sk-fim-1')
    assert.equal(saved1.models[0].apiKey, 'sk-m1')
    assert.equal(saved1.models[1].apiKey, 'sk-m2')

    const diskSettings1 = JSON.parse(await readFile(settingsFile, 'utf8'))
    assert.equal(diskSettings1.ai.apiKey, '')
    assert.equal(diskSettings1.ai.inline.apiKey, '')
    assert.equal('apiKey' in diskSettings1.models[0], false)

    // Update without resending keys + delete m2 -> m1 preserved, m2 pruned.
    const saved2 = await saveCredentialsPatch({
      settingsStore,
      credentialsStore,
      enqueue,
      patch: {
        models: [{ id: 'm1', model: 'deepseek-chat' }],
      },
    })
    assert.equal(saved2.models.length, 1)
    assert.equal(saved2.models[0].apiKey, 'sk-m1')

    const diskCreds2 = JSON.parse(await readFile(credsFile, 'utf8'))
    assert.deepEqual(diskCreds2.models, { m1: 'sk-m1' })

    // Clear all API keys.
    const cleared = await saveCredentialsPatch({
      settingsStore,
      credentialsStore,
      enqueue,
      patch: { ai: { clearApiKey: true } },
    })
    assert.equal(cleared.ai.apiKey, '')
    assert.equal(cleared.ai.inline.apiKey, '')
    const diskCreds3 = JSON.parse(await readFile(credsFile, 'utf8'))
    assert.equal(diskCreds3.ai.apiKey, '')
    assert.equal(diskCreds3.ai.inlineApiKey, '')
    assert.deepEqual(diskCreds3.models, {})
  })
})
