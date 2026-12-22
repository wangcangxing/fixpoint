#!/usr/bin/env node
/**
 * Unit & static regression tests for M4 Frontend UI & i18n features:
 *   - boot() settings reference fix (no `saved.background` / `saved.splash`)
 *   - R1: Debug modal/panel & Serial monitor modal/panel IDs, endpoints, handlers
 *   - R2: Discovery index subscription, completion filePath/disableInFiles, pipeline abort, auto-skill badge
 *   - R3: Compiler adapter settings & doctor compilers rendering
 *   - R4: Auto-updater settings & check/config endpoints
 *   - i18n ZH -> EN parity & CSS custom-property theme compatibility
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const publicDir = join(here, '..', 'public')
const html = readFileSync(join(publicDir, 'index.html'), 'utf8')
const app = readFileSync(join(publicDir, 'app.js'), 'utf8')
const css = readFileSync(join(publicDir, 'style.css'), 'utf8')
const i18nSrc = readFileSync(join(publicDir, 'i18n.js'), 'utf8')

function loadI18n() {
  const ctx = vm.createContext({})
  vm.runInContext(i18nSrc, ctx, { filename: 'public/i18n.js' })
  return ctx.FixpointI18n
}

function pickFunction(name) {
  const at = app.indexOf(`\nfunction ${name}(`) >= 0
    ? app.indexOf(`\nfunction ${name}(`)
    : app.indexOf(`\nasync function ${name}(`)
  if (at < 0) throw new Error(`missing function ${name}`)
  const end = app.indexOf('\n}', at)
  return app.slice(at + 1, end + 2)
}

test('boot() uses settings.background/splash and saveSettings() uses saved.background/splash', () => {
  const bootSrc = pickFunction('boot')
  assert.doesNotMatch(bootSrc, /\bsaved\.background\b/)
  assert.doesNotMatch(bootSrc, /\bsaved\.splash\b/)
  assert.match(bootSrc, /applyBackgroundDom\(settings\.background\)/)
  assert.match(bootSrc, /applySplashDom\(settings\.splash\)/)

  const saveSrc = pickFunction('saveSettings')
  assert.doesNotMatch(saveSrc, /\bsettings\.background\b/)
  assert.doesNotMatch(saveSrc, /\bsettings\.splash\b/)
  assert.match(saveSrc, /applyBackgroundDom\(saved\.background\)/)
  assert.match(saveSrc, /applySplashDom\(saved\.splash\)/)
})

test('HTML invariants: unique IDs, div balance, loader/CSP preserved, all app.js $() IDs exist', () => {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1])
  assert.equal(new Set(ids).size, ids.length, 'all HTML IDs must be unique')

  const openDivs = (html.match(/<div\b/gi) || []).length
  const closeDivs = (html.match(/<\/div\s*>/gi) || []).length
  assert.equal(openDivs, closeDivs, `div open/close mismatch: ${openDivs} vs ${closeDivs}`)

  assert.ok(html.includes('/vs/loader.js'))
  assert.ok(html.includes('/app.js'))
  assert.ok(html.includes("worker-src 'self' blob:"))

  const idSet = new Set(ids)
  const referenced = [...app.matchAll(/\$\('([^']+)'\)|getElementById\('([^']+)'\)/g)].map((m) => m[1] ?? m[2])
  const missing = referenced.filter((id) => !idSet.has(id))
  assert.deepEqual(missing, [], `missing HTML IDs referenced in app.js: ${missing.join(', ')}`)
})

test('R1 Debug Panel/Modal UI elements and UVSOCK endpoints are wired', () => {
  const debugIds = [
    'btn-debug',
    'debug-modal',
    'debug-status-badge',
    'btn-debug-refresh',
    'btn-debug-close',
    'debug-friendly-msg',
    'debug-mode',
    'debug-port',
    'debug-project',
    'btn-debug-connect',
    'btn-debug-disconnect',
    'btn-debug-enter',
    'btn-debug-exit',
    'debug-exec-state',
    'btn-debug-run',
    'btn-debug-stop',
    'btn-debug-reset',
    'btn-debug-step',
    'btn-debug-step-over',
    'debug-bp-expr',
    'btn-debug-bp-set',
    'debug-bp-list',
    'debug-rw-kind',
    'debug-rw-target',
    'debug-rw-length',
    'debug-rw-value',
    'btn-debug-read',
    'btn-debug-write',
    'debug-output',
  ]
  for (const id of debugIds) {
    assert.ok(html.includes(`id="${id}"`), `missing debug ID #${id}`)
  }
  assert.match(html, /<select\b[^>]*id="debug-mode"[^>]*>[\s\S]*?<option\s+value="attach"[\s\S]*?<option\s+value="auto"/i)
  for (const endpoint of [
    '/api/debug/status',
    '/api/debug/connect',
    '/api/debug/disconnect',
    '/api/debug/enter',
    '/api/debug/exit',
    '/api/debug/control',
    '/api/debug/breakpoint/set',
    '/api/debug/breakpoint/clear',
    '/api/debug/read',
    '/api/debug/write',
  ]) {
    assert.ok(app.includes(endpoint), `app.js missing endpoint ${endpoint}`)
  }
})

test('R1 Serial Monitor UI elements and SSE/REST endpoints are wired', () => {
  const serialIds = [
    'btn-serial',
    'btn-flash-open-serial',
    'serial-modal',
    'serial-status-badge',
    'btn-serial-close',
    'serial-friendly-msg',
    'serial-port',
    'btn-serial-ports',
    'serial-baud',
    'btn-serial-open',
    'btn-serial-close-port',
    'btn-serial-clear',
    'serial-log',
    'serial-send-input',
    'serial-append-nl',
    'btn-serial-send',
  ]
  for (const id of serialIds) {
    assert.ok(html.includes(`id="${id}"`), `missing serial ID #${id}`)
  }
  for (const endpoint of [
    '/api/serial/status',
    '/api/serial/open',
    '/api/serial/close',
    '/api/serial/send',
    '/api/serial/stream',
  ]) {
    assert.ok(app.includes(endpoint), `app.js missing endpoint ${endpoint}`)
  }
})

test('R2 Discovery Index, Completion Filtering, Pipeline Abort, and Auto-Skill UI are wired', async () => {
  // Discovery
  assert.match(html, /class="tab"[^>]*data-tab="discovery"/)
  assert.match(html, /class="pane-tab"[^>]*data-pane="discovery"/)
  for (const id of [
    'discovery-index-name',
    'discovery-index-url',
    'btn-discovery-add',
    'discovery-indexes',
    'discovery-scope',
    'btn-discovery-browse',
    'discovery-status',
    'discovery-catalog',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `missing discovery ID #${id}`)
  }
  assert.ok(app.includes('/api/discovery/catalog'))
  assert.ok(app.includes('/api/discovery/install'))

  // Completion filtering
  assert.ok(html.includes('id="ai-inline-disable-files"'))
  assert.match(app, /filePath:\s*state\.current\?\.path\s*\?\?\s*''/)
  assert.match(app, /disableInFiles/)

  // Pipeline abort behavioral test
  assert.ok(html.includes('id="btn-dev-pipeline-abort"'))
  const dryBtn = { disabled: false }
  const runBtn = { disabled: false }
  const abortBtn = { disabled: true }
  const modeEl = { value: 'c51' }
  const skipEl = { checked: false }
  const outLines = []
  const elements = new Map([
    ['dev-pipeline-mode', modeEl],
    ['btn-dev-pipeline-dry', dryBtn],
    ['btn-dev-pipeline-run', runBtn],
    ['btn-dev-pipeline-abort', abortBtn],
    ['dev-pipeline-skip-build', skipEl],
  ])
  const factory = new Function('$', 'clearDevOutput', 'appendDevLine', 'consumePipelineStream', 'renderPipelineResult', 'fetch', 't', `
    let pipelineAbortController = null
    ${pickFunction('abortPipeline')}
    ${pickFunction('devPipeline')}
    return { abortPipeline, devPipeline }
  `)
  let capturedSignal = null
  let rejectFetch
  const pendingFetch = new Promise((_, rej) => { rejectFetch = rej })
  const pipeline = factory(
    (id) => elements.get(id),
    () => {},
    (id, text, cls) => { outLines.push({ text, cls }); return { dataset: {}, textContent: text } },
    async () => {},
    () => {},
    (_url, opts) => {
      capturedSignal = opts.signal
      opts.signal.addEventListener('abort', () => {
        const err = new Error('aborted')
        err.name = 'AbortError'
        rejectFetch(err)
      })
      return pendingFetch
    },
    (s) => s,
  )
  const runPromise = pipeline.devPipeline(false)
  assert.equal(dryBtn.disabled, true)
  assert.equal(runBtn.disabled, true)
  assert.equal(abortBtn.disabled, false)
  assert.ok(capturedSignal)
  assert.equal(capturedSignal.aborted, false)
  pipeline.abortPipeline()
  assert.equal(capturedSignal.aborted, true)
  await runPromise
  assert.equal(dryBtn.disabled, false)
  assert.equal(runBtn.disabled, false)
  assert.equal(abortBtn.disabled, true)
  assert.ok(outLines.some((l) => l.text === '流水线已中止' && l.cls === 'dev-warn'))

  // Auto-skill badge behavioral test
  const metaNode = {
    children: [],
    querySelector(sel) {
      return sel === '.skill-badge' ? this.children.find((c) => c.className === 'skill-badge') ?? null : null
    },
    appendChild(child) { this.children.push(child); return child },
  }
  const boxNode = {
    querySelector(sel) { return sel === '.meta' ? metaNode : null },
  }
  const badgeFactory = new Function('document', 't', `
    ${pickFunction('applySkillBadge')}
    return applySkillBadge
  `)
  const applySkillBadge = badgeFactory(
    { createElement: (tag) => ({ tagName: tag, className: '', textContent: '', title: '' }) },
    (s, vars) => String(s).replace(/\{(\w+)\}/g, (_, k) => vars?.[k] ?? ''),
  )
  applySkillBadge(boxNode, '8051-timer', true)
  assert.equal(metaNode.children.length, 1)
  assert.equal(metaNode.children[0].className, 'skill-badge')
  assert.equal(metaNode.children[0].textContent, '8051-timer · 自动')
  assert.equal(metaNode.children[0].title, '自动匹配技能: 8051-timer')
})

test('R3 Compiler Adapter UI & R4 Auto-Updater UI are wired', () => {
  assert.match(html, /class="tab"[^>]*data-tab="compiler"/)
  assert.match(html, /class="pane-tab"[^>]*data-pane="compiler"/)
  assert.match(html, /<select\b[^>]*id="compiler-backend"[^>]*>[\s\S]*?<option\s+value="keil"[\s\S]*?<option\s+value="sdcc"[\s\S]*?<option\s+value="auto"/i)
  assert.ok(html.includes('id="compiler-sdcc-path"'))
  assert.match(html, /<select\b[^>]*id="compiler-model"[^>]*>[\s\S]*?<option\s+value="small"[\s\S]*?<option\s+value="medium"[\s\S]*?<option\s+value="large"/i)
  assert.match(app, /doctor\.compilers\?\.keil/)
  assert.match(app, /doctor\.compilers\?\.sdcc/)

  for (const id of [
    'updater-enabled',
    'updater-autodownload',
    'updater-channel',
    'updater-feed-url',
    'updater-status-label',
    'btn-updater-check',
    'btn-updater-save',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `missing updater ID #${id}`)
  }
  assert.ok(app.includes('/api/updater/status'))
  assert.ok(app.includes('/api/updater/check'))
  assert.ok(app.includes('/api/updater/config'))
})

test('i18n.js provides English translations for all new M4 UI strings and CSS uses theme tokens', () => {
  const i18n = loadI18n()
  i18n.apply('en')
  const requiredZh = [
    '调试',
    '串口',
    '资源发现',
    '编译器',
    '禁用补全文件模式',
    '添加索引',
    '浏览目录',
    '编译后端',
    'SDCC 路径',
    'SDCC 内存模型',
    '启用自动更新',
    '自动下载更新',
    '更新通道',
    '更新源 URL',
    '检查更新',
    '保存更新配置',
    'UVSOCK 调试 / 仿真器',
    '刷新状态',
    '连接模式',
    '运行控制',
    '设断点',
    '读取',
    '写入',
    '串口监控',
    '打开串口',
    '关闭串口',
    '清空日志',
    '流水线已中止',
    '当前无活动断点',
    '自动匹配技能: {name}',
    'Keil 后端: {status} ({path})',
    'SDCC 后端: {status} · {version} ({path})',
  ]
  for (const key of requiredZh) {
    assert.ok(Object.hasOwn(i18n.EN, i18n.normalize(key)), `missing EN translation for "${key}"`)
    assert.notEqual(i18n.t(key, { name: 'x', status: 'ok', path: 'p', version: '1' }), key)
  }

  for (const selector of [
    '.debug-bp-item',
    '#serial-log',
    '.discovery-card',
    '.skill-badge',
    '#btn-dev-pipeline-abort:not(:disabled)',
  ]) {
    assert.ok(css.includes(selector), `missing CSS rule ${selector}`)
  }
  const m4Css = css.slice(css.indexOf('/* ---- M4 UI additions'))
  assert.doesNotMatch(m4Css, /#[0-9a-fA-F]{3,8}\b/, 'M4 CSS must use var(--...) theme tokens, not hardcoded hex colors')
})
