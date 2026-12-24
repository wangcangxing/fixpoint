#!/usr/bin/env node
/**
 * Black-box HTTP integration tests for R2–R6 host wiring in `keil-ide/server.mjs`:
 *   - R2: `/api/search`, `/api/search/replace` (405/403 guards), `/api/plugins` & `keil_grep` auto-approve
 *   - R3: `/api/project/file/*` & `/api/project/group/*`, backups, 403 guards, tree `groupName`/`targetName`
 *   - R4: `/api/debug/pc` disconnected contract & `/api/debug/breakpoint/set` `{ file, line }`
 *   - R5: `/api/project/target-options`, `GET /api/settings` read-does-not-rewrite, `/api/build` precedence
 *   - R6: `/api/proteus/status`, `/api/proteus/inspect`, `/api/proteus/bind`, `/api/proteus/launch`
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { c51ProjectXml } from '../../keil-project.mjs'
import { normalizeProjectKey } from '../../keil-project-ops.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const ideDir = resolve(here, '..')
const execFileAsync = promisify(execFile)

async function createMockSdcc(dir) {
  if (process.platform === 'win32') {
    const cscCandidates = [
      'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
      'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
    ]
    let cscPath = ''
    for (const c of cscCandidates) {
      if (await stat(c).then((s) => s.isFile(), () => false)) {
        cscPath = c
        break
      }
    }
    if (!cscPath) return ''
    const csPath = join(dir, 'mock-sdcc.cs')
    const exePath = join(dir, 'mock-sdcc.exe')
    await writeFile(
      csPath,
      [
        'using System;',
        'using System.IO;',
        'class MockSdcc {',
        '  static int Main(string[] args) {',
        '    if (args.Length > 0 && args[0] == "--version") {',
        '      Console.WriteLine("SDCC : mcs51 4.4.0");',
        '      return 0;',
        '    }',
        '    Console.WriteLine("MOCK_SDCC_ARGS: " + string.Join(" ", args));',
        '    for (int i = 0; i < args.Length - 1; i++) {',
        '      if (args[i] == "-o") {',
        '        string d = Path.GetDirectoryName(args[i + 1]);',
        '        if (!string.IsNullOrEmpty(d)) Directory.CreateDirectory(d);',
        '        File.WriteAllText(args[i + 1], ":00000001FF\\n");',
        '      }',
        '    }',
        '    return 0;',
        '  }',
        '}',
        '',
      ].join('\r\n'),
      'utf8',
    )
    await execFileAsync(cscPath, ['/nologo', `/out:${exePath}`, csPath], { windowsHide: true, timeout: 15000 })
    return exePath
  }

  const shPath = join(dir, 'mock-sdcc.sh')
  await writeFile(
    shPath,
    [
      '#!/usr/bin/env sh',
      'if [ "$1" = "--version" ]; then echo "SDCC : mcs51 4.4.0"; exit 0; fi',
      'echo "MOCK_SDCC_ARGS: $*"',
      'out=""',
      'while [ $# -gt 0 ]; do',
      '  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi',
      '  shift',
      'done',
      'if [ -n "$out" ]; then mkdir -p "$(dirname "$out")" && echo ":00000001FF" > "$out"; fi',
      'exit 0',
      '',
    ].join('\n'),
    'utf8',
  )
  await chmod(shPath, 0o755)
  return shPath
}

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

async function waitForHealth(base, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`)
      if (res.ok) return true
    } catch {
      // starting
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`server did not become healthy at ${base}`)
}

async function startHost({ settingsPath, credentialsPath, extraEnv = {} }) {
  const port = await getFreePort()
  const base = `http://127.0.0.1:${port}`
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ideDir,
    env: {
      ...process.env,
      KEIL_IDE_PORT: String(port),
      KEIL_IDE_SETTINGS: settingsPath,
      KEIL_IDE_CREDENTIALS: credentialsPath,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  child.stdout.on('data', (c) => { logs += c.toString() })
  child.stderr.on('data', (c) => { logs += c.toString() })
  try {
    await waitForHealth(base)
  } catch (err) {
    child.kill()
    throw new Error(`${err.message}\n${logs}`)
  }
  return {
    base,
    port,
    async stop() {
      if (child.exitCode === null) {
        child.kill()
        await new Promise((r) => child.once('exit', r))
      }
    },
  }
}

async function parseSseEvents(resp) {
  const text = await resp.text()
  const events = []
  for (const frame of text.split('\n\n')) {
    const line = frame.split('\n').find((l) => l.startsWith('data:'))
    if (!line) continue
    try {
      events.push(JSON.parse(line.slice(5).trim()))
    } catch {
      // ignore non-json frames
    }
  }
  return events
}

test('R2: /api/search, /api/search/replace, 405/403 guards, /api/plugins & keil_grep auto-approve', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-feat-r2-'))
  const projDir = join(dir, 'proj')
  const outsideDir = join(dir, 'outside')
  await mkdir(join(projDir, 'src'), { recursive: true })
  await mkdir(outsideDir, { recursive: true })

  const uvproj = join(projDir, 'app.uvproj')
  await writeFile(
    uvproj,
    c51ProjectXml({ outputName: 'app', files: [{ name: 'main.c', fileType: 1 }] }),
    'utf8',
  )
  await writeFile(
    join(projDir, 'main.c'),
    'void main(void) {\n  int led_val = 1;\n  int led_value = 2;\n  LED_ON();\n}\n',
    'utf8',
  )
  await writeFile(join(projDir, 'src', 'boot.a51'), '; LED_ON\n  ORG 0000H\n  END\n', 'utf8')
  await writeFile(join(outsideDir, 'secret.c'), 'LED_ON();\n', 'utf8')

  let chatTurn = 0
  const mockPort = await getFreePort()
  const mockOpenAi = createHttpServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      if (req.url === '/v1/chat/completions') {
        chatTurn += 1
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        if (chatTurn === 1) {
          res.write(`data: ${JSON.stringify({
            choices: [{
              index: 0,
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'call_grep_1',
                  type: 'function',
                  function: { name: 'keil_grep', arguments: JSON.stringify({ query: 'LED_ON' }) },
                }],
              },
            }],
          })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'GREP_DONE' } }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
        }
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise((r) => mockOpenAi.listen(mockPort, '127.0.0.1', r))

  const settingsPath = join(dir, 'settings.json')
  const credsPath = join(dir, '.credentials.json')
  await writeFile(
    settingsPath,
    JSON.stringify({
      project: uvproj,
      ai: {
        mode: 'openai',
        baseURL: `http://127.0.0.1:${mockPort}/v1`,
        model: 'mock-model',
        apiKey: 'sk-mock',
        stream: true,
      },
    }),
    'utf8',
  )

  const host = await startHost({ settingsPath, credentialsPath: credsPath })
  try {
    // 1) GET /api/search (keyword, case-insensitive)
    const getSearchRes = await fetch(`${host.base}/api/search?q=led_on`)
    assert.equal(getSearchRes.status, 200)
    const getSearch = await getSearchRes.json()
    assert.equal(getSearch.ok, true)
    assert.equal(getSearch.totalMatches, 2)
    assert.deepEqual(getSearch.results.map((r) => r.relativePath).sort(), ['main.c', 'src/boot.a51'])

    // 2) POST /api/search (regex, caseSensitive, wholeWord)
    const postSearchRes = await fetch(`${host.base}/api/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'led_val', caseSensitive: true, wholeWord: true }),
    })
    assert.equal(postSearchRes.status, 200)
    const postSearch = await postSearchRes.json()
    assert.equal(postSearch.totalMatches, 1)
    assert.equal(postSearch.results[0].matches[0].line, 2)

    const regexSearchRes = await fetch(`${host.base}/api/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'led_val(ue)?', isRegex: true, caseSensitive: true }),
    })
    assert.equal(regexSearchRes.status, 200)
    assert.equal((await regexSearchRes.json()).totalMatches, 2)

    // 3) GET /api/search/replace -> 405
    const replaceGet = await fetch(`${host.base}/api/search/replace`)
    assert.equal(replaceGet.status, 405)

    // 4) POST /api/search/replace inserts literal $1/$& safely and creates backups
    const repRes = await fetch(`${host.base}/api/search/replace`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: 'led_val',
        replaceText: 'pin_$1_$&',
        caseSensitive: true,
        wholeWord: true,
      }),
    })
    assert.equal(repRes.status, 200)
    const repBody = await repRes.json()
    assert.equal(repBody.ok, true)
    assert.equal(repBody.filesChanged, 1)
    assert.equal(repBody.totalReplacements, 1)
    assert.ok(repBody.files[0].backup)
    const updatedMain = await readFile(join(projDir, 'main.c'), 'utf8')
    assert.match(updatedMain, /int pin_\$1_\$& = 1;/)
    assert.match(updatedMain, /int led_value = 2;/)

    // 5) Out-of-bounds traversal rejected with 403
    const oobRes = await fetch(`${host.base}/api/search/replace`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: 'LED_ON',
        replaceText: 'LED_OFF',
        files: [join(outsideDir, 'secret.c')],
      }),
    })
    assert.equal(oobRes.status, 403)
    assert.equal(await readFile(join(outsideDir, 'secret.c'), 'utf8'), 'LED_ON();\n')

    // 6) GET /api/plugins lists keil_grep (46 tools total) and POST /api/tools/call works
    const pluginsRes = await fetch(`${host.base}/api/plugins`)
    assert.equal(pluginsRes.status, 200)
    const pluginsBody = await pluginsRes.json()
    assert.equal(pluginsBody.counts.tools, 46)
    assert.ok(pluginsBody.tools.some((t) => t.name === 'keil_grep'))

    const callRes = await fetch(`${host.base}/api/tools/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'keil_grep', args: { query: 'LED_ON' } }),
    })
    assert.equal(callRes.status, 200)
    const callBody = await callRes.json()
    assert.equal(callBody.ok, true)
    assert.equal(callBody.result.ok, true)
    assert.equal(callBody.result.totalMatches, 2)

    // 7) keil_grep is in AUTO_APPROVE_TOOLS (SSE toolCall has auto: true, no toolApproval)
    const chatRes = await fetch(`${host.base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ prompt: 'search LED_ON', useTools: true }),
    })
    assert.equal(chatRes.status, 200)
    const events = await parseSseEvents(chatRes)
    const toolCallEvent = events.find((e) => e.toolCall?.name === 'keil_grep')
    assert.ok(toolCallEvent, 'expected keil_grep toolCall SSE event')
    assert.equal(toolCallEvent.toolCall.auto, true)
    assert.equal(events.some((e) => Boolean(e.toolApproval)), false, 'keil_grep must auto-approve without prompt')
    const toolResultEvent = events.find((e) => e.toolResult?.name === 'keil_grep')
    assert.ok(toolResultEvent?.toolResult?.ok)
    const doneEvent = events.find((e) => e.done)
    assert.equal(doneEvent?.text, 'GREP_DONE')
  } finally {
    await host.stop()
    mockOpenAi.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('R3: project file rename, group remove/add, delete, backups, 403 boundary checks, and tree groupName/targetName', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-feat-r3-'))
  const projDir = join(dir, 'proj')
  const outsideDir = join(dir, 'outside')
  await mkdir(projDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })

  const uvproj = join(projDir, 'app.uvproj')
  await writeFile(
    uvproj,
    c51ProjectXml({
      outputName: 'app',
      files: [
        { name: 'main.c', fileType: 1 },
        { name: 'led.c', fileType: 1 },
      ],
    }),
    'utf8',
  )
  await writeFile(join(projDir, 'main.c'), 'void main(void) {}\n', 'utf8')
  await writeFile(join(projDir, 'led.c'), 'void led(void) {}\n', 'utf8')
  await writeFile(join(outsideDir, 'escape.c'), 'int x;\n', 'utf8')

  const settingsPath = join(dir, 'settings.json')
  const credsPath = join(dir, '.credentials.json')
  await writeFile(settingsPath, JSON.stringify({ project: uvproj }), 'utf8')

  const host = await startHost({ settingsPath, credentialsPath: credsPath })
  try {
    // 1) POST_ROUTES guards (GET -> 405)
    for (const p of [
      '/api/project/file/rename',
      '/api/project/file/delete',
      '/api/project/group/add-file',
      '/api/project/group/remove-file',
    ]) {
      const r = await fetch(`${host.base}${p}`)
      assert.equal(r.status, 405, `expected 405 on GET ${p}`)
    }

    // 2) GET /api/project tree nodes carry groupName & targetName
    const projRes1 = await (await fetch(`${host.base}/api/project`)).json()
    const targetNode = projRes1.tree.children.find((n) => n.kind === 'target')
    assert.ok(targetNode?.targetName)
    const groupNode = targetNode.children.find((n) => n.kind === 'group')
    assert.ok(groupNode?.groupName)
    assert.equal(groupNode.targetName, targetNode.targetName)
    const ledNode = groupNode.children.find((n) => n.label === 'led.c')
    assert.equal(ledNode?.groupName, groupNode.groupName)
    assert.equal(ledNode?.targetName, targetNode.targetName)

    // 3) Rename led.c -> blink.c
    const renRes = await fetch(`${host.base}/api/project/file/rename`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'led.c', newName: 'blink.c' }),
    })
    assert.equal(renRes.status, 200)
    const renBody = await renRes.json()
    assert.equal(renBody.ok, true)
    assert.ok(renBody.backup)
    assert.ok(renBody.projectBackup)
    assert.equal(await stat(join(projDir, 'led.c')).catch(() => null), null)
    assert.equal(await readFile(join(projDir, 'blink.c'), 'utf8'), 'void led(void) {}\n')

    // 4) Remove blink.c from group (keeps file on disk -> orphan)
    const remRes = await fetch(`${host.base}/api/project/group/remove-file`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'blink.c', groupName: groupNode.groupName }),
    })
    assert.equal(remRes.status, 200)
    const remBody = await remRes.json()
    assert.equal(remBody.ok, true)
    assert.ok(remBody.backup)
    assert.ok(await stat(join(projDir, 'blink.c')))

    const projResAfterRemove = await (await fetch(`${host.base}/api/project`)).json()
    assert.ok(projResAfterRemove.sources.orphans.includes('blink.c'))

    // 5) Re-add blink.c to group
    const addRes = await fetch(`${host.base}/api/project/group/add-file`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'blink.c', groupName: groupNode.groupName }),
    })
    assert.equal(addRes.status, 200)
    const addBody = await addRes.json()
    assert.equal(addBody.ok, true)
    assert.ok(addBody.backup)

    // 6) Delete blink.c (backup created + removed from disk & .uvproj)
    const delRes = await fetch(`${host.base}/api/project/file/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'blink.c' }),
    })
    assert.equal(delRes.status, 200)
    const delBody = await delRes.json()
    assert.equal(delBody.ok, true)
    assert.ok(delBody.backup)
    assert.equal(await stat(join(projDir, 'blink.c')).catch(() => null), null)
    const backups = await readdir(join(projDir, '.backups'))
    assert.ok(backups.length >= 4)

    // 7) 403 boundary & protected project file checks
    for (const badReq of [
      { url: '/api/project/file/rename', body: { path: '../outside/escape.c', newName: 'hacked.c' } },
      { url: '/api/project/file/rename', body: { path: 'app.uvproj', newName: 'evil.uvproj' } },
      { url: '/api/project/file/delete', body: { path: '../outside/escape.c' } },
      { url: '/api/project/file/delete', body: { path: 'app.uvproj' } },
    ]) {
      const r = await fetch(`${host.base}${badReq.url}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(badReq.body),
      })
      assert.equal(r.status, 403, `expected 403 on ${badReq.url} ${JSON.stringify(badReq.body)}`)
    }
    assert.ok(await stat(join(outsideDir, 'escape.c')))
    assert.ok(await stat(uvproj))
  } finally {
    await host.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('R4: /api/debug/pc disconnected contract and /api/debug/breakpoint/set { file, line }', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-feat-r4-'))
  const settingsPath = join(dir, 'settings.json')
  const credsPath = join(dir, '.credentials.json')
  await writeFile(settingsPath, '{}\n', 'utf8')

  const host = await startHost({ settingsPath, credentialsPath: credsPath })
  try {
    const pcPost = await fetch(`${host.base}/api/debug/pc`, { method: 'POST' })
    assert.equal(pcPost.status, 405)

    const pcRes = await fetch(`${host.base}/api/debug/pc`)
    assert.equal(pcRes.status, 200)
    const pcBody = await pcRes.json()
    assert.deepEqual(pcBody, { ok: true, connected: false, pc: null, pcHex: '', location: null })

    // Invalid line -> 400
    const badLineRes = await fetch(`${host.base}/api/debug/breakpoint/set`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file: 'main.c', line: 0 }),
    })
    assert.equal(badLineRes.status, 400)

    // Valid { file, line } without expression is accepted by route and forwarded to uvscClient
    // (returns 502 UVSC_ERROR when KeilUvscMcp.exe is present but disconnected, or 503 UVSC_UNAVAILABLE if absent)
    const validFileLineRes = await fetch(`${host.base}/api/debug/breakpoint/set`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file: 'main.c', line: 14 }),
    })
    assert.ok(validFileLineRes.status === 502 || validFileLineRes.status === 503, `unexpected status ${validFileLineRes.status}`)
    const validFileLineBody = await validFileLineRes.json()
    assert.equal(validFileLineBody.ok, false)
    assert.ok(['UVSC_ERROR', 'UVSC_UNAVAILABLE'].includes(validFileLineBody.code))
  } finally {
    await host.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('R5: /api/project/target-options, GET /api/settings invariant, and /api/build compiler & model precedence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-feat-r5-'))
  const projDir = join(dir, 'proj')
  await mkdir(projDir, { recursive: true })
  const uvproj = join(projDir, 'app.uvproj')
  await writeFile(
    uvproj,
    c51ProjectXml({ outputName: 'app', device: { device: 'STC8H8K64U' }, files: [{ name: 'main.c', fileType: 1 }] }),
    'utf8',
  )
  await writeFile(join(projDir, 'main.c'), 'void main(void) {}\n', 'utf8')

  const mockSdcc = await createMockSdcc(dir)
  assert.ok(mockSdcc, 'expected mock SDCC executable to be created for model precedence test')
  const settingsPath = join(dir, 'settings.json')
  const credsPath = join(dir, '.credentials.json')
  const initialSettingsRaw = JSON.stringify(
    {
      project: uvproj,
      compiler: {
        backend: 'sdcc',
        sdccPath: mockSdcc,
        model: 'large',
      },
    },
    null,
    2,
  ) + '\n'
  await writeFile(settingsPath, initialSettingsRaw, 'utf8')

  const host = await startHost({ settingsPath, credentialsPath: credsPath })
  try {
    // 1) GET /api/settings preserves read-does-not-rewrite invariant and normalizes projectCompilers in memory
    const getSettingsRes = await fetch(`${host.base}/api/settings`)
    assert.equal(getSettingsRes.status, 200)
    const settingsBody = await getSettingsRes.json()
    assert.deepEqual(settingsBody.projectCompilers, {})
    assert.equal(await readFile(settingsPath, 'utf8'), initialSettingsRaw)

    // 2) GET /api/project/target-options reads .uvproj fields
    const getToRes = await fetch(`${host.base}/api/project/target-options`)
    assert.equal(getToRes.status, 200)
    const getTo = await getToRes.json()
    assert.equal(getTo.ok, true)
    assert.equal(getTo.memoryModel, 'small')
    assert.equal(getTo.compilerBackend, 'sdcc')

    // 3) Regression (hasProjectOverride === false): when projectCompilers has NO entry for project,
    //    settings.compiler.model ('large') must win over .uvproj default memoryModel ('small')
    const buildGlobalRes = await fetch(`${host.base}/api/build`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: uvproj }),
    })
    assert.equal(buildGlobalRes.status, 200)
    const buildGlobal = await buildGlobalRes.json()
    assert.equal(buildGlobal.value?.status, 'ok', `unexpected build result: ${JSON.stringify(buildGlobal)}`)
    assert.match(buildGlobal.value.log || '', /MOCK_SDCC_ARGS:.*--model-large/)

    // 4) Switch global compiler backend to 'keil' (keeping model: 'large'), then set per-project Target Options
    const setKeilGlobalRes = await fetch(`${host.base}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ compiler: { backend: 'keil', sdccPath: mockSdcc, model: 'large' } }),
    })
    assert.equal(setKeilGlobalRes.status, 200)

    const badToRes = await fetch(`${host.base}/api/project/target-options`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: uvproj, compilerBackend: 'clang' }),
    })
    assert.equal(badToRes.status, 400)

    const postToRes = await fetch(`${host.base}/api/project/target-options`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project: uvproj,
        xtalMHz: 11.0592,
        memoryModel: 'compact',
        optimizeLevel: 5,
        createHexFile: false,
        compilerBackend: 'sdcc',
      }),
    })
    assert.equal(postToRes.status, 200)
    const postTo = await postToRes.json()
    assert.equal(postTo.ok, true)
    assert.equal(postTo.xtalMHz, 11.0592)
    assert.equal(postTo.memoryModel, 'compact')
    assert.equal(postTo.optimizeLevel, 5)
    assert.equal(postTo.createHexFile, false)
    assert.equal(postTo.compilerBackend, 'sdcc')
    assert.ok(postTo.backup)

    const persistedSettings = JSON.parse(await readFile(settingsPath, 'utf8'))
    assert.equal(persistedSettings.projectCompilers[normalizeProjectKey(uvproj)], 'sdcc')

    // Reload via GET /api/project/target-options confirms persistence
    const getToAfter = await (await fetch(`${host.base}/api/project/target-options?project=${encodeURIComponent(uvproj)}`)).json()
    assert.equal(getToAfter.xtalMHz, 11.0592)
    assert.equal(getToAfter.memoryModel, 'compact')
    assert.equal(getToAfter.optimizeLevel, 5)
    assert.equal(getToAfter.createHexFile, false)
    assert.equal(getToAfter.compilerBackend, 'sdcc')

    // 5) Regression (hasProjectOverride === true): /api/build without body.compiler/body.model resolves
    //    per-project compiler ('sdcc') over global ('keil') AND projectSdccModel ('compact' -> 'medium')
    //    over global settings.compiler.model ('large')
    const buildProjRes = await fetch(`${host.base}/api/build`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: uvproj }),
    })
    assert.equal(buildProjRes.status, 200)
    const buildProj = await buildProjRes.json()
    assert.equal(buildProj.value?.status, 'ok', `unexpected build result: ${JSON.stringify(buildProj)}`)
    assert.match(buildProj.value.log || '', /MOCK_SDCC_ARGS:.*--model-medium/)

    // 6) Explicit body.model & body.compiler override per-project override
    const buildBodyModelRes = await fetch(`${host.base}/api/build`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: uvproj, compiler: 'sdcc', model: 'small' }),
    })
    assert.equal(buildBodyModelRes.status, 200)
    const buildBodyModel = await buildBodyModelRes.json()
    assert.equal(buildBodyModel.value?.status, 'ok')
    assert.match(buildBodyModel.value.log || '', /MOCK_SDCC_ARGS:.*--model-small/)

    const buildBodyRes = await fetch(`${host.base}/api/build`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: uvproj, compiler: 'bogus-compiler' }),
    })
    assert.equal(buildBodyRes.status, 200)
    const buildBody = await buildBodyRes.json()
    assert.equal(buildBody.compiler, 'bogus-compiler')
    assert.match(buildBody.error || '', /Unsupported compiler adapter/)
  } finally {
    await host.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('R6: /api/proteus/status, /api/proteus/inspect, /api/proteus/bind, and /api/proteus/launch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-feat-r6-'))
  const projDir = join(dir, 'proj')
  await mkdir(join(projDir, 'Objects'), { recursive: true })
  const uvproj = join(projDir, 'app.uvproj')
  await writeFile(uvproj, c51ProjectXml({ outputName: 'app', files: [{ name: 'main.c', fileType: 1 }] }), 'utf8')
  await writeFile(join(projDir, 'main.c'), 'void main(void) {}\n', 'utf8')
  const hexPath = join(projDir, 'Objects', 'app.hex')
  await writeFile(hexPath, ':00000001FF\n', 'utf8')

  const pdsprjPath = join(projDir, 'sim.pdsprj')
  await writeFile(
    pdsprjPath,
    [
      '<PROJECT NAME="Sim">',
      '  <COMPONENT REF="U1" NAME="AT89C51">',
      '    <PROPERTY NAME="CLOCK" VALUE="11.0592MHz"/>',
      '    <PROPERTY NAME="PROGRAM" VALUE="old.hex"/>',
      '  </COMPONENT>',
      '</PROJECT>',
      '',
    ].join('\n'),
    'utf8',
  )

  const settingsPath = join(dir, 'settings.json')
  const credsPath = join(dir, '.credentials.json')
  await writeFile(settingsPath, JSON.stringify({ project: uvproj }), 'utf8')

  const host = await startHost({ settingsPath, credentialsPath: credsPath })
  try {
    // 1) POST_ROUTES guards (GET -> 405)
    for (const p of ['/api/proteus/inspect', '/api/proteus/bind', '/api/proteus/launch']) {
      const r = await fetch(`${host.base}${p}`)
      assert.equal(r.status, 405, `expected 405 on GET ${p}`)
    }

    // 2) GET /api/proteus/status returns 200 with friendlyMessage and active project hex info
    const statusRes = await fetch(`${host.base}/api/proteus/status`)
    assert.equal(statusRes.status, 200)
    const statusBody = await statusRes.json()
    assert.equal(statusBody.ok, true)
    assert.equal(typeof statusBody.available, 'boolean')
    assert.ok(typeof statusBody.friendlyMessage === 'string' && statusBody.friendlyMessage.length > 0)
    assert.equal(statusBody.hexPath, hexPath)
    assert.equal(statusBody.hexExists, true)

    // 3) POST /api/proteus/inspect
    const badInspect = await fetch(`${host.base}/api/proteus/inspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePath: join(projDir, 'main.c') }),
    })
    assert.equal(badInspect.status, 400)

    const inspectRes = await fetch(`${host.base}/api/proteus/inspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePath: pdsprjPath }),
    })
    assert.equal(inspectRes.status, 200)
    const inspectBody = await inspectRes.json()
    assert.equal(inspectBody.ok, true)
    assert.equal(inspectBody.clock, '11.0592MHz')
    assert.equal(inspectBody.firmware, 'old.hex')
    assert.equal(inspectBody.mcus[0].name, 'AT89C51')

    // 4) POST /api/proteus/bind (defaults hexPath to active project's hexPath, creates backup)
    const bindRes = await fetch(`${host.base}/api/proteus/bind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePath: pdsprjPath }),
    })
    assert.equal(bindRes.status, 200)
    const bindBody = await bindRes.json()
    assert.equal(bindBody.ok, true)
    assert.equal(bindBody.firmware, hexPath)
    assert.ok(bindBody.backup)

    const inspectAfterBind = await (
      await fetch(`${host.base}/api/proteus/inspect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePath: pdsprjPath }),
      })
    ).json()
    assert.equal(inspectAfterBind.firmware, hexPath)

    // 5) POST /api/proteus/launch validation & 503 PROTEUS_UNAVAILABLE when Proteus is absent
    const launchBadExt = await fetch(`${host.base}/api/proteus/launch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePath: join(projDir, 'main.c') }),
    })
    assert.equal(launchBadExt.status, 400)

    const launchMissing = await fetch(`${host.base}/api/proteus/launch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePath: join(projDir, 'missing.pdsprj') }),
    })
    assert.equal(launchMissing.status, 404)

    if (!statusBody.available) {
      const launchUnavail = await fetch(`${host.base}/api/proteus/launch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePath: pdsprjPath }),
      })
      assert.equal(launchUnavail.status, 503)
      const unavailBody = await launchUnavail.json()
      assert.equal(unavailBody.ok, false)
      assert.equal(unavailBody.code, 'PROTEUS_UNAVAILABLE')
      assert.ok(typeof unavailBody.friendlyMessage === 'string' && unavailBody.friendlyMessage.length > 0)
    }
  } finally {
    await host.stop()
    await rm(dir, { recursive: true, force: true })
  }
})
