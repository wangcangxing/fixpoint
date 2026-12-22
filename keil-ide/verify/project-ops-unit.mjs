#!/usr/bin/env node
/**
 * Unit tests for ../../keil-project-ops.mjs and ../routes/project-routes.mjs.
 * Usage: node keil-ide/verify/project-ops-unit.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readProjectInfo } from '../../keil-core.mjs'
import { c51ProjectXml } from '../../keil-project.mjs'
import {
  addFileToGroup,
  deleteProjectFile,
  normalizeProjectKey,
  readTargetOptions,
  removeFileFromGroup,
  renameProjectFile,
  writeTargetOptions,
} from '../../keil-project-ops.mjs'
import { handleProjectRoute } from '../routes/project-routes.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..')
const demoUvproj = join(repoRoot, 'demo', 'led.uvproj')

async function inTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'keil-proj-ops-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function assertBomFree(buf) {
  assert.equal(buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, false, 'file must be BOM-free')
}

async function createSampleProject(dir, { files = [{ name: 'main.c', fileType: 1 }] } = {}) {
  const projectDir = join(dir, 'proj')
  await mkdir(projectDir, { recursive: true })
  const project = join(projectDir, 'demo.uvproj')
  await writeFile(project, c51ProjectXml({ outputName: 'demo', files }), 'utf8')
  for (const entry of files) {
    const abs = join(projectDir, entry.name)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, `/* ${entry.name} */\n`, 'utf8')
  }
  return { projectDir, project }
}

test('normalizeProjectKey resolves paths and lowercases on win32', () => {
  assert.equal(normalizeProjectKey(''), '')
  assert.equal(normalizeProjectKey('   '), '')
  const resolved = resolve('demo', 'led.uvproj')
  const expected = process.platform === 'win32' ? resolved.toLowerCase() : resolved
  assert.equal(normalizeProjectKey('demo/led.uvproj'), expected)
  if (process.platform === 'win32') {
    assert.equal(normalizeProjectKey('D:\\Program\\Keil\\App.UVPROJ'), 'd:\\program\\keil\\app.uvproj')
  }
})

test('renameProjectFile renames in same dir, subdir, updates .uvproj, creates backups, and keeps BOM-free', async () => {
  await inTempDir(async (dir) => {
    const { projectDir, project } = await createSampleProject(dir, {
      files: [{ name: 'main.c', fileType: 1 }],
    })
    await mkdir(join(projectDir, 'src'), { recursive: true })
    const srcLed = join(projectDir, 'src', 'led.c')
    await writeFile(srcLed, 'void led(void) {}\n', 'utf8')
    await addFileToGroup({ project, path: 'src/led.c' })

    // 1. Bare newName keeps file inside src/
    const r1 = await renameProjectFile({ project, path: 'src/led.c', newName: 'blink.c' })
    assert.equal(r1.ok, true)
    assert.equal(r1.oldPath, srcLed)
    assert.equal(r1.newPath, join(projectDir, 'src', 'blink.c'))
    assert.equal(r1.updatedProject, true)
    assert.ok(r1.backup)
    assert.ok(r1.projectBackup)
    assert.equal(await stat(srcLed).catch(() => null), null)
    assert.equal(await readFile(r1.newPath, 'utf8'), 'void led(void) {}\n')
    assert.equal(await readFile(r1.backup, 'utf8'), 'void led(void) {}\n')

    const info1 = await readProjectInfo(project)
    const blinkEntry = info1.declaredSources.find((s) => s.name === 'blink.c')
    assert.ok(blinkEntry)
    assert.equal(blinkEntry.fileType, '1')
    assert.equal(blinkEntry.path, '.\\src\\blink.c')
    assertBomFree(await readFile(project))

    // 2. Relative subpath moves file and changes FileType when extension changes
    const r2 = await renameProjectFile({ project, path: 'src/blink.c', newName: 'asm/startup.a51' })
    assert.equal(r2.ok, true)
    assert.equal(r2.newPath, join(projectDir, 'asm', 'startup.a51'))
    const info2 = await readProjectInfo(project)
    const asmEntry = info2.declaredSources.find((s) => s.name === 'startup.a51')
    assert.ok(asmEntry)
    assert.equal(asmEntry.fileType, '2')
    assert.equal(asmEntry.path, '.\\asm\\startup.a51')

    // 3. Orphan file rename does not rewrite .uvproj
    await writeFile(join(projectDir, 'orphan.c'), '/* orphan */\n', 'utf8')
    const xmlBefore = await readFile(project, 'utf8')
    const r3 = await renameProjectFile({ project, path: 'orphan.c', newName: 'orphan2.c' })
    assert.equal(r3.ok, true)
    assert.equal(r3.updatedProject, false)
    assert.equal(r3.projectBackup, '')
    assert.equal(await readFile(project, 'utf8'), xmlBefore)
  })
})

test('renameProjectFile rejects traversal, protected files, dirs, missing source, and existing destination', async () => {
  await inTempDir(async (dir) => {
    const { projectDir, project } = await createSampleProject(dir, {
      files: [{ name: 'main.c', fileType: 1 }, { name: 'other.c', fileType: 1 }],
    })
    const outsideDir = join(dir, 'outside')
    await mkdir(outsideDir, { recursive: true })
    await writeFile(join(outsideDir, 'secret.c'), 'secret', 'utf8')
    const linkPath = join(projectDir, 'link-out')
    await symlink(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')

    const uvmpw = join(projectDir, 'ws.uvmpw')
    await writeFile(uvmpw, '<ProjectWorkspace/>', 'utf8')

    // Traversal on source & newName
    const oobSrc = await renameProjectFile({ project, path: '../outside/secret.c', newName: 'x.c' })
    assert.equal(oobSrc.ok, false)
    assert.equal(oobSrc.status, 403)

    const oobDst = await renameProjectFile({ project, path: 'main.c', newName: '../outside/x.c' })
    assert.equal(oobDst.ok, false)
    assert.equal(oobDst.status, 403)

    const linkEsc = await renameProjectFile({ project, path: 'link-out/secret.c', newName: 'x.c' })
    assert.equal(linkEsc.ok, false)
    assert.equal(linkEsc.status, 403)

    // Protected files & dir
    for (const protectedTarget of [projectDir, project, uvmpw]) {
      const res = await renameProjectFile({ project, path: protectedTarget, newName: 'hacked.txt' })
      assert.equal(res.ok, false)
      assert.equal(res.status, 403)
    }

    const toUvproj = await renameProjectFile({ project, path: 'main.c', newName: 'evil.uvproj' })
    assert.equal(toUvproj.ok, false)
    assert.equal(toUvproj.status, 403)

    await mkdir(join(projectDir, 'sub'), { recursive: true })
    const dirRes = await renameProjectFile({ project, path: 'sub', newName: 'sub2' })
    assert.equal(dirRes.ok, false)
    assert.equal(dirRes.status, 400)

    // Invalid chars
    const badChars = await renameProjectFile({ project, path: 'main.c', newName: 'bad*name.c' })
    assert.equal(badChars.ok, false)
    assert.equal(badChars.status, 400)

    // Missing source -> 404
    const missing = await renameProjectFile({ project, path: 'nope.c', newName: 'x.c' })
    assert.equal(missing.ok, false)
    assert.equal(missing.status, 404)

    // Existing dest -> 409
    const conflict = await renameProjectFile({ project, path: 'main.c', newName: 'other.c' })
    assert.equal(conflict.ok, false)
    assert.equal(conflict.status, 409)
  })
})

test('deleteProjectFile backs up before deleting, updates .uvproj, and enforces safety checks', async () => {
  await inTempDir(async (dir) => {
    const customBackupDir = join(dir, 'custom-bak')
    const { projectDir, project } = await createSampleProject(dir, {
      files: [
        { name: 'main.c', fileType: 1 },
        { name: 'util.c', fileType: 1 },
        { name: 'keep.c', fileType: 1 },
      ],
    })

    // Delete declared file with removeFromProject=true -> removes from disk + .uvproj + backups
    const d1 = await deleteProjectFile({
      project,
      path: 'util.c',
      backup: { enabled: true, dir: customBackupDir },
    })
    assert.equal(d1.ok, true)
    assert.equal(d1.removedFromProject, true)
    assert.ok(d1.backup.startsWith(customBackupDir))
    assert.ok(d1.projectBackup.startsWith(customBackupDir))
    assert.equal(await stat(join(projectDir, 'util.c')).catch(() => null), null)
    assert.equal(await readFile(d1.backup, 'utf8'), '/* util.c */\n')
    const info = await readProjectInfo(project)
    assert.deepEqual(info.declaredSources.map((s) => s.name), ['main.c', 'keep.c'])
    assertBomFree(await readFile(project))

    // Delete with removeFromProject=false -> leaves .uvproj intact
    const xmlBefore = await readFile(project, 'utf8')
    const d2 = await deleteProjectFile({ project, path: 'keep.c', removeFromProject: false })
    assert.equal(d2.ok, true)
    assert.equal(d2.removedFromProject, false)
    assert.equal(d2.projectBackup, '')
    assert.equal(await stat(join(projectDir, 'keep.c')).catch(() => null), null)
    assert.equal(await readFile(project, 'utf8'), xmlBefore)

    // Protected & missing & OOB
    const delProj = await deleteProjectFile({ project, path: project })
    assert.equal(delProj.ok, false)
    assert.equal(delProj.status, 403)

    const delMissing = await deleteProjectFile({ project, path: 'missing.c' })
    assert.equal(delMissing.ok, false)
    assert.equal(delMissing.status, 404)

    const delOob = await deleteProjectFile({ project, path: '../outside.c' })
    assert.equal(delOob.ok, false)
    assert.equal(delOob.status, 403)
  })
})

test('addFileToGroup and removeFileFromGroup handle named groups, empty <Group>, XML escaping, and errors', async () => {
  await inTempDir(async (dir) => {
    const projectDir = join(dir, 'proj')
    await mkdir(projectDir, { recursive: true })
    const project = join(projectDir, 'custom.uvproj')
    const fixtureXml = `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>
