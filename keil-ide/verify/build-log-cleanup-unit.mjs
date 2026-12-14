#!/usr/bin/env node
/**
 * Unit test for the `UV4 -o` temp-log cleanup in ../../keil-core.mjs.
 *
 * buildProject() takes the process runner as a parameter, so this needs no Keil
 * install: a fake runner writes the log at exactly the path it was handed (just
 * like UV4 does) and we assert the file is gone afterwards while the parsed
 * content survived — i.e. the cleanup did not eat the feature.
 *
 * Usage: node keil-ide/verify/build-log-cleanup-unit.mjs
 */
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildProject } from '../../keil-core.mjs'

let failed = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failed += 1
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      got      ${JSON.stringify(actual)}\n      expected ${JSON.stringify(expected)}`}`,
  )
}

/** The two facts a C51 log must carry for buildProject to be useful. */
const FAKE_LOG = [
  'Rebuild target \'Target 1\'',
  'compiling main.c...',
  "main.c(14): error C202: 'P9': undefined identifier",
  'Program Size: data=9.0 xdata=0 code=64',
  '*** 1 Error(s), 0 Warning(s)',
  '',
].join('\r\n')

/**
 * A throwaway project dir with a .uvproj and a stand-in UV4.exe. The latter only
 * has to pass resolveUv4()'s `isFile()` check — the fake runner never spawns it.
 */
async function makeSandbox() {
  const dir = await mkdtemp(join(tmpdir(), 'keil-core-cleanup-'))
  const project = join(dir, 'demo.uvproj')
  await writeFile(project, '<Project><Target><TargetName>Target 1</TargetName></Target></Project>', 'utf8')
  const uv4 = join(dir, 'UV4.exe')
  await writeFile(uv4, 'stand-in for UV4.exe (never executed)', 'utf8')
  return { dir, project, uv4 }
}

/**
 * Fake runner. Only the build call carries `-o`; the `reg query` probe that
 * resolveUv4() issues first does not, so it is answered without touching disk.
 */
function makeFakeRun({ write, logText = FAKE_LOG, fail = false, record }) {
  return async (argv) => {
    const at = argv.indexOf('-o')
    if (at === -1) return { exitCode: 2, stdout: '', stderr: '' }
    const logPath = argv[at + 1]
    record(logPath)
    if (write) await writeFile(logPath, logText, 'utf8')
    if (fail) throw new Error('spawn UV4.exe ENOENT (simulated)')
    return { exitCode: 2, stdout: '', stderr: '' }
  }
}

const sandbox = await makeSandbox()
try {
  // --- 1. the normal path: log written, read, then deleted ---
  let seenLog = ''
  const value = await buildProject(makeFakeRun({ write: true, record: (p) => (seenLog = p) }), {
    project: sandbox.project,
    mode: 'build',
    uv4Path: sandbox.uv4,
  })
  check('日志路径来自 buildProject 自己的 -o', /[\\/]keil-c51-[a-z0-9]+-[a-z0-9]+\.log$/.test(seenLog), true)
  check('exitCode 原样透传', value.exitCode, 2)
  check('status 仍按 ERRORLEVEL 映射', value.status, 'errors')
  check('logAvailable = true', value.logAvailable, true)
  check('log 仍含 error C202（删除前已读入内存）', /error C202/.test(value.log), true)
  check('programSize 仍被解析', value.programSize, 'Program Size: data=9.0 xdata=0 code=64')
  check('errorCount = 1', value.errorCount, 1)
  check('logPath 字段仍在返回值里', value.logPath, seenLog)
  check('临时日志文件已删除', existsSync(seenLog), false)

  // --- 2. UV4 wrote nothing: read fails, result must still come back ---
  let seenMissing = ''
  const missing = await buildProject(makeFakeRun({ write: false, record: (p) => (seenMissing = p) }), {
    project: sandbox.project,
    mode: 'rebuild',
    uv4Path: sandbox.uv4,
  })
  check('读不到日志时 logAvailable = false', missing.logAvailable, false)
  check('读不到日志时 log 退化为 stdout/stderr', missing.log, '')
  check('读不到日志也不抛异常（拿到了结果）', typeof missing.exitCode, 'number')
  check('未生成日志时也不残留文件', existsSync(seenMissing), false)

  // --- 3. run() throws after UV4 already wrote the log ---
  let seenThrow = ''
  let thrown = ''
  try {
    await buildProject(makeFakeRun({ write: true, fail: true, record: (p) => (seenThrow = p) }), {
      project: sandbox.project,
      mode: 'build',
      uv4Path: sandbox.uv4,
    })
  } catch (error) {
    thrown = error.message
  }
  check('run 抛异常时错误照常上抛', /simulated/.test(thrown), true)
  check('run 抛异常时临时日志也已清理', existsSync(seenThrow), false)
} finally {
  await rm(sandbox.dir, { recursive: true, force: true }).catch(() => {})
}

console.log(failed ? `\n${failed} 项失败` : '\n全部通过')
process.exit(failed ? 1 : 0)
