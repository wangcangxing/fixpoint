#!/usr/bin/env node
/** Unit + HTTP tests for the DSH/Cordis-style plugin host and built-in plugins. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PluginHostError,
  createPluginHost,
  loadExternalPlugins,
  resolvePluginConfig,
  validateToolArguments,
} from '../../keil-plugin-host.mjs'
import { BUILTIN_PLUGINS } from '../../keil-builtin-plugins.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..', '..')

const freePort = () => new Promise((resolvePort, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => {
    const port = probe.address().port
    probe.close(() => resolvePort(port))
  })
})

test('resolvePluginConfig applies defaults, rejects unknown keys and bad types', () => {
  const schema = {
    maxDiagnostics: { type: 'integer', default: 50, min: 1, max: 500 },
    mode: { type: 'string', enum: ['a', 'b'], default: 'a' },
  }
  const defaults = resolvePluginConfig(schema, {})
  assert.equal(defaults.ok, true)
  assert.deepEqual(defaults.value, { maxDiagnostics: 50, mode: 'a' })

  const unknown = resolvePluginConfig(schema, { typo: true })
  assert.equal(unknown.ok, false)
  assert.match(unknown.errors.join(';'), /unknown config key "typo"/)

  const wrongType = resolvePluginConfig(schema, { maxDiagnostics: 'many' })
  assert.equal(wrongType.ok, false)
  assert.match(wrongType.errors.join(';'), /expected integer/)

  const outOfRange = resolvePluginConfig(schema, { maxDiagnostics: 0 })
  assert.equal(outOfRange.ok, false)
  assert.match(outOfRange.errors.join(';'), />= 1/)
})

test('tool schema validation accepts single string types and rejects type arrays', () => {
  const schema = {
    type: 'object',
    properties: {
      value: { type: 'string' },
      times: { type: 'integer', default: 1, min: 1 },
      mode: { type: 'string', enum: ['x', 'y'], default: 'x' },
    },
    required: ['value'],
    additionalProperties: false,
  }
  const ok = validateToolArguments(schema, { value: 'hi' })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.value, { value: 'hi', times: 1, mode: 'x' })
  assert.equal(validateToolArguments(schema, { value: 'hi', bogus: 1 }).ok, false)
  assert.equal(validateToolArguments(schema, { value: 3 }).ok, false)
  assert.equal(validateToolArguments(schema, { value: 'hi', mode: 'z' }).ok, false)
  assert.equal(validateToolArguments(schema, {}).ok, false)

  const nullable = {
    type: 'object',
    properties: { q: { type: ['string', 'null'] } },
  }
  const host = createPluginHost({
    plugins: [{
      name: 'bad-schema',
      apply(ctx) {
        ctx.tools.register({ name: 'bad_tool', description: 'x', parameters: nullable, execute: () => 1 })
      },
    }],
  })
  const [plugin] = host.listPlugins()
  assert.equal(plugin.status, 'error')
  assert.match(plugin.error, /type array/)
  assert.equal(host.listTools().length, 0)
})

test('plugin lifecycle: config, inject, disable, duplicate rollback and disposal', async () => {
  const alpha = {
    name: 'test-alpha',
    description: 'Echo plugin',
    inject: ['tools'],
    Config: { prefix: { type: 'string', default: 'v' } },
    apply(ctx, config) {
      ctx.tools.register({
        name: 'test_echo',
        description: 'Echo a value',
        parameters: {
          type: 'object',
          properties: {
            value: { type: 'string' },
            times: { type: 'integer', default: 1 },
            mode: { type: 'string', enum: ['x', 'y'], default: 'x' },
          },
          required: ['value'],
          additionalProperties: false,
        },
        execute: async (args) => `${config.prefix}:${args.value}:${args.times}:${args.mode}`,
      })
    },
  }
  const missingService = { name: 'test-missing', inject: ['nope'], apply() {} }
  const badConfig = {
    name: 'test-badcfg',
    Config: { count: { type: 'integer' } },
    apply() {},
  }
  const duplicate = {
    name: 'test-duplicate',
    inject: ['tools'],
    apply(ctx) {
      ctx.tools.register({ name: 'test_echo', description: 'clash', execute: () => 1 })
    },
  }
  const disabled = {
    name: 'test-disabled',
    inject: ['tools'],
    apply(ctx) {
      ctx.tools.register({ name: 'test_never', description: 'nope', execute: () => 1 })
    },
  }

  const host = createPluginHost({
    plugins: [alpha, missingService, badConfig, duplicate, disabled],
    config: { 'test-alpha': { prefix: 'cfg' }, 'test-badcfg': { count: 'oops' } },
    disabled: ['test-disabled'],
  })

  const byName = Object.fromEntries(host.listPlugins().map((plugin) => [plugin.name, plugin]))
  assert.equal(byName['test-alpha'].status, 'active')
  assert.deepEqual(byName['test-alpha'].tools, ['test_echo'])
  assert.deepEqual(byName['test-alpha'].config, { prefix: 'cfg' })
  assert.ok(Array.isArray(byName['test-alpha'].configSchema))
  assert.equal(byName['test-missing'].status, 'error')
  assert.match(byName['test-missing'].error, /missing service\(s\): nope/)
  assert.equal(byName['test-badcfg'].status, 'error')
  assert.match(byName['test-badcfg'].error, /expected integer/)
  assert.equal(byName['test-disabled'].status, 'disabled')
  // The duplicate's failed apply was rolled back; alpha's tool stays registered once.
  assert.equal(byName['test-duplicate'].status, 'error')
  assert.match(byName['test-duplicate'].error, /already registered/)
  assert.deepEqual(host.listTools().map((tool) => tool.name), ['test_echo'])

  assert.equal(await host.callTool('test_echo', { value: 'hi' }), 'cfg:hi:1:x')
  assert.equal(await host.callTool('test_echo', { value: 'yo', times: 2, mode: 'y' }), 'cfg:yo:2:y')

  await assert.rejects(
    () => host.callTool('test_echo', { value: 'hi', bogus: true }),
    (error) => error instanceof PluginHostError && error.code === 'TOOL_ARGS' && error.statusCode === 400,
  )
  await assert.rejects(
    () => host.callTool('no_such_tool', {}),
    (error) => error.code === 'TOOL_NOT_FOUND' && error.statusCode === 404,
  )

  host.dispose()
  assert.equal(host.toolCount, 0)
  await assert.rejects(() => host.callTool('test_echo', { value: 'hi' }), (error) => error.code === 'HOST_DISPOSED')
})

test('built-in plugins register 46 tools across 12 plugins and honour config overrides', async () => {
  const host = createPluginHost({
    plugins: BUILTIN_PLUGINS,
    config: {
      'keil-c51-lint': { maxDiagnostics: 1 },
      'keil-timer-calc': { defaultTimerFoscMHz: 11.0592 },
    },
  })
  assert.equal(host.listPlugins().length, 12)
  assert.deepEqual(host.listPlugins().map((plugin) => plugin.status), [
    'active', 'active', 'active', 'active', 'active', 'active', 'active', 'active', 'active', 'active', 'active', 'active',
  ])
  assert.deepEqual(host.listTools().map((tool) => tool.name), [
    'keil_build',
    'keil_doctor',
    'keil_lint_c51',
    'keil_memory_map',
    'keil_timer_calc',
    'keil_sfr_lookup',
    'keil_pipeline_run',
    'keil_pipeline_history',
    'keil_read_file',
    'keil_write_file',
    'keil_patch_file',
    'keil_grep',
    'keil_debug_status',
    'keil_debug_read',
    'keil_debug_connect',
    'keil_debug_session',
    'keil_debug_control',
    'keil_debug_breakpoint',
    'keil_debug_write',
    'keil_serial_status',
    'keil_serial_open',
    'keil_serial_read',
    'keil_serial_send',
    'keil_serial_close',
    'keil_proteus_status',
    'keil_proteus_inspect',
    'keil_proteus_run',
    'keil_proteus_design_validate',
    'keil_proteus_library',
    'keil_proteus_build',
    'keil_proteus_verify',
    'keil_proteus_read_schematic',
    'keil_proteus_read_schematic_via_sdf',
    'vboard_load',
    'vboard_run',
    'vboard_step',
    'vboard_state',
    'vboard_press_key',
    'vboard_send_uart',
    'vboard_read_lcd',
    'schematic_get',
    'schematic_set',
    'schematic_add_wire',
    'schematic_compile_run',
    'schematic_interact',
    'schematic_erc',
  ])
  for (const tool of host.listTools()) {
    for (const [propName, propSchema] of Object.entries(tool.parameters?.properties ?? {})) {
      assert.equal(typeof propSchema.type, 'string', `${tool.name}.${propName} must use single string type`)
    }
  }
  const lint = await host.callTool('keil_lint_c51', {
    source: '#include <reg51.h>\nvoid main(){ EA = 1; using 4; SCON = 0x50; P3 = 0x00; }',
    filePath: 'main.c',
  })
  assert.equal(lint.diagnostics.length, 1)
  assert.ok(lint.totalDiagnostics > 1)
  assert.equal(lint.truncated, true)

  const timer = await host.callTool('keil_timer_calc', { kind: 'timer0', periodUs: 1000 })
  assert.equal(timer.ok, true)
  assert.equal(timer.kind, 'timer0')
  assert.equal(timer.foscMHz, 11.0592)

  const uart = await host.callTool('keil_timer_calc', { kind: 'uart1', baud: 9600 })
  assert.equal(uart.ok, true)
  assert.equal(uart.th1Hex, '0xFD')

  const sfr = await host.callTool('keil_sfr_lookup', { q: 'TMOD' })
  assert.equal(sfr.ok, true)
  assert.ok(sfr.matches.some((entry) => entry.name === 'TMOD'))

  const pipelinePlugin = host.listPlugins().find((plugin) => plugin.name === 'keil-pipeline')
  assert.equal(pipelinePlugin.config.defaultDryRun, true)
  host.dispose()
})

test('keil-workspace plugin reads, writes, patches with backups, rejects out-of-bounds, and honours live context', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'keil-ws-plugin-'))
  const projA = join(sandbox, 'proj-a')
  const projB = join(sandbox, 'proj-b')
  const uvprojA = join(projA, 'blink.uvproj')
  try {
    await writeFile(join(sandbox, 'outside.txt'), 'secret', 'utf8')
    const hostStandalone = createPluginHost({ plugins: BUILTIN_PLUGINS })

    // Missing projectDir/project fails cleanly.
    const noRoot = await hostStandalone.callTool('keil_read_file', { path: 'main.c' })
    assert.equal(noRoot.ok, false)
    assert.equal(noRoot.code, 'PATH_OUT_OF_BOUNDS')

    // Write + overwrite backup + patch + out-of-bounds rejection via explicit projectDir.
    const firstWrite = await hostStandalone.callTool('keil_write_file', {
      projectDir: projA,
      path: 'main.c',
      text: '\uFEFFvoid main(void) {\n  int x = 1;\n}\n',
    }).catch(() => null)
    // projA doesn't exist yet -> create it first
    assert.equal(firstWrite?.ok, false)

    const { mkdir } = await import('node:fs/promises')
    await mkdir(projA, { recursive: true })
    await mkdir(projB, { recursive: true })
    await writeFile(uvprojA, '<Project><Targets><Target><OutputName>blink</OutputName></Target></Targets></Project>', 'utf8')

    const created = await hostStandalone.callTool('keil_write_file', {
      projectDir: projA,
      path: 'main.c',
      text: '\uFEFFvoid main(void) {\n  int x = 1;\n}\n',
    })
    assert.equal(created.ok, true)
    assert.equal(created.created, true)
    assert.equal(created.bomFree, true)
    assert.equal(created.backup, '')

    const readBack = await hostStandalone.callTool('keil_read_file', {
      project: uvprojA,
      path: 'main.c',
    })
    assert.equal(readBack.ok, true)
    assert.equal(readBack.bomFree, true)
    assert.match(readBack.text, /int x = 1;/)

    const patched = await hostStandalone.callTool('keil_patch_file', {
      project: uvprojA,
      path: 'main.c',
      edits: [{ oldText: 'int x = 1;', newText: 'int x = 42;' }],
    })
    assert.equal(patched.ok, true)
    assert.equal(patched.applied, 1)
    assert.ok(patched.backup)
    const backups = await readdir(join(projA, '.backups'))
    assert.equal(backups.length, 1)

    const oobWrite = await hostStandalone.callTool('keil_write_file', {
      projectDir: projA,
      path: '../outside.txt',
      text: 'pwned',
    })
    assert.equal(oobWrite.ok, false)
    assert.equal(oobWrite.code, 'PATH_OUT_OF_BOUNDS')
    assert.equal(await readFile(join(sandbox, 'outside.txt'), 'utf8'), 'secret')

    const oobRead = await hostStandalone.callTool('keil_read_file', {
      projectDir: projA,
      path: '../outside.txt',
    })
    assert.equal(oobRead.ok, false)
    assert.equal(oobRead.code, 'PATH_OUT_OF_BOUNDS')

    const grepHit = await hostStandalone.callTool('keil_grep', {
      project: uvprojA,
      query: '42',
    })
    assert.equal(grepHit.ok, true)
    assert.equal(grepHit.totalMatches, 1)
    assert.equal(grepHit.results[0].relativePath, 'main.c')
    hostStandalone.dispose()

    // Live workspace service context switches dynamically without rebuilding host.
    let activeCtx = {
      project: uvprojA,
      projectDir: projA,
      backup: { enabled: true, dir: '' },
      readRoots: [projA],
    }
    const hostLive = createPluginHost({
      plugins: BUILTIN_PLUGINS,
      services: { workspace: { getContext: () => activeCtx } },
    })
    const readA = await hostLive.callTool('keil_read_file', { path: 'main.c' })
    assert.equal(readA.ok, true)
    assert.match(readA.text, /int x = 42;/)

    activeCtx = {
      project: '',
      projectDir: projB,
      backup: { enabled: false, dir: '' },
      readRoots: [projB],
    }
    await hostLive.callTool('keil_write_file', { path: 'sub.c', text: 'void f(void) {}\n' })
    const readB = await hostLive.callTool('keil_read_file', { path: 'sub.c' })
    assert.equal(readB.ok, true)
    assert.equal(readB.text, 'void f(void) {}\n')
    hostLive.dispose()
  } finally {
    await rm(sandbox, { recursive: true, force: true })
  }
})

test('keil-debug plugin works standalone for status and delegates all 7 tools to injected debug client', async () => {
  const standalone = createPluginHost({ plugins: BUILTIN_PLUGINS })
  const statusStandalone = await standalone.callTool('keil_debug_status', {})
  assert.equal(statusStandalone.ok, true)
  assert.equal(statusStandalone.connected, false)
  assert.equal(typeof statusStandalone.discovery.found, 'boolean')
  standalone.dispose()

  const calls = []
  const bps = [{ tickMark: 7, expression: 'main.c\\12', address: '0x0010' }]
  const mockClient = {
    getSnapshot: () => ({ connected: true, started: true, mode: 'auto', port: 4823, projectFile: 'blink.uvproj', breakpoints: bps }),
    listBreakpoints: () => bps,
    getStatus: async () => { calls.push(['getStatus']); return { running: false, pc: '0x0010' } },
    connect: async (opts) => { calls.push(['connect', opts]); return { state: 'connected', ...opts } },
    reconnect: async (opts) => { calls.push(['reconnect', opts]); return { state: 'reconnected', ...opts } },
    disconnect: async () => { calls.push(['disconnect']); return { state: 'disconnected' } },
    enterDebug: async () => { calls.push(['enterDebug']); return { debug: true } },
    exitDebug: async () => { calls.push(['exitDebug']); return { debug: false } },
    run: async () => { calls.push(['run']); return { running: true } },
    stop: async () => { calls.push(['stop']); return { running: false } },
    reset: async () => { calls.push(['reset']); return { pc: '0x0000' } },
    stepInstruction: async () => { calls.push(['stepInstruction']); return { pc: '0x0002' } },
    stepOver: async () => { calls.push(['stepOver']); return { pc: '0x0005' } },
    setBreakpoint: async (opts) => { calls.push(['setBreakpoint', opts]); return { tick_mark: 8, expression: opts.expression } },
    clearBreakpoint: async (opts) => { calls.push(['clearBreakpoint', opts]); return { cleared: opts.tickMark } },
    readVariable: async (opts) => { calls.push(['readVariable', opts]); return { name: opts.variable, value: 10 } },
    readVariables: async (opts) => { calls.push(['readVariables', opts]); return { variables: opts.variables } },
    readRegister: async (opts) => { calls.push(['readRegister', opts]); return { register: opts.register, value: '0xAA' } },
    readRegisters: async () => { calls.push(['readRegisters']); return { count: 1, registers: [{ name: 'A', value: '0xAA' }] } },
    readMemory: async (opts) => { calls.push(['readMemory', opts]); return { address: opts.address, bytes: [1, 2] } },
    evalExpression: async (opts) => { calls.push(['evalExpression', opts]); return { status_ok: true, value: 42 } },
    writeRegister: async (opts) => { calls.push(['writeRegister', opts]); return { register: opts.register, value: opts.value } },
    writeMemory: async (opts) => { calls.push(['writeMemory', opts]); return { address: opts.address, bytes: opts.bytes } },
    writeVariable: async (opts) => { calls.push(['writeVariable', opts]); return { variable: opts.variable, bytes: [0x12, 0x34] } },
  }

  const host = createPluginHost({
    plugins: BUILTIN_PLUGINS,
    services: { debug: { getClient: () => mockClient } },
  })

  const st = await host.callTool('keil_debug_status', {})
  assert.equal(st.ok, true)
  assert.equal(st.connected, true)
  assert.equal(st.executionStatus.pc, '0x0010')
  assert.equal(st.breakpoints.length, 1)

  await host.callTool('keil_debug_connect', { mode: 'auto', projectFile: 'blink.uvproj' })
  await host.callTool('keil_debug_connect', { action: 'reconnect', port: 4823 })
  await host.callTool('keil_debug_connect', { action: 'disconnect' })
  await host.callTool('keil_debug_session', { action: 'enter' })
  await host.callTool('keil_debug_session', { action: 'exit' })
  await host.callTool('keil_debug_control', { action: 'run' })
  await host.callTool('keil_debug_control', { action: 'stop' })
  await host.callTool('keil_debug_control', { action: 'reset' })
  await host.callTool('keil_debug_control', { action: 'stepInstruction' })
  await host.callTool('keil_debug_control', { action: 'stepOver' })
  await host.callTool('keil_debug_breakpoint', { action: 'set', expression: 'main.c\\15' })
  const bpList = await host.callTool('keil_debug_breakpoint', { action: 'list' })
  assert.equal(bpList.breakpoints.length, 1)
  await host.callTool('keil_debug_breakpoint', { action: 'clear', tickMark: 7 })
  await host.callTool('keil_debug_read', { kind: 'variable', variable: 'cnt' })
  await host.callTool('keil_debug_read', { kind: 'variables', variables: ['cnt', 'flag'] })
  await host.callTool('keil_debug_read', { kind: 'register', register: 'A' })
  await host.callTool('keil_debug_read', { kind: 'registers' })
  await host.callTool('keil_debug_read', { kind: 'memory', address: '0x010000', length: 4 })
  await host.callTool('keil_debug_read', { kind: 'expression', expression: 'P1' })
  await host.callTool('keil_debug_write', { kind: 'register', register: 'R0', value: '0x55' })
  await host.callTool('keil_debug_write', { kind: 'memory', address: '0x010000', bytes: [0x12, 0x34] })
  await host.callTool('keil_debug_write', { kind: 'variable', variable: 'cnt', value: '0x1234' })

  const writeVarCall = calls.find((entry) => entry[0] === 'writeVariable')
  assert.equal(writeVarCall[1].size, undefined)
  assert.deepEqual(calls.map((entry) => entry[0]), [
    'getStatus',
    'connect',
    'reconnect',
    'disconnect',
    'enterDebug',
    'exitDebug',
    'run',
    'stop',
    'reset',
    'stepInstruction',
    'stepOver',
    'setBreakpoint',
    'clearBreakpoint',
    'readVariable',
    'readVariables',
    'readRegister',
    'readRegisters',
    'readMemory',
    'evalExpression',
    'writeRegister',
    'writeMemory',
    'writeVariable',
  ])
  host.dispose()
})

test('external plugin files load opt-in and broken files are reported as failures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keil-plugins-'))
  try {
    await writeFile(
      join(dir, 'hello.mjs'),
      [
        "export const name = 'hello-external'",
        "export const inject = ['tools']",
        'export function apply(ctx) {',
        "  ctx.tools.register({ name: 'hello_world', description: 'say hi', execute: () => 'hi' })",
        '}',
        '',
      ].join('\n'),
      'utf8',
    )
    await writeFile(join(dir, 'broken.mjs'), 'export function apply( {\n', 'utf8')
    const result = await loadExternalPlugins({ dirs: [dir, join(dir, 'missing')] })
    assert.equal(result.entries.length, 1)
    assert.equal(result.failures.length, 1)
    assert.match(result.failures[0].file, /broken\.mjs$/)
    const host = createPluginHost({
      plugins: result.entries,
      loadFailures: result.failures,
    })
    const plugins = host.listPlugins()
    assert.equal(plugins.find((plugin) => plugin.name === 'hello-external').status, 'active')
    assert.equal(plugins.find((plugin) => plugin.status === 'load-error').origin.includes('broken.mjs'), true)
    assert.equal(await host.callTool('hello_world', {}), 'hi')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('HTTP: /api/plugins, /api/tools and /api/tools/call use the built-in host', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'keil-plugins-http-'))
  const settingsPath = join(sandbox, 'settings.json')
  await writeFile(settingsPath, JSON.stringify({ plugins: { config: { 'keil-c51-lint': { maxDiagnostics: 1 } } } }), 'utf8')
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: join(root, 'keil-ide'),
    env: { ...process.env, KEIL_IDE_PORT: String(port), KEIL_IDE_SETTINGS: settingsPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    let healthy = false
    for (let i = 0; i < 50; i += 1) {
      try {
        if ((await fetch(`${base}/api/health`)).ok) { healthy = true; break }
      } catch { /* retry */ }
      await new Promise((resolveWait) => setTimeout(resolveWait, 100))
    }
    assert.equal(healthy, true, 'server.mjs failed to start')

    const list = await (await fetch(`${base}/api/plugins`)).json()
    assert.equal(list.ok, true)
    assert.equal(list.apiVersion, 1)
    assert.equal(list.counts.plugins, 12)
    assert.equal(list.counts.active, 12)
    assert.equal(list.counts.tools, 46)
    assert.equal(list.plugins.find((plugin) => plugin.name === 'keil-c51-lint').config.maxDiagnostics, 1)
    const buildTool = list.tools.find((tool) => tool.name === 'keil_build')
    assert.equal(buildTool.parameters.properties.project.type, 'string')
    assert.deepEqual(buildTool.parameters.properties.mode.enum, ['build', 'rebuild', 'clean'])

    const toolsRes = await (await fetch(`${base}/api/tools?plugin=keil-c51-lint`)).json()
    assert.deepEqual(toolsRes.tools.map((tool) => tool.name), ['keil_lint_c51'])

    const call = await fetch(`${base}/api/tools/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'keil_lint_c51',
        args: { source: 'void main(){ EA = 1; using 4; SCON = 0x50; P3 = 0x00; }' },
      }),
    })
    assert.equal(call.status, 200)
    const callData = await call.json()
    assert.equal(callData.ok, true)
    assert.equal(callData.result.diagnostics.length, 1)
    assert.equal(callData.result.truncated, true)

    const unknown = await fetch(`${base}/api/tools/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'nope_tool', args: {} }),
    })
    assert.equal(unknown.status, 404)
    assert.equal((await unknown.json()).code, 'TOOL_NOT_FOUND')

    // Serial plugin is wired to the server's live serialMonitor service through /api/tools/call.
    const serialStatusRes = await fetch(`${base}/api/tools/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'keil_serial_status', args: {} }),
    })
    assert.equal(serialStatusRes.status, 200)
    const serialStatus = await serialStatusRes.json()
    assert.equal(serialStatus.ok, true)
    assert.equal(serialStatus.result.ok, true)
    assert.ok(Array.isArray(serialStatus.result.ports))
    assert.equal(typeof serialStatus.result.connected, 'boolean')
    assert.equal(typeof serialStatus.result.busyFlash, 'boolean')

    const serialReadRes = await fetch(`${base}/api/tools/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'keil_serial_read', args: { limit: 10, sinceTs: 0, waitMs: 0 } }),
    })
    assert.equal(serialReadRes.status, 200)
    const serialRead = await serialReadRes.json()
    assert.equal(serialRead.ok, true)
    assert.equal(serialRead.result.ok, true)
    assert.ok(Array.isArray(serialRead.result.lines))
    assert.equal(typeof serialRead.result.lastTs, 'number')

    // Proteus plugin is wired to the server's proteus service (proteus-bridge link + PDS/Python probe).
    const proteusStatusRes = await fetch(`${base}/api/tools/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'keil_proteus_status', args: {} }),
    })
    assert.equal(proteusStatusRes.status, 200)
    const proteusStatus = await proteusStatusRes.json()
    assert.equal(proteusStatus.ok, true)
    assert.equal(proteusStatus.result.ok, true)
    assert.equal(typeof proteusStatus.result.linked, 'boolean')
    assert.equal(typeof proteusStatus.result.pdsAvailable, 'boolean')

    const badArgs = await fetch(`${base}/api/tools/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'keil_lint_c51', args: {} }),
    })
    assert.equal(badArgs.status, 400)
    assert.equal((await badArgs.json()).code, 'TOOL_ARGS')

    const missingName = await fetch(`${base}/api/tools/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ args: {} }),
    })
    assert.equal(missingName.status, 400)

    const getCall = await fetch(`${base}/api/tools/call`)
    assert.equal(getCall.status, 405)

    // Changing plugins.config in settings rebuilds the host on the next request.
    const saved = await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plugins: { config: { 'keil-c51-lint': { maxDiagnostics: 3 } } } }),
    })
    assert.equal(saved.status, 200)
    const rebuilt = await (await fetch(`${base}/api/plugins`)).json()
    assert.equal(rebuilt.plugins.find((plugin) => plugin.name === 'keil-c51-lint').config.maxDiagnostics, 3)

    const savedFile = JSON.parse(await readFile(settingsPath, 'utf8'))
    assert.equal(savedFile.plugins.config['keil-c51-lint'].maxDiagnostics, 3)
  } finally {
    try { child.kill() } catch { /* ignore */ }
    await rm(sandbox, { recursive: true, force: true })
  }
})

test('packaging engine list includes the new plugin host modules', async () => {
  const pkg = await readFile(join(root, 'tools', 'package.mjs'), 'utf8')
  assert.match(pkg, /'keil-plugin-host\.mjs'/)
  assert.match(pkg, /'keil-builtin-plugins\.mjs'/)
  assert.match(pkg, /'keil-firmware-verify\.mjs'/)
  assert.match(pkg, /'keil-proteus-bridge\.mjs'/)
})

test('keil-proteus plugin exposes 9 tools backed by injected proteus service and degrades cleanly', async () => {
  const calls = []
  const fakeProteus = {
    status: async () => {
      calls.push('status')
      return { ok: true, linked: true, root: 'D:\\program\\proteus-bridge', cliPath: 'cli.mjs', hasMcp: true, pdsAvailable: true, pdsPath: 'PDS.EXE', python: 'python', friendlyMessage: 'ok' }
    },
    inspect: async ({ project }) => {
      calls.push(['inspect', project])
      return { ok: true, clock: '12000000', programFile: 'led.hex', mcus: [{ component: 'U1' }] }
    },
    run: async (args) => {
      calls.push(['run', args.project, args.firmware, args.seconds, args.log])
      return {
        ok: true,
        exit_code: 0,
        firmware: { ref: args.mcu || 'U1', property: 'PROGRAM', path: args.firmware, applied: true, in_netlist: true },
        simulation: { started: true, stopped: true, ran_wall_seconds: args.seconds },
        log: { count: 1, lines: ['Loading HEX file'] },
      }
    },
    designValidate: async (args) => {
      calls.push(['designValidate', args.design, args.exe])
      return { ok: true, stats: { parts: 2, nets: 2, terminals: 0, pins: 4 } }
    },
    library: async (args) => {
      calls.push(['library', args.action, args.query || args.device, args.library])
      return { ok: true, count: 1, devices: [{ name: '80C51', library: '80C51' }] }
    },
    build: async (args) => {
      calls.push(['build', args.design, args.out, args.labelFallback, args.title])
      return { ok: true, output: 'D:\\tmp\\rc.pdsprj', counts: { parts: 2, nets: 2 } }
    },
    verify: async (args) => {
      calls.push(['verify', args.project, args.design])
      return { ok: true, comparison: { summary: { partsExpected: 2, partsFound: 2, netsMatched: 2 } } }
    },
    readSchematic: async (args) => {
      calls.push(['readSchematic', args.project, Boolean(args.viaProteus)])
      if (args.project === 'opaque.pdsprj') {
        return {
          ok: false,
          code: 'PROJECT_UNREADABLE',
          fallback: 'image',
          fallbackHint: '请截图',
          nextStep: 'image-understanding',
          instruction: '已转向图片理解',
        }
      }
      if (args.viaProteus) {
        return {
          ok: true,
          source: 'sdf-netlist',
          design: { schema: 'proteus811.design.v1', parts: [{ ref: 'R1', device: 'RES' }], nets: [] },
          stats: { parts: 1, nets: 0, terminals: 0 },
          layout: null,
          warnings: ['SDF 缺少器件库信息'],
        }
      }
      return {
        ok: true,
        source: 'project',
        design: { schema: 'proteus811.design.v1', parts: [{ ref: 'R1', device: 'RES' }], nets: [] },
        stats: { parts: 1, nets: 0, terminals: 0 },
        layout: { units: 'native', parts: [] },
        warnings: [],
      }
    },
  }
  const host = createPluginHost({ plugins: BUILTIN_PLUGINS, services: { proteus: fakeProteus } })
  try {
    const status = await host.callTool('keil_proteus_status', {})
    assert.equal(status.ok, true)
    assert.equal(status.linked, true)
    const inspected = await host.callTool('keil_proteus_inspect', { project: 'board.pdsprj' })
    assert.equal(inspected.clock, '12000000')
    const ran = await host.callTool('keil_proteus_run', {
      project: 'board.pdsprj',
      firmware: 'app.hex',
      mcu: 'U1',
      seconds: 2,
      log: true,
    })
    assert.equal(ran.ok, true)
    assert.equal(ran.firmware.applied, true)
    assert.equal(ran.log.count, 1)
    const validated = await host.callTool('keil_proteus_design_validate', { design: 'rc.json' })
    assert.equal(validated.stats.parts, 2)
    const found = await host.callTool('keil_proteus_library', { action: 'search', query: '80C51' })
    assert.equal(found.count, 1)
    const built = await host.callTool('keil_proteus_build', {
      design: 'rc.json',
      out: 'rc.pdsprj',
      labelFallback: false,
      title: 'RC',
    })
    assert.equal(built.counts.parts, 2)
    const verified = await host.callTool('keil_proteus_verify', { project: 'rc.pdsprj', design: 'rc.json' })
    assert.equal(verified.comparison.summary.netsMatched, 2)
    const read = await host.callTool('keil_proteus_read_schematic', { project: 'rc.pdsprj' })
    assert.equal(read.ok, true)
    assert.equal(read.stats.parts, 1)
    const unreadable = await host.callTool('keil_proteus_read_schematic', { project: 'opaque.pdsprj' })
    assert.equal(unreadable.ok, false)
    assert.equal(unreadable.code, 'PROJECT_UNREADABLE')
    assert.equal(unreadable.fallback, 'image')
    assert.equal(unreadable.nextStep, 'image-understanding')
    assert.match(unreadable.instruction, /图片理解/)
    const readViaSdf = await host.callTool('keil_proteus_read_schematic_via_sdf', { project: 'rc.pdsprj' })
    assert.equal(readViaSdf.ok, true)
    assert.equal(readViaSdf.source, 'sdf-netlist')
    assert.equal(readViaSdf.layout, null)
    assert.deepEqual(calls, [
      'status',
      ['inspect', 'board.pdsprj'],
      ['run', 'board.pdsprj', 'app.hex', 2, true],
      ['designValidate', 'rc.json', undefined],
      ['library', 'search', '80C51', undefined],
      ['build', 'rc.json', 'rc.pdsprj', false, 'RC'],
      ['verify', 'rc.pdsprj', 'rc.json'],
      ['readSchematic', 'rc.pdsprj', false],
      ['readSchematic', 'opaque.pdsprj', false],
      ['readSchematic', 'rc.pdsprj', true],
    ])
    // New tools must declare required fields so a missing argument fails at schema validation.
    await assert.rejects(() => host.callTool('keil_proteus_build', {}), (error) => error.code === 'TOOL_ARGS')
    await assert.rejects(() => host.callTool('keil_proteus_verify', { project: 'rc.pdsprj' }), (error) => error.code === 'TOOL_ARGS')
    await assert.rejects(() => host.callTool('keil_proteus_read_schematic', {}), (error) => error.code === 'TOOL_ARGS')
    await assert.rejects(() => host.callTool('keil_proteus_read_schematic_via_sdf', {}), (error) => error.code === 'TOOL_ARGS')
  } finally {
    host.dispose()
  }

  const standalone = createPluginHost({ plugins: BUILTIN_PLUGINS })
  try {
    const unavailable = await standalone.callTool('keil_proteus_status', {})
    assert.equal(unavailable.ok, false)
    assert.equal(unavailable.code, 'PROTEUS_UNAVAILABLE')
    const unavailableBuild = await standalone.callTool('keil_proteus_build', { design: 'rc.json' })
    assert.equal(unavailableBuild.ok, false)
    assert.equal(unavailableBuild.code, 'PROTEUS_UNAVAILABLE')
    const unavailableViaSdf = await standalone.callTool('keil_proteus_read_schematic_via_sdf', { project: 'rc.pdsprj' })
    assert.equal(unavailableViaSdf.ok, false)
    assert.equal(unavailableViaSdf.code, 'PROTEUS_UNAVAILABLE')
  } finally {
    standalone.dispose()
  }
})

test('approval-gated proteus tools stay out of AUTO_APPROVE_TOOLS while offline read stays auto-approved', async () => {
  const serverSource = await readFile(join(root, 'keil-ide', 'server.mjs'), 'utf8')
  const match = serverSource.match(/const AUTO_APPROVE_TOOLS = new Set\(\[([\s\S]*?)\]\)/)
  assert.ok(match, 'AUTO_APPROVE_TOOLS set not found in server.mjs')
  const autoApproved = match[1]
  assert.match(autoApproved, /'keil_proteus_read_schematic'/)
  assert.doesNotMatch(autoApproved, /keil_proteus_read_schematic_via_sdf/)
  assert.doesNotMatch(autoApproved, /keil_proteus_build/)
  assert.doesNotMatch(autoApproved, /keil_proteus_verify/)
  assert.doesNotMatch(autoApproved, /keil_proteus_run/)
  // The original offline-read prompt rule is kept; the via-SDF fallback rule is appended after it.
  const readRule = serverSource.indexOf('原理图读取：已有 .pdsprj 优先调用 keil_proteus_read_schematic')
  const viaSdfRule = serverSource.indexOf('keil_proteus_read_schematic_via_sdf')
  assert.ok(readRule > 0, 'original schematic-read prompt rule missing')
  assert.ok(viaSdfRule > readRule, 'via-SDF prompt rule must follow the original rule')
})

test('keil-serial plugin exposes 5 tools backed by injected serial service and degrades cleanly', async () => {
  const calls = []
  const fakeSerial = {
    status: async () => {
      calls.push('status')
      return { ok: true, connected: false, ports: ['COM3'], hasPorts: true, statusCode: 'ready', friendlyMessage: 'ok', busyFlash: false, canOpen: true }
    },
    open: async ({ port, baudRate }) => {
      calls.push(['open', port, baudRate])
      return { ok: true, connected: true, port, baudRate }
    },
    read: async ({ limit, sinceTs, waitMs }) => {
      calls.push(['read', limit, sinceTs, waitMs])
      return { ok: true, connected: true, port: 'COM3', baudRate: 115200, total: 1, returned: 1, lines: [{ ts: 100, source: 'rx', text: 'boot ok' }], lastTs: 100 }
    },
    send: async ({ text, appendNewline }) => {
      calls.push(['send', text, appendNewline])
      return { ok: true, bytes: 4 }
    },
    close: async () => {
      calls.push('close')
      return { ok: true, connected: false, port: '', baudRate: 115200 }
    },
  }
  const host = createPluginHost({ plugins: BUILTIN_PLUGINS, services: { serial: fakeSerial } })
  try {
    assert.equal((await host.callTool('keil_serial_status', {})).ok, true)
    assert.equal((await host.callTool('keil_serial_open', { port: 'COM3', baudRate: 115200 })).connected, true)
    const read = await host.callTool('keil_serial_read', { limit: 50, sinceTs: 0, waitMs: 10 })
    assert.equal(read.lines[0].text, 'boot ok')
    assert.equal(read.lastTs, 100)
    const sent = await host.callTool('keil_serial_send', { text: 'AT', appendNewline: false })
    assert.equal(sent.ok, true)
    assert.equal((await host.callTool('keil_serial_close', {})).connected, false)
    assert.deepEqual(calls, [
      'status',
      ['open', 'COM3', 115200],
      ['read', 50, 0, 10],
      ['send', 'AT', false],
      'close',
    ])
  } finally {
    host.dispose()
  }

  const standalone = createPluginHost({ plugins: BUILTIN_PLUGINS })
  try {
    const unavailable = await standalone.callTool('keil_serial_status', {})
    assert.equal(unavailable.ok, false)
    assert.equal(unavailable.code, 'SERIAL_UNAVAILABLE')
  } finally {
    standalone.dispose()
  }

  const failing = createPluginHost({
    plugins: BUILTIN_PLUGINS,
    services: {
      serial: {
        open: async () => {
          throw new Error('COM3 busy')
        },
      },
    },
  })
  try {
    const err = await failing.callTool('keil_serial_open', { port: 'COM3' })
    assert.equal(err.ok, false)
    assert.match(err.error, /COM3 busy/)
  } finally {
    failing.dispose()
  }
})

test('keil-vboard plugin exposes 7 tools backed by shared/injected VirtualBoard', async () => {
  const host = createPluginHost({ plugins: BUILTIN_PLUGINS })
  try {
    const loaded = await host.callTool('vboard_load', {
      source: '#include <reg51.h>\nvoid main(void){ SBUF = 0x41; while(!TI); TI = 0; P1 = 0xFE; }\n',
      language: 'c51',
      file: 'main.c',
    })
    assert.equal(loaded.ok, true)
    const ran = await host.callTool('vboard_run', { maxCycles: 5000, maxSteps: 5000 })
    assert.equal(ran.ok, true)
    assert.equal(ran.reason, 'halt-loop')
    assert.equal(ran.snapshot.uart.txText, 'A')
    assert.equal(ran.snapshot.cpu.p1, 0xfe)
    const stepped = await host.callTool('vboard_step', { count: 2 })
    assert.equal(stepped.ok, true)
    assert.equal(stepped.steps, 2)
    const keyRes = await host.callTool('vboard_press_key', { index: 0, pressed: true })
    assert.equal(keyRes.ok, true)
    assert.equal(keyRes.snapshot.keys[0].pressed, true)
    const uartRes = await host.callTool('vboard_send_uart', { data: 'Z' })
    assert.equal(uartRes.ok, true)
    assert.equal(uartRes.snapshot.uart.rxText, 'Z')
    const state = await host.callTool('vboard_state', {})
    assert.equal(state.ok, true)
    assert.equal(state.snapshot.loaded, true)
    const lcd = await host.callTool('vboard_read_lcd', {})
    assert.equal(lcd.ok, true)
    assert.equal(lcd.lcd1602.lines.length, 2)
  } finally {
    host.dispose()
  }
})

test('keil-schematic plugin exposes 6 tools backed by shared/injected SchematicSimulator', async () => {
  const host = createPluginHost({ plugins: BUILTIN_PLUGINS })
  try {
    const got = await host.callTool('schematic_get', {})
    assert.equal(got.ok, true)
    assert.equal(Object.keys(got.parts).length, 12)
    assert.equal(Object.keys(got.presets).length, 3)
    const setRes = await host.callTool('schematic_set', { preset: 'button_led' })
    assert.equal(setRes.ok, true)
    assert.equal(setRes.snapshot.circuit.name, 'button_led')
    const wireRes = await host.callTool('schematic_add_wire', {
      fromComp: 'U1',
      fromPin: 'P1.1',
      toComp: 'D1',
      toPin: 'A',
    })
    assert.equal(wireRes.ok, true)
    const interactRes = await host.callTool('schematic_interact', { id: 'K0', active: true })
    assert.equal(interactRes.ok, true)
    assert.equal(interactRes.snapshot.compStates.K0.active, true)
    const runRes = await host.callTool('schematic_compile_run', {
      preset: 'blink',
      source: '#include <reg51.h>\nvoid main(void){ P1 = 0xFE; }\n',
      language: 'c51',
      maxCycles: 5000,
    })
    assert.equal(runRes.ok, true)
    assert.equal(runRes.snapshot.compStates.D1.on, true)
    const ercRes = await host.callTool('schematic_erc', {})
    assert.equal(ercRes.ok, true)
    assert.equal(ercRes.count, 0)
  } finally {
    host.dispose()
  }
})
