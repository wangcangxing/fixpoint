#!/usr/bin/env node
/**
 * Unit tests for keil-serial-capture.mjs (pure Node, fake monitor only — never
 * touches real serial ports or hardware).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  captureSerialWindow,
  normalizeSerialCaptureOptions,
  normalizeSerialPort,
  summarizeSerialLines,
} from '../../keil-serial-capture.mjs'

function createFakeMonitor({
  connected = false,
  port = '',
  baudRate = 115200,
  initialLines = [],
  onOpen,
  onSnapshot,
  onClose,
} = {}) {
  const state = {
    connected,
    port: port ? String(port).toUpperCase() : '',
    baudRate,
    lines: initialLines.map((line) => ({ source: 'rx', ...line })),
    openCalls: [],
    closeCalls: 0,
    snapshotCalls: 0,
  }
  const pushLine = (text, { ts = Date.now(), source = 'rx' } = {}) => {
    const entry = { ts, source, text }
    state.lines.push(entry)
    return entry
  }
  const plainSnapshot = () => ({
    connected: state.connected,
    port: state.port,
    baudRate: state.baudRate,
    lines: state.lines.slice(),
    lastError: '',
  })
  const monitor = {
    state,
    pushLine,
    // open()/close() return a snapshot WITHOUT invoking `onSnapshot`: the hook
    // models poll-time output from getSnapshot() only, so nothing is emitted
    // during `await monitor.open(...)` before the capture window starts.
    open: async (openOpts) => {
      state.openCalls.push({ ...openOpts })
      onOpen?.({ state, pushLine, openOpts })
      state.connected = true
      state.port = String(openOpts?.port ?? '').toUpperCase()
      state.baudRate = openOpts?.baudRate ?? 115200
      return plainSnapshot()
    },
    close: async () => {
      state.closeCalls += 1
      onClose?.({ state, pushLine })
      state.connected = false
      state.port = ''
      state.baudRate = 115200
      return plainSnapshot()
    },
    getSnapshot: () => {
      state.snapshotCalls += 1
      onSnapshot?.({ state, pushLine })
      return plainSnapshot()
    },
  }
  return monitor
}

/** Push `texts` one batch per connected snapshot, skipping the first `skip` connected snapshots. */
function makePollFeeder(texts, { perPoll = 1, skipConnectedSnapshots = 0 } = {}) {
  let cursor = 0
  let connectedSnapshots = 0
  return ({ state, pushLine }) => {
    if (!state.connected) return
    connectedSnapshots += 1
    if (connectedSnapshots <= skipConnectedSnapshots) return
    for (let i = 0; i < perPoll && cursor < texts.length; i += 1) {
      pushLine(texts[cursor], { source: 'rx' })
      cursor += 1
    }
  }
}

test('captureSerialWindow: opens a closed monitor, collects only new lines within the window, closes it', async () => {
  const preOpenFutureTs = Date.now() + 60000
  const monitor = createFakeMonitor({
    connected: false,
    initialLines: [
      { ts: Date.now() - 5000, text: 'stale line from previous session' },
      // Same-ms / future timestamp but present BEFORE open: baseline identity must exclude it.
      { ts: preOpenFutureTs, text: 'pre-open-same-ms' },
    ],
    onSnapshot: makePollFeeder(['boot ok', 'clock 8MHz', 'ready']),
  })

  const result = await captureSerialWindow({
    monitor,
    port: ' com3 ',
    baudRate: 115200,
    durationMs: 80,
    pollMs: 10,
    maxLines: 200,
  })

  assert.equal(result.ok, true)
  assert.equal(result.code, undefined)
  assert.equal(result.opened, true)
  assert.equal(result.port, 'COM3')
  assert.equal(result.baudRate, 115200)
  assert.equal(result.durationMs, 80)
  assert.deepEqual(result.lines.map((line) => line.text), ['boot ok', 'clock 8MHz', 'ready'])
  assert.equal(result.count, 3)
  assert.equal(result.totalLines, 3)
  for (const line of result.lines) {
    assert.deepEqual(Object.keys(line).sort(), ['source', 'text', 'ts'])
    assert.equal(line.source, 'rx')
    assert.ok(line.ts >= result.startedAt, 'collected line ts must be >= startedAt')
  }
  assert.ok(result.startedAt > 0)
  assert.ok(result.endedAt >= result.startedAt)
  assert.ok(result.startedAt <= Date.now(), 'startedAt is a real wall-clock timestamp')
  assert.ok(result.endedAt - result.startedAt < 5000, 'window must end near durationMs')

  // Opened exactly once with the normalised port, then closed by the capture itself.
  assert.deepEqual(monitor.state.openCalls, [{ port: 'COM3', baudRate: 115200 }])
  assert.equal(monitor.state.closeCalls, 1)
  assert.equal(monitor.state.connected, false)
  assert.ok(monitor.state.snapshotCalls >= 4, 'should poll repeatedly during the window')
})

