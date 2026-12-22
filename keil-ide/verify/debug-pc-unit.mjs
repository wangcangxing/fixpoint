#!/usr/bin/env node
/**
 * Unit tests for BL51 `.m51` PC-to-source resolution, breakpoint metadata
 * compatibility in `../../keil-uvsc.mjs`, and `/api/debug/pc`, `/api/debug/control`,
 * `/api/debug/breakpoint/set` enhancements in `../routes/debug-routes.mjs`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createUvscClient, parseM51LineTable, resolvePcToSource } from '../../keil-uvsc.mjs'
import { handleDebugRoute } from '../routes/debug-routes.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..')
const demoUvproj = join(repoRoot, 'demo', 'led.uvproj')
const fixtureM51 = join(here, 'fixtures', 'demo-led.m51')

// Build a self-contained copy of the demo project plus the tracked linker-map
// fixture, so these tests never depend on gitignored demo/Listings output.
async function createDemoProject(dir) {
  await mkdir(join(dir, 'Listings'), { recursive: true })
  await copyFile(demoUvproj, join(dir, 'led.uvproj'))
  await copyFile(join(repoRoot, 'demo', 'main.c'), join(dir, 'main.c'))
  await copyFile(join(repoRoot, 'demo', 'STARTUP.A51'), join(dir, 'STARTUP.A51'))
  await copyFile(fixtureM51, join(dir, 'Listings', 'led.m51'))
  return join(dir, 'led.uvproj')
}

function createMockMcpSpawner(handler) {
  function spawnImpl() {
    const proc = new EventEmitter()
    proc.stdout = new EventEmitter()
    proc.stderr = new EventEmitter()
    proc.kill = () => {}
    let buf = ''
    proc.stdin = {
      write(chunk) {
        buf += chunk.toString('utf8')
        const lines = buf.split(/\r?\n/)
        buf = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          const req = JSON.parse(line)
          Promise.resolve(handler(req)).then((res) => {
            if (res === undefined || req.id === undefined) return
            const json = `${JSON.stringify({ jsonrpc: '2.0', id: req.id, ...res })}\n`
            queueMicrotask(() => proc.stdout.emit('data', Buffer.from(json, 'utf8')))
          })
        }
        return true
      },
      end() {},
    }
    return proc
  }
  return spawnImpl
}

function toolOk(data) {
  return {
    result: {
      content: [{ type: 'text', text: JSON.stringify(data) }],
      structuredContent: data,
      isError: false,
    },
  }
}

function makeMockHttp(method, pathname, body = {}) {
  const resState = { statusCode: 0, payload: null }
  return {
    req: { method },
    res: {},
    url: new URL(`http://127.0.0.1:4870${pathname}`),
    readBody: async () => body,
    sendJson: (_res, status, data) => {
      resState.statusCode = status
      resState.payload = data
    },
    resState,
  }
}

test('parseM51LineTable parses real BL51 map fixture with multi-whitespace columns', async () => {
  const m51Text = await readFile(fixtureM51, 'utf8')
  const table = parseM51LineTable(m51Text)
  assert.ok(table.length >= 20)
  assert.ok(table.some((e) => e.module === '?C_STARTUP' && e.address === 0x0038 && e.line === 133))
  assert.ok(table.some((e) => e.module === 'MAIN' && e.address === 0x0044 && e.line === 18))
  assert.ok(table.some((e) => e.module === 'MAIN' && e.address === 0x0003 && e.line === 30))

  const customWhitespace = [
    '  -------  MODULE    LED_DRV',
    '  C:0120H   LINE#   45',
    '  -------  ENDMOD    LED_DRV',
    '  C:0999H   LINE#   10',
  ].join('\n')
  const custom = parseM51LineTable(customWhitespace)
  assert.deepEqual(custom[0], { module: 'LED_DRV', address: 0x0120, line: 45 })
  assert.equal(custom[1].module, '')
})

test('resolvePcToSource resolves exact, masked 0xFFxxxx, closest <= PC, ?C_STARTUP, and missing .m51', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'fp-pcmap-'))
  try {
    const projDir = join(tmp, 'demo')
    const project = await createDemoProject(projDir)

    // Exact match at 0x0044 -> highest line 18 in MAIN
    const exact = await resolvePcToSource({ pc: '0x0044', project })
    assert.ok(exact)
    assert.equal(exact.file, join(projDir, 'main.c'))
    assert.equal(exact.line, 18)
    assert.equal(exact.module, 'MAIN')
    assert.equal(exact.address, 0x0044)

    // C51 CODE space prefix 0xFF0044 -> masked pc & 0xFFFF = 0x0044
    const masked = await resolvePcToSource({ pc: '0xFF0044', project })
    assert.deepEqual(masked, exact)

    // Decimal PC
    const decimal = await resolvePcToSource({ pc: 68, project })
    assert.deepEqual(decimal, exact)

    // Closest address <= pc (0x0046 -> 0x0044 in MAIN)
    const midInstr = await resolvePcToSource({ pc: 0x0046, project })
    assert.equal(midInstr.file, join(projDir, 'main.c'))
    assert.equal(midInstr.line, 18)
    assert.equal(midInstr.address, 0x0044)

    // ?C_STARTUP -> STARTUP.A51
    const startup = await resolvePcToSource({ pc: '0x0038', project })
    assert.ok(startup)
    assert.equal(startup.file, join(projDir, 'STARTUP.A51'))
    assert.equal(startup.line, 133)
    assert.equal(startup.module, '?C_STARTUP')
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }

  // Missing .m51 returns null gracefully
  const tmpNoMap = await mkdtemp(join(tmpdir(), 'fp-nom51-'))
  try {
    const fakeProj = join(tmpNoMap, 'empty.uvproj')
    await writeFile(fakeProj, '<Project><Targets><Target><TargetName>T</TargetName><TargetOption><TargetCommonOption><OutputName>empty</OutputName></TargetCommonOption></TargetOption></Target></Targets></Project>', 'utf8')
    const missing = await resolvePcToSource({ pc: '0x0003', project: fakeProj })
    assert.equal(missing, null)
  } finally {
    await rm(tmpNoMap, { recursive: true, force: true })
  }

  assert.equal(await resolvePcToSource({ pc: 'invalid', project: demoUvproj }), null)
})

test('setBreakpoint keeps expression-only entries clean and stores optional file/line when provided', async () => {
  let nextTick = 77
  const spawnImpl = createMockMcpSpawner((req) => {
    if (req.method === 'initialize') return { result: { protocolVersion: '2025-06-18' } }
    if (req.method === 'tools/call') {
      const { name, arguments: args } = req.params
      if (name === 'keil_set_breakpoint') {
        const tick = nextTick++
        return toolOk({ ok: true, expression: args.expression, tick_mark: tick, address: '0xFF000120' })
      }
      return toolOk({ ok: true })
    }
    return undefined
  })

  const client = createUvscClient({ exePath: 'C:\\fake\\KeilUvscMcp.exe', spawnImpl })
  await client.setBreakpoint({ expression: 'main' })
  assert.deepEqual(client.listBreakpoints(), [{ tickMark: 77, expression: 'main', address: '0xFF000120' }])

  await client.setBreakpoint({ file: 'D:\\demo\\main.c', line: 30 })
  assert.deepEqual(client.listBreakpoints()[1], {
    tickMark: 78,
    expression: 'main.c\\30',
    address: '0xFF000120',
    file: 'D:\\demo\\main.c',
    line: 30,
  })
  await client.close()
})

test('debug-routes handles GET /api/debug/pc, enriched control, and { file, line } breakpoint set', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'fp-dbg-pc-route-'))
  try {
    const projDir = join(tmp, 'demo')
    const tempProj = await createDemoProject(projDir)

    // 1) Disconnected GET /api/debug/pc
    const disconnectedClient = {
      getSnapshot: () => ({ connected: false, projectFile: '' }),
    }
    const discCtx = makeMockHttp('GET', '/api/debug/pc')
    await handleDebugRoute({ ...discCtx, settings: { project: demoUvproj }, uvscClient: disconnectedClient })
    assert.equal(discCtx.resState.statusCode, 200)
    assert.deepEqual(discCtx.resState.payload, { ok: true, connected: false, pc: null, pcHex: '', location: null })

    // 2) Connected GET /api/debug/pc with real demo .m51
    const mockClient = {
      _bps: [],
      getSnapshot: () => ({ connected: true, projectFile: tempProj, breakpoints: mockClient._bps }),
      readRegister: async ({ register }) => {
        assert.equal(register, 'PC')
        return { found: true, register: 'PC', value: '0xFF0003' }
      },
      stepOver: async () => ({ ok: true, execution_state: 'stopped' }),
      run: async () => ({ ok: true, execution_state: 'running' }),
      stop: async () => ({ ok: true, execution_state: 'stopped', pc: '0x0044', file: join(repoRoot, 'demo', 'main.c'), line: 17 }),
      setBreakpoint: async ({ expression, file, line }) => {
        const entry = {
          tickMark: 12,
          expression,
          address: '0xFF000012',
          ...(file ? { file } : {}),
          ...(line ? { line } : {}),
        }
        mockClient._bps.push(entry)
        return { ok: true, tick_mark: 12, expression, address: '0xFF000012' }
      },
      listBreakpoints: () => mockClient._bps,
    }

    const pcCtx = makeMockHttp('GET', `/api/debug/pc?project=${encodeURIComponent(tempProj)}`)
    await handleDebugRoute({ ...pcCtx, settings: { project: tempProj }, uvscClient: mockClient })
    assert.equal(pcCtx.resState.statusCode, 200)
    assert.equal(pcCtx.resState.payload.connected, true)
    assert.equal(pcCtx.resState.payload.pc, 0xff0003)
    assert.equal(pcCtx.resState.payload.pcHex, '0xFF0003')
    assert.equal(pcCtx.resState.payload.location.file, join(projDir, 'main.c'))
    assert.equal(pcCtx.resState.payload.location.line, 30)

    // 3) Connected GET /api/debug/pc when .m51 absent -> location: null (never 500)
    const noM51Proj = join(tmp, 'no-map.uvproj')
    await writeFile(noM51Proj, '<Project><Targets><Target><TargetName>T</TargetName><TargetOption><TargetCommonOption><OutputName>nomap</OutputName></TargetCommonOption></TargetOption></Target></Targets></Project>', 'utf8')
    const noMapCtx = makeMockHttp('GET', `/api/debug/pc?project=${encodeURIComponent(noM51Proj)}`)
    await handleDebugRoute({ ...noMapCtx, settings: { project: noM51Proj }, uvscClient: mockClient })
    assert.equal(noMapCtx.resState.statusCode, 200)
    assert.equal(noMapCtx.resState.payload.location, null)

    // 4) POST /api/debug/control stepOver resolves PC + pcLocation
    const stepCtx = makeMockHttp('POST', '/api/debug/control', { action: 'stepOver' })
    await handleDebugRoute({ ...stepCtx, settings: { project: tempProj }, uvscClient: mockClient })
    assert.equal(stepCtx.resState.statusCode, 200)
    assert.equal(stepCtx.resState.payload.action, 'stepOver')
    assert.equal(stepCtx.resState.payload.pcHex, '0xFF0003')
    assert.equal(stepCtx.resState.payload.pcLocation.line, 30)

    // 5) POST /api/debug/control stop honors explicit result.file / result.line
    const stopCtx = makeMockHttp('POST', '/api/debug/control', { action: 'stop' })
    await handleDebugRoute({ ...stopCtx, settings: { project: tempProj }, uvscClient: mockClient })
    assert.equal(stopCtx.resState.statusCode, 200)
    assert.equal(stopCtx.resState.payload.pcHex, '0x0044')
    assert.equal(stopCtx.resState.payload.pcLocation.line, 17)

    // 6) POST /api/debug/control run keeps running contract without pcLocation
    const runCtx = makeMockHttp('POST', '/api/debug/control', { action: 'run' })
    await handleDebugRoute({ ...runCtx, settings: { project: tempProj }, uvscClient: mockClient })
    assert.equal(runCtx.resState.statusCode, 200)
    assert.equal(runCtx.resState.payload.execution_state, 'running')
    assert.equal(runCtx.resState.payload.pcLocation, undefined)

    // 7) POST /api/debug/breakpoint/set with { file, line }
    const bpCtx = makeMockHttp('POST', '/api/debug/breakpoint/set', { file: join(projDir, 'main.c'), line: 31 })
    await handleDebugRoute({ ...bpCtx, settings: { project: tempProj }, uvscClient: mockClient })
    assert.equal(bpCtx.resState.statusCode, 200)
    assert.equal(bpCtx.resState.payload.expression, 'main.c\\31')
    assert.equal(bpCtx.resState.payload.breakpoints[0].line, 31)

    // 8) POST /api/debug/breakpoint/set with invalid line -> 400
    const badBpCtx = makeMockHttp('POST', '/api/debug/breakpoint/set', { file: 'main.c', line: -5 })
    await handleDebugRoute({ ...badBpCtx, settings: { project: tempProj }, uvscClient: mockClient })
    assert.equal(badBpCtx.resState.statusCode, 400)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})
