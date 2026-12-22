#!/usr/bin/env node
/**
 * Unit tests for ../../keil-workspace-tools.mjs.
 * Usage: node keil-ide/verify/workspace-tools-unit.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  patchWorkspaceFile,
  readWorkspaceFile,
  resolveWorkspaceTarget,
  writeWorkspaceFile,
} from '../../keil-workspace-tools.mjs'

async function inTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'keil-ws-tools-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('resolveWorkspaceTarget allows valid relative/absolute paths and handles Windows case-insensitivity', async () => {
  await inTempDir(async (dir) => {
    const projectDir = join(dir, 'Proj')
    await mkdir(join(projectDir, 'src'), { recursive: true })

    const rel = await resolveWorkspaceTarget({ projectDir, targetPath: 'src/main.c' })
    assert.equal(rel.ok, true)
    assert.equal(rel.path, resolve(projectDir, 'src', 'main.c'))

    if (process.platform === 'win32') {
      const altProjectDir = projectDir.replace(/^[A-Za-z]:/, (d) =>
        d[0] === d[0].toLowerCase() ? d.toUpperCase() : d.toLowerCase(),
      )
      const absMixedCase = join(altProjectDir, 'SRC', 'new_file.c')
      const mixed = await resolveWorkspaceTarget({ projectDir, targetPath: absMixedCase })
      assert.equal(mixed.ok, true)
    }
  })
})

test('resolveWorkspaceTarget rejects traversal, sibling prefix, drive-relative, and symlink escapes', async () => {
  await inTempDir(async (dir) => {
    const projectDir = join(dir, 'proj')
    const siblingDir = join(dir, 'proj-evil')
    const outsideDir = join(dir, 'outside')
    await mkdir(projectDir, { recursive: true })
    await mkdir(siblingDir, { recursive: true })
    await mkdir(outsideDir, { recursive: true })

    const traversal = await resolveWorkspaceTarget({ projectDir, targetPath: '../outside/secret.c' })
    assert.equal(traversal.ok, false)
    assert.equal(traversal.code, 'PATH_OUT_OF_BOUNDS')

    const sibling = await resolveWorkspaceTarget({ projectDir, targetPath: join(siblingDir, 'main.c') })
    assert.equal(sibling.ok, false)
    assert.equal(sibling.code, 'PATH_OUT_OF_BOUNDS')

    const driveRel = await resolveWorkspaceTarget({ projectDir, targetPath: 'C:relative.c' })
    assert.equal(driveRel.ok, false)
    assert.equal(driveRel.code, 'PATH_OUT_OF_BOUNDS')

    // Directory junction on Windows works without elevated privileges; POSIX uses 'dir'.
    const linkPath = join(projectDir, 'escaped-link')
    await symlink(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')

    const directLink = await resolveWorkspaceTarget({ projectDir, targetPath: join(linkPath, 'hit.c') })
    assert.equal(directLink.ok, false)
    assert.equal(directLink.code, 'PATH_OUT_OF_BOUNDS')

    const nestedNewThroughLink = await resolveWorkspaceTarget({
      projectDir,
      targetPath: join('escaped-link', 'new-sub', 'deep.c'),
    })
    assert.equal(nestedNewThroughLink.ok, false)
    assert.equal(nestedNewThroughLink.code, 'PATH_OUT_OF_BOUNDS')
  })
})

test('readWorkspaceFile reads inside projectDir and readRoots, reporting bomFree accurately', async () => {
  await inTempDir(async (dir) => {
    const projectDir = join(dir, 'proj')
    const incDir = join(dir, 'c51-inc')
    const outsideDir = join(dir, 'outside')
    await mkdir(projectDir, { recursive: true })
    await mkdir(incDir, { recursive: true })
    await mkdir(outsideDir, { recursive: true })

    await writeFile(join(projectDir, 'main.c'), 'void main(void) {}\n', 'utf8')
    await writeFile(join(incDir, 'reg51.h'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('sfr P0 = 0x80;')]))
    await writeFile(join(outsideDir, 'secret.txt'), 'nope', 'utf8')

    const projRead = await readWorkspaceFile({ projectDir, path: 'main.c' })
    assert.equal(projRead.ok, true)
    assert.equal(projRead.bomFree, true)
    assert.match(projRead.text, /void main/)

    const incRead = await readWorkspaceFile({ projectDir, path: join(incDir, 'reg51.h'), readRoots: [incDir] })
    assert.equal(incRead.ok, true)
    assert.equal(incRead.bomFree, false)
    assert.match(incRead.text, /sfr P0/)

    const blocked = await readWorkspaceFile({ projectDir, path: join(outsideDir, 'secret.txt'), readRoots: [incDir] })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'PATH_OUT_OF_BOUNDS')
  })
})

test('writeWorkspaceFile strips BOM, creates pre-write backups, and supports custom backup dir or disabled backup', async () => {
  await inTempDir(async (dir) => {
    const projectDir = join(dir, 'proj')
    const customBackupDir = join(dir, 'ext-backups')
    await mkdir(projectDir, { recursive: true })

    const created = await writeWorkspaceFile({
      projectDir,
      path: 'src/led.c',
      text: '\uFEFF#include <reg51.h>\nvoid main(void) {}\n',
    })
    assert.equal(created.ok, true)
    assert.equal(created.created, true)
    assert.equal(created.backup, '')
    assert.equal(created.bomFree, true)

    const disk1 = await readFile(join(projectDir, 'src', 'led.c'))
    assert.equal(disk1[0] === 0xef && disk1[1] === 0xbb && disk1[2] === 0xbf, false)
    assert.equal(disk1.toString('utf8'), '#include <reg51.h>\nvoid main(void) {}\n')

    const updated = await writeWorkspaceFile({
      projectDir,
      path: 'src/led.c',
      text: '#include <reg51.h>\nvoid main(void) { P1 = 0x55; }\n',
    })
    assert.equal(updated.ok, true)
    assert.equal(updated.created, false)
    assert.ok(updated.backup.startsWith(join(projectDir, '.backups')))
    assert.equal(await readFile(updated.backup, 'utf8'), '#include <reg51.h>\nvoid main(void) {}\n')

    const updatedCustom = await writeWorkspaceFile({
      projectDir,
      path: 'src/led.c',
      text: '/* v3 */\n',
      backup: { enabled: true, dir: customBackupDir },
    })
    assert.equal(updatedCustom.ok, true)
    assert.ok(updatedCustom.backup.startsWith(customBackupDir))
    assert.match(await readFile(updatedCustom.backup, 'utf8'), /P1 = 0x55/)

    const noBackup = await writeWorkspaceFile({
      projectDir,
      path: 'src/led.c',
      text: '/* v4 */\n',
      backup: { enabled: false },
    })
    assert.equal(noBackup.ok, true)
    assert.equal(noBackup.backup, '')
  })
})

