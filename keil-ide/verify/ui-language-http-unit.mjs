#!/usr/bin/env node
/** Real HTTP regression for the persisted UI language preference. */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..', '..')
const sandbox = await mkdtemp(join(tmpdir(), 'ui-language-http-'))
const settingsPath = join(sandbox, 'settings.json')
await writeFile(settingsPath, '{}\n', 'utf8')

let failed = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      got ${JSON.stringify(actual)}\n      expected ${JSON.stringify(expected)}`}`)
}
const freePort = () => new Promise((resolvePort, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => {
    const port = probe.address().port
    probe.close(() => resolvePort(port))
  })
})
const port = await freePort()
const base = `http://127.0.0.1:${port}`
const child = spawn(process.execPath, ['server.mjs'], {
  cwd: join(root, 'keil-ide'),
  env: {
    ...process.env,
    KEIL_IDE_PORT: String(port),
    KEIL_IDE_SETTINGS: settingsPath,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let childLog = ''
child.stdout.on('data', (chunk) => { childLog += chunk })
child.stderr.on('data', (chunk) => { childLog += chunk })
const childDone = new Promise((resolveExit) => child.once('exit', resolveExit))
const getSettings = async () => {
  const response = await fetch(`${base}/api/settings`)
  if (!response.ok) throw new Error(`GET /api/settings returned ${response.status}`)
  return response.json()
}
const postSettings = async (patch) => {
  const response = await fetch(`${base}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  })
  const body = await response.json()
  if (!response.ok) throw new Error(`POST /api/settings returned ${response.status}: ${JSON.stringify(body)}`)
  return body
}

try {
  let ready = false
  for (let index = 0; index < 80; index += 1) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) {
        ready = true
        break
      }
    } catch { /* server is starting */ }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100))
  }
  check('隔离测试宿主启动', ready, true)

  const initial = await getSettings()
  check('未配置时默认界面语言为 zh', initial.ui.language, 'zh')
  check('未配置时默认界面主题为 dark', initial.ui.theme, 'dark')

  const english = await postSettings({ ui: { language: 'en' } })
  check('POST 返回英文界面语言', english.ui.language, 'en')
  check('随后 GET 保留英文界面语言', (await getSettings()).ui.language, 'en')
  const persistedEnglish = JSON.parse(await readFile(settingsPath, 'utf8'))
  check('英文界面语言写入隔离 settings', persistedEnglish.ui.language, 'en')

  for (const invalid of ['fr', '', null, 42]) {
    await postSettings({ ui: { language: invalid } })
    check(`非法语言 ${JSON.stringify(invalid)} 归一化为 zh`, (await getSettings()).ui.language, 'zh')
  }

  await postSettings({ ui: { language: 'en' } })
  const light = await postSettings({ ui: { theme: 'light' } })
  check('POST 返回浅色主题', light.ui.theme, 'light')
  const afterLight = await getSettings()
  check('随后 GET 保留浅色主题', afterLight.ui.theme, 'light')
  check('只传主题不重置英文界面语言', afterLight.ui.language, 'en')

  for (const invalid of ['blue', '', null, 42]) {
    await postSettings({ ui: { theme: invalid } })
    const afterInvalid = await getSettings()
    check(`非法主题 ${JSON.stringify(invalid)} 归一化为 dark`, afterInvalid.ui.theme, 'dark')
    check(`非法主题 ${JSON.stringify(invalid)} 保留英文界面语言`, afterInvalid.ui.language, 'en')
  }

  const restoredLight = await postSettings({ ui: { theme: 'light' } })
  check('非法主题后恢复浅色主题', restoredLight.ui.theme, 'light')

  await Promise.all([
    postSettings({ editor: { fontSize: 17 } }),
    postSettings({ editor: { tabSize: 8 } }),
    postSettings({ ai: { temperature: 0.7 } }),
    postSettings({ workspace: 'language-regression.uvmpw' }),
  ])
  const merged = await getSettings()
  check('并发设置补丁保留英文界面语言', merged.ui.language, 'en')
  check('并发设置补丁保留浅色主题', merged.ui.theme, 'light')
  check('并发设置补丁均成功合并', [
    merged.editor.fontSize,
    merged.editor.tabSize,
    merged.ai.temperature,
    merged.workspace,
  ], [17, 8, 0.7, 'language-regression.uvmpw'])
  const persistedFinal = JSON.parse(await readFile(settingsPath, 'utf8'))
  check('settings 文件中 ui.theme 持久化为 light', persistedFinal.ui.theme, 'light')
} catch (error) {
  failed += 1
  console.log(`FAIL  测试异常: ${error.stack ?? error.message}`)
} finally {
  if (child.exitCode === null) child.kill()
  await childDone
  await rm(sandbox, { recursive: true, force: true })
  if (failed) console.log(`\n--- 宿主日志（尾部） ---\n${childLog.slice(-1600)}`)
}

console.log(failed ? `\n${failed} 项失败` : '\n全部通过')
process.exitCode = failed ? 1 : 0
