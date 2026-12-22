#!/usr/bin/env node
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { c51ProjectXml } from '../../keil-project.mjs'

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
  const credsPath = join(tmp, '.credentials.json')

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
    env: {
      ...process.env,
      KEIL_IDE_PORT: String(idePort),
      KEIL_IDE_SETTINGS: settingsPath,
      KEIL_IDE_CREDENTIALS: credsPath,
    },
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

test('workspace tools: keil_read_file auto-approves, write/patch require approval with backups and chained loop, OOB rejected', async () => {
  const mockPort = await getFreePort()
  const idePort = await getFreePort()
  const tmp = mkdtempSync(join(tmpdir(), 'fp-ws-toolcall-'))
  const projDir = join(tmp, 'proj')
  mkdirSync(projDir, { recursive: true })
  const uvproj = join(projDir, 'blink.uvproj')
  const mainC = join(projDir, 'main.c')
  const outsideFile = join(tmp, 'outside.txt')
  writeFileSync(uvproj, c51ProjectXml({ outputName: 'blink', files: [{ name: 'main.c', fileType: 1 }] }), 'utf8')
  writeFileSync(mainC, 'void main(void) {\n  int a = 0;\n}\n', 'utf8')
  writeFileSync(outsideFile, 'safe-secret', 'utf8')

  const settingsPath = join(tmp, 'settings.json')
  const credsPath = join(tmp, '.credentials.json')
  writeFileSync(settingsPath, JSON.stringify({
    project: uvproj,
    ai: { mode: 'openai', baseURL: `http://127.0.0.1:${mockPort}`, model: 'mock-ws', apiKey: 'sk-test', stream: true },
  }))

  let scenario = 'chain'
  let turn = 0
  const mock = createHttpServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}')
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      turn += 1
      const emitToolCall = (id, name, args) => {
        res.write(`data: ${JSON.stringify({
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                index: 0,
                id,
                type: 'function',
                function: { name, arguments: JSON.stringify(args) },
              }],
            },
          }],
        })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      }

      if (scenario === 'chain') {
        if (turn === 1) {
          return emitToolCall('call_read_1', 'keil_read_file', { path: 'main.c' })
        }
        if (turn === 2) {
          const readResult = body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_read_1')
          assert.ok(readResult && readResult.content.includes('int a = 0;'), 'model must receive keil_read_file output')
          return emitToolCall('call_write_1', 'keil_write_file', {
            path: 'main.c',
            text: 'void main(void) {\n  int a = 1;\n}\n',
          })
        }
        if (turn === 3) {
          return emitToolCall('call_patch_1', 'keil_patch_file', {
            path: 'main.c',
            edits: [{ oldText: 'int a = 1;', newText: 'int a = 2;' }],
          })
        }
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'PATCHED_OK' } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }

      if (scenario === 'oob') {
        if (turn === 1) {
          return emitToolCall('call_oob_1', 'keil_write_file', { path: '../outside.txt', text: 'pwned' })
        }
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'OOB_HANDLED' } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      }
    })
  })
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r))

  const srv = spawn('node', [join(ideDir, 'server.mjs')], {
    cwd: ideDir,
    env: {
      ...process.env,
      KEIL_IDE_PORT: String(idePort),
      KEIL_IDE_SETTINGS: settingsPath,
      KEIL_IDE_CREDENTIALS: credsPath,
    },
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

    // 1) keil_read_file auto-approves -> keil_write_file requests approval
    scenario = 'chain'
    turn = 0
    const r1 = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ prompt: '读并修改 main.c', useTools: true }),
    })
    const ev1 = await parseSseEvents(r1)
    assert.ok(ev1.some((e) => e.toolCall?.name === 'keil_read_file' && e.toolCall.auto === true))
    assert.ok(ev1.some((e) => e.toolResult?.name === 'keil_read_file' && e.toolResult.ok === true))
    const ap1 = ev1.find((e) => e.toolApproval)?.toolApproval
    assert.ok(ap1?.approvalId)
    assert.equal(ap1.calls[0].name, 'keil_write_file')
    assert.match(readFileSync(mainC, 'utf8'), /int a = 0;/, 'file must not change before approval')

    // 2) Approve keil_write_file -> chained continuation triggers keil_patch_file approval
    const r2 = await fetch(`${base}/api/chat/tool-decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ approvalId: ap1.approvalId, decision: 'approve' }),
    })
    const ev2 = await parseSseEvents(r2)
    assert.ok(ev2.some((e) => e.toolResult?.name === 'keil_write_file' && e.toolResult.result?.ok === true))
    const ap2 = ev2.find((e) => e.toolApproval)?.toolApproval
    assert.ok(ap2?.approvalId, 'deduplicated continueToolChatLoop should chain toolApproval')
    assert.equal(ap2.calls[0].name, 'keil_patch_file')

    // 3) Approve keil_patch_file -> completes with done frame including skill metadata
    const r3 = await fetch(`${base}/api/chat/tool-decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ approvalId: ap2.approvalId, decision: 'approve' }),
    })
    const ev3 = await parseSseEvents(r3)
    assert.ok(ev3.some((e) => e.toolResult?.name === 'keil_patch_file' && e.toolResult.result?.ok === true))
    const done3 = ev3.find((e) => e.done)
    assert.ok(done3)
    assert.equal(done3.text, 'PATCHED_OK')
    assert.equal(typeof done3.skill, 'string')
    assert.equal(typeof done3.skillAuto, 'boolean')
    assert.match(readFileSync(mainC, 'utf8'), /int a = 2;/)
    const backups = readdirSync(join(projDir, '.backups'))
    assert.equal(backups.length, 2, 'write + patch should create 2 pre-write backups')

    // 4) Out-of-bounds write rejected even after approval
    scenario = 'oob'
    turn = 0
    const r4 = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ prompt: '写越界文件', useTools: true }),
    })
    const ev4 = await parseSseEvents(r4)
    const apOob = ev4.find((e) => e.toolApproval)?.toolApproval
    assert.ok(apOob?.approvalId)
    const r5 = await fetch(`${base}/api/chat/tool-decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ approvalId: apOob.approvalId, decision: 'approve' }),
    })
    const ev5 = await parseSseEvents(r5)
    const oobRes = ev5.find((e) => e.toolResult?.name === 'keil_write_file')
    assert.equal(oobRes?.toolResult?.result?.ok, false)
    assert.equal(oobRes?.toolResult?.result?.code, 'PATH_OUT_OF_BOUNDS')
    assert.equal(readFileSync(outsideFile, 'utf8'), 'safe-secret')
  } finally {
    srv.kill()
    mock.close()
    try { rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
})