test('captureSerialWindow: reuses an existing same-port connection without closing it', async () => {
  const monitor = createFakeMonitor({
    connected: true,
    port: 'COM7',
    baudRate: 115200,
    initialLines: [
      { ts: Date.now() - 1000, text: 'old line' },
      { ts: Date.now() + 60000, text: 'baseline future' },
    ],
    onSnapshot: makePollFeeder(['hello', 'world'], { skipConnectedSnapshots: 1 }),
  })

  const result = await captureSerialWindow({
    monitor,
    port: 'com7',
    durationMs: 60,
    pollMs: 10,
  })

  assert.equal(result.ok, true)
  assert.equal(result.opened, false)
  assert.equal(result.port, 'COM7')
  assert.deepEqual(result.lines.map((line) => line.text), ['hello', 'world'])
  assert.equal(result.totalLines, 2)
  assert.equal(monitor.state.openCalls.length, 0)
  assert.equal(monitor.state.closeCalls, 0)
  assert.equal(monitor.state.connected, true)
  assert.equal(monitor.state.port, 'COM7')
})

test('captureSerialWindow: reports PORT_BUSY on a different port and leaves the original connection alone', async () => {
  const monitor = createFakeMonitor({ connected: true, port: 'COM7' })

  const result = await captureSerialWindow({ monitor, port: 'COM8', durationMs: 500, pollMs: 10 })

  assert.equal(result.ok, false)
  assert.equal(result.code, 'PORT_BUSY')
  assert.match(result.error, /COM7/)
  assert.match(result.error, /COM8/)
  assert.equal(result.opened, false)
  assert.deepEqual(result.lines, [])
  assert.equal(result.count, 0)
  assert.equal(result.totalLines, 0)
  assert.equal(monitor.state.openCalls.length, 0)
  assert.equal(monitor.state.closeCalls, 0)
  assert.equal(monitor.state.connected, true)
  assert.equal(monitor.state.port, 'COM7')
})

test('captureSerialWindow: open failure returns OPEN_FAILED without closing or throwing', async () => {
  const monitor = createFakeMonitor({
    connected: false,
    onOpen: () => {
      throw new Error('access denied')
    },
  })

  const result = await captureSerialWindow({ monitor, port: 'com4', durationMs: 500, pollMs: 10 })

  assert.equal(result.ok, false)
  assert.equal(result.code, 'OPEN_FAILED')
  assert.match(result.error, /access denied/)
  assert.equal(result.opened, false)
  assert.equal(result.port, 'COM4')
  assert.deepEqual(result.lines, [])
  assert.equal(result.count, 0)
  assert.equal(result.totalLines, 0)
  assert.equal(monitor.state.openCalls.length, 1)
  assert.equal(monitor.state.closeCalls, 0)
  assert.equal(monitor.state.connected, false)
})

