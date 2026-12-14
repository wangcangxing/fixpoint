#!/usr/bin/env node
/** DSH adapter tests with fake processes only; no agent or network is started. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { runAgent } from '../../keil-agent.mjs'

function fakeChild() {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.pid = 4242
  child.kill = () => true
  return child
}

function harness(options = {}) {
  const child = fakeChild()
  const calls = []
  const spawnImpl = (file, argv) => {
    calls.push([file, argv])
    return file === 'taskkill.exe' ? new EventEmitter() : child
  }
  const promise = runAgent({ script: 'dsh.ps1', prompt: 'hello', cwd: process.cwd(), spawnImpl, ...options })
  return { child, calls, promise }
}

test('collects UTF-8 across chunk boundaries and returns command metadata', async () => {
  const { child, promise } = harness()
  const bytes = Buffer.from('你好，Keil')
  child.stdout.emit('data', bytes.subarray(0, 2))
  child.stdout.emit('data', bytes.subarray(2))
  child.stderr.emit('data', Buffer.from('warning'))
  child.emit('close', 0)
  const result = await promise
  assert.equal(result.ok, true)
  assert.equal(result.text, '你好，Keil')
  assert.equal(result.stderr, 'warning')
  assert.match(result.command, /dsh\.ps1/)
})

test('abort kills the process tree and reports cancelled', async () => {
  const controller = new AbortController()
  const { child, calls, promise } = harness({ signal: controller.signal })
  controller.abort()
  assert.deepEqual(calls.find(([file]) => file === 'taskkill.exe')[1], ['/F', '/T', '/PID', '4242'])
  child.emit('close', 1)
  const result = await promise
  assert.equal(result.cancelled, true)
  assert.equal(result.ok, false)
})

test('already aborted signal never leaves a child running', async () => {
  const controller = new AbortController()
  controller.abort()
  const { child, calls, promise } = harness({ signal: controller.signal })
  assert.equal(calls.some(([file]) => file === 'taskkill.exe'), true)
  child.emit('close', 1)
  assert.equal((await promise).cancelled, true)
})

test('timeout terminates the tree', async () => {
  const { child, calls, promise } = harness({ timeoutMs: 5 })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(calls.some(([file]) => file === 'taskkill.exe'), true)
  child.emit('close', 1)
  const result = await promise
  assert.equal(result.timedOut, true)
  assert.equal(result.ok, false)
})

test('output budget terminates runaway agents', async () => {
  const { child, calls, promise } = harness({ maxOutputBytes: 8 })
  child.stdout.emit('data', Buffer.alloc(9, 65))
  assert.equal(calls.some(([file]) => file === 'taskkill.exe'), true)
  child.emit('close', 1)
  const result = await promise
  assert.equal(result.outputLimited, true)
  assert.equal(result.ok, false)
})

test('spawn error is converted to a structured failure', async () => {
  const result = await runAgent({
    script: 'missing.ps1', prompt: 'x', cwd: process.cwd(),
    spawnImpl: () => { throw new Error('blocked') },
  })
  assert.equal(result.ok, false)
  assert.match(result.text, /blocked/)
})
