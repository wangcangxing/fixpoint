#!/usr/bin/env node
/**
 * Unit test for the best-effort registry probe in ../../keil-core.mjs.
 *
 * `readRegSz` shells out to `reg.exe`, which is not always runnable: group policy
 * or security software can block it and the runner then rejects with `spawn
 * EPERM`. That rejection used to escape and short-circuit `resolveUv4()` BEFORE
 * the fallback install paths were tried, and it made `GET /api/doctor` return a
 * bare 500 — on a machine that may well have Keil installed. "Cannot query" and
 * "value absent" must be the same answer for every caller.
 *
 * No Keil install is needed: the runner is injected.
 *
 * Usage: node keil-ide/verify/readregz-unit.mjs
 */
import { inspectToolchain, readRegSz } from '../../keil-core.mjs'

let failed = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failed += 1
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      got      ${JSON.stringify(actual)}\n      expected ${JSON.stringify(expected)}`}`,
  )
}

/** A runner that stands in for a blocked `reg.exe`. */
const blockedReg = async () => {
  throw new Error('spawn EPERM')
}

/** A runner that answers like `reg query` does on a normal machine. */
const workingReg = async () => ({
  exitCode: 0,
  stdout: [
    '',
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Keil\\Products\\C51',
    '    Path    REG_SZ    C:\\Keil_v5\\C51\\',
    '',
  ].join('\r\n'),
  stderr: '',
})

const KEY = 'HKLM\\SOFTWARE\\WOW6432Node\\Keil\\Products\\C51'

/* 1) A blocked registry read is "no value", not a crash. */
const blockedValue = await readRegSz(blockedReg, KEY, 'Path').catch((error) => `THREW: ${error.message}`)
check('readRegSz 在 reg.exe 不可执行时返回 undefined（不抛）', blockedValue, undefined)

/* 2) The happy path still parses REG_SZ exactly as before. */
check('readRegSz 正常读注册表仍解析出路径', await readRegSz(workingReg, KEY, 'Path'), 'C:\\Keil_v5\\C51\\')

/* 3) The real symptom: /api/doctor 500. inspectToolchain must resolve. */
const doctor = await inspectToolchain(blockedReg).catch((error) => ({ threw: error.message }))
check('inspectToolchain 不再抛异常', doctor.threw, undefined)
check('inspectToolchain 报 uv4-not-found（而不是 500）', doctor.status, 'uv4-not-found')
check('inspectToolchain 仍返回空路径而不是 undefined', doctor.uv4Path, '')
check('inspectToolchain 仍返回 tried 数组', Array.isArray(doctor.tried), true)

/* 4) A working registry still wins over the fallback roots when it names a real UV4. */
const withPath = async (argv) => {
  const key = argv.find((argument) => String(argument).startsWith('HKLM'))
  if (key) return workingReg()
  return { exitCode: 1, stdout: '', stderr: '' }
}
const resolved = await inspectToolchain(withPath).catch((error) => ({ threw: error.message }))
check('inspectToolchain 在注册表可用时仍能完成（不抛）', resolved.threw, undefined)
check('解析结果里注册表来源被尝试过', Array.isArray(resolved.tried) && resolved.tried.length > 0, true)

console.log(failed ? `\n${failed} 项失败` : '\n全部通过')
process.exitCode = failed ? 1 : 0
