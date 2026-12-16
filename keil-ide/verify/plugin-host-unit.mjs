#!/usr/bin/env node
/** Unit + HTTP tests for the DSH/Cordis-style plugin host and built-in plugins. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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

test('built-in plugins register seven tools and honour config overrides', async () => {
  const host = createPluginHost({
    plugins: BUILTIN_PLUGINS,
    config: {
      'keil-c51-lint': { maxDiagnostics: 1 },
      'keil-timer-calc': { defaultTimerFoscMHz: 11.0592 },
    },
  })
  assert.deepEqual(host.listPlugins().map((plugin) => plugin.status), [
    'active', 'active', 'active', 'active', 'active', 'active',
  ])
  assert.deepEqual(host.listTools().map((tool) => tool.name), [
    'keil_build',
    'keil_doctor',
    'keil_lint_c51',
    'keil_memory_map',
    'keil_timer_calc',
    'keil_sfr_lookup',
    'keil_pipeline_run',
  ])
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
    assert.equal(list.counts.plugins, 6)
    assert.equal(list.counts.active, 6)
    assert.equal(list.counts.tools, 7)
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
})