<Project>
  <Targets>
    <Target>
      <TargetName>Target 1</TargetName>
      <Groups>
        <Group>
          <GroupName>EmptyGroup</GroupName>
        </Group>
        <Group>
          <GroupName>Drivers</GroupName>
          <Files>
          </Files>
        </Group>
      </Groups>
    </Target>
  </Targets>
</Project>
`
    await writeFile(project, fixtureXml, 'utf8')
    await writeFile(join(projectDir, 'a&b.c'), 'void f(void) {}\n', 'utf8')
    await writeFile(join(projectDir, 'isr.a51'), 'END\n', 'utf8')
    await writeFile(join(projectDir, 'defs.h'), '#ifndef DEFS_H\n#define DEFS_H\n#endif\n', 'utf8')

    // Add to empty <Group> lacking <Files>
    const a1 = await addFileToGroup({ project, path: 'a&b.c', groupName: 'EmptyGroup' })
    assert.equal(a1.ok, true)
    assert.equal(a1.groupName, 'EmptyGroup')
    assert.ok(a1.backup)

    // Add to named group with empty <Files>
    const a2 = await addFileToGroup({ project, path: 'isr.a51', groupName: 'Drivers' })
    assert.equal(a2.ok, true)
    assert.equal(a2.groupName, 'Drivers')

    // Default group (first group) for header
    const a3 = await addFileToGroup({ project, path: 'defs.h' })
    assert.equal(a3.ok, true)
    assert.equal(a3.groupName, 'EmptyGroup')

    const info = await readProjectInfo(project)
    assert.equal(info.targets[0].groups[0].files.length, 2)
    assert.equal(info.targets[0].groups[0].files[0].fileType, '1')
    assert.equal(info.targets[0].groups[0].files[1].fileType, '5')
    assert.equal(info.targets[0].groups[1].files[0].name, 'isr.a51')
    assert.equal(info.targets[0].groups[1].files[0].fileType, '2')

    // Duplicate add -> 409
    const dup = await addFileToGroup({ project, path: 'defs.h' })
    assert.equal(dup.ok, false)
    assert.equal(dup.status, 409)

    // Missing group -> 404
    await writeFile(join(projectDir, 'extra.c'), '', 'utf8')
    const badGroup = await addFileToGroup({ project, path: 'extra.c', groupName: 'NoSuchGroup' })
    assert.equal(badGroup.ok, false)
    assert.equal(badGroup.status, 404)

    // Remove from group keeps file on disk
    const rem = await removeFileFromGroup({ project, path: 'isr.a51', groupName: 'Drivers' })
    assert.equal(rem.ok, true)
    assert.equal(rem.groupName, 'Drivers')
    assert.ok(await stat(join(projectDir, 'isr.a51')))
    const infoAfter = await readProjectInfo(project)
    assert.equal(infoAfter.targets[0].groups[1].files.length, 0)

    // Removing already-removed file -> 404
    const remAgain = await removeFileFromGroup({ project, path: 'isr.a51' })
    assert.equal(remAgain.ok, false)
    assert.equal(remAgain.status, 404)
  })
})

test('readTargetOptions and writeTargetOptions round-trip demo/led.uvproj, scope to first Target, and create missing tags', async () => {
  await inTempDir(async (dir) => {
    const projCopy = join(dir, 'led.uvproj')
    await copyFile(demoUvproj, projCopy)

    const key = normalizeProjectKey(projCopy)
    const initial = await readTargetOptions(projCopy, {
      projectCompilers: { [key]: 'sdcc' },
      globalCompiler: 'keil',
    })
    assert.equal(initial.ok, true)
    assert.equal(initial.targetName, 'Target 1')
    assert.equal(initial.device, 'AT89C51')
    assert.equal(initial.outputName, 'led')
    assert.equal(initial.clockHz, 24000000)
    assert.equal(initial.xtalMHz, 24)
    assert.equal(initial.memoryModel, 'small')
    assert.equal(initial.optimizeLevel, 8)
    assert.equal(initial.createHexFile, true)
    assert.equal(initial.compilerBackend, 'sdcc')

    const updated = await writeTargetOptions(projCopy, {
      xtalMHz: 11.0592,
      memoryModel: 'large',
      optimizeLevel: 3,
      createHexFile: false,
    })
    assert.equal(updated.ok, true)
    assert.equal(updated.clockHz, 11059200)
    assert.equal(updated.xtalMHz, 11.0592)
    assert.equal(updated.memoryModel, 'large')
    assert.equal(updated.optimizeLevel, 3)
    assert.equal(updated.createHexFile, false)
    assert.ok(updated.backup)
    assertBomFree(await readFile(projCopy))

    const reread = await readTargetOptions(projCopy)
    assert.equal(reread.xtalMHz, 11.0592)
    assert.equal(reread.memoryModel, 'large')
    assert.equal(reread.optimizeLevel, 3)
    assert.equal(reread.createHexFile, false)
    assert.equal(reread.compilerBackend, 'keil')

    const projInfo = await readProjectInfo(projCopy)
    assert.equal(projInfo.createHexFile, false)

    // Validation failures
    for (const badPatch of [
      { xtalMHz: 0 },
      { xtalMHz: -12 },
      { xtalMHz: 250 },
      { xtalMHz: 'not-a-number' },
      { memoryModel: 'huge' },
      { optimizeLevel: -1 },
      { optimizeLevel: 10 },
      { optimizeLevel: 4.5 },
      { createHexFile: '1' },
    ]) {
      const bad = await writeTargetOptions(projCopy, badPatch)
      assert.equal(bad.ok, false)
      assert.equal(bad.status, 400)
    }

    // Minimal fixture with missing tags + second Target that must remain untouched
    const minimalProj = join(dir, 'minimal.uvproj')
    const minimalXml = `<?xml version="1.0" encoding="UTF-8"?>
