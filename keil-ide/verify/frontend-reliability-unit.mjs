#!/usr/bin/env node
/** Exercise the real frontend async guards with controllable promises/timers. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'public', 'app.js'), 'utf8')

function pickFunction(name) {
  const at = source.indexOf(`\nfunction ${name}(`) >= 0
    ? source.indexOf(`\nfunction ${name}(`)
    : source.indexOf(`\nasync function ${name}(`)
  if (at < 0) throw new Error(`missing ${name}`)
  const end = source.indexOf('\n}', at)
  return source.slice(at + 1, end + 2)
}

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

function element() {
  return { textContent: '', disabled: false, title: '' }
}

test('slow history from project A cannot overwrite project B', async () => {
  const first = deferred()
  const second = deferred()
  const state = { settings: { project: 'B.uvproj' }, chatAbort: null, lastReply: '' }
  const rendered = []
  const nodes = new Map()
  const factory = new Function('state', 'api', '$', 'appendMessage', 'stopChat', 'resetChatButtons', 'closeDiff', 'extractCodeBlock', 't', `
    let chatHistoryGeneration = 0
    ${pickFunction('loadChatHistory')}
    return loadChatHistory
  `)
  const load = factory(
    state,
    (url) => url.includes('A.uvproj') ? first.promise : second.promise,
    (id) => {
      if (!nodes.has(id)) nodes.set(id, element())
      return nodes.get(id)
    },
    (role, label, text) => rendered.push(text),
    () => {},
    () => {},
    () => {},
    () => null,
    (text) => text,
  )
  const pendingA = load('A.uvproj')
  const pendingB = load('B.uvproj')
  second.resolve({ messages: [{ role: 'assistant', content: 'B history' }] })
  await pendingB
  first.resolve({ messages: [{ role: 'assistant', content: 'A history' }] })
  await pendingA
  assert.deepEqual(rendered, ['B history'])
  assert.equal(state.lastReply, 'B history')
})

test('build status polling never overlaps and stops after cancellation', async () => {
  const pending = deferred()
  const timers = new Map()
  let nextId = 1
  let calls = 0
  const button = element()
  const factory = new Function('api', 'setTimeout', 'clearTimeout', 't', `
    let buildPollTimer = 0
    let buildPollGeneration = 0
    ${pickFunction('startBuildProgress')}
    ${pickFunction('stopBuildProgress')}
    return { startBuildProgress, stopBuildProgress }
  `)
  const polls = factory(
    () => { calls += 1; return pending.promise },
    (callback, delay) => { const id = nextId++; timers.set(id, { callback, delay }); return id },
    (id) => timers.delete(id),
    (text) => text,
  )
  polls.startBuildProgress(button, '编译')
  polls.startBuildProgress(button, '编译')
  assert.equal(calls, 1, 'second start must reuse the reserved in-flight poll')
  polls.stopBuildProgress()
  pending.resolve({ active: false, queued: 0, current: null })
  await pending.promise
  await Promise.resolve()
  assert.equal(timers.size, 0, 'stopped poll must not reschedule itself')
})
