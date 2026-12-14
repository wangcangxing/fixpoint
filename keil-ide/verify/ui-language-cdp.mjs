#!/usr/bin/env node
/**
 * Real-window UI language acceptance over Chrome DevTools Protocol.
 *
 * Uses an existing debug window when available, otherwise launches the local
 * Electron binary with an isolated CDP port. Missing Electron is an explicit
 * SKIP (exit 0), never a fake PASS. Any failed assertion exits 1.
 *
 * Usage:
 *   node verify/ui-language-cdp.mjs [cdpPort=9222]
 *   node verify/ui-language-cdp.mjs 9222 --attach-only
 *
 * The final language is restored to zh. Temporary transcript nodes are removed;
 * an Electron process launched by this script is closed afterwards. An existing
 * debug window is never closed. This script changes the saved UI language.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ideDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const attachOnly = args.includes('--attach-only')
const port = Number(args.find((arg) => /^\d+$/.test(arg)) ?? 9222)
const endpoint = `http://127.0.0.1:${port}`
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
let child
let socket
let passed = 0
let failed = 0

function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (ok) passed += 1
  else failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  if (!ok) console.log(`      got      ${JSON.stringify(actual)}\n      expected ${JSON.stringify(expected)}`)
}

async function pageTarget() {
  const response = await fetch(`${endpoint}/json`, { signal: AbortSignal.timeout(1200) })
  if (!response.ok) throw new Error(`CDP HTTP ${response.status}`)
  const targets = await response.json()
  const page = targets.find((target) => target.type === 'page' && /^http:\/\/(127\.0\.0\.1|localhost):/.test(target.url))
  if (!page) throw new Error('CDP has no localhost page target')
  return page
}

async function waitForPage(timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    if (child?.exitCode !== null && child?.exitCode !== undefined) {
      throw new Error(`Electron exited before exposing a page (code ${child.exitCode})`)
    }
    try {
      return await pageTarget()
    } catch (error) {
      lastError = error
      await sleep(250)
    }
  }
  throw new Error(`CDP page unavailable on port ${port}: ${lastError?.message}`)
}

async function launchElectron() {
  const executable = process.platform === 'win32'
    ? join(ideDir, 'node_modules', 'electron', 'dist', 'electron.exe')
    : join(ideDir, 'node_modules', 'electron', 'dist', 'electron')
  if (!existsSync(executable)) return false
  child = spawn(executable, [ideDir, `--remote-debugging-port=${port}`], {
    cwd: ideDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (chunk) => { output = `${output}${chunk}`.slice(-2000) })
  child.stderr.on('data', (chunk) => { output = `${output}${chunk}`.slice(-2000) })
  child.on('error', (error) => { output = `${output}\n${error.message}`.slice(-2000) })
  child.on('exit', (code) => {
    if (code && !socket) console.error(`Electron startup output:\n${output}`)
  })
  return true
}

function skip(reason) {
  console.log(`SKIP  UI language acceptance: ${reason}`)
  console.log(`Run manually from ${ideDir}:`)
  console.log(`  node_modules/.bin/electron . --remote-debugging-port=${port}`)
  console.log(`  node verify/ui-language-cdp.mjs ${port} --attach-only`)
}

let page
try {
  page = await waitForPage(attachOnly ? 1200 : 5000)
} catch {
  if (attachOnly) {
    skip(`no debuggable app on CDP port ${port}`)
    process.exit(0)
  }
  try {
    if (!(await launchElectron())) {
      skip('local Electron binary is missing; run npm install in keil-ide first')
      process.exit(0)
    }
    page = await waitForPage(30000)
  } catch (error) {
    skip(`Electron could not start: ${error.message}`)
    child?.kill()
    process.exit(0)
  }
}

console.log(`Target: ${page.title}  ${page.url}`)
const pending = new Map()
let nextId = 0
try {
  socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((done, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP WebSocket open timed out')), 10000)
    socket.addEventListener('open', () => { clearTimeout(timer); done() }, { once: true })
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket failed')) }, { once: true })
  })
} catch (error) {
  console.error(`FAIL  CDP connection: ${error.message}`)
  child?.kill()
  process.exit(1)
}

socket.addEventListener('message', (event) => {
  const message = JSON.parse(event.data)
  const request = pending.get(message.id)
  if (!request) return
  pending.delete(message.id)
  clearTimeout(request.timer)
  if (message.error) request.reject(new Error(`${request.method}: ${message.error.message}`))
  else request.resolve(message.result)
})

function send(method, params = {}) {
  return new Promise((resolveCommand, reject) => {
    const id = ++nextId
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`${method} timed out`))
    }, 20000)
    pending.set(id, { resolve: resolveCommand, reject, timer, method })
    socket.send(JSON.stringify({ id, method, params }))
  })
}

async function evaluate(expression) {
  const reply = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (reply.exceptionDetails) {
    throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
  }
  return reply.result.value
}

async function waitFor(expression, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await evaluate(expression).catch(() => false)) return
    await sleep(150)
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function reloadReady() {
  await send('Page.enable')
  await send('Page.reload', { ignoreCache: true })
  await waitFor(`document.readyState === 'complete' && typeof setUiLanguage === 'function' && !!document.getElementById('ui-language')`, 'application ready')
}

async function selectLanguage(language) {
  // Dispatch the same event as a user selection; await the application's own
  // async persistence function so a reload cannot race the settings write.
  await evaluate(`(async () => {
    const select = document.getElementById('ui-language')
    select.value = ${JSON.stringify(language)}
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await setUiLanguage(select.value)
    return select.value
  })()`)
  await waitFor(`globalThis.FixpointI18n?.language === ${JSON.stringify(language)} && document.documentElement.lang === ${JSON.stringify(language === 'en' ? 'en' : 'zh-CN')}`, `${language} language`)
}

async function languageState() {
  return evaluate(`(() => {
    const toolbar = document.querySelector('.toolbar')
    return {
      select: document.getElementById('ui-language')?.value,
      api: globalThis.FixpointI18n?.language,
      htmlLang: document.documentElement.lang,
      bodyEn: document.body.classList.contains('lang-en'),
      bodyZh: document.body.classList.contains('lang-zh'),
      toolbar: toolbar?.innerText ?? '',
      viewport: window.innerWidth,
      pageWidth: document.documentElement.scrollWidth,
      bodyWidth: document.body.scrollWidth,
      toolbarWidth: toolbar?.scrollWidth ?? 0,
      toolbarClientWidth: toolbar?.clientWidth ?? 0,
    }
  })()`)
}

const fixture = {
  user: '用户原文：请解释“编译”与“重编”，保留 Model-X / 中文混排。',
  answer: '模型原文：编译不是翻译；Model-X 与 FILE: main.c 必须原样保留。',
  code: 'void main(void) { /* 编译注释 */ }',
}

