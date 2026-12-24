#!/usr/bin/env node
/**
 * Unit tests for Virtual 8051 Board frontend integration:
 * - index.html ids, <div> balance, fp51 compiler options, script order
 * - i18n.js zh/en coverage for Virtual Board & fp51 keys
 * - vboard-ui.js safe DOM rendering (no innerHTML), full snapshot rendering, and /api/vboard/* fetch wiring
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
const vboardJs = readPublic('vboard-ui.js')

class ClassList {
  constructor(initial = []) {
    this.set = new Set(initial)
  }
  add(...names) { names.forEach((n) => this.set.add(n)) }
  remove(...names) { names.forEach((n) => this.set.delete(n)) }
  contains(name) { return this.set.has(name) }
  toggle(name, force) {
    const on = force ?? !this.set.has(name)
    if (on) this.set.add(name)
    else this.set.delete(name)
    return on
  }
}

class FakeElement {
  constructor(tag, id = '') {
    this.tagName = String(tag).toUpperCase()
    this.id = id
    this.className = ''
    this.classList = new ClassList()
    this.textContent = ''
    this.value = ''
    this.checked = false
    this.title = ''
    this.dataset = {}
    this.style = {}
    this.children = []
    this.attributes = new Map()
    this.width = 520
    this.height = 120
    this.scrollTop = 0
    this.scrollHeight = 100
    this.onclick = null
    this.onkeydown = null
  }
  setAttribute(k, v) { this.attributes.set(k, String(v)) }
  append(...nodes) { this.children.push(...nodes) }
  replaceChildren(...nodes) { this.children = [...nodes] }
  getContext() {
    const ops = []
    this._canvasOps = ops
    return {
      clearRect: (...args) => ops.push(['clearRect', ...args]),
      beginPath: () => ops.push(['beginPath']),
      moveTo: (...args) => ops.push(['moveTo', ...args]),
      lineTo: (...args) => ops.push(['lineTo', ...args]),
      stroke: () => ops.push(['stroke']),
      fillText: (text, ...args) => ops.push(['fillText', text, ...args]),
      font: '',
      textBaseline: '',
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
    }
  }
}

function loadVboardSandbox() {
  const byId = new Map()
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    const el = new FakeElement('div', m[1])
    if (m[1] === 'vboard-modal' || m[1] === 'vboard-diagnostics') el.classList.add('hidden')
    if (m[1] === 'vboard-max-cycles') el.value = '50000'
    byId.set(m[1], el)
  }

  const calls = []
  const fakeDoc = {
    getElementById: (id) => byId.get(id) ?? null,
    createElement: (tag) => new FakeElement(tag),
  }
  const ctx = {
    document: fakeDoc,
    console,
    setTimeout,
    clearTimeout,
  }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  vm.runInContext(vboardJs, ctx, { filename: 'vboard-ui.js' })

  const sampleSnapshot = {
    loaded: true,
    meta: { file: 'demo.c', language: 'c51' },
    runReason: 'max-cycles',
    cpu: {
      pc: 0x0042, sp: 0x35, a: 0x5a, b: 0x02, dptr: 0x1234, psw: 0x85, bank: 0,
      regs: [1, 2, 3, 4, 5, 6, 7, 8],
      p0: 0x3f, p1: 0xfe, p2: 0x01, p3: 0xff,
      ie: 0, ip: 0, tcon: 0, tmod: 0x20, scon: 0x50,
      th0: 0, tl0: 0, th1: 0xfd, tl1: 0xfd, cycles: 1200, steps: 800,
    },
    ports: [0x3f, 0xfe, 0x01, 0xff],
    portLatches: [0x3f, 0xfe, 0x01, 0xff],
    leds: Array.from({ length: 8 }, (_, index) => ({
      index,
      pin: `P1.${index}`,
      port: 1,
      bit: index,
      level: index === 0 ? 0 : 1,
      on: index === 0,
    })),
    keys: Array.from({ length: 4 }, (_, index) => ({
      index,
      label: `K${index}`,
      port: 3,
      bit: 2 + index,
      pressed: index === 1,
      level: index === 1 ? 0 : 1,
    })),
    seg7: {
      enabled: true,
      digits: [
        { index: 0, active: true, raw: 0x3f, value: 0, char: '0', dp: false },
        { index: 1, active: true, raw: 0x86, value: 1, char: '1', dp: true },
        { index: 2, active: false, raw: 0x00, value: null, char: ' ', dp: false },
        { index: 3, active: false, raw: 0x00, value: null, char: ' ', dp: false },
      ],
      text: '01  ',
    },
    lcd1602: {
      enabled: true,
      lines: ['Hello Fixpoint', '8051 Virtual'],
      cursor: 0x4c,
      ddram: new Array(128).fill(0x20),
      displayOn: true,
      cursorOn: false,
      blinkOn: false,
      bus8Bit: true,
      twoLines: true,
      initialized: true,
    },
    uart: { txBytes: [79, 75], txText: 'OK<script>', rxBytes: [], rxText: '' },
    waveform: [
      { cycle: 10, port: 1, value: 0xfe },
      { cycle: 100, port: 1, value: 0xff },
      { cycle: 200, port: 2, value: 0x01 },
    ],
    lineMap: [],
    config: {},
  }

  ctx.FixpointVboard.init({
    api: async (url) => {
      calls.push({ method: 'GET', url })
      return { ok: true, snapshot: sampleSnapshot }
    },
    post: async (url, body) => {
      calls.push({ method: 'POST', url, body })
      if (url === '/api/vboard/compile-run' && String(body?.source || '').includes('BROKEN')) {
        return {
          ok: false,
          phase: 'compile',
          diagnostics: [{ severity: 'error', file: 'bad.c', line: 3, message: 'syntax error' }],
          snapshot: sampleSnapshot,
        }
      }
      return { ok: true, snapshot: sampleSnapshot, run: { reason: 'max-cycles', steps: 10, cycles: 1200, pc: 0x0042 } }
    },
    getCurrentSource: () => ({ source: 'void main(void) { P1 = 0xFE; }', file: 'demo.c' }),
  })

  return { vboard: ctx.FixpointVboard, byId, calls, sampleSnapshot }
}

test('index.html: unique ids, balanced <div>, fp51 options, Virtual Board modal, and script order', () => {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1])
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i)
  assert.deepEqual(dupes, [], `duplicate ids: ${dupes.join(', ')}`)

  const openDivs = (html.match(/<div\b/gi) || []).length
  const closeDivs = (html.match(/<\/div\s*>/gi) || []).length
  assert.equal(openDivs, closeDivs, `unbalanced div tags: ${openDivs}/${closeDivs}`)

  // Every id referenced by vboard-ui.js must exist in index.html
  const idSet = new Set(ids)
  const vboardRefs = [...new Set([...vboardJs.matchAll(/\$\('([^']+)'\)|getElementById\('([^']+)'\)/g)].map((m) => m[1] ?? m[2]))]
  assert.ok(vboardRefs.length >= 15)
  for (const ref of vboardRefs) {
    assert.ok(idSet.has(ref), `vboard-ui.js references missing id #${ref}`)
  }

  // fp51 compiler options preserved alongside keil/sdcc/auto
  assert.match(html, /<select\b[^>]*id="compiler-backend"[^>]*>[\s\S]*?<option\s+value="keil"[\s\S]*?<option\s+value="sdcc"[\s\S]*?<option\s+value="auto"[\s\S]*?<option\s+value="fp51"/i)
  assert.match(html, /<select\b[^>]*id="to-compiler-backend"[^>]*>[\s\S]*?<option\s+value="fp51"/i)
  assert.match(appJs, /doctor\.compilers\?\.fp51/)

  // Script order: i18n.js -> vboard-ui.js -> app.js -> custom-select.js
  // (app.js calls FixpointVboard.init() synchronously during boot())
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)].map((m) => m[1])
  const idx = (name) => scripts.findIndex((s) => s.endsWith(name))
  assert.ok(idx('/i18n.js') >= 0 && idx('/vboard-ui.js') > idx('/i18n.js'))
  assert.ok(idx('/app.js') > idx('/vboard-ui.js') && idx('/custom-select.js') > idx('/app.js'))
  assert.match(appJs, /globalThis\.FixpointVboard\.init\s*\(/)
  assert.match(css, /\.vboard-box\b/)
  assert.match(css, /\.vboard-lcd-screen\b/)
})

test('i18n.js: contains zh/en entries for fp51 and Virtual Board', () => {
  for (const key of [
    'Fixpoint 内置 (零依赖)',
    'Fixpoint 后端: {status} · {version} ({source})',
    '虚拟板',
    '虚拟 8051 开发板',
    '编译并运行',
    '琥珀背光',
    '翠绿背光',
    'LED 灯排 (P1.0–P1.7)',
    '4 位 7 段数码管 (P0 / P2)',
    '独立按键 (K0–K3 · P3.2–P3.5)',
    'CPU 寄存器与端口',
    '端口波形 (P0–P3)',
    'UART 串口终端',
    '清空串口',
  ]) {
    assert.ok(i18nJs.includes(`'${key}'`), `missing i18n key: ${key}`)
  }
})

test('vboard-ui.js: never uses innerHTML and renders snapshot safely', async () => {
  assert.doesNotMatch(vboardJs, /\.innerHTML\b|\.outerHTML\b|document\.write\b|eval\s*\(|new\s+Function\b/)

  const { vboard, byId, calls } = loadVboardSandbox()
  vboard.open()
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(byId.get('vboard-modal').classList.contains('hidden'), false)
  assert.equal(calls[0].method, 'GET')
  assert.equal(calls[0].url, '/api/vboard/state')
  assert.equal(byId.get('vboard-led-hex').textContent, 'P1=0xFE')
  assert.equal(byId.get('vboard-leds').children.length, 8)
  assert.equal(byId.get('vboard-leds').children[0].className.includes('on'), true)
  assert.equal(byId.get('vboard-seg7').children.length, 4)
  assert.equal(byId.get('vboard-seg7').children[1].children[0].textContent, '1.')
  assert.equal(byId.get('vboard-keys').children.length, 4)
  assert.equal(byId.get('vboard-keys').children[1].className.includes('pressed'), true)
  assert.equal(byId.get('vboard-lcd-screen').textContent, 'Hello Fixpoint  \n8051 Virtual    ')
  assert.equal(byId.get('vboard-uart-log').textContent, 'OK<script>')
  assert.equal(byId.get('vboard-psw-flags').textContent, 'CY=1 AC=0 OV=1 P=1')
  assert.equal(byId.get('vboard-wave-count').textContent, '3 events')
  assert.ok(byId.get('vboard-waveform')._canvasOps.some((op) => op[0] === 'lineTo'))

  // Toggle LCD backlight
  vboard.toggleLcdTheme()
  assert.equal(byId.get('vboard-lcd-screen').classList.contains('amber'), true)
  assert.equal(byId.get('btn-vboard-lcd-theme').textContent, '翠绿背光')
})

test('vboard-ui.js: compile-run, step, run, reset, key, uart, and compile error diagnostics wiring', async () => {
  const { vboard, byId, calls } = loadVboardSandbox()

  // Verify init() actually attached onclick handlers to modal buttons
  for (const btnId of [
    'btn-vboard-refresh',
    'btn-vboard-compile-run',
    'btn-vboard-run',
    'btn-vboard-step',
    'btn-vboard-reset',
    'btn-vboard-lcd-theme',
    'btn-vboard-uart-send',
    'btn-vboard-uart-clear',
  ]) {
    assert.equal(typeof byId.get(btnId).onclick, 'function', `expected onclick bound on #${btnId}`)
  }

  await byId.get('btn-vboard-compile-run').onclick()
  await vboard.stepCpu()
  await vboard.runCpu()
  await vboard.resetCpu()
  await vboard.toggleKey(2, true)
  byId.get('vboard-uart-input').value = 'AT'
  byId.get('vboard-uart-nl').checked = true
  await vboard.sendUart()
  await vboard.clearUart()

  assert.deepEqual(
    calls.map((c) => [c.method, c.url]),
    [
      ['POST', '/api/vboard/compile-run'],
      ['POST', '/api/vboard/step'],
      ['POST', '/api/vboard/run'],
      ['POST', '/api/vboard/reset'],
      ['POST', '/api/vboard/key'],
      ['POST', '/api/vboard/uart'],
      ['POST', '/api/vboard/uart'],
    ],
  )
  assert.equal(calls[0].body.language, 'c51')
  assert.equal(calls[4].body.index, 2)
  assert.equal(calls[4].body.pressed, true)
  assert.equal(calls[5].body.data, 'AT\r\n')
  assert.equal(calls[6].body.clear, true)
  assert.equal(byId.get('vboard-uart-input').value, '')

  // Compile error shows diagnostics cleanly
  vboard.init({
    getCurrentSource: () => ({ source: 'BROKEN', file: 'bad.c' }),
  })
  await vboard.compileAndRun()
  assert.equal(byId.get('vboard-diagnostics').classList.contains('hidden'), false)
  assert.match(byId.get('vboard-diagnostics').textContent, /bad\.c:3 \[error\] syntax error/)
})
