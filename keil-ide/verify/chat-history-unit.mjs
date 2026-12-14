#!/usr/bin/env node
/**
 * Unit tests for ../../keil-chat-history.mjs; no server or endpoint needed.
 * Usage: node keil-ide/verify/chat-history-unit.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChatHistoryStore } from '../../keil-chat-history.mjs'

async function inTempDir(run) {
  const directory = await mkdtemp(join(tmpdir(), 'keil-chat-history-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('round-trip creates only the requested parent directories', async () => {
  await inTempDir(async (directory) => {
    const file = join(directory, 'nested', 'history.json')
    const store = createChatHistoryStore({ file })
    const messages = [
      { role: 'user', content: '你好\nKeil' },
      { role: 'assistant', content: '你好！' },
    ]

    assert.deepEqual(await store.save(messages), messages)
    assert.deepEqual(await store.load(), messages)
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), messages)
  })
})

test('sanitization drops invalid entries and every non-text message field', async () => {
  await inTempDir(async (directory) => {
    const file = join(directory, 'history.json')
    const store = createChatHistoryStore({ file })
    const saved = await store.save([
      null,
      'not a message',
      { role: 'system', content: 'drop this role' },
      { role: 'user', content: 42 },
      { role: 'assistant', content: [{ type: 'text', text: 'multimodal is not persisted' }] },
      { role: 'user', content: ' keep whitespace ', apiKey: 'never-write-this-key', settings: { token: 'secret' } },
      { role: 'assistant', content: 'answer', images: ['data:image/png;base64,never-write-this-image'] },
      { role: 'user' },
    ])

    const expected = [
      { role: 'user', content: ' keep whitespace ' },
      { role: 'assistant', content: 'answer' },
    ]
    assert.deepEqual(saved, expected)
    assert.deepEqual(await store.load(), expected)
    const persisted = await readFile(file, 'utf8')
    assert.ok(!persisted.includes('never-write-this-key'))
    assert.ok(!persisted.includes('never-write-this-image'))
    assert.ok(!persisted.includes('settings'))
  })
})

test('message and character limits retain the newest messages', async () => {
  await inTempDir(async (directory) => {
    const file = join(directory, 'history.json')
    const byCount = createChatHistoryStore({ file, maxMessages: 2, maxChars: 100 })
    const messages = [
      { role: 'user', content: 'oldest' },
      { role: 'assistant', content: 'middle' },
      { role: 'user', content: 'newest' },
    ]
    assert.deepEqual(await byCount.save(messages), messages.slice(1))

    const byChars = createChatHistoryStore({ file, maxMessages: 5, maxChars: 7 })
    const expected = [
      { role: 'assistant', content: '56' },
      { role: 'user', content: 'abc' },
    ]
    assert.deepEqual(await byChars.save([
      { role: 'user', content: '1234' },
      ...expected,
    ]), expected)
    assert.deepEqual(await byChars.load(), expected)

    const oneLongMessage = createChatHistoryStore({ file, maxChars: 4 })
    assert.deepEqual(await oneLongMessage.save([{ role: 'assistant', content: 'abcdefghij' }]), [
      { role: 'assistant', content: 'ghij' },
    ])
  })
})

test('missing, corrupt, and wrong-shape files load as empty history', async () => {
  await inTempDir(async (directory) => {
    const file = join(directory, 'history.json')
    const store = createChatHistoryStore({ file })
    assert.deepEqual(await store.load(), [])

    await writeFile(file, '{ definitely not JSON', 'utf8')
    assert.deepEqual(await store.load(), [])

    await writeFile(file, JSON.stringify({ messages: [{ role: 'user', content: 'wrong root' }] }), 'utf8')
    assert.deepEqual(await store.load(), [])
  })
})

test('clear removes history and is idempotent when the file is missing', async () => {
  await inTempDir(async (directory) => {
    const file = join(directory, 'history.json')
    const store = createChatHistoryStore({ file })
    await store.save([{ role: 'user', content: 'temporary' }])
    await store.clear()
    await assert.rejects(stat(file), { code: 'ENOENT' })
    await store.clear()
    assert.deepEqual(await store.load(), [])
  })
})

test('concurrent append preserves every completed turn', async () => {
  await inTempDir(async (directory) => {
    const store = createChatHistoryStore({ file: join(directory, 'history.json') })
    await Promise.all(Array.from({ length: 20 }, (_, index) => store.append([
      { role: 'user', content: `question-${index}` },
      { role: 'assistant', content: `answer-${index}` },
    ])))
    const messages = await store.load()
    assert.equal(messages.length, 40)
    for (let index = 0; index < 20; index += 1) {
      assert.equal(messages[index * 2].content, `question-${index}`)
      assert.equal(messages[index * 2 + 1].content, `answer-${index}`)
    }
  })
})

test('clear waits for an earlier append and later operations still work', async () => {
  await inTempDir(async (directory) => {
    const store = createChatHistoryStore({ file: join(directory, 'history.json') })
    const append = store.append([{ role: 'user', content: 'old' }])
    const clear = store.clear()
    await Promise.all([append, clear])
    assert.deepEqual(await store.load(), [])
    await store.append([{ role: 'assistant', content: 'new' }])
    assert.deepEqual(await store.load(), [{ role: 'assistant', content: 'new' }])
  })
})

test('successful saves and failed renames leave no temporary files', async () => {
  await inTempDir(async (directory) => {
    const file = join(directory, 'history.json')
    const store = createChatHistoryStore({ file })
    await store.save([{ role: 'user', content: 'ok' }])
    assert.deepEqual(await readdir(directory), ['history.json'])

    // Renaming a regular temp file over a directory fails on Windows and POSIX.
    // That real write error must reach the caller and the temp file must be gone.
    const blockedFile = join(directory, 'blocked.json')
    await mkdir(blockedFile)
    const blockedStore = createChatHistoryStore({ file: blockedFile })
    await assert.rejects(blockedStore.save([{ role: 'user', content: 'cannot replace a directory' }]))
    assert.deepEqual((await readdir(directory)).sort(), ['blocked.json', 'history.json'])
  })
})
