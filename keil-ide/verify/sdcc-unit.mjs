#!/usr/bin/env node
/**
 * Unit tests for keil-sdcc.mjs and keil-compiler.mjs
 * (pure Node, mock runner seam, no SDCC or Keil binary required).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildSdccArgs,
  buildWithSdcc,
  discoverSdcc,
  parseMemorySizeBytes,
  parseSdccLog,
} from '../../keil-sdcc.mjs'
import {
  COMPILER_ADAPTERS,
  compileProject,
  getCompilerAdapter,
  inspectAllCompilers,
} from '../../keil-compiler.mjs'
import { c51ProjectXml } from '../../keil-project.mjs'

test('parseMemorySizeBytes converts hex and decimal positive sizes and rejects invalid inputs', () => {
  assert.equal(parseMemorySizeBytes('0x100'), 256)
  assert.equal(parseMemorySizeBytes('0x2000'), 8192)
  assert.equal(parseMemorySizeBytes('4096'), 4096)
  assert.equal(parseMemorySizeBytes(128), 128)
  assert.equal(parseMemorySizeBytes('0x0'), null)
  assert.equal(parseMemorySizeBytes(0), null)
  assert.equal(parseMemorySizeBytes(-1), null)
  assert.equal(parseMemorySizeBytes(''), null)
  assert.equal(parseMemorySizeBytes('not-a-number'), null)
})

test('buildSdccArgs constructs -mmcs51, model, memory flags, includes, defines, and .ihx output', () => {
  const args = buildSdccArgs({
    sources: ['src/main.c'],
    outputDir: 'Objects',
    outputName: 'blink',
    model: 'large',
    iramSize: '0x100',
    xramSize: '0x2000',
    codeSize: '0x10000',
    includePaths: ['inc', ''],
    defines: ['FOSC=24000000UL', 'USE_UART'],
    extraFlags: ['--opt-code-size'],
  })
  assert.deepEqual(args, [
    '-mmcs51',
    '--model-large',
    '--iram-size', '256',
    '--xram-size', '8192',
    '--code-size', '65536',
    '-I', 'inc',
    '-D', 'FOSC=24000000UL',
    '-D', 'USE_UART',
    '--opt-code-size',
    '-o', join('Objects', 'blink.ihx'),
    'src/main.c',
  ])

  const compileOnlyArgs = buildSdccArgs({
    sources: ['a.c'],
    model: 'invalid-model',
    compileOnly: true,
    outputFile: 'Objects/a.rel',
  })
  assert.deepEqual(compileOnlyArgs, ['-mmcs51', '--model-small', '-c', '-o', 'Objects/a.rel', 'a.c'])
})

test('parseSdccLog normalizes SDCC compiler and ASlink diagnostics', () => {
  const log = [
    'compiling main.c...',
    'main.c:12: syntax error: token -> \';\' ; column 10',
    'D:\\proj\\uart.c:45: error 20: Undefined identifier \'S2CON\'',
    'D:\\proj\\uart.c:52: warning 110: conditional flow changed by optimizer',
    '?ASlink-Warning-Undefined Global \'_helper\' referenced by module \'main\'',
    '?ASlink-Error-Could not get 128 consecutive bytes in internal RAM for area DSEG.',
  ].join('\n')

  const parsed = parseSdccLog(log)
  assert.deepEqual(parsed.translated, ['main.c'])
  assert.equal(parsed.errors.length, 3)
  assert.equal(parsed.warnings.length, 2)

  assert.deepEqual(parsed.errors[0], {
    file: 'main.c',
    line: 12,
    column: null,
    severity: 'error',
    code: 'SYNTAX',
    message: 'token -> \';\' ; column 10',
  })
  assert.deepEqual(parsed.errors[1], {
    file: 'D:\\proj\\uart.c',
    line: 45,
    column: null,
    severity: 'error',
    code: '20',
    message: 'Undefined identifier \'S2CON\'',
  })
  assert.deepEqual(parsed.warnings[0], {
    file: 'D:\\proj\\uart.c',
    line: 52,
    column: null,
    severity: 'warning',
    code: '110',
    message: 'conditional flow changed by optimizer',
  })
  assert.deepEqual(parsed.warnings[1], {
    file: null,
    line: null,
    column: null,
    severity: 'warning',
    code: 'ASlink',
    message: 'Undefined Global \'_helper\' referenced by module \'main\'',
  })
  assert.deepEqual(parsed.errors[2], {
    file: null,
    line: null,
    column: null,
    severity: 'error',
    code: 'ASlink',
    message: 'Could not get 128 consecutive bytes in internal RAM for area DSEG.',
  })
})

test('discoverSdcc resolves config, env, PATH, and handles missing binary without throwing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keil-sdcc-disc-'))
  const prevEnv = process.env.KEIL_SDCC_PATH
  try {
    const fakeSdcc = join(dir, 'sdcc.exe')
    await writeFile(fakeSdcc, '', 'utf8')

    const mockRun = async (argv) => {
      if (argv[0] === fakeSdcc && argv[1] === '--version') {
        return { exitCode: 0, stdout: 'SDCC : mcs51/z80/z180 4.4.0 #14620 (MINGW64)\n', stderr: '' }
      }
      if ((argv[0] === 'where.exe' || argv[0] === 'which') && argv[1] === 'sdcc') {
        return { exitCode: 0, stdout: `${fakeSdcc}\r\n`, stderr: '' }
      }
      return { exitCode: 1, stdout: '', stderr: '' }
    }

    const fromConfig = await discoverSdcc(mockRun, fakeSdcc)
    assert.equal(fromConfig.status, 'ok')
    assert.equal(fromConfig.source, 'config')
    assert.equal(fromConfig.sdccPath, fakeSdcc)
    assert.equal(fromConfig.version, '4.4.0')

    process.env.KEIL_SDCC_PATH = fakeSdcc
    const fromEnv = await discoverSdcc(mockRun, '')
    assert.equal(fromEnv.status, 'ok')
    assert.equal(fromEnv.source, 'env:KEIL_SDCC_PATH')
    delete process.env.KEIL_SDCC_PATH

    const fromPath = await discoverSdcc(mockRun, '')
    assert.equal(fromPath.status, 'ok')
    assert.equal(fromPath.source, 'path')

    const blockedRun = async () => { throw new Error('spawn EPERM') }
    const missing = await discoverSdcc(blockedRun, join(dir, 'missing-sdcc.exe'))
    assert.equal(missing.sdccPath, '')
    assert.equal(missing.status, 'sdcc-not-found')
    assert.ok(missing.tried.includes(join(dir, 'missing-sdcc.exe')))
  } finally {
    if (prevEnv === undefined) delete process.env.KEIL_SDCC_PATH
    else process.env.KEIL_SDCC_PATH = prevEnv
    await rm(dir, { recursive: true, force: true })
  }
})

test('buildWithSdcc compiles .uvproj, skips STARTUP.A51, aligns .ihx -> .hex, and reports errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keil-sdcc-build-'))
  try {
    const fakeSdcc = join(dir, 'sdcc.exe')
    await writeFile(fakeSdcc, '', 'utf8')
    const mainC = join(dir, 'main.c')
    const startupA51 = join(dir, 'STARTUP.A51')
    const uvproj = join(dir, 'app.uvproj')
    await writeFile(mainC, 'void main(void) { while (1) {} }\n', 'utf8')
    await writeFile(startupA51, 'END\n', 'utf8')
    await writeFile(
      uvproj,
      c51ProjectXml({
        outputName: 'app',
        files: [
          { name: 'STARTUP.A51', fileType: 2 },
          { name: 'main.c', fileType: 1 },
        ],
      }),
      'utf8',
    )

    const recordedCalls = []
    const okRun = async (argv) => {
      recordedCalls.push(argv)
      if (argv[1] === '--version') {
        return { exitCode: 0, stdout: 'SDCC : mcs51 4.4.0\n', stderr: '' }
      }
      const outIdx = argv.indexOf('-o')
      if (outIdx !== -1 && argv[outIdx + 1]) {
        await writeFile(argv[outIdx + 1], ':00000001FF\n', 'utf8')
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    const res = await buildWithSdcc(okRun, {
      project: uvproj,
      sdccPath: fakeSdcc,
    })

    assert.equal(res.exitCode, 0)
    assert.equal(res.status, 'ok')
    assert.equal(res.ok, true)
    assert.equal(res.compiler, 'sdcc')
    assert.deepEqual(res.skipped, ['STARTUP.A51'])
    assert.deepEqual(res.translated, ['main.c'])
    assert.equal(res.errorCount, 0)
    assert.equal(res.warningCount, 0)
    assert.equal(res.hexPath, join(dir, 'Objects', 'app.hex'))
    assert.equal(await readFile(res.hexPath, 'utf8'), ':00000001FF\n')
    const compileCmd = recordedCalls.find((argv) => argv.includes('-mmcs51'))
    assert.ok(compileCmd)
    assert.ok(compileCmd.includes('--iram-size'))
    assert.ok(compileCmd.includes('--code-size'))
    assert.ok(!compileCmd.some((a) => a.includes('STARTUP.A51')))

    // Multi-file C compilation (-c -> .rel -> link) + error propagation
    const helperC = join(dir, 'helper.c')
    await writeFile(helperC, 'void helper(void) {}\n', 'utf8')
    const failRun = async (argv) => {
      if (argv[1] === '--version') return { exitCode: 0, stdout: 'SDCC : mcs51 4.4.0\n', stderr: '' }
      if (argv.includes('-c') && argv.some((a) => a.endsWith('helper.c'))) {
        return { exitCode: 1, stdout: '', stderr: `${helperC}:3: error 103: syntax error` }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    const failRes = await buildWithSdcc(failRun, {
      sources: [mainC, helperC, startupA51],
      outputDir: join(dir, 'Objects'),
      outputName: 'multi',
      sdccPath: fakeSdcc,
    })
    assert.equal(failRes.exitCode, 1)
    assert.equal(failRes.status, 'errors')
    assert.equal(failRes.ok, false)
    assert.equal(failRes.errorCount, 1)
    assert.equal(failRes.errors[0].code, '103')
    assert.deepEqual(failRes.skipped, ['STARTUP.A51'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('keil-compiler.mjs abstracts adapters, inspects both compilers, and handles auto fallback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keil-compiler-'))
  try {
    const fakeSdcc = join(dir, 'sdcc.exe')
    const mainC = join(dir, 'main.c')
    await writeFile(fakeSdcc, '', 'utf8')
    await writeFile(mainC, 'void main(void) {}\n', 'utf8')

    assert.ok(COMPILER_ADAPTERS.keil)
    assert.ok(COMPILER_ADAPTERS.sdcc)
    assert.equal(getCompilerAdapter('KEIL')?.id, 'keil')
    assert.equal(getCompilerAdapter('sdcc')?.id, 'sdcc')
    assert.equal(getCompilerAdapter('unknown'), null)

    const mockRun = async (argv) => {
      if (argv[0] === fakeSdcc && argv[1] === '--version') {
        return { exitCode: 0, stdout: 'SDCC : mcs51 4.4.0\n', stderr: '' }
      }
      if (argv.includes('-mmcs51')) {
        const outIdx = argv.indexOf('-o')
        if (outIdx !== -1) await writeFile(argv[outIdx + 1], ':00000001FF\n', 'utf8')
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      throw new Error('blocked')
    }

    const inspected = await inspectAllCompilers(mockRun, { sdccPath: fakeSdcc })
    assert.equal(inspected.sdcc.available, true)
    assert.equal(inspected.sdcc.version, '4.4.0')
    assert.equal(typeof inspected.keil.status, 'string')
    assert.ok(Array.isArray(inspected.keil.tried))

    const sdccBuild = await compileProject(mockRun, {
      compiler: 'sdcc',
      sources: [mainC],
      outputDir: join(dir, 'Objects'),
      outputName: 'demo',
      sdccPath: fakeSdcc,
    })
    assert.equal(sdccBuild.ok, true)
    assert.equal(sdccBuild.compiler, 'sdcc')
    const hexStat = await stat(sdccBuild.hexPath)
    assert.ok(hexStat.isFile())

    await assert.rejects(
      () => compileProject(mockRun, { compiler: 'keil', project: join(dir, 'missing.uvproj') }),
      /project file not found/,
    )

    await assert.rejects(
      () => compileProject(mockRun, { compiler: 'bogus', project: 'x.uvproj' }),
      /Unsupported compiler adapter/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
