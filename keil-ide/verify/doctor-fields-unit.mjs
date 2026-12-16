#!/usr/bin/env node
/** Doctor fields when reg.exe is blocked: derive C51 root/include from UV4 layout. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspectToolchain } from '../../keil-core.mjs'

test('inspectToolchain derives c51Path and c51Root from the UV4 layout when registry is blocked', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keil-doctor-'))
  try {
    const uv4Dir = join(root, 'UV4')
    const incDir = join(root, 'C51', 'INC')
    await mkdir(uv4Dir, { recursive: true })
    await mkdir(incDir, { recursive: true })
    const uv4Path = join(uv4Dir, 'UV4.exe')
    await writeFile(uv4Path, '', 'utf8')

    // A blocked runner rejects every call, mirroring reg.exe being denied.
    const blockedRun = async () => { throw new Error('spawn EPERM') }
    const doctor = await inspectToolchain(blockedRun, uv4Path)
    assert.equal(doctor.uv4Path, uv4Path)
    assert.equal(doctor.uv4Source, 'config')
    assert.equal(doctor.status, 'ok')
    assert.equal(doctor.c51Path, join(root, 'C51'))
    assert.equal(doctor.c51Root, incDir)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
