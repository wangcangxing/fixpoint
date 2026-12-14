#!/usr/bin/env node
/**
 * Regression test for inline-completion protocol fallback (no API key needed).
 *
 * Stands up a fake OpenAI-compatible backend that implements ONLY
 * /v1/chat/completions (like Ollama / vLLM / LM Studio), then drives the real
 * `server.mjs` against it and asserts:
 *
 *   1. the first request probes /completions, gets 404, and falls back to chat;
 *   2. the successful protocol is remembered, so later keystrokes do NOT pay
 *      another failing FIM probe;
 *   3. the chat request carries `thinking: {type:'disabled'}` (otherwise a
 *      thinking model answers with reasoning_content and an empty content);
 *   4. when the browser aborts (next keystroke), the UPSTREAM request is
 *      cancelled too instead of running until its timeout.
 *
 * A throwaway settings file is used so the real settings.json is never touched.
 *
 * Usage: node keil-ide/verify/fim-fallback-unit.mjs
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

let failed = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failed += 1
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      got      ${JSON.stringify(actual)}\n      expected ${JSON.stringify(expected)}`}`,
  )
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port
      probe.close(() => resolve(port))
    })
  })

const readJson = async (req) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  return raw ? JSON.parse(raw) : {}
}

const counters = { fim: 0, chat: 0, thinkingDisabled: 0, aborted: 0 }
let slowPrefixSeen = false

const backend = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (url.pathname === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    return res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock' }] }))
  }
  if (url.pathname === '/v1/completions') {
    counters.fim += 1
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
    return res.end(JSON.stringify({ error: { message: 'not found', code: 'not_found' } }))
  }
  if (url.pathname === '/v1/chat/completions') {
    counters.chat += 1
    const body = await readJson(req)
    if (body?.thinking?.type === 'disabled') counters.thinkingDisabled += 1
    const promptText = body?.messages?.at(-1)?.content ?? ''
    // A slow reply lets the test abort the client and observe the upstream cancel.
    const slow = promptText.includes('SLOW_ABORT_MARKER')
    if (slow) slowPrefixSeen = true
    let settled = false
    // `req.on('close')` means "request body fully read" on Node 16+, NOT "the
    // client went away". The connection-level signal is ServerResponse 'close'.
    res.on('close', () => {
      if (!settled) counters.aborted += 1
    })
    const answer = () => {
      if (settled) return
      settled = true
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({
        choices: [{ message: { content: 'while (t--);' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      }))
    }
    if (slow) setTimeout(answer, 3000)
    else answer()
    return
  }
  res.writeHead(404)
  res.end()
})

const backendPort = await freePort()
await new Promise((resolve) => backend.listen(backendPort, '127.0.0.1', resolve))

const hostPort = await freePort()
const sandbox = await mkdtemp(join(tmpdir(), 'fim-fallback-'))
const settingsPath = join(sandbox, 'settings.json')
await writeFile(settingsPath, '{}\n', 'utf8')

const child = spawn(process.execPath, ['server.mjs'], {
  cwd: join(dirname(fileURLToPath(import.meta.url)), '..'),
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
const waitForHost = async () => {
  for (let i = 0; i < 60; i += 1) {
    try {
      const response = await fetch(`${base}/api/health`)
      if (response.ok) return true
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return false
}

const complete = async (prefix, signal) => {
  const response = await fetch(`${base}/api/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prefix, suffix: '\n}\n', multiline: false, partialMs: 0 }),
    signal,
  })
  return response.json()
}

try {
  check('宿主在测试端口上启动', await waitForHost(), true)

  /* 1) first keystroke: FIM 404 -> chat fallback */
  const first = await complete('void delay(unsigned int t) {\n    ')
  check('chat-only 后端仍能出补全', [first.ok, first.text], [true, 'while (t--);'])
  check('第一次探测 FIM 失败后自动降级到 chat', first.attempts?.map((a) => a.kind), ['fim', 'chat'])
  check('成功的协议是 chat', first.plan?.kind, 'chat')
  check('FIM 端点被探测了一次', counters.fim, 1)
  check('chat 兜底请求带 thinking:disabled', counters.thinkingDisabled >= 1, true)

  /* 2) remembered protocol: no more failing probes */
  const second = await complete('void main(void) {\n    P1 = 0xFE;\n    ')
  check('第二次出补全', [second.ok, second.text], [true, 'while (t--);'])
  check('记住协议后不再重复失败的 FIM 探测', second.attempts?.map((a) => a.kind), ['chat'])
  check('FIM 探测总数仍为 1', counters.fim, 1)

  /* 3) client cancellation reaches the upstream */
  const before = counters.aborted
  const controller = new AbortController()
  const pending = complete('SLOW_ABORT_MARKER\n    ', controller.signal).then(
    () => 'finished',
    () => 'aborted',
  )
  await new Promise((resolve) => setTimeout(resolve, 250))
  controller.abort()
  const outcome = await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve('timeout'), 2000))])
  check('客户端请求被取消', outcome, 'aborted')
  // The cancel has to travel client -> host /api/complete -> upstream fetch;
  // asserting in the same tick as AbortController.abort() races that chain.
  await new Promise((resolve) => setTimeout(resolve, 400))
  check('慢回复的上游连接也被取消', slowPrefixSeen && counters.aborted > before, true)
} catch (error) {
  failed += 1
  console.log(`FAIL  测试执行抛异常: ${error.stack ?? error.message}`)
} finally {
  child.kill()
  backend.close()
  await rm(sandbox, { recursive: true, force: true }).catch(() => {})
  if (failed) console.log(`\n--- 宿主日志（尾部）---\n${childLog.slice(-1200)}`)
}

console.log(failed ? `\n${failed} 项失败` : '\n全部通过')
process.exitCode = failed ? 1 : 0
