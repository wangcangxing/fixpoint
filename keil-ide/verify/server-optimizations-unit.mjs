#!/usr/bin/env node
/** Real HTTP regression for chat history, build status and completion context. */
import { spawn } from 'node:child_process'
import { createServer, request } from 'node:http'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..', '..')
const demoProject = join(root, 'demo', 'led.uvproj')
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
const readJson = async (req) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  return raw ? JSON.parse(raw) : {}
}
const chatRequests = []
let completionRequest = null
const completionRequests = []
const backend = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (url.pathname === '/v1/chat/completions') {
    const body = await readJson(req)
    chatRequests.push(body)
    const last = body.messages?.at(-1)?.content ?? ''
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    return res.end(JSON.stringify({
      choices: [{ message: { content: `答复：${last}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
    }))
  }
  if (url.pathname === '/v1/completions') {
    completionRequest = await readJson(req)
    completionRequests.push(completionRequest)
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    return res.end(JSON.stringify({ choices: [{ text: 'P1 = 0xFE;' }] }))
  }
  res.writeHead(404)
  res.end()
})
const backendPort = await freePort()
await new Promise((resolveListen) => backend.listen(backendPort, '127.0.0.1', resolveListen))
const hostPort = await freePort()
const sandbox = await mkdtemp(join(tmpdir(), 'server-optimizations-'))
const settingsPath = join(sandbox, 'settings.json')
await writeFile(settingsPath, '{}\n', 'utf8')
const cacheProjectDir = join(sandbox, 'project')
await cp(dirname(demoProject), cacheProjectDir, { recursive: true })
const cacheProject = join(cacheProjectDir, 'led.uvproj')
await writeFile(join(cacheProjectDir, 'main.c'), '#include "local.h"\nvoid main(void) {}\n', 'utf8')
await writeFile(join(cacheProjectDir, 'local.h'), '#define LOCAL_VALUE 1\n', 'utf8')
const child = spawn(process.execPath, ['server.mjs'], {
  cwd: dirname(here),
  env: {
    ...process.env,
    KEIL_IDE_PORT: String(hostPort),
    KEIL_IDE_SETTINGS: settingsPath,
    KEIL_IDE_AI_BASEURL: `http://127.0.0.1:${backendPort}/v1`,
    KEIL_IDE_AI_MODEL: 'mock',
    KEIL_IDE_AI_KEY: '',
    KEIL_IDE_INLINE_PARTIAL_MS: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let childLog = ''
child.stdout.on('data', (chunk) => { childLog += chunk })
child.stderr.on('data', (chunk) => { childLog += chunk })
const base = `http://127.0.0.1:${hostPort}`
const post = (path, body) => fetch(`${base}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
}).then((response) => response.json())

try {
  let ready = false
  for (let index = 0; index < 80; index += 1) {
    try { if ((await fetch(`${base}/api/health`)).ok) { ready = true; break } } catch { /* starting */ }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100))
  }
  check('测试宿主启动', ready, true)

  const status = await fetch(`${base}/api/build/status`).then((response) => response.json())
  check('构建状态初始形状', status, { active: false, queued: 0, current: null, last: null })
  const wrongMethod = await fetch(`${base}/api/build/status`, { method: 'POST' })
  check('构建状态拒绝非 GET', wrongMethod.status, 405)
  const reboundStatus = await new Promise((resolveStatus, reject) => {
    const probe = request(`${base}/api/build/status`, { headers: { host: 'evil.example' } }, (response) => {
      response.resume()
      response.on('end', () => resolveStatus(response.statusCode))
    })
    probe.once('error', reject)
    probe.end()
  })
  check('构建状态仍受 Host 白名单保护', reboundStatus, 403)
  for (const path of ['/api/flash/cancel', '/api/prompts/ensure', '/api/complete', '/api/chat']) {
    const response = await fetch(`${base}${path}`)
    check(`${path} 拒绝 GET`, response.status, 405)
  }
  const symbolWrongMethod = await fetch(`${base}/api/symbols?project=${encodeURIComponent(demoProject)}`, { method: 'POST' })
  check('符号索引拒绝 POST', symbolWrongMethod.status, 405)

  await Promise.all([
    post('/api/settings', { editor: { fontSize: 17 } }),
    post('/api/settings', { editor: { tabSize: 8 } }),
    post('/api/settings', { ai: { temperature: 0.7 } }),
  ])
  const mergedSettings = await fetch(`${base}/api/settings`).then((response) => response.json())
  check('并发设置补丁不互相覆盖', [mergedSettings.editor.fontSize, mergedSettings.editor.tabSize, mergedSettings.ai.temperature], [17, 8, 0.7])
  check('嵌套设置补丁保留 inline 默认值', mergedSettings.ai.inline.maxTokens, 96)

  await post('/api/chat', { prompt: '第一问' })
  await post('/api/chat', { prompt: '第二问' })
  check('第二轮请求带上第一轮历史', chatRequests[1].messages.some((message) => message.role === 'assistant' && message.content === '答复：第一问'), true)
  const history = await fetch(`${base}/api/chat/history`).then((response) => response.json())
  check('历史按用户/助手成对保存', history.messages.map((message) => message.role), ['user', 'assistant', 'user', 'assistant'])
  check('历史只保存文本', Object.keys(history.messages[0]), ['role', 'content'])
  await post('/api/chat/history/clear', {})
  const cleared = await fetch(`${base}/api/chat/history`).then((response) => response.json())
  check('清空历史后为空', cleared.messages, [])

  const symbolUrl = `${base}/api/symbols?project=${encodeURIComponent(demoProject)}`
  const [symbolA, symbolB] = await Promise.all([fetch(symbolUrl).then((response) => response.json()), fetch(symbolUrl).then((response) => response.json())])
  check('并发符号请求合并为一次扫描', [symbolA.deduped === true, symbolB.deduped === true].includes(true), true)
  check('并发符号结果一致', symbolA.symbols?.length === symbolB.symbols?.length, true)

  const completion = await post('/api/complete', {
    project: demoProject,
    prefix: 'void main(void) {\n  delay(',
    suffix: '\n}',
    multiline: false,
    partialMs: 0,
  })
  check('补全成功', completion.ok, true)
  check('补全请求注入工程符号上下文', /delay\(unsigned int t\)/.test(completionRequest?.prompt ?? ''), true)
  check('补全上下文不覆盖原始前缀', String(completionRequest?.prompt ?? '').endsWith('void main(void) {\n  delay('), true)

  const prefix = 'void main(void) {\n  delay('
  const suffixA = await post('/api/complete', { project: demoProject, prefix, suffix: '\n}', multiline: false, partialMs: 0 })
  const suffixB = await post('/api/complete', { project: demoProject, prefix, suffix: ' + 1;', multiline: false, partialMs: 0 })
  const suffixBAgain = await post('/api/complete', { project: demoProject, prefix, suffix: ' + 1;', multiline: false, partialMs: 0 })
  check('相同前缀和后缀复用已有答案', [suffixA.cached, suffixB.cached], [true, false])
  check('相同前缀不同后缀分别请求上游', [completionRequests.length, suffixBAgain.cached], [2, true])

  const cacheSymbolUrl = `${base}/api/symbols?project=${encodeURIComponent(cacheProject)}`
  const beforeHeader = await fetch(cacheSymbolUrl).then((response) => response.json())
  check('初次索引包含本地头文件宏', beforeHeader.symbols.some((symbol) => symbol.name === 'LOCAL_VALUE'), true)
  await writeFile(join(cacheProjectDir, 'local.h'), '#define LOCAL_VALUE 100\n#define ADDED_AFTER_EDIT 2\n', 'utf8')
  const afterHeader = await fetch(cacheSymbolUrl).then((response) => response.json())
  check('头文件修改后符号缓存失效', afterHeader.cached, false)
  check('头文件新增宏立即可见', afterHeader.symbols.some((symbol) => symbol.name === 'ADDED_AFTER_EDIT'), true)
} catch (error) {
  failed += 1
  console.log(`FAIL  测试异常: ${error.stack ?? error.message}`)
} finally {
  child.kill()
  backend.close()
  await rm(sandbox, { recursive: true, force: true }).catch(() => {})
  if (failed) console.log(`\n--- 宿主日志（尾部） ---\n${childLog.slice(-1600)}`)
}
console.log(failed ? `\n${failed} 项失败` : '\n全部通过')
process.exitCode = failed ? 1 : 0
