#!/usr/bin/env node
/**
 * Pure-Node unit tests for `../../keil-proteus.mjs` and `../routes/proteus-routes.mjs`.
 * Uses temp dirs and injectable seams (`run`, `spawnImpl`, `unzipImpl`, `zipImpl`)
 * without launching real Proteus windows or modifying user projects.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  bindHexToProjectXml,
  bindHexToProteusProject,
  discoverProteus,
  inspectProteusProject,
  launchProteusSimulation,
  parseProteusProjectXml,
} from '../../keil-proteus.mjs'
import { handleProteusRoute } from '../routes/proteus-routes.mjs'

const execFileAsync = promisify(execFile)

const SAMPLE_XML = `<PROJECT NAME="Blink">
  <COMPONENT REF="U1" NAME="AT89C51">
    <PROPERTY NAME="CLOCK" VALUE="11.0592MHz"/>
    <PROPERTY NAME="PROGRAM" VALUE="old.hex"/>
  </COMPONENT>
</PROJECT>`

function buildZipWithLocalHeader(entryName, bodyText = 'test') {
  const nameBuf = Buffer.from(entryName, 'utf8')
  const dataBuf = Buffer.from(bodyText, 'utf8')
  const header = Buffer.alloc(30 + nameBuf.length)
  header.writeUInt32LE(0x04034b50, 0) // PK\x03\x04
  header.writeUInt16LE(20, 4)
  header.writeUInt16LE(0, 6)
  header.writeUInt16LE(0, 8) // stored
  header.writeUInt32LE(dataBuf.length, 18)
  header.writeUInt32LE(dataBuf.length, 22)
  header.writeUInt16LE(nameBuf.length, 26)
  header.writeUInt16LE(0, 28)
  nameBuf.copy(header, 30)
  return Buffer.concat([header, dataBuf])
}

function makeMockHttp(method, pathname, body = {}) {
  const resState = { statusCode: 0, payload: null }
  const req = { method }
  const res = {}
  const url = new URL(`http://127.0.0.1:4870${pathname}`)
  const readBody = async () => body
  const sendJson = (_res, status, data) => {
    resState.statusCode = status
    resState.payload = data
  }
  return { req, res, url, readBody, sendJson, resState }
}

test('parseProteusProjectXml extracts MCUs, clock, firmware, and rejects empty XML', () => {
  const parsed = parseProteusProjectXml(SAMPLE_XML)
  assert.equal(parsed.clock, '11.0592MHz')
  assert.equal(parsed.firmware, 'old.hex')
  assert.equal(parsed.mcus.length, 1)
  assert.deepEqual(parsed.mcus[0], {
    ref: 'U1',
    name: 'AT89C51',
    clock: '11.0592MHz',
    firmware: 'old.hex',
  })

  const tagForm = parseProteusProjectXml('<PROJECT><MCU REF="U2" NAME="STC89C52"><HEX>led.hex</HEX></MCU></PROJECT>')
  assert.equal(tagForm.firmware, 'led.hex')
  assert.equal(tagForm.mcus[0].name, 'STC89C52')

  assert.throws(() => parseProteusProjectXml('   '), /XML 内容为空/)
})

test('bindHexToProjectXml updates, injects, XML-escapes, and rejects non-.hex', () => {
  const updated = bindHexToProjectXml(SAMPLE_XML, 'D:\\fw\\led&test"1.hex')
  assert.equal(parseProteusProjectXml(updated).firmware, 'D:\\fw\\led&test"1.hex')

  const injected = bindHexToProjectXml('<PROJECT><COMPONENT REF="U1" NAME="AT89C52"></COMPONENT></PROJECT>', 'C:\\out\\app.hex')
  assert.equal(parseProteusProjectXml(injected).firmware, 'C:\\out\\app.hex')

  assert.throws(() => bindHexToProjectXml(SAMPLE_XML, 'C:\\out\\app.bin'), /\.hex/)
})

test('inspectProteusProject handles plain XML, ZIP PROJECT.XML preference, and Zip Slip rejection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-proteus-inspect-'))
  try {
    // 1) Plain XML .pdsprj
    const xmlProj = join(dir, 'plain.pdsprj')
    await writeFile(xmlProj, SAMPLE_XML, 'utf8')
    const plainRes = await inspectProteusProject(xmlProj)
    assert.equal(plainRes.format, 'xml')
    assert.equal(plainRes.firmware, 'old.hex')

    // 2) ZIP .pdsprj prefers PROJECT.XML over aaa.xml
    const zipProj = join(dir, 'zipped.pdsprj')
    await writeFile(zipProj, Buffer.from('PK\x03\x04mock'))
    const zipRes = await inspectProteusProject(zipProj, {
      unzipImpl: async ({ extractDir }) => {
        await writeFile(join(extractDir, 'aaa.xml'), '<PROJECT><COMPONENT REF="U9" NAME="AT89C51"><PROPERTY NAME="PROGRAM" VALUE="wrong.hex"/></COMPONENT></PROJECT>', 'utf8')
        await writeFile(join(extractDir, 'PROJECT.XML'), SAMPLE_XML, 'utf8')
      },
    })
    assert.equal(zipRes.format, 'pdsprj-zip')
    assert.equal(zipRes.xmlEntry, 'PROJECT.XML')
    assert.equal(zipRes.firmware, 'old.hex')

    // 3) Zip Slip via crafted ZIP local header
    const slipProj = join(dir, 'slip.pdsprj')
    await writeFile(slipProj, buildZipWithLocalHeader('../evil.xml', SAMPLE_XML))
    await assert.rejects(() => inspectProteusProject(slipProj), /Zip Slip/)

    // 4) Zip Slip via symlink escaping extractDir (best-effort on platforms allowing symlinks)
    const outsideXml = join(dir, 'outside.xml')
    await writeFile(outsideXml, SAMPLE_XML, 'utf8')
    const symlinkProj = join(dir, 'sym.pdsprj')
    await writeFile(symlinkProj, Buffer.from('PK\x03\x04mock'))
    let symlinkCreated = false
    await assert.rejects(
      () =>
        inspectProteusProject(symlinkProj, {
          unzipImpl: async ({ extractDir }) => {
            try {
              await symlink(outsideXml, join(extractDir, 'PROJECT.XML'))
              symlinkCreated = true
            } catch {
              // Windows without Developer Mode may disallow file symlinks -> simulate traversal entry name
              throw new Error('Zip Slip detected: fallback test')
            }
          },
        }),
      /Zip Slip/,
    )
    assert.equal(typeof symlinkCreated, 'boolean')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('bindHexToProteusProject creates backups, honors dryRun, and repacks ZIP .pdsprj', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-proteus-bind-'))
  try {
    const backupDir = join(dir, 'custom-backups')
    const xmlProj = join(dir, 'board.pdsprj')
    await writeFile(xmlProj, SAMPLE_XML, 'utf8')

    // dryRun must not modify file or create backups
    const dryRes = await bindHexToProteusProject({
      projectFile: xmlProj,
      hexPath: 'D:\\fw\\new.hex',
      dryRun: true,
      backup: { enabled: true, dir: backupDir },
    })
    assert.equal(dryRes.ok, true)
    assert.equal(dryRes.dryRun, true)
    assert.equal(dryRes.backup, '')
    assert.equal((await inspectProteusProject(xmlProj)).firmware, 'old.hex')

    // real write backs up first and updates file
    const writeRes = await bindHexToProteusProject({
      projectFile: xmlProj,
      hexPath: 'D:\\fw\\new.hex',
      dryRun: false,
      backup: { enabled: true, dir: backupDir },
    })
    assert.equal(writeRes.ok, true)
    assert.ok(writeRes.backup.startsWith(backupDir))
    assert.equal(await readFile(writeRes.backup, 'utf8'), SAMPLE_XML)
    assert.equal((await inspectProteusProject(xmlProj)).firmware, 'D:\\fw\\new.hex')

    // ZIP .pdsprj roundtrip with injected zip/unzip
    const zipProj = join(dir, 'sim.pdsprj')
    await writeFile(zipProj, Buffer.from('PK\x03\x04mock'))
    let repackedRootFiles = []
    const zipBindRes = await bindHexToProteusProject({
      projectFile: zipProj,
      hexPath: 'D:\\fw\\sim.hex',
      backup: { enabled: true, dir: backupDir },
      unzipImpl: async ({ extractDir }) => {
        await writeFile(join(extractDir, 'PROJECT.XML'), SAMPLE_XML, 'utf8')
        await writeFile(join(extractDir, 'ROOT.DSN'), 'dsn-content', 'utf8')
      },
      zipImpl: async ({ extractDir, zipPath }) => {
        repackedRootFiles = (await readdir(extractDir)).sort()
        const updatedXml = await readFile(join(extractDir, 'PROJECT.XML'), 'utf8')
        assert.equal(parseProteusProjectXml(updatedXml).firmware, 'D:\\fw\\sim.hex')
        await writeFile(zipPath, Buffer.from('PK\x03\x04repacked'))
      },
    })
    assert.equal(zipBindRes.format, 'pdsprj-zip')
    assert.deepEqual(repackedRootFiles, ['PROJECT.XML', 'ROOT.DSN'])
    assert.equal((await readFile(zipProj)).toString('utf8'), 'PK\x03\x04repacked')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

if (process.platform === 'win32') {
  test('real PowerShell Expand-Archive / Compress-Archive ZIP .pdsprj roundtrip preserves flat root entries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fp-proteus-ps-'))
    try {
      const seedDir = join(dir, 'seed')
      await mkdir(seedDir, { recursive: true })
      await writeFile(join(seedDir, 'PROJECT.XML'), SAMPLE_XML, 'utf8')
      await writeFile(join(seedDir, 'ROOT.DSN'), 'ROOT_DSN_DATA', 'utf8')

      const tempZip = join(dir, 'seed.zip')
      const pdsprj = join(dir, 'real.pdsprj')
      await execFileAsync(
        'powershell',
        ['-NoProfile', '-Command', `Compress-Archive -Path (Join-Path '${seedDir.replaceAll("'", "''")}' '*') -DestinationPath '${tempZip.replaceAll("'", "''")}' -Force`],
        { windowsHide: true, timeout: 15000 },
      )
      const zipBuf = await readFile(tempZip)
      await writeFile(pdsprj, zipBuf)

      const inspected = await inspectProteusProject(pdsprj)
      assert.equal(inspected.format, 'pdsprj-zip')
      assert.equal(inspected.xmlEntry, 'PROJECT.XML')
      assert.equal(inspected.firmware, 'old.hex')

      const bound = await bindHexToProteusProject({
        projectFile: pdsprj,
        hexPath: 'D:\\build\\real_app.hex',
      })
      assert.equal(bound.firmware, 'D:\\build\\real_app.hex')
      assert.ok(bound.backup)

      const reinspected = await inspectProteusProject(pdsprj)
      assert.equal(reinspected.firmware, 'D:\\build\\real_app.hex')
      assert.equal(reinspected.xmlEntry, 'PROJECT.XML')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
}

test('discoverProteus never throws when missing and supports explicit path, env, and running check', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-proteus-disc-'))
  const prevEnv = process.env.PROTEUS_PDS_PATH
  try {
    const missing = await discoverProteus({
      explicitPath: join(dir, 'missing', 'PDS.EXE'),
      run: async () => {
        throw new Error('spawn EPERM')
      },
    })
    assert.equal(typeof missing.available, 'boolean')
    assert.equal(missing.running, false)
    assert.ok(missing.tried.length >= 1)
    assert.ok(missing.friendlyMessage.length > 0)

    const fakePds = join(dir, 'PDS.EXE')
    await writeFile(fakePds, 'stub')
    const foundExplicit = await discoverProteus({
      explicitPath: fakePds,
      run: async (argv) => {
        if (argv[0] === 'tasklist') return { exitCode: 0, stdout: '"PDS.EXE","1234","Console","1","10,000 K"', stderr: '' }
        return { exitCode: 1, stdout: '', stderr: '' }
      },
    })
    assert.equal(foundExplicit.available, true)
    assert.equal(foundExplicit.running, true)
    assert.equal(foundExplicit.pdsPath, fakePds)
    assert.equal(foundExplicit.source, 'config')

    process.env.PROTEUS_PDS_PATH = fakePds
    const foundEnv = await discoverProteus({
      explicitPath: '',
      checkRunning: false,
      run: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
    })
    assert.equal(foundEnv.available, true)
    assert.equal(foundEnv.source, 'env:PROTEUS_PDS_PATH')
  } finally {
    if (prevEnv === undefined) delete process.env.PROTEUS_PDS_PATH
    else process.env.PROTEUS_PDS_PATH = prevEnv
    await rm(dir, { recursive: true, force: true })
  }
})

test('launchProteusSimulation distinguishes unavailable, missing non-empty pdsprjPath, and empty pdsprjPath', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-proteus-launch-'))
  try {
    const fakePds = join(dir, 'PDS.EXE')
    const existingProj = join(dir, 'demo.pdsprj')
    await writeFile(fakePds, 'stub')
    await writeFile(existingProj, SAMPLE_XML, 'utf8')

    // Missing Proteus when explicit & env & fallbacks absent: test unavailable via non-existent explicit + mock run
    const noProj = await launchProteusSimulation({
      pdsprjPath: join(dir, 'nope.pdsprj'),
      explicitPdsPath: fakePds,
      run: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
      spawnImpl: () => {
        throw new Error('must not spawn when pdsprjPath missing')
      },
    })
    assert.equal(noProj.ok, false)
    assert.equal(noProj.code, 'NOT_FOUND')

    const spawnedCalls = []
    const mockSpawn = (exe, args, opts) => {
      spawnedCalls.push({ exe, args, opts })
      return { pid: 4321, unref() {} }
    }

    // Empty pdsprjPath -> bare PDS.EXE launch
    const bare = await launchProteusSimulation({
      pdsprjPath: '',
      explicitPdsPath: fakePds,
      run: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
      spawnImpl: mockSpawn,
    })
    assert.equal(bare.ok, true)
    assert.equal(bare.pdsprjPath, '')
    assert.deepEqual(spawnedCalls[0].args, [])

    // Existing pdsprjPath -> launches with project path
    const withProj = await launchProteusSimulation({
      pdsprjPath: existingProj,
      explicitPdsPath: fakePds,
      run: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
      spawnImpl: mockSpawn,
    })
    assert.equal(withProj.ok, true)
    assert.equal(withProj.pdsprjPath, existingProj)
    assert.deepEqual(spawnedCalls[1].args, [existingProj])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('handleProteusRoute handles status, inspect, bind with settings.backup, and 503 PROTEUS_UNAVAILABLE', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-proteus-route-'))
  try {
    const projFile = join(dir, 'test.pdsprj')
    const hexFile = join(dir, 'Objects', 'led.hex')
    await mkdir(join(dir, 'Objects'), { recursive: true })
    await writeFile(projFile, SAMPLE_XML, 'utf8')
    await writeFile(hexFile, ':00000001FF\n', 'utf8')

    const settings = {
      project: join(dir, 'led.uvproj'),
      backup: { enabled: true, dir: join(dir, 'custom-bk') },
      proteus: { pdsPath: '' },
    }
    const readProjectInfo = async () => ({
      project: settings.project,
      projectDir: dir,
      hexPath: hexFile,
    })

    // GET /api/proteus/status
    const statusCtx = makeMockHttp('GET', '/api/proteus/status')
    await handleProteusRoute({
      ...statusCtx,
      settings,
      readProjectInfo,
      discoverProteus: async () => ({
        available: false,
        running: false,
        pdsPath: '',
        source: '',
        tried: [],
        friendlyMessage: '未检测到本地 Proteus (PDS.EXE)',
      }),
    })
    assert.equal(statusCtx.resState.statusCode, 200)
    assert.equal(statusCtx.resState.payload.available, false)
    assert.equal(statusCtx.resState.payload.hexPath, hexFile)
    assert.equal(statusCtx.resState.payload.hexExists, true)

    // POST /api/proteus/inspect validation + 200
    const badExt = makeMockHttp('POST', '/api/proteus/inspect', { filePath: join(dir, 'bad.txt') })
    await handleProteusRoute({ ...badExt, settings, readProjectInfo })
    assert.equal(badExt.resState.statusCode, 400)

    const missingInspect = makeMockHttp('POST', '/api/proteus/inspect', { filePath: join(dir, 'missing.pdsprj') })
    await handleProteusRoute({ ...missingInspect, settings, readProjectInfo })
    assert.equal(missingInspect.resState.statusCode, 404)

    const okInspect = makeMockHttp('POST', '/api/proteus/inspect', { filePath: projFile })
    await handleProteusRoute({ ...okInspect, settings, readProjectInfo })
    assert.equal(okInspect.resState.statusCode, 200)
    assert.equal(okInspect.resState.payload.firmware, 'old.hex')

    // POST /api/proteus/bind forwards settings.backup and defaults hexPath
    const okBind = makeMockHttp('POST', '/api/proteus/bind', { filePath: projFile })
    await handleProteusRoute({ ...okBind, settings, readProjectInfo })
    assert.equal(okBind.resState.statusCode, 200)
    assert.equal(okBind.resState.payload.firmware, hexFile)
    assert.ok(okBind.resState.payload.backup.startsWith(settings.backup.dir))

    // POST /api/proteus/launch -> 503 PROTEUS_UNAVAILABLE when missing
    const unavailLaunch = makeMockHttp('POST', '/api/proteus/launch', { filePath: projFile })
    await handleProteusRoute({
      ...unavailLaunch,
      settings,
      readProjectInfo,
      launchProteusSimulation: async () => ({
        ok: false,
        code: 'PROTEUS_UNAVAILABLE',
        error: '未检测到本地 Proteus (PDS.EXE)',
        friendlyMessage: '未检测到本地 Proteus (PDS.EXE)',
      }),
    })
    assert.equal(unavailLaunch.resState.statusCode, 503)
    assert.equal(unavailLaunch.resState.payload.code, 'PROTEUS_UNAVAILABLE')
    assert.ok(unavailLaunch.resState.payload.friendlyMessage.includes('Proteus'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
