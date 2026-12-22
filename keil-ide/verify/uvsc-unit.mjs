#!/usr/bin/env node
/**
 * Unit tests for ../../keil-uvsc.mjs — pure-Node mock JSON-RPC child + optional
 * local KeilUvscMcp.exe handshake/info check (no Keil session or MCU hardware).
 *
 * Usage: node verify/uvsc-unit.mjs
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createUvscClient,
  discoverUvscMcp,
  serializeC51BigEndian,
} from '../../keil-uvsc.mjs'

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

function createMockMcpSpawner(handler) {
  const spawns = []
  function spawnImpl(exe, args, opts) {
    const proc = new EventEmitter()
    proc.pid = 9001 + spawns.length
    proc.stdout = new EventEmitter()
    proc.stderr = new EventEmitter()
    proc.killed = false
    proc.ended = false
    proc.written = []
    proc.kill = () => {
      proc.killed = true
    }
    let stdinBuf = ''
    proc.stdin = {
      write(chunk) {
        const text = chunk.toString('utf8')
        proc.written.push(text)
        stdinBuf += text
        const lines = stdinBuf.split(/\r?\n/)
        stdinBuf = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          const req = JSON.parse(line)
          Promise.resolve(handler(req, proc)).then((res) => {
            if (res === undefined || req.id === undefined) return
            const json = `${JSON.stringify({ jsonrpc: '2.0', id: req.id, ...res })}\n`
            // Split across two chunks intentionally to verify newline framing.
            const mid = Math.max(1, Math.floor(json.length / 2))
            queueMicrotask(() => {
              proc.stdout.emit('data', Buffer.from(json.slice(0, mid), 'utf8'))
              proc.stdout.emit('data', Buffer.from(json.slice(mid), 'utf8'))
            })
          })
        }
        return true
      },
      end() {
        proc.ended = true
      },
    }
    spawns.push({ exe, args, opts, proc })
    return proc
  }
  return { spawnImpl, spawns }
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

function toolErr(message) {
  const data = { error: message }
  return {
    result: {
      content: [{ type: 'text', text: JSON.stringify(data) }],
      structuredContent: data,
      isError: true,
    },
  }
}

console.log('--- 1) discoverUvscMcp ---')
await test('discoverUvscMcp prioritizes explicit path and env var without throwing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keil-uvsc-unit-'))
  try {
    const fakeExe = join(dir, 'CustomMcp.exe')
    await writeFile(fakeExe, 'stub')
    const byConfig = discoverUvscMcp(fakeExe)
    assert.equal(byConfig.found, true)
    assert.equal(byConfig.exePath, fakeExe)
    assert.equal(byConfig.source, 'config')

    const prevEnv = process.env.KEIL_UVSC_MCP_PATH
    try {
      process.env.KEIL_UVSC_MCP_PATH = fakeExe
      const byEnv = discoverUvscMcp('C:\\definitely-missing\\nope.exe')
      assert.equal(byEnv.found, true)
      assert.equal(byEnv.source, 'env:KEIL_UVSC_MCP_PATH')
      assert.equal(byEnv.tried[0], 'C:\\definitely-missing\\nope.exe')
    } finally {
      if (prevEnv === undefined) delete process.env.KEIL_UVSC_MCP_PATH
      else process.env.KEIL_UVSC_MCP_PATH = prevEnv
    }

    const repoProbe = discoverUvscMcp()
    assert.equal(typeof repoProbe.found, 'boolean')
    assert.ok(Array.isArray(repoProbe.tried) && repoProbe.tried.length >= 1)
    if (repoProbe.found) {
      assert.ok(repoProbe.exePath.endsWith('KeilUvscMcp.exe'))
      assert.ok(repoProbe.source.length > 0)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

console.log('--- 2) serializeC51BigEndian ---')
await test('serializeC51BigEndian encodes 1/2/4-byte integers MSB-first', () => {
  assert.deepEqual(serializeC51BigEndian(0xab, 1), [0xab])
  assert.deepEqual(serializeC51BigEndian(-1, 1), [0xff])
  assert.deepEqual(serializeC51BigEndian(true, 1), [1])
  assert.deepEqual(serializeC51BigEndian(false, 1), [0])
  assert.deepEqual(serializeC51BigEndian(0x1234, 2), [0x12, 0x34])
  assert.deepEqual(serializeC51BigEndian(-2, 2), [0xff, 0xfe])
  assert.deepEqual(serializeC51BigEndian(0x12345678, 4), [0x12, 0x34, 0x56, 0x78])
  assert.throws(() => serializeC51BigEndian(1, 3), /Unsupported C51 variable size/)
  assert.throws(() => serializeC51BigEndian(1.5, 2), /finite integer/)
})

console.log('--- 3) createUvscClient lazy handshake, connect & run control ---')
await test('lazy spawn, initialize handshake, connect resolves UV4 and tracks breakpoints', async () => {
  const calls = []
  const { spawnImpl, spawns } = createMockMcpSpawner((req) => {
    calls.push(req)
    if (req.method === 'initialize') {
      return { result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0' } } }
    }
    if (req.method === 'tools/list') {
      return { result: { tools: [{ name: 'keil_uvsc_info' }] } }
    }
    if (req.method === 'tools/call') {
      const { name, arguments: args } = req.params
      if (name === 'keil_uvsc_info') return toolOk({ uvsc_available: true })
      if (name === 'keil_connect') return toolOk({ state: 'connected', mode: args.mode, port: args.port, project_file: args.project_file ?? null })
      if (name === 'keil_reconnect') return toolOk({ state: 'connected', mode: args.mode, port: args.port })
      if (name === 'keil_disconnect') return toolOk({ state: 'disconnected' })
      if (name === 'keil_enter_debug') return toolOk({ ok: true, debug_mode: true })
      if (name === 'keil_exit_debug') return toolOk({ ok: true, debug_mode: false })
      if (name === 'keil_get_status') return toolOk({ execution_state: 'stopped' })
      if (name === 'keil_run') return toolOk({ ok: true, execution_state: 'running' })
      if (name === 'keil_stop') return toolOk({ ok: true, execution_state: 'stopped' })
      if (name === 'keil_reset') return toolOk({ ok: true, execution_state: 'stopped' })
      if (name === 'keil_step_instruction') return toolOk({ ok: true, execution_state: 'stopped' })
      if (name === 'keil_step_over') return toolOk({ ok: true, execution_state: 'stopped' })
      if (name === 'keil_set_breakpoint') return toolOk({ ok: true, expression: args.expression, tick_mark: 77, address: '0xFF000120' })
      if (name === 'keil_clear_breakpoint') return toolOk({ ok: true, tick_mark: args.tick_mark })
      return toolErr(`unexpected tool ${name}`)
    }
  })

  let resolveCount = 0
  const client = createUvscClient({
    exePath: 'C:\\fake\\KeilUvscMcp.exe',
    spawnImpl,
    resolveUv4Impl: async () => {
      resolveCount += 1
      return { uv4: 'E:\\Keil\\UV4\\UV4.exe', source: 'mock', tried: [] }
    },
  })

  assert.equal(spawns.length, 0, 'must not spawn until first call')
  assert.equal(client.getSnapshot().started, false)

  // Concurrent calls share single spawn/handshake
  const [info, tools] = await Promise.all([client.getInfo(), client.listTools()])
  assert.equal(spawns.length, 1)
  assert.equal(info.uvsc_available, true)
  assert.equal(tools.tools.length, 1)
  assert.ok(calls.some((c) => c.method === 'notifications/initialized'))

  const conn = await client.connect({ mode: 'attach', port: 4823 })
  assert.equal(resolveCount, 1)
  assert.equal(conn.mode, 'attach')
  const connectCall = calls.find((c) => c.params?.name === 'keil_connect')
  assert.equal(connectCall.params.arguments.keil_path, 'E:\\Keil\\UV4\\UV4.exe')

  // Auto simulator mode with explicit keilPath skips resolveUv4Impl
  await client.reconnect({ mode: 'auto', keilPath: 'D:\\Custom\\UV4.exe', projectFile: 'D:\\Proj\\Demo.uvproj' })
  assert.equal(resolveCount, 1)
  const reconnectCall = calls.find((c) => c.params?.name === 'keil_reconnect')
  assert.equal(reconnectCall.params.arguments.mode, 'auto')
  assert.equal(reconnectCall.params.arguments.project_file, 'D:\\Proj\\Demo.uvproj')

  assert.equal((await client.enterDebug()).debug_mode, true)
  assert.equal((await client.getStatus()).execution_state, 'stopped')
  assert.equal((await client.run()).execution_state, 'running')
  assert.equal((await client.stop()).execution_state, 'stopped')
  assert.equal((await client.reset()).ok, true)
  assert.equal((await client.stepInstruction()).ok, true)
  assert.equal((await client.stepOver()).ok, true)

  await client.setBreakpoint({ expression: 'main' })
  assert.deepEqual(client.listBreakpoints(), [{ tickMark: 77, expression: 'main', address: '0xFF000120' }])
  await client.clearBreakpoint({ tickMark: 77 })
  assert.deepEqual(client.listBreakpoints(), [])

  await client.setBreakpoint({ expression: 'isr' })
  assert.equal(client.listBreakpoints().length, 1)
  await client.disconnect()
  assert.equal(client.listBreakpoints().length, 0)
  assert.equal((await client.exitDebug()).debug_mode, false)

  await client.close()
  assert.equal(spawns[0].proc.ended, true)
  assert.equal(spawns[0].proc.killed, true)
})

console.log('--- 4) Register & Variable R/W (C51 big-endian) ---')
await test('readRegisters, readRegister fallback, writeRegister, and writeVariable C51 big-endian', async () => {
  const toolCalls = []
  const { spawnImpl } = createMockMcpSpawner((req) => {
    if (req.method === 'initialize') return { result: { protocolVersion: '2025-06-18' } }
    if (req.method !== 'tools/call') return undefined
    const { name, arguments: args } = req.params
    toolCalls.push({ name, args })

    if (name === 'keil_read_registers') {
      return toolOk({
        count: 2,
        registers: [
          { index: 0, group: 0, item: 0, name: 'R0', value: '0x12', is_pc: false, can_change: true },
          { index: 8, group: 0, item: 0, name: 'PC', value: '0x0000', is_pc: true, can_change: false },
        ],
      })
    }
    if (name === 'keil_write_register') {
      if (args.register === 'PC') return toolErr('cannot write PC register directly: PC')
      return toolOk({ operation: 'UVSC_DBG_REGISTER_SET', ok: true, register: args.register, value: args.value })
    }
    if (name === 'keil_eval_expression') {
      if (args.expression === 'P1') return toolOk({ status_ok: true, value: 0x55, display: '85' })
      if (args.expression === '&g_u16') return toolOk({ status_ok: true, value: '0x01000020', display: '0x01000020' })
      if (args.expression === '&g_u32') return toolOk({ status_ok: true, value: '0x01000040', display: '0x01000040' })
      if (args.expression === '&g_struct') return toolOk({ status_ok: true, value: '0x01000060' })
      return toolOk({ status_ok: false, uvsc_error: 'Error in expression' })
    }
    if (name === 'keil_read_variable') {
      if (args.variable === 'g_u16') return toolOk({ expression: 'g_u16', value: 10, value_type: 'VTT_uint' })
      if (args.variable === 'g_struct') return toolOk({ expression: 'g_struct', value: 0, value_type: 'VTT_struct' })
      return toolErr('unknown variable')
    }
    if (name === 'keil_write_memory') {
      return toolOk({ address: args.address, length: args.bytes.length, bytes_written: args.bytes.length, ok: true })
    }
    return toolErr(`unexpected tool ${name}`)
  })

  const client = createUvscClient({ exePath: 'C:\\fake\\KeilUvscMcp.exe', spawnImpl })

  const regs = await client.readRegisters()
  assert.equal(regs.count, 2)

  const r0 = await client.readRegister({ register: 'r0' })
  assert.equal(r0.source, 'registers')
  assert.equal(r0.value, '0x12')

  const p1 = await client.readRegister({ register: 'P1' })
  assert.equal(p1.source, 'eval_expression')
  assert.equal(p1.value, '85')

  const wr = await client.writeRegister({ register: 'R0', value: '0x34' })
  assert.equal(wr.ok, true)
  assert.ok(!toolCalls.some((c) => c.name === 'keil_write_memory'), 'writeRegister must never call keil_write_memory')
  await assert.rejects(() => client.writeRegister({ register: 'PC', value: '0x100' }), /cannot write PC/)

  // Auto-width via readVariable (VTT_uint -> 2 bytes) + big-endian
  const w16 = await client.writeVariable({ variable: 'g_u16', value: 0x1234 })
  assert.deepEqual(w16.bytes, [0x12, 0x34])
  assert.equal(w16.address, '0x01000020')

  // Explicit 4-byte size + big-endian
  const w32 = await client.writeVariable({ variable: 'g_u32', value: 0x01020304, size: 4 })
  assert.deepEqual(w32.bytes, [0x01, 0x02, 0x03, 0x04])

  // Direct address + raw bytes
  const wRaw = await client.writeVariable({ address: '0x01000080', bytes: [0xaa, 0xbb] })
  assert.deepEqual(wRaw.bytes, [0xaa, 0xbb])

  // Reject unsafe variable name, failed eval, unsupported struct, out-of-range byte
  await assert.rejects(() => client.writeVariable({ variable: 'bad=1', value: 1 }), /valid variable identifier/)
  await assert.rejects(() => client.writeVariable({ variable: 'missing_sym', value: 1, size: 1 }), /Error in expression/)
  await assert.rejects(() => client.writeVariable({ variable: 'g_struct', value: 1 }), /Unsupported variable type/)
  await assert.rejects(() => client.writeVariable({ address: '0x10', bytes: [256] }), /0\.\.255/)

  await client.close()
})

console.log('--- 5) Close / crash pending rejection ---')
await test('unexpected child exit rejects pending requests cleanly', async () => {
  let heldProc = null
  const { spawnImpl } = createMockMcpSpawner((req, proc) => {
    heldProc = proc
    if (req.method === 'initialize') return { result: { protocolVersion: '2025-06-18' } }
    // Never respond to tools/call so we can simulate crash mid-flight
    return undefined
  })
  const client = createUvscClient({ exePath: 'C:\\fake\\KeilUvscMcp.exe', spawnImpl, requestTimeoutMs: 5000 })
  const inflight = client.getInfo()
  await new Promise((r) => setTimeout(r, 20))
  heldProc.emit('close', 1)
  await assert.rejects(() => inflight, /exited/)
})

console.log('--- 6) Conditional local KeilUvscMcp.exe handshake ---')
const localProbe = discoverUvscMcp()
if (localProbe.found) {
  await test(`real local binary handshake (${localProbe.source})`, async () => {
    const client = createUvscClient({ exePath: localProbe.exePath, requestTimeoutMs: 10000 })
    try {
      const { tools } = await client.listTools()
      const names = tools.map((t) => t.name)
      assert.ok(names.includes('keil_read_registers'), 'keil_read_registers missing')
      assert.ok(names.includes('keil_write_register'), 'keil_write_register missing')
      assert.ok(names.length >= 24, `expected >= 24 tools, got ${names.length}`)
      const info = await client.getInfo()
      assert.equal(info.connected, false)
    } finally {
      await client.close()
    }
  })
} else {
  console.log('SKIP  local KeilUvscMcp.exe not present')
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed')
process.exit(failed ? 1 : 0)
