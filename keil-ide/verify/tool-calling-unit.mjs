#!/usr/bin/env node
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ideDir = resolve(here, '..')

function getFreePort() {
  return new Promise((res, rej) => {
    const s = createNetServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => res(port))
    })
    s.on('error', rej)
  })
}

async function parseSseEvents(resp) {
  const text = await resp.text()
  const events = []
  for (const frame of text.split('\n\n')) {
    const line = frame.split('\n').find((l) => l.startsWith('data:'))
    if (!line) continue
    try { events.push(JSON.parse(line.slice(5).trim())) } catch {}
  }
  return events
}

test('AI chat executes read-only plugin tools automatically and pauses for approval on side-effect tools', async () => {
  const mockPort = await getFreePort()
  const idePort = await getFreePort()
  const tmp = mkdtempSync(join(tmpdir(), 'fp-toolcall-'))
  const settingsPath = join(tmp, 'settings.json')

  let mode = 'readonly'
  let turn = 0
  const mock = createHttpServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}')
      assert.ok(Array.isArray(body.tools) && body.tools.length >= 6, 'should pass plugin tools to model')
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      turn += 1
      if (mode === 'readonly' && turn === 1) {
        res.write(`data: ${JSON.stringify({
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                index: 0,
                id: 'call_timer_1',
                type: 'function',
                function: { name: 'keil_timer_calc', arguments: '{"kind":"timer0","foscMHz":11.0592,"periodUs":1000}' },
              }],
            },
          }],
        })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      if (mode === 'approval' && turn === 1) {
        res.write(`data: ${JSON.stringify({
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                index: 0,
                id: 'call_build_1',
                type: 'function',
                function: { name: 'keil_build', arguments: '{"action":"build"}' },
              }],
            },
          }],
        })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      const toolMsg = body.messages.find((m) => m.role === 'tool')
      assert.ok(toolMsg, 'follow-up turn should include tool result message')
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `DONE:${mode}` } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r))

  writeFileSync(settingsPath, JSON.stringify({
    ai: { mode: 'openai', baseURL: `http://127.0.0.1:${mockPort}`, model: 'mock-tool', apiKey: 'sk-test', stream: true },
  }))

  const srv = spawn('node', [join(ideDir, 'server.mjs')], {
    cwd: ideDir,
    env: { ...process.env, KEIL_IDE_PORT: String(idePort), KEIL_IDE_SETTINGS: settingsPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  try {
    await new Promise((resolvePort, reject) => {
      let buf = ''
      const timer = setTimeout(() => reject(new Error('server timeout: ' + buf)), 10000)
      srv.stdout.on('data', (d) => {
        buf += d.toString()
        if (buf.includes(`127.0.0.1:${idePort}`)) { clearTimeout(timer); resolvePort() }
      })
    })
    const base = `http://127.0.0.1:${idePort}`

    // 1) Read-only tool auto-execution
    mode = 'readonly'
    turn = 0
    const r1 = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ prompt: '算一下 1ms 定时器', useTools: true }),
    })
    const ev1 = await parseSseEvents(r1)
    assert.ok(ev1.some((e) => e.toolCall?.name === 'keil_timer_calc' && e.toolCall.auto === true))
    assert.ok(ev1.some((e) => e.toolResult?.name === 'keil_timer_calc' && e.toolResult.ok === true))
    assert.ok(ev1.some((e) => e.done && e.text === 'DONE:readonly'))

    // 2) Side-effect tool requires approval & resumes on decision
    mode = 'approval'
    turn = 0
    const r2 = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ prompt: '帮我编译', useTools: true }),
    })
    const ev2 = await parseSseEvents(r2)
    const approval = ev2.find((e) => e.toolApproval)?.toolApproval
    assert.ok(approval?.approvalId)
    assert.equal(approval.calls[0].name, 'keil_build')

    const r3 = await fetch(`${base}/api/chat/tool-decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ approvalId: approval.approvalId, decision: 'deny' }),
    })
    const ev3 = await parseSseEvents(r3)
    assert.ok(ev3.some((e) => e.toolResult?.name === 'keil_build' && e.toolResult.result?.denied === true))
    assert.ok(ev3.some((e) => e.done && e.text.includes('DONE:approval')))
  } finally {
    srv.kill()
    mock.close()
    try { rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
})