<Project>
  <Targets>
    <Target>
      <TargetName>Target A</TargetName>
      <TargetOption>
        <TargetCommonOption>
          <Device>STC89C52</Device>
          <OutputName>app</OutputName>
        </TargetCommonOption>
        <Target51>
          <Ax51><UseMpl>0</UseMpl></Ax51>
        </Target51>
      </TargetOption>
    </Target>
    <Target>
      <TargetName>Target B</TargetName>
      <TargetOption>
        <TargetCommonOption>
          <Cpu>CLOCK(12000000)</Cpu>
          <CreateHexFile>0</CreateHexFile>
        </TargetCommonOption>
        <Target51>
          <Target51Misc><MemoryModel>0</MemoryModel></Target51Misc>
          <C51><Optimize>9</Optimize></C51>
        </Target51>
      </TargetOption>
    </Target>
  </Targets>
</Project>
`
    await writeFile(minimalProj, minimalXml, 'utf8')
    const minWrite = await writeTargetOptions(minimalProj, {
      xtalMHz: 12,
      memoryModel: 'compact',
      optimizeLevel: 5,
      createHexFile: true,
    })
    assert.equal(minWrite.ok, true)
    assert.equal(minWrite.xtalMHz, 12)
    assert.equal(minWrite.memoryModel, 'compact')
    assert.equal(minWrite.optimizeLevel, 5)
    assert.equal(minWrite.createHexFile, true)

    const minAfterText = await readFile(minimalProj, 'utf8')
    assert.match(minAfterText, /<Ax51><UseMpl>0<\/UseMpl><\/Ax51>/)
    // Target B must stay completely untouched
    assert.match(minAfterText, /<TargetName>Target B<\/TargetName>[\s\S]*<Cpu>CLOCK\(12000000\)<\/Cpu>/)
    assert.match(minAfterText, /<TargetName>Target B<\/TargetName>[\s\S]*<Optimize>9<\/Optimize>/)
  })
})

test('handleProjectRoute dispatches R3 & R5 endpoints and persists projectCompilers via saveSettings', async () => {
  await inTempDir(async (dir) => {
    const { project } = await createSampleProject(dir, {
      files: [{ name: 'main.c', fileType: 1 }],
    })
    await writeFile(join(dirname(project), 'extra.c'), 'void extra(void) {}\n', 'utf8')

    let settings = {
      project,
      backup: { enabled: true, dir: '' },
      compiler: { backend: 'keil' },
      projectCompilers: {},
    }
    const saveSettings = async (fn) => {
      const patch = typeof fn === 'function' ? fn(settings) : fn
      settings = { ...settings, ...patch }
      return settings
    }

    const callRoute = async (method, pathname, bodyObj = {}) => {
      const url = new URL(`http://127.0.0.1:4870${pathname}`)
      let status = 0
      let payload = null
      const handled = await handleProjectRoute({
        req: { method },
        res: {},
        url,
        settings,
        saveSettings,
        readBody: async () => bodyObj,
        sendJson: (_res, s, v) => {
          status = s
          payload = v
        },
      })
      return { handled, status, payload }
    }

    // Wrong method -> 405
    const wrongMethod = await callRoute('GET', '/api/project/file/rename')
    assert.equal(wrongMethod.handled, true)
    assert.equal(wrongMethod.status, 405)

    // Add -> Rename -> Remove from group -> Delete
    const addRes = await callRoute('POST', '/api/project/group/add-file', { path: 'extra.c' })
    assert.equal(addRes.status, 200)
    assert.equal(addRes.payload.ok, true)

    const renRes = await callRoute('POST', '/api/project/file/rename', { path: 'extra.c', newName: 'mod.c' })
    assert.equal(renRes.status, 200)
    assert.equal(renRes.payload.updatedProject, true)

    const remRes = await callRoute('POST', '/api/project/group/remove-file', { path: 'mod.c' })
    assert.equal(remRes.status, 200)
    assert.equal(remRes.payload.ok, true)

    const delRes = await callRoute('POST', '/api/project/file/delete', { path: 'mod.c' })
    assert.equal(delRes.status, 200)
    assert.equal(delRes.payload.ok, true)

    // Target options GET & POST
    const getTo = await callRoute('GET', `/api/project/target-options?project=${encodeURIComponent(project)}`)
    assert.equal(getTo.status, 200)
    assert.equal(getTo.payload.compilerBackend, 'keil')

    const postBadCompiler = await callRoute('POST', '/api/project/target-options', {
      xtalMHz: 11.0592,
      compilerBackend: 'gcc',
    })
    assert.equal(postBadCompiler.status, 400)
    // Atomic: invalid compilerBackend did not mutate xtalMHz
    const afterBad = await readTargetOptions(project)
    assert.equal(afterBad.xtalMHz, 24)

    const postTo = await callRoute('POST', '/api/project/target-options', {
      xtalMHz: 11.0592,
      memoryModel: 'compact',
      optimizeLevel: 6,
      createHexFile: false,
      compilerBackend: 'auto',
    })
    assert.equal(postTo.status, 200)
    assert.equal(postTo.payload.xtalMHz, 11.0592)
    assert.equal(postTo.payload.memoryModel, 'compact')
    assert.equal(postTo.payload.optimizeLevel, 6)
    assert.equal(postTo.payload.createHexFile, false)
    assert.equal(postTo.payload.compilerBackend, 'auto')
    assert.equal(settings.projectCompilers[normalizeProjectKey(project)], 'auto')

    // Unmatched route returns false
    const unmatched = await callRoute('GET', '/api/other')
    assert.equal(unmatched.handled, false)

    // Explicit empty string project falls back to settings.project
    const emptyGet = await callRoute('GET', '/api/project/target-options?project=')
    assert.equal(emptyGet.status, 200)
    assert.equal(emptyGet.payload.ok, true)
    assert.equal(emptyGet.payload.xtalMHz, 11.0592)

    const emptyPost = await callRoute('POST', '/api/project/target-options', { project: '', optimizeLevel: 4 })
    assert.equal(emptyPost.status, 200)
    assert.equal(emptyPost.payload.optimizeLevel, 4)
  })
})

test('renameProjectFile preserves literal $1/$&/$$ in newName without corrupting XML', async () => {
  await inTempDir(async (dir) => {
    const { projectDir, project } = await createSampleProject(dir, {
      files: [{ name: 'main.c', fileType: 1 }, { name: 'target.c', fileType: 1 }],
    })
    const specialName = 'a$1$&$$.c'
    const res = await renameProjectFile({ project, path: 'target.c', newName: specialName })
    assert.equal(res.ok, true)
    assert.equal(res.newPath, join(projectDir, specialName))
    assert.equal(res.updatedProject, true)

    const xmlAfter = await readFile(project, 'utf8')
    assert.ok(xmlAfter.includes('<FileName>a$1$&amp;$$.c</FileName>'))
    assert.ok(xmlAfter.includes('<FilePath>.\\a$1$&amp;$$.c</FilePath>'))
    const info = await readProjectInfo(project)
    const entry = info.declaredSources.find((s) => s.name === 'a$1$&amp;$$.c')
    assert.ok(entry)
    assert.equal(entry.path, '.\\a$1$&amp;$$.c')
  })
})