test('patchWorkspaceFile applies atomic edits with backup and rolls back cleanly on any failure', async () => {
  await inTempDir(async (dir) => {
    const projectDir = join(dir, 'proj')
    await mkdir(projectDir, { recursive: true })
    const file = join(projectDir, 'main.c')
    const initial = 'int a = 1;\r\nint b = 2;\r\nint a2 = 1;\r\n'
    await writeFile(file, initial, 'utf8')

    // Ambiguous oldText in edit 2 must abort edit 1 too, without writing or backing up.
    const failedAmbiguous = await patchWorkspaceFile({
      projectDir,
      path: 'main.c',
      edits: [
        { oldText: 'int b = 2;', newText: 'int b = 20;' },
        { oldText: '= 1;', newText: '= 9;' },
      ],
    })
    assert.equal(failedAmbiguous.ok, false)
    assert.equal(failedAmbiguous.code, 'PATCH_FAILED')
    assert.equal(await readFile(file, 'utf8'), initial)
    assert.deepEqual(await readdir(projectDir), ['main.c'])

    // Line-range out of bounds aborts atomically.
    const failedRange = await patchWorkspaceFile({
      projectDir,
      path: 'main.c',
      edits: [{ startLine: 2, endLine: 99, newText: 'bad' }],
    })
    assert.equal(failedRange.ok, false)
    assert.equal(await readFile(file, 'utf8'), initial)

    // Valid multi-edit patch (text + replaceAll + line range) succeeds with backup.
    const patched = await patchWorkspaceFile({
      projectDir,
      path: 'main.c',
      edits: [
        { oldText: 'int b = 2;', newText: 'int b = 42;' },
        { oldText: '= 1;', newText: '= 7;', replaceAll: true },
        { startLine: 1, endLine: 1, newText: 'int a = 100;' },
      ],
    })
    assert.equal(patched.ok, true)
    assert.equal(patched.applied, 3)
    assert.equal(patched.bomFree, true)
    assert.ok(patched.backup)
    assert.equal(await readFile(patched.backup, 'utf8'), initial)
    assert.equal(await readFile(file, 'utf8'), 'int a = 100;\r\nint b = 42;\r\nint a2 = 7;\r\n')
  })
})
