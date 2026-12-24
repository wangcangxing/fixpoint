#!/usr/bin/env node
/**
 * Unit tests for Fixpoint bottom-panel Logs tab (`keil-ide/public/logs-ui.js`):
 * - index.html unique IDs, <div> balance, logs-ui.js < app.js load order
 * - i18n.js zh/en coverage for Logs tab
 * - Safe DOM rendering (zero innerHTML/outerHTML/eval), XSS safety
 * - Global error & unhandledrejection hooks + bounded queue + re-entrancy guard on 500
 * - Filter, copy, clear, tab switching
 *
 * Pure Node ESM, zero external dependencies.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const PUBLIC_DIR = join(HERE, '..', 'public')
const readPublic = (name) => readFileSync(join(PUBLIC_DIR, name), 'utf8')

const html = readPublic('index.html')
const css = readPublic('style.css')
const appJs = readPublic('app.js')
const i18nJs = readPublic('i18n.js')
const logsJs = readPublic('logs-ui.js')

class ClassList {
  constructor() { this.set = new Set() }
  add(...ns) { ns.forEach((n) => this.set.add(n)) }
  remove(...ns) { ns.forEach((n) => this.set.delete(n)) }
  contains(n) { return this.set.has(n) }
  toggle(n, force) {
    const on = force ?? !this.set.has(n)
    if (on) this.set.add(n)
    else this.set.delete(n)
    return on
  }
}

class FakeEl {
  constructor(tag, id = '') {
    this.tagName = String(tag).toUpperCase()
    this.id = id
    this.className = ''
    this.classList = new ClassList()
    this.textContent = ''
    this.value = ''
    this.children = []
    this.onclick = null
    this.onchange = null
  }
  append(...ns) { this.children.push(...ns) }
  replaceChildren(...ns) { this.children = [...ns] }
  addEventListener() {}
}

function loadSandbox(fetchImpl) {
  const byId = new Map()
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    const el = new FakeEl('div', m[1])
    if (m[1] === 'pane-logs' || m[1] === 'log-err-badge') el.classList.add('hidden')
    if (m[1] === 'log-filter') el.value = 'all'
    byId.set(m[1], el)
  }

  const winListeners = new Map()
  const fakeWindow = {
    addEventListener: (type, fn) => {
      const list = winListeners.get(type) || []
      list.push(fn)
      winListeners.set(type, list)
    },
    emit: (type, evt = {}) => {
      for (const fn of winListeners.get(type) || []) fn(evt)
    },
  }

  const ctx = {
    window: fakeWindow,
    navigator: { clipboard: { writeText: async (t) => { ctx._copied = t } } },
    document: {
      getElementById: (id) => byId.get(id) ?? null,
      createElement: (tag) => new FakeEl(tag),
    },
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    console,
  }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  vm.runInContext(logsJs, ctx, { filename: 'logs-ui.js' })
  return { ctx, byId, logs: ctx.FixpointLogs }
}

test('index.html, i18n.js, style.css: Logs tab IDs, div balance, load order, and zero unsafe DOM APIs', () => {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), [])
  assert.equal((html.match(/<div\b/gi) || []).length, (html.match(/<\/div\s*>/gi) || []).length)

  assert.doesNotMatch(logsJs, /\.innerHTML\b|\.outerHTML\b|document\.write\b|eval\s*\(|new\s+Function\b/)
  const idSet = new Set(ids)
  for (const m of logsJs.matchAll(/\$\('([^']+)'\)/g)) {
    assert.ok(idSet.has(m[1]), `logs-ui.js references missing id #${m[1]}`)
  }

  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)].map((m) => m[1])
  const idx = (name) => scripts.findIndex((s) => s.endsWith(name))
  assert.ok(idx('/logs-ui.js') >= 0 && idx('/app.js') > idx('/logs-ui.js'))
  assert.match(appJs, /globalThis\.FixpointLogs\.init\s*\(/)
  assert.match(appJs, /globalThis\.FixpointLogs\?\.reportClientLog/)
  assert.match(css, /\.logs-pane\b/)

  for (const key of ['日志', '复制全部', '清空', '暂无日志', '已复制日志', '日志级别过滤', '日志文件位置']) {
    assert.ok(i18nJs.includes(`'${key}'`), `missing i18n key: ${key}`)
  }
})

test('logs-ui.js: safe DOM rendering, tab switch, filter/copy/clear, error hooks, and re-entrancy guard', async () => {
  const calls = []
  let failClient = false
  let entries = [
    { id: 1, ts: '2026-12-24T10:00:00.000Z', level: 'info', source: 'server', message: 'boot', detail: '' },
    { id: 2, ts: '2026-12-24T10:00:01.000Z', level: 'error', source: 'renderer', message: '<script>xss()</script>', detail: 'stack' },
  ]

  const { ctx, byId, logs } = loadSandbox(async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : undefined
    calls.push({ method: opts.method || 'GET', url, body })
    if (url.startsWith('/api/logs?')) {
      const m = /level=([a-z]+)/.exec(url)
      const list = m ? entries.filter((e) => e.level === m[1]) : entries
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          logPath: '/tmp/fixpoint.log',
          counts: { total: entries.length, warn: 0, error: entries.filter((e) => e.level === 'error').length },
          entries: list,
        }),
      }
    }
    if (url === '/api/logs/client') {
      if (failClient) return { ok: false, status: 500, json: async () => ({ ok: false, error: 'disk full' }) }
      entries.push({ id: entries.length + 1, ts: '2026-12-24T10:00:02.000Z', ...body })
      return { ok: true, status: 200, json: async () => ({ ok: true, counts: { total: entries.length, warn: 0, error: entries.filter((e) => e.level === 'error').length } }) }
    }
    if (url === '/api/logs/clear') {
      entries = []
      return { ok: true, status: 200, json: async () => ({ ok: true, counts: { total: 0, warn: 0, error: 0 } }) }
    }
    return { ok: false, status: 404, json: async () => ({ ok: false }) }
  })

  logs.init()
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(byId.get('log-err-badge').textContent, '1')
  assert.equal(byId.get('log-err-badge').classList.contains('hidden'), false)
  assert.equal(byId.get('log-file-path').textContent, '/tmp/fixpoint.log')
  assert.equal(byId.get('log-list').children[1].children[0].children[2].textContent, '<script>xss()</script>')

  // Tab switch expands problems footer & hides #problems
  byId.get('tab-logs').onclick()
  assert.equal(byId.get('pane-logs').classList.contains('hidden'), false)
  assert.equal(byId.get('problems').classList.contains('hidden'), true)
  assert.equal(byId.get('pane-problems').classList.contains('showing-logs'), true)

  // Filter
  byId.get('log-filter').value = 'error'
  await logs.refreshLogs()
  assert.equal(byId.get('log-list').children.length, 1)

  // Copy
  await logs.copyLogs()
  assert.match(ctx._copied, /<script>xss\(\)<\/script>/)

  // Simultaneous global error + unhandledrejection both recorded
  ctx.window.emit('error', { message: 'boom', filename: 'app.js', lineno: 10, colno: 2, error: { stack: 'Error: boom' } })
  ctx.window.emit('unhandledrejection', { reason: new Error('rej') })
  await new Promise((r) => setTimeout(r, 20))
  const posts = calls.filter((c) => c.url === '/api/logs/client')
  assert.ok(posts.some((c) => c.body.message === 'boom' && /app\.js:10:2/.test(c.body.detail)))
  assert.ok(posts.some((c) => /rej/.test(c.body.message)))

  // Re-entrancy guard: 500 on /api/logs/client never recurses
  const countBefore = calls.filter((c) => c.url === '/api/logs/client').length
  failClient = true
  await logs.reportClientLog('error', 'fail-once')
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(calls.filter((c) => c.url === '/api/logs/client').length, countBefore + 1)

  // Clear
  await logs.clearLogs()
  assert.equal(byId.get('log-err-badge').textContent, '0')
  assert.equal(byId.get('log-err-badge').classList.contains('hidden'), true)

  // Switch back to Problems tab
  byId.get('tab-problems').onclick()
  assert.equal(byId.get('problems').classList.contains('hidden'), false)
  assert.equal(byId.get('pane-logs').classList.contains('hidden'), true)
})
