#!/usr/bin/env node
/**
 * Unit tests for devices/enhanced-8051.json and extensible JSON device loading
 * in keil-devices.mjs (pure Node, no Keil UV4.cdb required).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BUILTIN_DEVICES_DIR,
  deviceProjectFields,
  headerSfrNames,
  loadDeviceLibrary,
  readDeviceHeader,
  resolveJsonDeviceDirs,
  synthesizeHeaderText,
} from '../../keil-devices.mjs'
import { lookupSfr, parseSfrHeader } from '../../keil-sfr-lookup.mjs'

const EXPECTED_ENHANCED_PARTS = [
  'STC8H8K64U',
  'STC8H1K08',
  'STC8G1K08',
  'STC8A8K64S4A12',
  'STC8F2K08S2',
  'STC15W4K56S4',
  'STC15F2K60S2',
  'STC15W408AS',
  'STC32G12K128',
  'STC32G8K64',
  'N76E003',
  'N76E003AT20',
]

const noopRun = async () => {
  throw new Error('spawn should not be needed for JSON device tests')
}

test('enhanced-8051.json defines all required STC8/STC15/STC32/N76E003 parts with valid SFRs', async () => {
  const raw = await readFile(join(BUILTIN_DEVICES_DIR, 'enhanced-8051.json'), 'utf8')
  const parsed = JSON.parse(raw)
  assert.ok(Array.isArray(parsed.devices))
  const byName = new Map(parsed.devices.map((d) => [d.name, d]))

  for (const part of EXPECTED_ENHANCED_PARTS) {
    const dev = byName.get(part)
    assert.ok(dev, `missing ${part} in enhanced-8051.json`)
    assert.equal(dev.hasMemory, true)
    assert.equal(dev.hasRom, true)
    assert.ok(dev.cpu.includes('IRAM('))
    assert.ok(dev.cpu.includes('IROM('))
    assert.ok(Array.isArray(dev.sfrs) && dev.sfrs.length >= 10)
    assert.ok(typeof dev.headerText === 'string' && dev.headerText.includes('sfr '))
    const sfrEntries = parseSfrHeader(dev.headerText)
    assert.ok(sfrEntries.some((e) => e.kind === 'sfr' && e.name === 'P0'))
    assert.ok(sfrEntries.some((e) => e.kind === 'sbit' && e.name === 'EA'))
  }
})

test('loadDeviceLibrary succeeds with dbPath=builtin-json when UV4.cdb is absent', async () => {
  const userHome = await mkdtemp(join(tmpdir(), 'keil-dev-home-'))
  const prevEnv = process.env.KEIL_DEVICES_DIR
  delete process.env.KEIL_DEVICES_DIR
  try {
    const lib = await loadDeviceLibrary(noopRun, {
      force: true,
      userHome,
      resolveDatabase: async () => ({ ok: false, error: 'no UV4.cdb' }),
    })
    assert.equal(lib.ok, true)
    assert.equal(lib.dbPath, 'builtin-json')
    assert.equal(lib.uv4Dir, '')
    assert.ok(lib.devices.length >= EXPECTED_ENHANCED_PARTS.length)
    for (const part of EXPECTED_ENHANCED_PARTS) {
      assert.ok(lib.byName.has(part), `library missing ${part}`)
    }

    const stc8h = lib.byName.get('STC8H8K64U')
    assert.deepEqual(deviceProjectFields(stc8h), {
      device: 'STC8H8K64U',
      vendor: 'STC',
      cpu: 'IRAM(0-0xFF) XRAM(0-0x1FFF) IROM(0-0xFFFF) CLOCK(24000000)',
      deviceId: '',
      registerFile: 'STC8H.H',
      iromSize: '0x10000',
      iramSize: '0x100',
      xramSize: '0x2000',
    })

    const header = await readDeviceHeader(noopRun, stc8h)
    assert.equal(header.ok, true)
    assert.equal(header.source, 'builtin-json')
    const sfrNames = headerSfrNames(header.text)
    assert.ok(sfrNames.includes('P_SW2'))
    assert.ok(sfrNames.includes('ADC_CONTR'))

    const n76 = lib.byName.get('N76E003')
    const n76Header = await readDeviceHeader(noopRun, n76)
    assert.equal(n76Header.ok, true)
    const n76Matches = lookupSfr(parseSfrHeader(n76Header.text), 'ADCCON0')
    assert.ok(n76Matches.some((e) => e.name === 'ADCCON0' && e.address === '0xE8'))
  } finally {
    if (prevEnv !== undefined) process.env.KEIL_DEVICES_DIR = prevEnv
    await rm(userHome, { recursive: true, force: true })
  }
})

test('extensible JSON directories (user, env, project, custom) merge, override, and invalidate cache on edits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keil-dev-ext-'))
  const userHome = join(root, 'home')
  const userDevDir = join(userHome, '.keil-ai', 'devices')
  const envDevDir = join(root, 'env-devices')
  const projectDir = join(root, 'proj')
  const projDevDir = join(projectDir, '.keil-ide', 'devices')
  const customDir = join(root, 'custom-devices')
  const prevEnv = process.env.KEIL_DEVICES_DIR
  const prevInc = process.env.KEIL_C51_INC

  try {
    await mkdir(userDevDir, { recursive: true })
    await mkdir(envDevDir, { recursive: true })
    await mkdir(projDevDir, { recursive: true })
    await mkdir(customDir, { recursive: true })

    await writeFile(
      join(userDevDir, 'user-pack.json'),
      JSON.stringify([
        {
          name: 'CUSTOM_MCU_1',
          vendor: 'CustomVendor',
          iramSize: '0x100',
          iromSize: '0x4000',
          sfrs: [
            { kind: 'sfr', name: 'USER_SFR', address: '0xF1' },
            { kind: 'sbit', name: 'USER_BIT', base: 'USER_SFR', bit: 2 },
          ],
        },
        {
          name: 'STC8H8K64U',
          vendor: 'STC',
          description: 'user-overridden STC8H8K64U',
          iramSize: '0x100',
          xramSize: '0x2000',
          iromSize: '0x10000',
        },
      ]),
      'utf8',
    )

    await writeFile(
      join(envDevDir, 'env-pack.json'),
      JSON.stringify({
        name: 'ENV_MCU_1',
        vendor: 'EnvVendor',
        iramSize: '0x80',
        iromSize: '0x1000',
      }),
      'utf8',
    )

    await writeFile(
      join(projDevDir, 'proj-pack.json'),
      JSON.stringify({
        devices: [
          {
            name: 'PROJ_MCU_1',
            vendor: 'ProjVendor',
            iramSize: '0x100',
            iromSize: '0x8000',
          },
        ],
      }),
      'utf8',
    )

    process.env.KEIL_DEVICES_DIR = envDevDir

    const opts = {
      skipCdb: true,
      userHome,
      projectDir,
      customDirs: [customDir],
    }

    const first = await loadDeviceLibrary(noopRun, opts)
    assert.equal(first.ok, true)
    assert.equal(first.dbPath, 'builtin-json')
    assert.equal(first.byName.get('STC8H8K64U')?.description, 'user-overridden STC8H8K64U')
    assert.equal(first.byName.get('CUSTOM_MCU_1')?.source, 'user-json')
    assert.equal(first.byName.get('ENV_MCU_1')?.source, 'env-json')
    assert.equal(first.byName.get('PROJ_MCU_1')?.source, 'project-json')

    // Synthesized headerText from sfrs works with readDeviceHeader even without headerText in JSON.
    const customHeader = await readDeviceHeader(noopRun, first.byName.get('CUSTOM_MCU_1'))
    assert.equal(customHeader.ok, true)
    assert.ok(customHeader.text.includes('sfr USER_SFR = 0xF1;'))
    assert.ok(customHeader.text.includes('sbit USER_BIT = USER_SFR^2;'))

    // Cache hit returns identical object reference.
    const second = await loadDeviceLibrary(noopRun, opts)
    assert.strictEqual(second, first)

    // Adding a new custom JSON file immediately invalidates the cache.
    await writeFile(
      join(customDir, 'new-pack.json'),
      JSON.stringify({
        name: 'CUSTOM_DIR_MCU',
        vendor: 'CustomDirVendor',
        iramSize: '0x100',
        iromSize: '0x4000',
      }),
      'utf8',
    )
    const third = await loadDeviceLibrary(noopRun, opts)
    assert.notStrictEqual(third, first)
    assert.equal(third.byName.get('CUSTOM_DIR_MCU')?.source, 'custom-json')

    // Editing the custom JSON file invalidates cache again.
    await writeFile(
      join(customDir, 'new-pack.json'),
      JSON.stringify({
        name: 'CUSTOM_DIR_MCU',
        vendor: 'CustomDirVendor',
        description: 'updated description',
        iramSize: '0x100',
        iromSize: '0x4000',
      }),
      'utf8',
    )
    const fourth = await loadDeviceLibrary(noopRun, opts)
    assert.notStrictEqual(fourth, third)
    assert.equal(fourth.byName.get('CUSTOM_DIR_MCU')?.description, 'updated description')
  } finally {
    if (prevEnv === undefined) delete process.env.KEIL_DEVICES_DIR
    else process.env.KEIL_DEVICES_DIR = prevEnv
    if (prevInc === undefined) delete process.env.KEIL_C51_INC
    else process.env.KEIL_C51_INC = prevInc
    await rm(root, { recursive: true, force: true })
  }
})

test('synthesizeHeaderText formats sfr and sbit declarations cleanly', () => {
  const text = synthesizeHeaderText([
    { kind: 'sfr', name: 'P4', address: '0xC0' },
    { kind: 'sbit', name: 'P4_0', base: 'P4', bit: 0 },
  ])
  assert.equal(text, 'sfr P4 = 0xC0;\nsbit P4_0 = P4^0;\n')
})

test('projectDir inside a .git repo discovers <gitRoot>/.keil-ide/devices and invalidates cache on edits', async () => {
  const gitRoot = await mkdtemp(join(tmpdir(), 'keil-git-dev-'))
  const userHome = join(gitRoot, 'home')
  const firmwareDir = join(gitRoot, 'firmware', 'sub')
  const repoDevDir = join(gitRoot, '.keil-ide', 'devices')
  const repoPackPath = join(repoDevDir, 'repo-pack.json')

  try {
    await mkdir(join(gitRoot, '.git'), { recursive: true })
    await mkdir(firmwareDir, { recursive: true })
    await mkdir(repoDevDir, { recursive: true })

    // Deduplicated when projectDir === gitRoot, and both included when nested.
    const rootDirs = resolveJsonDeviceDirs({ userHome, projectDir: gitRoot }).map((d) => d.dir)
    assert.equal(rootDirs.filter((d) => d === repoDevDir).length, 1)

    const nestedDirs = resolveJsonDeviceDirs({ userHome, projectDir: firmwareDir }).map((d) => d.dir)
    assert.ok(nestedDirs.includes(repoDevDir))
    assert.ok(nestedDirs.includes(join(firmwareDir, '.keil-ide', 'devices')))

    await writeFile(
      repoPackPath,
      JSON.stringify({
        name: 'GIT_ROOT_MCU',
        vendor: 'RepoVendor',
        description: 'v1',
        iramSize: '0x100',
        iromSize: '0x4000',
      }),
      'utf8',
    )

    const opts = { skipCdb: true, userHome, projectDir: firmwareDir }
    const first = await loadDeviceLibrary(noopRun, opts)
    assert.equal(first.ok, true)
    assert.equal(first.byName.get('GIT_ROOT_MCU')?.description, 'v1')
    assert.equal(first.byName.get('GIT_ROOT_MCU')?.source, 'project-json')

    const second = await loadDeviceLibrary(noopRun, opts)
    assert.strictEqual(second, first)

    await writeFile(
      repoPackPath,
      JSON.stringify({
        name: 'GIT_ROOT_MCU',
        vendor: 'RepoVendor',
        description: 'v2-updated',
        iramSize: '0x100',
        iromSize: '0x4000',
      }),
      'utf8',
    )

    const third = await loadDeviceLibrary(noopRun, opts)
    assert.notStrictEqual(third, first)
    assert.equal(third.byName.get('GIT_ROOT_MCU')?.description, 'v2-updated')
  } finally {
    await rm(gitRoot, { recursive: true, force: true })
  }
})
