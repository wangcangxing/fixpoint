#!/usr/bin/env node
/**
 * End-to-end HTTP integration tests for R2 + R3 host wiring in `keil-ide/server.mjs`:
 *   - Credentials separation & legacy migration (`.credentials.json` vs `settings.json`, redaction)
 *   - Discovery index URL validation (`400`), catalog browsing, and one-click install
 *   - `.continueignore` & `ai.inline.disableInFiles` completion filtering (no upstream LLM call)
 *   - `GET /api/doctor` (`compilers: { keil, sdcc }` + legacy fields) and `POST /api/build` compiler adapter
 *   - `/api/chat` SSE `done` frame carrying `skill` & `skillAuto` metadata
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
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

test('credentials migration, read-does-not-rewrite invariant, pruning, select, and redaction over HTTP', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-r2-creds-'))
  const settingsPath = join(dir, 'settings.json')
  const credsPath = join(dir, '.credentials.json')

  try {
    // 1. Clean file without legacy keys -> GET /api/settings must NOT rewrite settings.json or create .credentials.json
    const cleanRaw = '{\n  "project": "C:\\\\__missing_proj__\\\\demo.uvproj",\n  "ai": { "apiKey": "", "inline": { "enabled": true } }\n}\n'
    await writeFile(settingsPath, cleanRaw, 'utf8')
    const host1 = await startHost({ settingsPath, credentialsPath: credsPath })
    try {
      const s1 = await (await fetch(`${host1.base}/api/settings`)).json()
      assert.equal(s1.project, '')
      assert.equal(s1.ai.apiKeySet, false)
      assert.equal(await readFile(settingsPath, 'utf8'), cleanRaw)
      assert.equal(await stat(credsPath).catch(() => null), null)
    } finally {
      await host1.stop()
    }

    // 2. Legacy settings.json with plaintext keys -> migrated to .credentials.json and stripped from settings.json
    await writeFile(
      settingsPath,
      JSON.stringify({
        ai: { apiKey: 'sk-legacy-main', inline: { enabled: true, apiKey: 'sk-legacy-inline' } },
        models: [
          { id: 'ds', label: 'DeepSeek', mode: 'openai', baseURL: 'https://api.deepseek.com', model: 'deepseek-chat', apiKey: 'sk-model-ds' },
          { id: 'ol', label: 'Ollama', mode: 'openai', baseURL: 'http://127.0.0.1:11434/v1', model: 'qwen2.5', apiKey: 'sk-model-ol' },
        ],
        activeModelId: 'ds',
      }),
      'utf8',
    )

    const host2 = await startHost({ settingsPath, credentialsPath: credsPath })
    try {
      const s2 = await (await fetch(`${host2.base}/api/settings`)).json()
      assert.equal(s2.ai.apiKeySet, true)
      assert.equal(s2.ai.apiKeyHint, '****l-ds')
      assert.equal(s2.ai.inlineApiKeySet, true)
      assert.equal(s2.ai.inlineApiKeyHint, '****line')
      assert.equal('apiKey' in s2.ai, false)
      assert.equal('apiKey' in s2.ai.inline, false)
      assert.equal(s2.models[0].apiKeySet, true)
      assert.equal('apiKey' in s2.models[0], false)

      const diskSettings = JSON.parse(await readFile(settingsPath, 'utf8'))
      assert.equal(diskSettings.ai.apiKey, '')
      assert.equal(diskSettings.ai.inline.apiKey, '')
      assert.equal('apiKey' in diskSettings.models[0], false)
      assert.equal('apiKey' in diskSettings.models[1], false)

      const diskCreds = JSON.parse(await readFile(credsPath, 'utf8'))
      assert.equal(diskCreds.ai.apiKey, 'sk-legacy-main')
      assert.equal(diskCreds.ai.inlineApiKey, 'sk-legacy-inline')
      assert.deepEqual(diskCreds.models, { ds: 'sk-model-ds', ol: 'sk-model-ol' })

      // 3. POST /api/settings updating key + deleting `ol` prunes `ol` from .credentials.json
      const updRes = await fetch(`${host2.base}/api/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          models: [{ id: 'ds', label: 'DeepSeek', mode: 'openai', baseURL: 'https://api.deepseek.com', model: 'deepseek-chat', apiKey: 'sk-new-ds' }],
          activeModelId: 'ds',
        }),
      })
      assert.equal(updRes.status, 200)
      const updBody = await updRes.json()
      assert.equal(updBody.models[0].apiKeySet, true)
      assert.equal(updBody.models[0].apiKeyHint, '****w-ds')

      const diskCredsAfterPrune = JSON.parse(await readFile(credsPath, 'utf8'))
      assert.deepEqual(diskCredsAfterPrune.models, { ds: 'sk-new-ds' })
      const diskSettingsAfterPrune = JSON.parse(await readFile(settingsPath, 'utf8'))
      assert.equal('apiKey' in diskSettingsAfterPrune.models[0], false)

      // 4. POST /api/models/select preserves key in .credentials.json, returns redacted hint, never writes key to settings.json
      const selRes = await fetch(`${host2.base}/api/models/select`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'ds', reasoningEffort: 'high' }),
      })
      assert.equal(selRes.status, 200)
      const selBody = await selRes.json()
      assert.equal(selBody.ai.apiKeySet, true)
      assert.equal(selBody.ai.apiKeyHint, '****w-ds')
      const diskSettingsAfterSelect = JSON.parse(await readFile(settingsPath, 'utf8'))
      assert.equal('apiKey' in diskSettingsAfterSelect.models[0], false)

      // 5. clearApiKey clears all keys in .credentials.json
      const clrRes = await fetch(`${host2.base}/api/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ai: { clearApiKey: true } }),
      })
      assert.equal(clrRes.status, 200)
      const clrBody = await clrRes.json()
      assert.equal(clrBody.ai.apiKeySet, false)
      assert.equal(clrBody.ai.inlineApiKeySet, false)
      const diskCredsCleared = JSON.parse(await readFile(credsPath, 'utf8'))
      assert.equal(diskCredsCleared.ai.apiKey, '')
      assert.equal(diskCredsCleared.ai.inlineApiKey, '')
      assert.deepEqual(diskCredsCleared.models, {})
    } finally {
      await host2.stop()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('concurrent POST /api/settings and POST /api/models/select never clobber updated credentials or activeModelId', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-r2-race-'))
  const settingsPath = join(dir, 'settings.json')
  const credsPath = join(dir, '.credentials.json')

  try {
    await writeFile(
      settingsPath,
      JSON.stringify({
        models: [
          { id: 'm1', label: 'M1', mode: 'openai', baseURL: 'https://api.deepseek.com', model: 'deepseek-chat', apiKey: 'sk-init-m1' },
          { id: 'm2', label: 'M2', mode: 'openai', baseURL: 'https://api.deepseek.com', model: 'deepseek-reasoner', apiKey: 'sk-init-m2' },
        ],
        activeModelId: 'm1',
      }),
      'utf8',
    )

    const host = await startHost({ settingsPath, credentialsPath: credsPath })
    try {
      for (let round = 1; round <= 10; round += 1) {
        const nextKey = `sk-round-${round}-m1`
        const [rSet, rSel] = await Promise.all([
          fetch(`${host.base}/api/settings`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              models: [
                { id: 'm1', label: 'M1', mode: 'openai', baseURL: 'https://api.deepseek.com', model: 'deepseek-chat', apiKey: nextKey },
                { id: 'm2', label: 'M2', mode: 'openai', baseURL: 'https://api.deepseek.com', model: 'deepseek-reasoner' },
              ],
            }),
          }),
          fetch(`${host.base}/api/models/select`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: 'm2', reasoningEffort: 'high' }),
          }),
        ])
        assert.equal(rSet.status, 200)
        assert.equal(rSel.status, 200)

        const diskCreds = JSON.parse(await readFile(credsPath, 'utf8'))
        assert.equal(diskCreds.models.m1, nextKey, `round ${round}: m1 key must not revert to stale snapshot`)
        assert.equal(diskCreds.models.m2, 'sk-init-m2', `round ${round}: m2 key must be preserved`)

        const diskSettings = JSON.parse(await readFile(settingsPath, 'utf8'))
        for (const m of diskSettings.models) {
          assert.equal('apiKey' in m, false, `round ${round}: settings.json must never store apiKey`)
        }
        assert.equal(diskSettings.activeModelId, 'm2', `round ${round}: concurrent model selection must survive`)
      }
    } finally {
      await host.stop()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('discovery URL validation, catalog, install, completion filtering, compiler/doctor, and chat skill SSE', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-r2-http-'))
  const projDir = join(dir, 'proj')
  await mkdir(projDir, { recursive: true })
  const uvproj = join(projDir, 'app.uvproj')
  await writeFile(
    uvproj,
    c51ProjectXml({ outputName: 'app', device: { device: 'STC8H8K64U' }, files: [{ name: 'main.c', fileType: 1 }] }),
    'utf8',
  )
  await writeFile(join(projDir, 'main.c'), 'void main(void) {}\n', 'utf8')
  await writeFile(join(projDir, '.continueignore'), 'secrets/**\n*.secret.h\n', 'utf8')

  // Mock SDCC executable (Windows .cmd / POSIX .sh)
  const isWin = process.platform === 'win32'
  const mockSdcc = join(dir, isWin ? 'mock-sdcc.cmd' : 'mock-sdcc.sh')
  if (isWin) {
    await writeFile(
      mockSdcc,
      [
        '@echo off',
        'if "%1"=="--version" (',
        '  echo SDCC : mcs51 4.4.0',
        '  exit /b 0',
        ')',
        'set "OUT="',
        ':loop',
        'if "%~1"=="" goto done',
        'if "%~1"=="-o" (',
        '  set "OUT=%~2"',
        '  shift',
        ')',
        'shift',
        'goto loop',
        ':done',
        'if not "%OUT%"=="" echo :00000001FF> "%OUT%"',
        'exit /b 0',
        '',
      ].join('\r\n'),
      'utf8',
    )
  } else {
    await writeFile(
      mockSdcc,
      [
        '#!/usr/bin/env sh',
        'if [ "$1" = "--version" ]; then echo "SDCC : mcs51 4.4.0"; exit 0; fi',
        'out=""',
        'while [ $# -gt 0 ]; do',
        '  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi',
        '  shift',
        'done',
        'if [ -n "$out" ]; then echo ":00000001FF" > "$out"; fi',
        'exit 0',
        '',
      ].join('\n'),
      'utf8',
    )
    await chmod(mockSdcc, 0o755)
  }

  // Mock remote discovery + upstream OpenAI server
  const devicePackPayload = JSON.stringify({
    devices: [
      {
        name: 'CUSTOM_8051_PACK_CHIP',
        vendor: 'CustomVendor',
        family: 'C51',
        iromSize: '0x4000',
        iramSize: '0x100',
        xramSize: '0x400',
      },
    ],
  })
  const devicePackSha = createHash('sha256').update(devicePackPayload, 'utf8').digest('hex')

  const mockPort = await getFreePort()
  let completionHits = 0
  const mockServer = createHttpServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      if (reqUrl.pathname === '/index.json') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        return res.end(JSON.stringify({
          name: 'Mock Pack Index',
          devices: [
            {
              id: 'custom-8051-pack',
              name: 'Custom 8051 Pack',
              version: '1.0.0',
              url: `http://127.0.0.1:${mockPort}/packs/custom.json`,
              sha256: devicePackSha,
            },
            {
              id: 'unsafe-cred',
              name: 'Unsafe',
              url: `http://user:pass@127.0.0.1:${mockPort}/bad.json`,
            },
          ],
        }))
      }
      if (reqUrl.pathname === '/packs/custom.json') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        return res.end(devicePackPayload)
      }
      if (reqUrl.pathname === '/v1/completions' || reqUrl.pathname === '/v1/chat/completions') {
        const body = JSON.parse(raw || '{}')
        if (reqUrl.pathname === '/v1/completions' || (body.messages && String(body.messages[0]?.content ?? '').includes('autocomplete'))) {
          completionHits += 1
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          return res.end(JSON.stringify({ choices: [{ text: ' = 1;' }] }))
        }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'AI_OK' } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise((r) => mockServer.listen(mockPort, '127.0.0.1', r))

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
        inline: {
          enabled: true,
          partialMs: 0,
          apiStyle: 'fim',
          disableInFiles: ['src/generated/*.c'],
        },
      },
      compiler: {
        backend: 'sdcc',
        sdccPath: mockSdcc,
        model: 'small',
      },
    }),
    'utf8',
  )

  const host = await startHost({ settingsPath, credentialsPath: credsPath })
  try {
    // 1) POST /api/settings rejects unsafe discovery URLs with 400
    for (const badUrl of [
      'file:///C:/secret/index.json',
      'https://user:pass@example.com/index.json',
      'https://example.com/index.json#frag',
    ]) {
      const badRes = await fetch(`${host.base}/api/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ discovery: { indexes: [{ name: 'Bad', url: badUrl }] } }),
      })
      assert.equal(badRes.status, 400, `expected 400 for ${badUrl}`)
    }

    // 2) Valid discovery URL -> catalog -> POST_ROUTES check -> project-scope install -> visible in /api/devices
    const goodIdxRes = await fetch(`${host.base}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        discovery: { indexes: [{ name: 'Mock', url: `http://127.0.0.1:${mockPort}/index.json`, enabled: true }] },
      }),
    })
    assert.equal(goodIdxRes.status, 200)

    const catRes = await fetch(`${host.base}/api/discovery/catalog`)
    assert.equal(catRes.status, 200)
    const cat = await catRes.json()
    assert.equal(cat.ok, true)
    assert.equal(cat.items.length, 1)
    assert.equal(cat.items[0].id, 'custom-8051-pack')

    const installGet = await fetch(`${host.base}/api/discovery/install`)
    assert.equal(installGet.status, 405)

    const installRes = await fetch(`${host.base}/api/discovery/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ item: cat.items[0], scope: 'project', project: uvproj }),
    })
    assert.equal(installRes.status, 200)
    const installed = await installRes.json()
    assert.equal(installed.ok, true)
    assert.equal(installed.kind, 'device')

    const devRes = await (await fetch(`${host.base}/api/devices?q=CUSTOM_8051_PACK_CHIP`)).json()
    assert.equal(devRes.ok, true)
    assert.ok(devRes.devices.some((d) => d.name === 'CUSTOM_8051_PACK_CHIP'))

    // 3) Completion filtering: .continueignore and ai.inline.disableInFiles skip upstream LLM
    const c1 = await (await fetch(`${host.base}/api/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: uvproj, filePath: join(projDir, 'secrets', 'keys.h'), prefix: 'int x', suffix: '' }),
    })).json()
    assert.equal(c1.ok, true)
    assert.equal(c1.disabled, true)
    assert.equal(c1.reason, '.continueignore')
    assert.equal(completionHits, 0)

    const c2 = await (await fetch(`${host.base}/api/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: uvproj, filePath: 'src/generated/init.c', prefix: 'int x', suffix: '' }),
    })).json()
    assert.equal(c2.ok, true)
    assert.equal(c2.disabled, true)
    assert.equal(c2.reason, 'ai.inline.disableInFiles')
    assert.equal(completionHits, 0)

    const c3 = await (await fetch(`${host.base}/api/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: uvproj, filePath: join(projDir, 'main.c'), prefix: 'void main(void) {\n  P1', suffix: '\n}' }),
    })).json()
    assert.equal(c3.ok, true)
    assert.equal(c3.disabled, undefined)
    assert.equal(completionHits, 1)

    // 4) GET /api/doctor preserves top-level fields and adds compilers: { keil, sdcc }
    const doc = await (await fetch(`${host.base}/api/doctor`)).json()
    for (const key of ['uv4Path', 'uv4Source', 'c51Path', 'c51Version', 'c51Root', 'tried', 'status', 'compilers']) {
      assert.equal(key in doc, true, `/api/doctor missing key ${key}`)
    }
    assert.equal(doc.compilers.sdcc.available, true)
    assert.equal(doc.compilers.sdcc.source, 'config')
    assert.equal(doc.compilers.sdcc.sdccPath, mockSdcc)
    assert.equal(typeof doc.compilers.keil.status, 'string')

    // 5) POST /api/build routes through compileProject (SDCC & adapter validation)
    const bogusBuild = await (await fetch(`${host.base}/api/build`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: uvproj, compiler: 'bogus-compiler' }),
    })).json()
    assert.match(bogusBuild.error || '', /Unsupported compiler adapter/)
    assert.equal(bogusBuild.compiler, 'bogus-compiler')

    const missingSdccBuild = await (await fetch(`${host.base}/api/build`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: uvproj, compiler: 'sdcc', sdccPath: join(dir, 'nonexistent-sdcc.exe') }),
    })).json()
    assert.match(missingSdccBuild.error || '', /SDCC not found/)
    assert.equal(missingSdccBuild.compiler, 'sdcc')

    // 6) POST /api/chat SSE done frame emits skill & skillAuto metadata
    const chatRes = await fetch(`${host.base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ prompt: '串口 UART 波特率怎么算' }),
    })
    assert.equal(chatRes.status, 200)
    const chatEvents = await parseSseEvents(chatRes)
    const doneFrame = chatEvents.find((e) => e.done)
    assert.ok(doneFrame)
    assert.equal(doneFrame.text, 'AI_OK')
    assert.equal(typeof doneFrame.skill, 'string')
    assert.equal(typeof doneFrame.skillAuto, 'boolean')
  } finally {
    await host.stop()
    mockServer.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('project-scope device pack installed under .git root is discovered when project sits in a subdirectory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fp-r2-subdir-dev-'))
  const repoRoot = join(dir, 'repo')
  const firmwareDir = join(repoRoot, 'firmware')
  await mkdir(join(repoRoot, '.git'), { recursive: true })
  await mkdir(firmwareDir, { recursive: true })
  const uvproj = join(firmwareDir, 'app.uvproj')
  await writeFile(uvproj, c51ProjectXml({ outputName: 'app', files: [{ name: 'main.c', fileType: 1 }] }), 'utf8')
  await writeFile(join(firmwareDir, 'main.c'), 'void main(void) {}\n', 'utf8')

  const packPayload = JSON.stringify({
    devices: [
      {
        name: 'SUBDIR_REPO_CHIP_8051',
        vendor: 'RepoVendor',
        family: 'C51',
        iromSize: '0x8000',
        iramSize: '0x100',
        xramSize: '0x800',
      },
    ],
  })
  const packSha = createHash('sha256').update(packPayload, 'utf8').digest('hex')
  const mockPort = await getFreePort()
  const mockServer = createHttpServer((req, res) => {
    if (req.url === '/subdir-pack.json') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      return res.end(packPayload)
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((r) => mockServer.listen(mockPort, '127.0.0.1', r))

  const settingsPath = join(dir, 'settings.json')
  const credsPath = join(dir, '.credentials.json')
  await writeFile(settingsPath, JSON.stringify({ project: uvproj }), 'utf8')

  const host = await startHost({ settingsPath, credentialsPath: credsPath })
  try {
    const installRes = await fetch(`${host.base}/api/discovery/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        item: {
          id: 'subdir-repo-pack',
          kind: 'device',
          name: 'Subdir Repo Pack',
          url: `http://127.0.0.1:${mockPort}/subdir-pack.json`,
          sha256: packSha,
        },
        scope: 'project',
        project: uvproj,
      }),
    })
    assert.equal(installRes.status, 200)
    const installed = await installRes.json()
    assert.equal(installed.ok, true)
    assert.equal(installed.path, join(repoRoot, '.keil-ide', 'devices', 'subdir-repo-pack.json'))

    const devRes = await fetch(
      `${host.base}/api/devices?q=SUBDIR_REPO_CHIP_8051&project=${encodeURIComponent(uvproj)}`,
    )
    assert.equal(devRes.status, 200)
    const devBody = await devRes.json()
    assert.equal(devBody.ok, true)
    assert.ok(
      devBody.devices.some((d) => d.name === 'SUBDIR_REPO_CHIP_8051'),
      'GET /api/devices should discover device pack under .git root for subdirectory project',
    )
  } finally {
    await host.stop()
    mockServer.close()
    await rm(dir, { recursive: true, force: true })
  }
})
