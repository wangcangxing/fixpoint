#!/usr/bin/env node
/** Settings persistence: atomic writes, queued merges and corrupt-file safety. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSettingsStore } from '../../keil-settings-store.mjs'

async function inTempDir(run) {
  const directory = await mkdtemp(join(tmpdir(), 'keil-settings-store-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const defaults = {
  project: '',
  ai: { apiKey: 'keep-me', inline: { enabled: true, maxTokens: 96 }, maxTokens: 0 },
  editor: { fontSize: 13 },
}

test('missing settings initialize from defaults without temp files', async () => {
  await inTempDir(async (directory) => {
    const file = join(directory, 'nested', 'settings.json')
    const store = createSettingsStore({ file, defaults })
    const loaded = await store.load()
    assert.deepEqual(loaded.settings, defaults)
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), defaults)
    assert.deepEqual(await readdir(join(directory, 'nested')), ['settings.json'])
  })
})

test('nested patches preserve omitted keys and arrays replace', async () => {
  await inTempDir(async (directory) => {
    const store = createSettingsStore({ file: join(directory, 'settings.json'), defaults })
    await store.update({ ai: { inline: { maxTokens: 128 } }, editor: { tabSize: 2 }, recent: ['a.uvproj'] })
    const next = await store.update({ ai: { inline: { enabled: false } }, recent: ['b.uvproj'] })
    assert.equal(next.ai.apiKey, 'keep-me')
    assert.deepEqual(next.ai.inline, { enabled: false, maxTokens: 128 })
    assert.deepEqual(next.recent, ['b.uvproj'])
    assert.equal(next.editor.fontSize, 13)
  })
})

test('concurrent updates merge instead of losing fields', async () => {
  await inTempDir(async (directory) => {
    const file = join(directory, 'settings.json')
    const store = createSettingsStore({ file, defaults })
    await Promise.all(Array.from({ length: 20 }, (_, index) => store.update({ [`field${index}`]: index })))
    const saved = JSON.parse(await readFile(file, 'utf8'))
    for (let index = 0; index < 20; index += 1) assert.equal(saved[`field${index}`], index)
    assert.deepEqual(await readdir(directory), ['settings.json'])
  })
})

test('corrupt settings are preserved in memory fallback until explicit save', async () => {
  await inTempDir(async (directory) => {
    const file = join(directory, 'settings.json')
    await writeFile(file, '{ broken json', 'utf8')
    const store = createSettingsStore({ file, defaults })
    const loaded = await store.load()
    assert.equal(loaded.corrupt, true)
    assert.deepEqual(loaded.settings, defaults)
    assert.equal(await readFile(file, 'utf8'), '{ broken json')
    await store.update({ editor: { fontSize: 15 } })
    assert.equal(JSON.parse(await readFile(file, 'utf8')).editor.fontSize, 15)
  })
})

test('a failed update does not wedge later updates', async () => {
  await inTempDir(async (directory) => {
    const file = join(directory, 'settings.json')
    const store = createSettingsStore({ file, defaults })
    await store.update({ ready: true })
    await assert.rejects(store.update(() => { throw new Error('patch failed') }), /patch failed/)
    assert.equal((await store.update({ afterFailure: true })).afterFailure, true)
  })
})