test('captureSerialWindow: missing or incomplete monitor returns NO_MONITOR and never throws', async () => {
  const candidates = [
    undefined,
    null,
    {},
    { open: () => {} },
    { open: () => {}, close: () => {} },
    { open: () => {}, close: () => {}, getSnapshot: 'nope' },
  ]
  for (const monitor of candidates) {
    let result
    await assert.doesNotReject(async () => {
      result = await captureSerialWindow({ monitor, port: 'COM1', durationMs: 500 })
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'NO_MONITOR')
    assert.equal(typeof result.error, 'string')
    assert.equal(result.opened, false)
    assert.deepEqual(result.lines, [])
    assert.equal(result.count, 0)
    assert.equal(result.totalLines, 0)
    assert.equal(result.startedAt, 0)
    assert.equal(result.endedAt, 0)
  }
  // Missing monitor wins over an invalid port.
  const noMonitor = await captureSerialWindow({ port: 'nope' })
  assert.equal(noMonitor.code, 'NO_MONITOR')
})

test('captureSerialWindow: invalid ports return INVALID_PORT without touching the monitor', async () => {
  const invalidPorts = ['', '   ', 'COM0', 'COM256', 'COM', 'COMX', 'TTY0', 'COM01', 'COM-1', 'USB1', null, undefined, 12]
  for (const port of invalidPorts) {
    const monitor = createFakeMonitor({ connected: false })
    const result = await captureSerialWindow({ monitor, port, durationMs: 500 })
    assert.equal(result.ok, false, `port ${String(port)} should be rejected`)
    assert.equal(result.code, 'INVALID_PORT')
    assert.match(result.error, /COM1/)
    assert.equal(result.opened, false)
    assert.equal(result.port, '')
    assert.deepEqual(result.lines, [])
    assert.equal(monitor.state.openCalls.length, 0)
    assert.equal(monitor.state.closeCalls, 0)
    assert.equal(monitor.state.snapshotCalls, 0)
  }

  assert.equal(normalizeSerialPort('com1'), 'COM1')
  assert.equal(normalizeSerialPort(' COM255 '), 'COM255')
  assert.equal(normalizeSerialPort('COM9'), 'COM9')
  assert.equal(normalizeSerialPort('COM256'), null)
  assert.equal(normalizeSerialPort('COM01'), null)
})

test('captureSerialWindow: openIfClosed=false returns NOT_OPEN for a closed monitor', async () => {
  const monitor = createFakeMonitor({ connected: false })
  const result = await captureSerialWindow({
    monitor,
    port: 'COM2',
    openIfClosed: false,
    durationMs: 500,
    pollMs: 10,
  })

  assert.equal(result.ok, false)
  assert.equal(result.code, 'NOT_OPEN')
  assert.equal(result.opened, false)
  assert.deepEqual(result.lines, [])
  assert.equal(monitor.state.openCalls.length, 0)
  assert.equal(monitor.state.closeCalls, 0)
  assert.equal(monitor.state.connected, false)

  // openIfClosed=false must still allow reusing an already-open same-port connection.
  const connected = createFakeMonitor({
    connected: true,
    port: 'COM2',
    onSnapshot: makePollFeeder(['reused line'], { skipConnectedSnapshots: 1 }),
  })
  const reused = await captureSerialWindow({
    monitor: connected,
    port: 'COM2',
    openIfClosed: false,
    durationMs: 40,
    pollMs: 10,
  })
  assert.equal(reused.ok, true)
  assert.equal(reused.opened, false)
  assert.deepEqual(reused.lines.map((line) => line.text), ['reused line'])
  assert.equal(connected.state.closeCalls, 0)
  assert.equal(connected.state.connected, true)
})

test('captureSerialWindow: maxLines keeps the newest lines while totalLines counts everything collected', async () => {
  const texts = Array.from({ length: 10 }, (_, i) => `L${i + 1}`)

  const monitor = createFakeMonitor({
    connected: false,
    onSnapshot: makePollFeeder(texts, { perPoll: 10 }),
  })
  const result = await captureSerialWindow({ monitor, port: 'COM5', durationMs: 50, pollMs: 10, maxLines: 3 })
  assert.equal(result.ok, true)
  assert.equal(result.opened, true)
  assert.equal(result.totalLines, 10)
  assert.equal(result.count, 3)
  assert.deepEqual(result.lines.map((line) => line.text), ['L8', 'L9', 'L10'])
  assert.equal(monitor.state.closeCalls, 1)
  assert.equal(monitor.state.connected, false)

  const monitor2 = createFakeMonitor({
    connected: false,
    onSnapshot: makePollFeeder(texts, { perPoll: 10 }),
  })
  const single = await captureSerialWindow({ monitor: monitor2, port: 'COM5', durationMs: 50, pollMs: 10, maxLines: 1 })
  assert.equal(single.totalLines, 10)
  assert.equal(single.count, 1)
  assert.deepEqual(single.lines.map((line) => line.text), ['L10'])

  // maxLines=0 clamps to 1 rather than returning an empty list.
  const monitor3 = createFakeMonitor({
    connected: false,
    onSnapshot: makePollFeeder(['A', 'B'], { perPoll: 2 }),
  })
  const clamped = await captureSerialWindow({ monitor: monitor3, port: 'COM5', durationMs: 40, pollMs: 10, maxLines: 0 })
  assert.equal(clamped.totalLines, 2)
  assert.equal(clamped.count, 1)
  assert.deepEqual(clamped.lines.map((line) => line.text), ['B'])
})

test('captureSerialWindow: durationMs=0 still polls once and returns cleanly', async () => {
  const monitor = createFakeMonitor({
    connected: false,
    onSnapshot: makePollFeeder(['only line']),
  })
  const result = await captureSerialWindow({ monitor, port: 'COM6', durationMs: 0, pollMs: 10 })

  assert.equal(result.ok, true)
  assert.equal(result.opened, true)
  assert.equal(result.durationMs, 0)
  assert.equal(result.port, 'COM6')
  assert.deepEqual(result.lines.map((line) => line.text), ['only line'])
  assert.equal(result.totalLines, 1)
  assert.equal(result.count, 1)
  assert.equal(result.endedAt >= result.startedAt, true)
  assert.equal(monitor.state.closeCalls, 1)
  assert.equal(monitor.state.connected, false)

  // Negative duration clamps to 0.
  const monitor2 = createFakeMonitor({ connected: false })
  const clamped = await captureSerialWindow({ monitor: monitor2, port: 'COM6', durationMs: -25, pollMs: 10 })
  assert.equal(clamped.ok, true)
  assert.equal(clamped.durationMs, 0)
  assert.deepEqual(clamped.lines, [])
  assert.equal(clamped.totalLines, 0)
  assert.equal(monitor2.state.closeCalls, 1)
})

test('captureSerialWindow: abort mid-window returns ABORTED, keeps collected lines, and closes the port it opened', async () => {
  const texts = Array.from({ length: 40 }, (_, i) => `L${i + 1}`)
  const monitor = createFakeMonitor({
    connected: false,
    onSnapshot: makePollFeeder(texts, { perPoll: 1 }),
  })
  const controller = new AbortController()
  const abortTimer = setTimeout(() => controller.abort(), 40)

  const result = await captureSerialWindow({
    monitor,
    port: 'COM9',
    durationMs: 5000,
    pollMs: 10,
    signal: controller.signal,
  })
  clearTimeout(abortTimer)

  assert.equal(result.ok, false)
  assert.equal(result.code, 'ABORTED')
  assert.equal(result.error, 'aborted')
  assert.equal(result.opened, true)
  assert.equal(result.port, 'COM9')
  assert.equal(result.durationMs, 5000)
  assert.ok(result.startedAt > 0)
  assert.ok(result.endedAt - result.startedAt < 2000, 'abort should stop the window early')
  assert.ok(result.lines.length >= 1, 'lines collected before abort are returned')
  assert.ok(result.lines.length < 40)
  assert.equal(result.count, result.lines.length)
  assert.equal(result.totalLines, result.lines.length)
  assert.deepEqual(
    result.lines.map((line) => line.text),
    texts.slice(0, result.lines.length),
  )
  assert.equal(monitor.state.closeCalls, 1)
  assert.equal(monitor.state.connected, false)
})

test('captureSerialWindow: pre-aborted signal does not open, and aborting a reused connection does not close it', async () => {
  const closed = createFakeMonitor({ connected: false })
  const preAborted = new AbortController()
  preAborted.abort()
  const early = await captureSerialWindow({
    monitor: closed,
    port: 'COM1',
    durationMs: 1000,
    pollMs: 10,
    signal: preAborted.signal,
  })
  assert.equal(early.ok, false)
  assert.equal(early.code, 'ABORTED')
  assert.equal(early.error, 'aborted')
  assert.equal(early.opened, false)
  assert.equal(early.startedAt, 0)
  assert.ok(early.endedAt > 0)
  assert.deepEqual(early.lines, [])
  assert.equal(closed.state.openCalls.length, 0)
  assert.equal(closed.state.closeCalls, 0)
  assert.equal(closed.state.connected, false)

  const texts = Array.from({ length: 40 }, (_, i) => `R${i + 1}`)
  const reused = createFakeMonitor({
    connected: true,
    port: 'COM7',
    onSnapshot: makePollFeeder(texts, { perPoll: 1, skipConnectedSnapshots: 1 }),
  })
  const controller = new AbortController()
  const abortTimer = setTimeout(() => controller.abort(), 40)
  const result = await captureSerialWindow({
    monitor: reused,
    port: 'COM7',
    durationMs: 5000,
    pollMs: 10,
    signal: controller.signal,
  })
  clearTimeout(abortTimer)

  assert.equal(result.ok, false)
  assert.equal(result.code, 'ABORTED')
  assert.equal(result.opened, false)
  assert.ok(result.lines.length >= 1)
  assert.equal(reused.state.openCalls.length, 0)
  assert.equal(reused.state.closeCalls, 0)
  assert.equal(reused.state.connected, true)
  assert.equal(reused.state.port, 'COM7')
})

test('captureSerialWindow: dedupes repeated snapshot contents and ignores malformed entries', async () => {
  let connectedSnapshots = 0
  const monitor = createFakeMonitor({
    connected: false,
    onSnapshot: ({ state, pushLine }) => {
      if (!state.connected) return
      connectedSnapshots += 1
      // open()/close() do not call onSnapshot; the first connected snapshot is
      // the first poll, which is where the batch is pushed.
      if (connectedSnapshots !== 1) return
      // Same (ts, source, text) content on two distinct lines is kept as two entries.
      const ts = Date.now()
      pushLine('DUP', { ts })
      pushLine('DUP', { ts })
      state.lines.push({ ts: Number.NaN, source: 'rx', text: 'malformed ts' })
      state.lines.push(null)
    },
  })

  const result = await captureSerialWindow({ monitor, port: 'COM3', durationMs: 50, pollMs: 10 })

  assert.equal(result.ok, true)
  assert.deepEqual(
    result.lines.map((line) => line.text),
    ['DUP', 'DUP'],
  )
  assert.equal(result.totalLines, 2)
  assert.equal(result.count, 2)
  assert.equal(monitor.state.closeCalls, 1)
})

test('summarizeSerialLines: truncates to the most recent limit and reports counts', () => {
  const lines = Array.from({ length: 25 }, (_, i) => ({
    ts: 1000 + i,
    source: i % 2 === 0 ? 'rx' : 'tx',
    text: `line-${i + 1}`,
    extra: 'dropped',
  }))
  const before = JSON.stringify(lines)

  const summary = summarizeSerialLines(lines, { limit: 20 })
  assert.equal(summary.count, 25)
  assert.equal(summary.shown, 20)
  assert.equal(summary.truncated, true)
  assert.equal(summary.lines.length, 20)
  assert.equal(summary.lines[0].text, 'line-6')
  assert.equal(summary.lines[19].text, 'line-25')
  assert.equal(summary.lines[0].ts, 1005)
  assert.equal(summary.lines[0].source, 'tx')
  assert.equal(summary.lines[1].source, 'rx')
  assert.deepEqual(Object.keys(summary.lines[0]).sort(), ['source', 'text', 'ts'])
  assert.equal(JSON.stringify(lines), before, 'input must not be mutated')

  // Default limit (20) with a short list → no truncation.
  const short = summarizeSerialLines(lines.slice(0, 3))
  assert.equal(short.count, 3)
  assert.equal(short.shown, 3)
  assert.equal(short.truncated, false)
  assert.deepEqual(short.lines.map((line) => line.text), ['line-1', 'line-2', 'line-3'])

  // Explicit limit equal to the count is not truncated.
  const exact = summarizeSerialLines(lines.slice(0, 5), { limit: 5 })
  assert.equal(exact.count, 5)
  assert.equal(exact.shown, 5)
  assert.equal(exact.truncated, false)
  assert.equal(exact.lines.length, 5)

  const tiny = summarizeSerialLines(lines, { limit: 2 })
  assert.equal(tiny.truncated, true)
  assert.deepEqual(tiny.lines.map((line) => line.text), ['line-24', 'line-25'])
})

test('summarizeSerialLines: handles empty, invalid and clamped inputs', () => {
  for (const input of [[], undefined, null, 'nope', 42, {}]) {
    const summary = summarizeSerialLines(input)
    assert.deepEqual(summary, { count: 0, shown: 0, truncated: false, lines: [] })
  }

  const lines = [
    { ts: 1, source: 'rx', text: 'a' },
    { ts: 2, source: 'rx', text: 'b' },
  ]
  // limit <= 0 clamps to 1; non-numeric limit falls back to the default 20.
  const min = summarizeSerialLines(lines, { limit: 0 })
  assert.equal(min.count, 2)
  assert.equal(min.shown, 1)
  assert.equal(min.truncated, true)
  assert.deepEqual(min.lines.map((line) => line.text), ['b'])

  const neg = summarizeSerialLines(lines, { limit: -5 })
  assert.equal(neg.shown, 1)

  const fallback = summarizeSerialLines(lines, { limit: 'nonsense' })
  assert.equal(fallback.shown, 2)
  assert.equal(fallback.truncated, false)

  const huge = summarizeSerialLines(lines, { limit: 99999 })
  assert.equal(huge.shown, 2)
  assert.equal(huge.truncated, false)

  // Malformed entries are skipped and missing fields are normalised.
  const messy = summarizeSerialLines([
    null,
    { ts: Number.NaN, source: '', text: undefined },
    { ts: 5, source: 'tx', text: 123 },
  ])
  assert.equal(messy.count, 2)
  assert.equal(messy.shown, 2)
  assert.equal(messy.truncated, false)
  assert.deepEqual(messy.lines, [
    { ts: 0, source: 'rx', text: '' },
    { ts: 5, source: 'tx', text: '123' },
  ])
})

test('normalizeSerialCaptureOptions: applies defaults and clamps out-of-range values', () => {
  assert.deepEqual(normalizeSerialCaptureOptions(), {
    port: null,
    baudRate: 115200,
    durationMs: 1500,
    maxLines: 200,
    pollMs: 100,
    openIfClosed: true,
  })
  assert.deepEqual(normalizeSerialCaptureOptions(null), {
    port: null,
    baudRate: 115200,
    durationMs: 1500,
    maxLines: 200,
    pollMs: 100,
    openIfClosed: true,
  })

  assert.deepEqual(
    normalizeSerialCaptureOptions({
      port: ' com12 ',
      baudRate: 9600,
      durationMs: 250,
      maxLines: 50,
      pollMs: 25,
      openIfClosed: false,
    }),
    {
      port: 'COM12',
      baudRate: 9600,
      durationMs: 250,
      maxLines: 50,
      pollMs: 25,
      openIfClosed: false,
    },
  )

  const low = normalizeSerialCaptureOptions({
    port: 'bad',
    baudRate: 100,
    durationMs: -100,
    maxLines: 0,
    pollMs: 1,
  })
  assert.deepEqual(low, {
    port: null,
    baudRate: 115200,
    durationMs: 0,
    maxLines: 1,
    pollMs: 10,
    openIfClosed: true,
  })

  const high = normalizeSerialCaptureOptions({
    port: 'COM255',
    baudRate: 921600.5,
    durationMs: 999999,
    maxLines: 99999,
    pollMs: 99999,
  })
  assert.deepEqual(high, {
    port: 'COM255',
    baudRate: 115200,
    durationMs: 60000,
    maxLines: 2000,
    pollMs: 2000,
    openIfClosed: true,
  })

  const junk = normalizeSerialCaptureOptions({
    port: null,
    baudRate: 'fast',
    durationMs: 'soon',
    maxLines: null,
    pollMs: undefined,
  })
  assert.deepEqual(junk, {
    port: null,
    baudRate: 115200,
    durationMs: 1500,
    maxLines: 200,
    pollMs: 100,
    openIfClosed: true,
  })

  assert.equal(normalizeSerialCaptureOptions({ baudRate: 921600 }).baudRate, 921600)
  assert.equal(normalizeSerialCaptureOptions({ baudRate: 2400 }).baudRate, 2400)
  assert.equal(normalizeSerialCaptureOptions({ durationMs: 0 }).durationMs, 0)
})