try {
  await send('Runtime.enable')
  await send('Page.enable')
  await reloadReady()
  const initial = await evaluate(`document.getElementById('ui-language')?.value`)
  check('language select exposes zh and en options', await evaluate(`(() => {
    const values = [...document.getElementById('ui-language').options].map((option) => option.value)
    return values.includes('zh') && values.includes('en')
  })()`), true)
  check('initial language is readable', ['zh', 'en'].includes(initial), true)

  await selectLanguage('en')
  const english = await languageState()
  check('en: html.lang', english.htmlLang, 'en')
  check('en: body.lang-en', english.bodyEn, true)
  check('en: select and i18n state', [english.select, english.api], ['en', 'en'])
  check('en: toolbar is English', /Build actions|Project actions/.test(english.toolbar) && !/工程动作|编译动作/.test(english.toolbar), true)
  check('en: toolbar action labels are English', await evaluate(`['btn-build', 'btn-rebuild', 'btn-settings'].every((id) => /Build|Rebuild|AI settings/.test(document.getElementById(id).textContent))`), true)
  check('en: no document horizontal overflow', english.pageWidth <= english.viewport + 1 && english.bodyWidth <= english.viewport + 1, true)
  check('en: toolbar itself does not overflow', english.toolbarWidth <= english.toolbarClientWidth + 1, true)

  await evaluate(`(() => {
    const transcript = document.getElementById('transcript')
    const nodes = []
    const user = appendMessage('user', '用户', ${JSON.stringify(fixture.user)})
    const ai = appendMessage('ai', 'AI（流式 · Model-X）', ${JSON.stringify(`${fixture.answer}\n\n\`\`\`c\n${fixture.code}\n\`\`\``)})
    nodes.push(user, ai)
    globalThis.__uiLanguageFixture = nodes
    const prompt = document.getElementById('prompt')
    prompt.value = ${JSON.stringify(fixture.user)}
    prompt.dispatchEvent(new Event('input', { bubbles: true }))
    return nodes.length
  })()`)
  const untranslated = await evaluate(`(() => {
    const nodes = globalThis.__uiLanguageFixture ?? []
    const text = nodes.map((node) => node.textContent).join('\\n')
    return {
      user: text.includes(${JSON.stringify(fixture.user)}),
      answer: text.includes(${JSON.stringify(fixture.answer)}),
      model: text.includes('Model-X'),
      code: text.includes(${JSON.stringify(fixture.code)}),
      prompt: document.getElementById('prompt').value === ${JSON.stringify(fixture.user)},
    }
  })()`)
  check('user text is not translated', untranslated.user, true)
  check('model answer is not translated', untranslated.answer, true)
  check('model name is not translated', untranslated.model, true)
  check('code and comments are not translated', untranslated.code, true)
  check('composer text is not translated', untranslated.prompt, true)

  await waitFor(`(async () => (await (await fetch('/api/settings')).json()).ui?.language)() === 'en'`, 'persisted en setting')
  await reloadReady()
  const refreshedEnglish = await languageState()
  check('en survives refresh', [refreshedEnglish.select, refreshedEnglish.api, refreshedEnglish.htmlLang, refreshedEnglish.bodyEn], ['en', 'en', 'en', true])

  await selectLanguage('zh')
  const chinese = await languageState()
  check('zh: html.lang restored', chinese.htmlLang, 'zh-CN')
  check('zh: body.lang-zh restored', chinese.bodyZh && !chinese.bodyEn, true)
  check('zh: select and i18n state', [chinese.select, chinese.api], ['zh', 'zh'])
  check('zh: toolbar restored', /工程动作|编译动作/.test(chinese.toolbar) && !/Project actions|Build actions/.test(chinese.toolbar), true)
  check('zh: no document horizontal overflow', chinese.pageWidth <= chinese.viewport + 1 && chinese.bodyWidth <= chinese.viewport + 1, true)

  await waitFor(`(async () => (await (await fetch('/api/settings')).json()).ui?.language)() === 'zh'`, 'persisted zh setting')
  await reloadReady()
  const refreshedChinese = await languageState()
  check('zh survives refresh', [refreshedChinese.select, refreshedChinese.api, refreshedChinese.htmlLang, refreshedChinese.bodyZh], ['zh', 'zh', 'zh-CN', true])

  console.log(`\n${failed ? 'FAIL' : 'PASS'}  UI language acceptance: ${passed} passed, ${failed} failed`)
} catch (error) {
  failed += 1
  console.error(`FAIL  ${error.stack ?? error.message}`)
} finally {
  if (socket?.readyState === WebSocket.OPEN) {
    await evaluate(`document.getElementById('prompt').value = ''; (globalThis.__uiLanguageFixture ?? []).forEach((node) => node.remove())`).catch(() => {})
    await selectLanguage('zh').catch(() => {})
    socket.close()
  }
  if (child) child.kill()
}

console.log(`${failed ? 'FAIL' : 'PASS'}  summary: ${passed} passed, ${failed} failed`)
process.exitCode = failed ? 1 : 0
