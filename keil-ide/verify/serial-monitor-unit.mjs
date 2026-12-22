#!/usr/bin/env node
/**
 * Unit tests for ../../keil-serial-monitor.mjs — all fake processes & ports.
 * Never opens a real COM port or spawns real PowerShell/taskkill.
 *
 * Usage: node verify/serial-monitor-unit.mjs
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  NO_HARDWARE_MESSAGE,
  createSerialMonitor,
  getSerialStatus,
} from '../../keil-serial-monitor.mjs'

let failed = 0
async function test(name, fn) {
  try {
    await fn()
    console.log(`PASS  ${name}`)
  } catch (err) {
    failed += 1
    console.log(`FAIL  ${name}\n      ${err?.stack || err}`)
  }
}

function makeFakeSerialSpawner() {
  const spawned = []
  let activeChild = null
  function spawnImpl(file, argv, opts) {
    const proc = new EventEmitter()
    proc.pid = 7700 + spawned.length
    proc.stdout = new EventEmitter()
    proc.stderr = new EventEmitter()
    proc.written = []
    proc.ended = false
    proc.killed = false
    proc.stdin = {
      write(data) {
        proc.written.push(data.toString('utf8'))
        return true
      },
      end() {
        proc.ended = true
      },
    }
    proc.kill = () => {
      proc.killed = true
    }
    spawned.push({ file, argv, opts, proc })
    if (file !== 'taskkill.exe') activeChild = proc
    return proc
  }
  return { spawnImpl, spawned, getActiveChild: () => activeChild }
}

console.log('--- 1) getSerialStatus ---')
await test('no hardware returns friendly statusCode=no-hardware and message', async () => {
  const status = await getSerialStatus({
    listPortsImpl: async () => [],
  })
  assert.equal(status.ok, true)
  assert.deepEqual(status.ports, [])
  assert.equal(status.hasPorts, false)
  assert.equal(status.statusCode, 'no-hardware')
  assert.equal(status.friendlyMessage, NO_HARDWARE_MESSAGE)
  assert.equal(status.connected, false)
})

await test('present ports + active session reports statusCode=ready and session info', async () => {
  const status = await getSerialStatus({
    listPortsImpl: async () => [{ port: 'COM7', name: 'USB-SERIAL CH340 (COM7)' }],
    session: {
      getSnapshot: () => ({ connected: true, port: 'COM7', baudRate: 9600 }),
    },
  })
  assert.equal(status.hasPorts, true)
  assert.equal(status.statusCode, 'ready')
  assert.equal(status.connected, true)
  assert.equal(status.port, 'COM7')
  assert.equal(status.baudRate, 9600)
})

console.log('--- 2) createSerialMonitor open / validate / stream / send / close ---')
await test('validates port and baudRate and prevents double open', async () => {
  const { spawnImpl } = makeFakeSerialSpawner()
  const monitor = createSerialMonitor({ spawnImpl })

  await assert.rejects(() => monitor.open({ port: 'ttyUSB0' }), /无效串口名称/)
  await assert.rejects(() => monitor.open({ port: 'COM3', baudRate: 100 }), /无效波特率/)
  await assert.rejects(() => monitor.open({ port: 'COM3', baudRate: 115200.5 }), /无效波特率/)
  assert.throws(() => monitor.send({ text: 'hi' }), /串口未连接/)

  const snap = await monitor.open({ port: 'com7', baudRate: 115200 })
  assert.equal(snap.connected, true)
  assert.equal(snap.port, 'COM7')
  assert.equal(snap.baudRate, 115200)

  await assert.rejects(() => monitor.open({ port: 'COM7', baudRate: 115200 }), /已处于打开状态/)
  await monitor.close()
})

await test('streams chunked lines, caps maxLines, forwards stderr, sends UTF-8, and closes via taskkill', async () => {
  const { spawnImpl, spawned, getActiveChild } = makeFakeSerialSpawner()
  const monitor = createSerialMonitor({ spawnImpl, maxLines: 3 })
  const events = []
  const unsubscribe = monitor.subscribe((ev) => events.push(ev))
  // Faulty subscriber must not break other subscribers
  monitor.subscribe(() => {
    throw new Error('subscriber bug')
  })

  await monitor.open({ port: 'COM5', baudRate: 9600 })
  assert.equal(spawned[0].file, 'powershell.exe')
  assert.ok(spawned[0].argv.some((a) => a.includes("'COM5', 9600")))

  const child = getActiveChild()
  child.stdout.emit('data', Buffer.from('boot '))
  child.stdout.emit('data', Buffer.from('ok\r\nline2\nline3\nline4\n'))
  assert.equal(monitor.getSnapshot().lines.length, 3, 'ring buffer capped at maxLines=3')
  assert.deepEqual(
    monitor.getSnapshot().lines.map((l) => l.text),
    ['line2', 'line3', 'line4'],
  )

  child.stderr.emit('data', Buffer.from('Port warning\n'))
  assert.equal(monitor.getSnapshot().lastError, 'Port warning')
  assert.ok(events.some((e) => e.type === 'error' && e.error === 'Port warning'))

  const s1 = monitor.send({ text: 'AT+VER', appendNewline: true })
  const s2 = monitor.send({ text: 'RAW', appendNewline: false })
  assert.equal(s1.ok, true)
  assert.equal(s2.ok, true)
  assert.deepEqual(child.written, ['AT+VER\n', 'RAW'])

  unsubscribe()
  await monitor.close()
  const taskkillCall = spawned.find((s) => s.file === 'taskkill.exe')
  assert.ok(taskkillCall, 'close() must invoke taskkill.exe via spawnImpl')
  assert.deepEqual(taskkillCall.argv, ['/F', '/T', '/PID', String(child.pid)])
  assert.ok(child.written.some((w) => w.includes('__FIXPOINT_SERIAL_QUIT__')))
  assert.equal(child.ended, true)
  assert.equal(monitor.getSnapshot().connected, false)
  assert.equal(monitor.getSnapshot().port, '')
})

await test('child close flushes partial line and updates connected=false', async () => {
  const { spawnImpl, getActiveChild } = makeFakeSerialSpawner()
  const monitor = createSerialMonitor({ spawnImpl })
  const statuses = []
  monitor.subscribe((ev) => {
    if (ev.type === 'status') statuses.push(ev.status)
  })
  await monitor.open({ port: 'COM4', baudRate: 115200 })
  const child = getActiveChild()
  child.stdout.emit('data', Buffer.from('tail-without-newline'))
  child.emit('close', 0)

  const snap = monitor.getSnapshot()
  assert.equal(snap.connected, false)
  assert.deepEqual(
    snap.lines.map((l) => l.text),
    ['tail-without-newline'],
  )
  assert.deepEqual(statuses, ['open', 'closed'])
})

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed')
process.exit(failed ? 1 : 0)
