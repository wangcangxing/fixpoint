#!/usr/bin/env node
/**
 * Unit + integration tests for the `proteus-bridge` integration:
 * - keil-proteus-bridge.mjs (root resolution, argv builders, inspect/auto via CLI boundary)
 * - keil-pipeline.mjs Proteus simulation stage (pass / firmware mismatch / skipped reasons)
 *
 * Uses temp dirs and injectable `run` / `spawnImpl` / `simulateRunner` seams;
 * never launches real Proteus windows or touches user projects.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildProteusAutoArgs,
  buildProteusBuildArgs,
  buildProteusDesignValidateArgs,
  buildProteusExportDesignArgs,
  buildProteusInspectArgs,
  buildProteusLibraryArgs,
  buildProteusSchematicViaBridge,
  buildProteusVerifyArgs,
  discoverProteusBridge,
  exportProteusDesignViaBridge,
  inspectProteusViaBridge,
  libraryProteusViaBridge,
  resolveProteusBridgeRoot,
  startProteusAuto,
  validateProteusDesignViaBridge,
  verifyProteusSchematicViaBridge,
} from '../../keil-proteus-bridge.mjs'
import { runBuildFlashPipeline } from '../../keil-pipeline.mjs'

async function makeBridgeRoot(dir) {
  const root = join(dir, 'proteus-bridge')
  await mkdir(join(root, 'src'), { recursive: true })
  await mkdir(join(root, 'driver'), { recursive: true })
  await mkdir(join(root, 'tests'), { recursive: true })
  const cliPath = join(root, 'src', 'cli.mjs')
  const driverPath = join(root, 'driver', 'proteus_driver.py')
  await writeFile(cliPath, '// fake cli\n', 'utf8')
  await writeFile(driverPath, '# fake driver\n', 'utf8')
  await writeFile(join(root, 'src', 'mcp.mjs'), '// fake mcp\n', 'utf8')
  return { root, cliPath, driverPath }
}

function makeFakeChild() {
  const child = new EventEmitter()
  child.pid = 0
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = () => {}
  return child
}

function ihexRecord(type, addr16, data) {
  const bytes = [data.length, (addr16 >> 8) & 0xff, addr16 & 0xff, type, ...data]
  const sum = bytes.reduce((acc, b) => (acc + b) & 0xff, 0)
  bytes.push((0x100 - sum) & 0xff)
  return ':' + bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join('')
}

test('resolveProteusBridgeRoot + argv builders are pure and reject missing roots', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keil-pb-root-'))
  try {
    const fake = await makeBridgeRoot(dir)
    const resolved = resolveProteusBridgeRoot(fake.root)
    assert.equal(resolved.root, fake.root)
    assert.equal(resolved.cliPath, fake.cliPath)
    assert.equal(resolved.driverPath, fake.driverPath)
    assert.equal(resolveProteusBridgeRoot(join(dir, 'nope')), null)

    assert.deepEqual(buildProteusInspectArgs({ cliPath: 'cli.mjs', project: 'a.pdsprj' }), [
      'cli.mjs',
      'inspect',
      'a.pdsprj',
      '--json',
    ])
    assert.deepEqual(
      buildProteusAutoArgs({
        cliPath: 'cli.mjs',
        project: 'a.pdsprj',
        seconds: 3,
        log: true,
        netlist: 'out.sdf',
        firmware: 'app.hex',
        mcu: 'U2',
      }),
      [
        'cli.mjs',
        'auto',
        'a.pdsprj',
        '--seconds',
        '3',
        '--json',
        '--log',
        '--netlist',
        'out.sdf',
        '--firmware',
        'app.hex',
        '--mcu',
        'U2',
      ],
    )
    const minimal = buildProteusAutoArgs({ cliPath: 'cli.mjs', project: 'a.pdsprj', seconds: 0 })
    assert.deepEqual(minimal, ['cli.mjs', 'auto', 'a.pdsprj', '--seconds', '0', '--json'])

    // Schematic compiler commands (build / verify / design validate / library).
    assert.deepEqual(
      buildProteusBuildArgs({
        cliPath: 'cli.mjs',
        design: 'rc.json',
        out: 'rc.pdsprj',
        template: 'tpl.pdsprj',
        labelFallback: false,
        title: 'RC',
        exe: 'PDS.EXE',
      }),
      [
        'cli.mjs', 'build', 'rc.json', '-o', 'rc.pdsprj', '--template', 'tpl.pdsprj',
        '--no-label-fallback', '--title', 'RC', '--exe', 'PDS.EXE', '--json',
      ],
    )
    assert.deepEqual(buildProteusBuildArgs({ cliPath: 'cli.mjs', design: 'rc.json' }), [
      'cli.mjs', 'build', 'rc.json', '--json',
    ])
    assert.deepEqual(
      buildProteusVerifyArgs({
        cliPath: 'cli.mjs',
        project: 'rc.pdsprj',
        design: 'rc.json',
        template: 'tpl.pdsprj',
        workdir: 'work',
        exe: 'PDS.EXE',
      }),
      [
        'cli.mjs', 'verify', 'rc.pdsprj', '--design', 'rc.json',
        '--template', 'tpl.pdsprj', '--workdir', 'work', '--exe', 'PDS.EXE', '--json',
      ],
    )
    assert.deepEqual(buildProteusDesignValidateArgs({ cliPath: 'cli.mjs', design: 'rc.json' }), [
      'cli.mjs', 'design', 'validate', 'rc.json', '--json',
    ])
    assert.deepEqual(buildProteusExportDesignArgs({ cliPath: 'cli.mjs', project: 'rc.pdsprj' }), [
      'cli.mjs', 'export-design', 'rc.pdsprj', '--json',
    ])
    assert.deepEqual(buildProteusExportDesignArgs({ cliPath: 'cli.mjs', project: 'rc.pdsprj', out: 'rc.json' }), [
      'cli.mjs', 'export-design', 'rc.pdsprj', '-o', 'rc.json', '--json',
    ])
    // --via-proteus goes after -o and before --json; without it argv is unchanged.
    assert.deepEqual(buildProteusExportDesignArgs({ cliPath: 'cli.mjs', project: 'rc.pdsprj', viaProteus: true }), [
      'cli.mjs', 'export-design', 'rc.pdsprj', '--via-proteus', '--json',
    ])
    assert.deepEqual(
      buildProteusExportDesignArgs({ cliPath: 'cli.mjs', project: 'rc.pdsprj', out: 'rc.json', viaProteus: true }),
      ['cli.mjs', 'export-design', 'rc.pdsprj', '-o', 'rc.json', '--via-proteus', '--json'],
    )
    assert.deepEqual(
      buildProteusExportDesignArgs({ cliPath: 'cli.mjs', project: 'rc.pdsprj', out: 'rc.json', viaProteus: false }),
      ['cli.mjs', 'export-design', 'rc.pdsprj', '-o', 'rc.json', '--json'],
    )
    assert.deepEqual(
      buildProteusLibraryArgs({ cliPath: 'cli.mjs', action: 'search', query: '80C51', limit: 5 }),
      ['cli.mjs', 'library', 'search', '80C51', '--limit', '5', '--json'],
    )
    assert.deepEqual(
      buildProteusLibraryArgs({ cliPath: 'cli.mjs', action: 'pins', device: 'BUTTON', library: 'ACTIVE' }),
      ['cli.mjs', 'library', 'pins', 'BUTTON', '--library', 'ACTIVE', '--json'],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('schematic bridge commands parse JSON, keep verify mismatch reports, and validate inputs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keil-pb-schem-'))
  try {
    const fake = await makeBridgeRoot(dir)
    const calls = []
    const runner = (stdout, exitCode = 0, stderr = '') => async (argv) => {
      calls.push(argv)
      return { exitCode, stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout), stderr }
    }

    const build = await buildProteusSchematicViaBridge({
      overrideDir: fake.root,
      design: 'rc.json',
      out: 'rc.pdsprj',
      title: 'RC',
      run: runner({ ok: true, output: 'D:/tmp/rc.pdsprj', counts: { parts: 2, nets: 2 }, warnings: [] }),
    })
    assert.equal(build.ok, true)
    assert.equal(build.linked, true)
    assert.equal(build.root, fake.root)
    assert.equal(build.output, 'D:/tmp/rc.pdsprj')
    assert.deepEqual(calls.at(-1).slice(2), ['build', 'rc.json', '-o', 'rc.pdsprj', '--title', 'RC', '--json'])

    const buildError = await buildProteusSchematicViaBridge({
      overrideDir: fake.root,
      design: 'bad.json',
      run: runner('', 1, '{"error":"未知器件位号: U9"}'),
    })
    assert.equal(buildError.ok, false)
    assert.equal(buildError.code, 'BUILD_FAILED')
    assert.equal(buildError.error, '未知器件位号: U9')

    // verify exits 1 on a connectivity mismatch but still prints a full report on stdout.
    const mismatch = {
      ok: false,
      project: 'D:/tmp/rc.pdsprj',
      design: 'D:/tmp/rc.json',
      comparison: {
        summary: { partsExpected: 2, partsFound: 2, netsExpected: 2, netsMatched: 1, pinsExpected: 4, pinsMatched: 3 },
        failures: [{ net: 'OUT', reason: 'open', missingPins: [], splitAcross: [], extraConnections: [] }],
      },
    }
    const verifiedBad = await verifyProteusSchematicViaBridge({
      overrideDir: fake.root,
      project: 'rc.pdsprj',
      design: 'rc.json',
      run: runner(mismatch, 1),
    })
    assert.equal(verifiedBad.ok, false)
    assert.equal(verifiedBad.code, undefined)
    assert.equal(verifiedBad.comparison.summary.netsMatched, 1)
    assert.equal(verifiedBad.comparison.failures[0].reason, 'open')
    assert.deepEqual(calls.at(-1).slice(2), ['verify', 'rc.pdsprj', '--design', 'rc.json', '--json'])

    const verifiedGood = await verifyProteusSchematicViaBridge({
      overrideDir: fake.root,
      project: 'rc.pdsprj',
      design: 'rc.json',
      run: runner({ ok: true, comparison: { summary: { netsMatched: 2 }, failures: [] } }),
    })
    assert.equal(verifiedGood.ok, true)
    assert.equal(verifiedGood.comparison.summary.netsMatched, 2)

    const validated = await validateProteusDesignViaBridge({
      overrideDir: fake.root,
      design: 'rc.json',
      run: runner({ ok: true, stats: { parts: 2, nets: 2, terminals: 0, pins: 4 } }),
    })
    assert.equal(validated.ok, true)
    assert.equal(validated.stats.parts, 2)

    const found = await libraryProteusViaBridge({
      overrideDir: fake.root,
      action: 'search',
      query: '80C51',
      limit: 3,
      run: runner({ ok: true, count: 1, devices: [{ name: '80C51', library: '80C51' }] }),
    })
    assert.equal(found.ok, true)
    assert.equal(found.count, 1)
    const pins = await libraryProteusViaBridge({
      overrideDir: fake.root,
      action: 'pins',
      device: 'BUTTON',
      library: 'ACTIVE',
      run: runner({ ok: true, device: 'BUTTON', pins: [{ name: '1' }, { name: '2' }] }),
    })
    assert.equal(pins.pins.length, 2)

    const exported = await exportProteusDesignViaBridge({
      overrideDir: fake.root,
      project: 'rc.pdsprj',
      run: runner({
        ok: true,
        project: 'D:/tmp/rc.pdsprj',
        design: { schema: 'proteus811.design.v1', parts: [{ ref: 'R1', device: 'RES' }], nets: [], terminals: [] },
        stats: { parts: 1, nets: 0, terminals: 0 },
        layout: { units: 'native', parts: [] },
        warnings: [],
      }),
    })
    assert.equal(exported.ok, true)
    assert.equal(exported.stats.parts, 1)
    assert.equal(exported.design.schema, 'proteus811.design.v1')
    assert.deepEqual(calls.at(-1).slice(2), ['export-design', 'rc.pdsprj', '--json'])

    // --via-proteus: connectivity-only design JSON exported from the native SDF netlist.
    const exportedViaSdf = await exportProteusDesignViaBridge({
      overrideDir: fake.root,
      project: 'opaque.pdsprj',
      viaProteus: true,
      run: runner({
        ok: true,
        source: 'sdf-netlist',
        project: 'D:/tmp/opaque.pdsprj',
        design: { schema: 'proteus811.design.v1', title: 'opaque', parts: [{ ref: 'R1', device: 'RES' }], nets: [], terminals: [] },
        stats: { parts: 1, nets: 0, terminals: 0, pins: 1 },
        layout: null,
        warnings: ['SDF 缺少器件库信息'],
      }),
    })
    assert.equal(exportedViaSdf.ok, true)
    assert.equal(exportedViaSdf.source, 'sdf-netlist')
    assert.equal(exportedViaSdf.layout, null)
    assert.equal(exportedViaSdf.warnings.length, 1)
    assert.deepEqual(calls.at(-1).slice(2), ['export-design', 'opaque.pdsprj', '--via-proteus', '--json'])

    // A sheet that cannot be decoded must say so and point at image understanding.
    const unreadable = await exportProteusDesignViaBridge({
      overrideDir: fake.root,
      project: 'board.pdsprj',
      run: runner('', 1, JSON.stringify({
        ok: false,
        error: '无法离线读取原理图: Overlapping recognized object records',
        code: 'PROJECT_UNREADABLE',
        fallback: 'image',
        fallbackHint: '请转向图片理解：截图后粘贴到聊天。',
      })),
    })
    assert.equal(unreadable.ok, false)
    assert.equal(unreadable.code, 'PROJECT_UNREADABLE')
    assert.equal(unreadable.fallback, 'image')
    assert.equal(unreadable.fallbackHint, '请转向图片理解：截图后粘贴到聊天。')
    assert.equal(unreadable.nextStep, 'image-understanding')
    assert.match(unreadable.instruction, /图片理解/)
    assert.deepEqual(calls.at(-1).slice(2), ['export-design', 'board.pdsprj', '--json'])

    // With viaProteus, a final failure still carries fallback:image + the same
    // switch instruction, and the optional sdfError from the bridge is passed through.
    const viaUnreadable = await exportProteusDesignViaBridge({
      overrideDir: fake.root,
      project: 'board.pdsprj',
      viaProteus: true,
      run: runner('', 1, JSON.stringify({
        ok: false,
        error: '无法离线读取原理图: Overlapping recognized object records；SDF 后备失败: 启动 Proteus 超时',
        code: 'PROJECT_UNREADABLE',
        fallback: 'image',
        fallbackHint: '请转向图片理解：截图后粘贴到聊天。',
        sdfError: '启动 Proteus 超时',
      })),
    })
    assert.equal(viaUnreadable.ok, false)
    assert.equal(viaUnreadable.code, 'PROJECT_UNREADABLE')
    assert.equal(viaUnreadable.fallback, 'image')
    assert.equal(viaUnreadable.sdfError, '启动 Proteus 超时')
    assert.equal(viaUnreadable.nextStep, 'image-understanding')
    assert.equal(viaUnreadable.instruction, unreadable.instruction)
    assert.deepEqual(calls.at(-1).slice(2), ['export-design', 'board.pdsprj', '--via-proteus', '--json'])

    // A missing project is not an image-fallback case.
    const missingProject = await exportProteusDesignViaBridge({
      overrideDir: fake.root,
      project: 'missing.pdsprj',
      run: runner('', 1, JSON.stringify({ ok: false, error: '工程文件不存在: missing.pdsprj', code: 'PROJECT_NOT_FOUND' })),
    })
    assert.equal(missingProject.ok, false)
    assert.equal(missingProject.code, 'PROJECT_NOT_FOUND')
    assert.equal(missingProject.fallback, undefined)
    assert.equal(missingProject.instruction, undefined)

    // Input guards never call the CLI.
    const before = calls.length
    assert.equal((await buildProteusSchematicViaBridge({ overrideDir: fake.root, design: '  ', run: runner({}) })).code, 'INVALID_INPUT')
    assert.equal((await verifyProteusSchematicViaBridge({ overrideDir: fake.root, project: 'a.pdsprj', run: runner({}) })).code, 'INVALID_INPUT')
    assert.equal((await validateProteusDesignViaBridge({ overrideDir: fake.root, run: runner({}) })).code, 'INVALID_INPUT')
    assert.equal((await libraryProteusViaBridge({ overrideDir: fake.root, action: 'nope', run: runner({}) })).code, 'INVALID_INPUT')
    assert.equal((await libraryProteusViaBridge({ overrideDir: fake.root, action: 'search', run: runner({}) })).code, 'INVALID_INPUT')
    assert.equal((await libraryProteusViaBridge({ overrideDir: fake.root, action: 'pins', run: runner({}) })).code, 'INVALID_INPUT')
    assert.equal((await exportProteusDesignViaBridge({ overrideDir: fake.root, project: ' ', run: runner({}) })).code, 'INVALID_INPUT')
    assert.equal(calls.length, before)

    const missing = await buildProteusSchematicViaBridge({
      overrideDir: join(dir, 'nope'),
      design: 'rc.json',
      run: runner({}),
    })
    assert.equal(missing.ok, false)
    assert.equal(missing.code, 'BRIDGE_UNAVAILABLE')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('discoverProteusBridge reports link + pds/python availability; inspect parses JSON and surfaces CLI errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keil-pb-inspect-'))
  try {
    const fake = await makeBridgeRoot(dir)
    const pds = join(dir, 'PDS.EXE')
    await writeFile(pds, 'fake pds', 'utf8')
    const calls = []
    const fakeRun = async (argv) => {
      calls.push(argv)
      if (argv.includes('-c')) return { exitCode: 0, stdout: '', stderr: '' }
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    const info = await discoverProteusBridge({ overrideDir: fake.root, run: fakeRun, explicitPdsPath: pds })
    assert.equal(info.linked, true)
    assert.equal(info.root, fake.root)
    assert.equal(info.hasMcp, true)
    assert.equal(info.pdsAvailable, true)
    assert.equal(info.pdsPath, pds)
    assert.equal(info.python, 'python')

    const inspectRun = async (argv) => {
      assert.deepEqual(argv.slice(1), [fake.cliPath, 'inspect', 'board.pdsprj', '--json'])
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          filePath: 'board.pdsprj',
          format: 'pdsprj-zip',
          clock: '12000000',
          programFile: 'led.hex',
          mcus: [{ component: 'U1', device: 'AT89C51' }],
        }),
        stderr: '',
      }
    }
    const okRes = await inspectProteusViaBridge({ overrideDir: fake.root, project: 'board.pdsprj', run: inspectRun })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.linked, true)
    assert.equal(okRes.clock, '12000000')
    assert.equal(okRes.mcus[0].component, 'U1')

    const errRes = await inspectProteusViaBridge({
      overrideDir: fake.root,
      project: 'bad.pdsprj',
      run: async () => ({ exitCode: 1, stdout: '', stderr: '{"error":"不是有效的 .pdsprj 工程文件"}\n' }),
    })
    assert.equal(errRes.ok, false)
    assert.equal(errRes.code, 'INSPECT_FAILED')
    assert.match(errRes.error, /不是有效的 \.pdsprj/)

    const missing = await inspectProteusViaBridge({ overrideDir: join(dir, 'nope'), project: 'x.pdsprj' })
    assert.equal(missing.ok, false)
    assert.equal(missing.code, 'BRIDGE_UNAVAILABLE')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('startProteusAuto spawns CLI, parses result, propagates stderr error, and supports cancel', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keil-pb-auto-'))
  try {
    const fake = await makeBridgeRoot(dir)

    // 1) success
    let captured = null
    let child = null
    const okTask = startProteusAuto({
      overrideDir: fake.root,
      project: 'D:\\sim\\board.pdsprj',
      seconds: 2,
      log: true,
      netlist: 'D:\\out\\net.sdf',
      firmware: 'D:\\fw\\app.hex',
      mcu: 'U1',
      spawnImpl: (cmd, args, opts) => {
        captured = { cmd, args, opts }
        child = makeFakeChild()
        return child
      },
    })
    const resultPayload = {
      ok: true,
      exit_code: 0,
      firmware: { ref: 'U1', property: 'PROGRAM', path: 'D:\\fw\\app.hex', applied: true, in_netlist: true },
      simulation: { started: true, stopped: true, ran_wall_seconds: 2 },
      log: { count: 1, lines: ['Loading HEX file'] },
      netlist: { path: 'D:\\out\\net.sdf', parts: 11, nets: 41, bytes: 2733 },
    }
    child.stdout.emit('data', Buffer.from(JSON.stringify(resultPayload)))
    child.emit('close', 0)
    const okOutcome = await okTask.done
    assert.equal(okOutcome.ok, true)
    assert.equal(okOutcome.result.log.count, 1)
    assert.equal(okOutcome.result.netlist.parts, 11)
    assert.equal(captured.cmd, process.execPath)
    assert.equal(captured.args[0], fake.cliPath)
    assert.deepEqual(captured.args.slice(1, 5), ['auto', 'D:\\sim\\board.pdsprj', '--seconds', '2'])
    assert.ok(captured.args.includes('--log'))
    assert.ok(captured.args.includes('--firmware'))
    assert.equal(captured.opts.cwd, fake.root)

    // 2) CLI failure -> error parsed from stderr JSON
    let failChild = null
    const failTask = startProteusAuto({
      overrideDir: fake.root,
      project: 'bad.pdsprj',
      spawnImpl: () => {
        failChild = makeFakeChild()
        return failChild
      },
    })
    failChild.stderr.emit('data', Buffer.from('{"error":"不是有效的 .pdsprj 工程（缺少 ZIP 头）"}\n'))
    failChild.emit('close', 1)
    const failOutcome = await failTask.done
    assert.equal(failOutcome.ok, false)
    assert.equal(failOutcome.exitCode, 1)
    assert.match(failOutcome.error, /缺少 ZIP 头/)

    // 3) cancel resolves with cancelled flag
    let cancelChild = null
    const cancelTask = startProteusAuto({
      overrideDir: fake.root,
      project: 'board.pdsprj',
      spawnImpl: () => {
        cancelChild = makeFakeChild()
        return cancelChild
      },
    })
    cancelTask.cancel()
    cancelChild.emit('close', 0)
    const cancelOutcome = await cancelTask.done
    assert.equal(cancelOutcome.ok, false)
    assert.equal(cancelOutcome.cancelled, true)

    // 4) missing bridge -> clean error, no spawn
    const missingTask = startProteusAuto({ overrideDir: join(dir, 'nope'), project: 'board.pdsprj' })
    const missingOutcome = await missingTask.done
    assert.equal(missingOutcome.ok, false)
    assert.equal(missingOutcome.code, 'BRIDGE_UNAVAILABLE')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('real proteus-bridge sibling link: inspect rejects a non-ZIP file through the actual CLI', async (t) => {
  const resolved = resolveProteusBridgeRoot()
  if (!resolved) {
    t.skip('proteus-bridge not present beside workspace')
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'keil-pb-real-'))
  try {
    const bad = join(dir, 'not-a-zip.pdsprj')
    await writeFile(bad, '<PROJECT/>', 'utf8')
    const res = await inspectProteusViaBridge({ project: bad })
    assert.equal(res.ok, false)
    assert.equal(res.code, 'INSPECT_FAILED')
    assert.match(res.error, /ZIP|pdsprj/i)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('real proteus-bridge sibling link: offline design validate + build produce a ZIP .pdsprj through the actual CLI', async (t) => {
  const resolved = resolveProteusBridgeRoot()
  if (!resolved) {
    t.skip('proteus-bridge not present beside workspace')
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'keil-pb-real-schem-'))
  try {
    const design = join(dir, 'rc.json')
    const out = join(dir, 'rc.pdsprj')
    await writeFile(
      design,
      JSON.stringify({
        schema: 'proteus811.design.v1',
        title: 'RC low-pass',
        parts: [
          { ref: 'R1', device: 'RES', value: '2.2k', library: 'DEVICE' },
          { ref: 'C1', device: 'CAP', value: '100n', library: 'DEVICE' },
        ],
        nets: [
          { name: 'OUT', pins: ['R1.2', 'C1.1'], style: 'wire' },
          { name: 'RET', pins: ['C1.2', 'R1.1'], style: 'label' },
        ],
      }),
      'utf8',
    )
    const validated = await validateProteusDesignViaBridge({ design })
    if (!validated.ok && /Python|python/i.test(validated.error || '')) {
      t.skip('Python 3.10+ not available for the schematic compiler')
      return
    }
    assert.equal(validated.ok, true, validated.error)
    assert.equal(validated.stats.parts, 2)
    assert.equal(validated.stats.nets, 2)

    const built = await buildProteusSchematicViaBridge({ design, out })
    assert.equal(built.ok, true, built.error)
    assert.equal(built.output, out)
    assert.equal(built.counts.parts, 2)
    assert.equal(built.counts.nets, 2)
    const bytes = await readFile(out)
    assert.equal(bytes.subarray(0, 4).toString('binary'), 'PK\x03\x04')
    // Reserved power names are surfaced as warnings (here there are none).
    assert.deepEqual(built.warnings, [])

    // Reverse conversion: the built project reads back into a buildable design.
    const designOut = join(dir, 'rc-export.json')
    const exported = await exportProteusDesignViaBridge({ project: out, out: designOut })
    assert.equal(exported.ok, true, exported.error)
    assert.equal(exported.stats.parts, 2)
    assert.equal(exported.stats.nets, 2)
    assert.equal(exported.stats.terminals, 0)
    const roundtrip = JSON.parse(await readFile(designOut, 'utf8'))
    assert.equal(roundtrip.schema, 'proteus811.design.v1')
    assert.equal(roundtrip.parts.length, 2)
    assert.equal(roundtrip.nets.length, 2)
    const ret = roundtrip.nets.find((n) => n.name === 'RET')
    assert.equal(ret.style, 'label')
    assert.deepEqual(ret.pins.slice().sort(), ['C1.2', 'R1.1'])

    // An undecodable file must report fallback=image + switch instruction.
    const bad = join(dir, 'undecodable.pdsprj')
    await writeFile(bad, 'not a real proteus project', 'utf8')
    const fallback = await exportProteusDesignViaBridge({ project: bad })
    assert.equal(fallback.ok, false)
    assert.equal(fallback.code, 'PROJECT_UNREADABLE')
    assert.equal(fallback.fallback, 'image')
    assert.equal(fallback.nextStep, 'image-understanding')
    assert.match(fallback.instruction, /图片理解/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('keil-pipeline: Proteus simulation stage passes with firmware/log/netlist, fails on netlist mismatch, and skips cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keil-pipe-proteus-'))
  const prevUv4 = process.env.KEIL_UV4_PATH
  try {
    const flasherDir = join(dir, 'fake-flasher')
    const cliDir = join(flasherDir, 'src', 'cli')
    const objDir = join(dir, 'Objects')
    await mkdir(cliDir, { recursive: true })
    await mkdir(objDir, { recursive: true })
    const hexFile = join(objDir, 'app.hex')
    await writeFile(hexFile, `${ihexRecord(0x00, 0, [0x11, 0x22, 0x33, 0x44])}\n:00000001FF\n`, 'utf8')
    const uvproj = join(dir, 'app.uvproj')
    await writeFile(
      uvproj,
      '<Project><Targets><Target><TargetName>Target 1</TargetName><TargetOption><TargetCommonOption><Device>AT89C51</Device><OutputName>app</OutputName><CreateHexFile>1</CreateHexFile></TargetCommonOption></TargetOption></Target></Targets></Project>',
      'utf8',
    )
    const simProj = join(dir, 'board.pdsprj')
    await writeFile(simProj, 'PK\x03\x04placeholder', 'utf8')
    const fakeCli = join(cliDir, 'flasher-cli.js')
    await writeFile(
      fakeCli,
      [
        "const argv = process.argv.slice(2);",
        "if (argv[0] === 'list-modes') { console.log(JSON.stringify([{ mode: 'c51', capabilities: { flash: true, read: false } }])); process.exit(0); }",
        "if (argv[0] === 'flash') { console.log('[progress 100%] ok'); process.exit(0); }",
        'process.exit(0);',
        '',
      ].join('\n'),
      'utf8',
    )
    process.env.KEIL_UV4_PATH = join(dir, 'UV4.exe')

    // 1) pass
    let simArgs = null
    const events = []
    const passReport = await runBuildFlashPipeline({
      project: uvproj,
      mode: 'c51',
      port: 'COM3',
      overrideDir: flasherDir,
      dryRun: false,
      skipBuild: true,
      verify: false,
      proteus: simProj,
      proteusSeconds: 2,
      proteusNetlist: 'D:\\out\\chain.sdf',
      send: (event) => events.push(event),
      simulateRunner: (opts) => {
        simArgs = opts
        return {
          cancel() {},
          done: Promise.resolve({
            ok: true,
            exitCode: 0,
            result: {
              ok: true,
              exit_code: 0,
              firmware: { ref: 'U1', property: 'PROGRAM', path: opts.firmware, applied: true, in_netlist: true },
              simulation: { started: true, stopped: true, ran_wall_seconds: opts.seconds },
              log: { count: 2, lines: ['Loading HEX file', 'Read total of 4 bytes'] },
              netlist: { path: 'D:\\out\\chain.sdf', parts: 11, nets: 41, bytes: 2733 },
              warnings: [],
              errors: [],
            },
          }),
        }
      },
    })
    assert.equal(passReport.ok, true)
    assert.equal(simArgs.project, simProj)
    assert.equal(simArgs.seconds, 2)
    assert.equal(simArgs.log, true)
    assert.equal(simArgs.firmware, hexFile)
    assert.equal(simArgs.netlist, 'D:\\out\\chain.sdf')
    assert.equal(simArgs.mcu, 'U1')
    assert.equal(passReport.stages.simulate.ok, true)
    assert.equal(passReport.stages.simulate.status, 'passed')
    assert.equal(passReport.stages.simulate.firmware.inNetlist, true)
    assert.equal(passReport.stages.simulate.log.count, 2)
    assert.equal(passReport.stages.simulate.netlist.parts, 11)
    assert.match(passReport.reportMarkdown, /## 7\. Proteus Simulation/)
    assert.match(passReport.reportMarkdown, /11 parts \/ 41 nets/)
    assert.match(passReport.reportMarkdown, /Loading HEX file/)
    assert.ok(events.some((e) => e.stage === 'simulate' && e.status === 'running'))
    assert.ok(events.some((e) => e.stage === 'simulate' && e.status === 'ok'))

    // 2) firmware binding not reflected in netlist -> stage fails, overall FAIL
    const badReport = await runBuildFlashPipeline({
      project: uvproj,
      mode: 'c51',
      port: 'COM3',
      overrideDir: flasherDir,
      dryRun: false,
      skipBuild: true,
      verify: false,
      proteus: simProj,
      proteusSeconds: 1,
      simulateRunner: () => ({
        cancel() {},
        done: Promise.resolve({
          ok: true,
          exitCode: 0,
          result: {
            ok: true,
            firmware: { ref: 'U1', property: 'PROGRAM', path: hexFile, applied: true, in_netlist: false },
            simulation: { started: true, stopped: true, ran_wall_seconds: 1 },
            log: { count: 0, lines: [] },
            warnings: [],
            errors: [],
          },
        }),
      }),
    })
    assert.equal(badReport.ok, false)
    assert.equal(badReport.stages.simulate.ok, false)
    assert.equal(badReport.stages.simulate.status, 'failed')
    assert.match(badReport.stages.simulate.error, /网表回读不一致/)
    assert.match(badReport.reportMarkdown, /FAIL/)

    // 3) dry-run with proteus project -> skipped(dry-run), overall still passes
    const dryReport = await runBuildFlashPipeline({
      project: uvproj,
      mode: 'c51',
      port: 'COM3',
      overrideDir: flasherDir,
      dryRun: true,
      proteus: simProj,
    })
    assert.equal(dryReport.ok, true)
    assert.equal(dryReport.stages.simulate.status, 'skipped')
    assert.equal(dryReport.stages.simulate.reason, 'dry-run')

    // 4) no proteus project -> skipped(no-proteus-project)
    const noProjReport = await runBuildFlashPipeline({
      project: uvproj,
      mode: 'c51',
      port: 'COM3',
      overrideDir: flasherDir,
      dryRun: true,
    })
    assert.equal(noProjReport.stages.simulate.status, 'skipped')
    assert.equal(noProjReport.stages.simulate.reason, 'no-proteus-project')
  } finally {
    if (prevUv4 === undefined) delete process.env.KEIL_UV4_PATH
    else process.env.KEIL_UV4_PATH = prevUv4
    await rm(dir, { recursive: true, force: true })
  }
})
