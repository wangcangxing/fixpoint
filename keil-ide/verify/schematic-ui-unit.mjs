#!/usr/bin/env node
/**
 * Unit tests for Classic Schematic Editor & Live 8051 Simulator UI:
 * - index.html unique ids, balanced <div>, script load order (< app.js), fp51 auto label
 * - i18n.js zh/en coverage for Schematic & fp51 auto fallback
 * - schematic-ui.js safe DOM (zero innerHTML), init() onclick bindings, undo/redo,
 *   orthogonal Manhattan routing, canvas rendering, and /api/schematic/* fetch wiring
 *
 * Pure Node ESM, zero external dependencies.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { SCHEMATIC_PARTS, SCHEMATIC_PRESETS } from '../../keil-schematic.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PUBLIC_DIR = join(HERE, '..', 'public')
const readPublic = (name) => readFileSync(join(PUBLIC_DIR, name), 'utf8')

const html = readPublic('index.html')
const css = readPublic('style.css')
const appJs = readPublic('app.js')
const i18nJs = readPublic('i18n.js')
const schJs = readPublic('schematic-ui.js')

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
    this.title = ''
    this.dataset = {}
    this.style = {}
    this.children = []
    this.options = []
    this.disabled = false
    this.width = 900
    this.height = 520
    this.scrollTop = 0
    this.scrollHeight = 100
    this.onclick = null
    this.onchange = null
    this.onkeydown = null
    this.listeners = new Map()
  }
  addEventListener(type, fn) {
    const arr = this.listeners.get(type) || []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  emit(type, evt = {}) {
    for (const fn of this.listeners.get(type) || []) fn(evt)
  }
  getBoundingClientRect() { return { left: 0, top: 0, width: 900, height: 520 } }
  append(...nodes) { this.children.push(...nodes) }
  replaceChildren(...nodes) {
    this.children = [...nodes]
    if (this.id === 'schematic-preset') this.options = [...nodes]
  }
  getContext() {
    const ops = []
    this._canvasOps = ops
    return {
      save: () => ops.push(['save']),
      restore: () => ops.push(['restore']),
      setTransform: (...a) => ops.push(['setTransform', ...a]),
      translate: (...a) => ops.push(['translate', ...a]),
      scale: (...a) => ops.push(['scale', ...a]),
      rotate: (...a) => ops.push(['rotate', ...a]),
      fillRect: (...a) => ops.push(['fillRect', ...a]),
      strokeRect: (...a) => ops.push(['strokeRect', ...a]),
      beginPath: () => ops.push(['beginPath']),
      closePath: () => ops.push(['closePath']),
      moveTo: (...a) => ops.push(['moveTo', ...a]),
      lineTo: (...a) => ops.push(['lineTo', ...a]),
      arc: (...a) => ops.push(['arc', ...a]),
      fill: () => ops.push(['fill']),
      stroke: () => ops.push(['stroke']),
      setLineDash: (...a) => ops.push(['setLineDash', ...a]),
      fillText: (text, ...a) => ops.push(['fillText', text, ...a]),
      font: '',
      textAlign: '',
      textBaseline: '',
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
    }
  }
}

function loadSandbox() {
  const byId = new Map()
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    const el = new FakeElement('div', m[1])
    if (m[1] === 'schematic-modal' || m[1] === 'schematic-diagnostics') el.classList.add('hidden')
    if (m[1] === 'schematic-max-cycles') el.value = '50000'
    if (m[1] === 'schematic-preset') el.value = 'blink'
    byId.set(m[1], el)
  }

  const calls = []
  const sampleCircuit = JSON.parse(JSON.stringify(SCHEMATIC_PRESETS.blink))
  const makeSnapshot = (circuit = sampleCircuit) => ({
    circuit: JSON.parse(JSON.stringify(circuit)),
    nets: {},
    wireStates: Object.fromEntries(circuit.wires.map((w) => [w.id, 'L'])),
    pinStates: { 'U1.P1.0': 'L', 'D1.K': 'L', 'D1.A': 'WH' },
    compStates: { D1: { on: true, reversed: false, color: 'red' } },
    erc: [{ code: 'FLOATING_P0_OUTPUT', severity: 'warning', message: 'P0.0 floating' }],
    cpu: { pc: 0x0040, cycles: 500, steps: 300, p1: 0xfe },
    uart: { txBytes: [79, 75], txText: 'OK<x>', rxBytes: [], rxText: '' },
    loaded: true,
    meta: { file: 'demo.c', language: 'c51' },
    runReason: 'max-cycles',
  })

  const ctx = {
    document: {
      getElementById: (id) => byId.get(id) ?? null,
      createElement: (tag) => new FakeElement(tag),
      documentElement: {},
    },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    devicePixelRatio: 1,
    console,
    setTimeout,
    clearTimeout,
  }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  vm.runInContext(schJs, ctx, { filename: 'schematic-ui.js' })

  ctx.FixpointSchematic.init({
    api: async (url) => {
      calls.push({ method: 'GET', url })
      return { ok: true, snapshot: makeSnapshot(), parts: SCHEMATIC_PARTS, presets: SCHEMATIC_PRESETS }
    },
    post: async (url, body) => {
      calls.push({ method: 'POST', url, body })
      if (url === '/api/schematic/compile-run' && String(body?.source || '').includes('ERR')) {
        return {
          ok: false,
          phase: 'compile',
          diagnostics: [{ severity: 'error', file: 'bad.c', line: 2, message: 'bad syntax' }],
          snapshot: makeSnapshot(),
        }
      }
      if (url === '/api/schematic/open') {
        return { ok: true, path: body.path, circuit: sampleCircuit, snapshot: makeSnapshot() }
      }
      if (url === '/api/schematic/save') {
        return { ok: true, path: body.path, bytes: 123, snapshot: makeSnapshot(body.circuit || sampleCircuit) }
      }
      const nextCircuit = body?.preset && SCHEMATIC_PRESETS[body.preset]
        ? SCHEMATIC_PRESETS[body.preset]
        : (body?.circuit || sampleCircuit)
      return { ok: true, snapshot: makeSnapshot(nextCircuit), run: { reason: 'max-cycles', steps: 10, cycles: 500, pc: 0x0040 } }
    },
    getCurrentSource: () => ({ source: 'void main(void) { P1 = 0xFE; }', file: 'demo.c' }),
  })

  return { sch: ctx.FixpointSchematic, byId, calls }
}

test('index.html: unique ids, balanced <div>, script load order before app.js, fp51 auto label', () => {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), [])

  const openDivs = (html.match(/<div\b/gi) || []).length
  const closeDivs = (html.match(/<\/div\s*>/gi) || []).length
  assert.equal(openDivs, closeDivs)

  const idSet = new Set(ids)
  const refs = [...new Set([...schJs.matchAll(/\$\('([^']+)'\)|getElementById\('([^']+)'\)/g)].map((m) => m[1] ?? m[2]))]
  assert.ok(refs.length >= 20)
  for (const ref of refs) {
    assert.ok(idSet.has(ref), `schematic-ui.js references missing id #${ref}`)
  }

  // Script order: i18n.js -> vboard-ui.js -> schematic-ui.js -> app.js -> custom-select.js
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)].map((m) => m[1])
  const idx = (name) => scripts.findIndex((s) => s.endsWith(name))
  assert.ok(idx('/i18n.js') >= 0 && idx('/vboard-ui.js') > idx('/i18n.js'))
  assert.ok(idx('/schematic-ui.js') > idx('/vboard-ui.js') && idx('/app.js') > idx('/schematic-ui.js'))
  assert.ok(idx('/custom-select.js') > idx('/app.js'))
  assert.match(appJs, /globalThis\.FixpointSchematic\.init\s*\(/)

  // Compiler auto option mentions fp51 fallback
  assert.match(html, /自动（优先 Keil → SDCC → 内置 fp51）/)
  assert.match(css, /\.schematic-box\b/)
  assert.match(css, /--sch-wire-h:/)
})

test('i18n.js: contains zh/en entries for Schematic and fp51 auto fallback', () => {
  for (const key of [
    '自动（优先 Keil → SDCC → 内置 fp51）',
    '原理图',
    '原理图仿真',
    '元件库',
    'ERC 检查',
    '选中属性',
    '无 ERC 问题',
    '已保存原理图: {path}',
    '已打开原理图: {path}',
  ]) {
    assert.ok(i18nJs.includes(`'${key}'`), `missing i18n key: ${key}`)
  }
})

test('schematic-ui.js: zero innerHTML, binds onclick on all buttons, renders canvas & ERC safely', async () => {
  assert.doesNotMatch(schJs, /\.innerHTML\b|\.outerHTML\b|document\.write\b|eval\s*\(|new\s+Function\b/)

  const { sch, byId, calls } = loadSandbox()
  for (const btnId of [
    'btn-schematic-refresh', 'btn-schematic-compile-run', 'btn-schematic-run',
    'btn-schematic-step', 'btn-schematic-reset', 'btn-schematic-mode-edit',
    'btn-schematic-mode-interact', 'btn-schematic-rotate', 'btn-schematic-delete',
    'btn-schematic-undo', 'btn-schematic-redo', 'btn-schematic-zoom-reset',
    'btn-schematic-save', 'btn-schematic-open', 'btn-schematic-erc',
    'btn-schematic-uart-send', 'btn-schematic-uart-clear',
  ]) {
    assert.equal(typeof byId.get(btnId).onclick, 'function', `expected onclick bound on #${btnId}`)
  }

  sch.open()
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(byId.get('schematic-modal').classList.contains('hidden'), false)
  assert.equal(calls[0].method, 'GET')
  assert.equal(calls[0].url, '/api/schematic/state')
  assert.equal(byId.get('schematic-palette').children.length, 13)
  assert.equal(byId.get('btn-schematic-erc').textContent, 'ERC: 1')
  assert.equal(byId.get('schematic-uart-log').textContent, 'OK<x>')
  assert.ok(byId.get('schematic-canvas')._canvasOps.some((op) => op[0] === 'fillText' && op[1] === 'AT89C51'))
  assert.ok(byId.get('schematic-canvas')._canvasOps.some((op) => op[0] === 'lineTo'))
})

test('schematic-ui.js: Manhattan routing, edit/rotate/delete/undo/redo, and Escape tool cancellation', async () => {
  const { sch, byId } = loadSandbox()
  sch.open()
  await new Promise((r) => setTimeout(r, 10))

  // Orthogonal routing
  const straight = sch.routeManhattan({ x: 100, y: 100 }, { x: 100, y: 200 })
  assert.equal(straight.length, 2)
  const ortho = sch.routeManhattan({ x: 100, y: 100 }, { x: 260, y: 180 })
  assert.equal(ortho.length, 4)
  assert.equal(ortho[1].y, ortho[0].y)
  assert.equal(ortho[2].x, ortho[1].x)
  assert.equal(ortho[3].y, ortho[2].y)

  // Place mode cancelled by handleEscape()
  sch.setPlaceType('LED')
  assert.equal(sch.handleEscape(), true)
  assert.equal(sch.handleEscape(), false)

  // Select D1, rotate, delete, undo, redo
  const st = sch._getState()
  const initialCount = st.circuit.components.length
  st.selected = { kind: 'comp', id: 'D1' }
  assert.equal(sch.rotateSelected(), true)
  assert.equal(st.circuit.components.find((c) => c.id === 'D1').rotation, 90)
  assert.equal(sch.deleteSelected(), true)
  assert.equal(st.circuit.components.length, initialCount - 1)
  assert.equal(sch.undo(), true)
  assert.equal(st.circuit.components.length, initialCount)
  assert.equal(sch.redo(), true)
  assert.equal(st.circuit.components.length, initialCount - 1)
  assert.equal(byId.get('btn-schematic-undo').disabled, false)
})

test('schematic-ui.js: all /api/schematic/* actions and compile error diagnostics', async () => {
  const { sch, byId, calls } = loadSandbox()
  await sch.loadPreset('button_led')
  await byId.get('btn-schematic-compile-run').onclick()
  await sch.runCpu()
  await sch.stepCpu()
  await sch.resetCpu()
  await sch.interact('K0', true)
  byId.get('schematic-uart-input').value = 'HI'
  await sch.sendUart()
  await sch.clearUart()
  byId.get('schematic-file-path').value = 'circuits/test.fpcir.json'
  await sch.saveCircuit()
  await sch.openCircuit()

  assert.deepEqual(
    calls.map((c) => [c.method, c.url]),
    [
      ['POST', '/api/schematic/circuit'],
      ['POST', '/api/schematic/compile-run'],
      ['POST', '/api/schematic/run'],
      ['POST', '/api/schematic/step'],
      ['POST', '/api/schematic/reset'],
      ['POST', '/api/schematic/interact'],
      ['POST', '/api/schematic/uart'],
      ['POST', '/api/schematic/uart'],
      ['POST', '/api/schematic/save'],
      ['POST', '/api/schematic/open'],
    ],
  )
  assert.equal(byId.get('schematic-uart-input').value, '')

  sch.init({ getCurrentSource: () => ({ source: 'ERR', file: 'bad.c' }) })
  await sch.compileAndRun()
  assert.equal(byId.get('schematic-diagnostics').classList.contains('hidden'), false)
  assert.match(byId.get('schematic-diagnostics').textContent, /bad\.c:2 \[error\] bad syntax/)
})

test('schematic-ui.js: manual wire bend waypoints, Backspace/right-click/Esc cancel, and drag preservation', async () => {
  const { sch, byId } = loadSandbox()
  sch.open()
  await new Promise((r) => setTimeout(r, 10))
  const st = sch._getState()
  const canvas = byId.get('schematic-canvas')

  // Helper converting world coord -> client coord under current pan/zoom
  const toClient = (wx, wy) => ({
    button: 0,
    clientX: st.panX + wx * st.zoom,
    clientY: st.panY + wy * st.zoom,
  })

  // Place a fresh Probe far enough to click cleanly
  const pr = { id: 'PR1', type: 'PROBE', x: 160, y: 20, rotation: 0, props: { label: 'PR1' } }
  st.circuit.components.push(pr)
  const startPin = { x: st.circuit.components.find((c) => c.id === 'U1').x, y: st.circuit.components.find((c) => c.id === 'U1').y + 60 } // U1.P1.1
  const endPin = { x: pr.x, y: pr.y + 20 } // PR1.IN

  // Start on U1.P1.1 -> click empty canvas (wp1) -> Backspace pops -> click empty canvas (wp2) -> finish on PR1.IN
  canvas.emit('pointerdown', toClient(startPin.x, startPin.y))
  assert.equal(st.wireFrom?.kind, 'pin')
  assert.equal(st.wireFrom?.pin, 'P1.1')

  canvas.emit('pointerdown', toClient(40, 20))
  assert.equal(st.wireWaypoints.length, 1)
  assert.ok(st.wireFrom, 'wiring must stay active after clicking empty canvas')

  canvas.emit('keydown', { key: 'Backspace' })
  assert.equal(st.wireWaypoints.length, 0)
  assert.ok(st.wireFrom, 'Backspace with waypoint pops waypoint without canceling wire')

  canvas.emit('pointerdown', toClient(80, 120))
  assert.equal(st.wireWaypoints.length, 1)
  canvas.emit('pointerdown', toClient(endPin.x, endPin.y))
  assert.equal(st.wireFrom, null)

  const newWire = st.circuit.wires[st.circuit.wires.length - 1]
  assert.equal(newWire.manual, true)
  assert.ok(newWire.points.some((p) => p.x === 80 && p.y === 120), `expected waypoint (80,120) in ${JSON.stringify(newWire.points)}`)

  // Drag PR1 down by 20px and verify interior manual bend point (80,120) stays intact
  const prevLen = newWire.points.length
  canvas.emit('pointerdown', toClient(pr.x + 20, pr.y + 20))
  canvas.emit('pointermove', toClient(pr.x + 20, pr.y + 40))
  canvas.emit('pointerup', {})
  assert.ok(prevLen >= 3)
  assert.ok(newWire.points.some((p) => p.x === 80), `expected manual vertical leg x=80 preserved in ${JSON.stringify(newWire.points)}`)

  // Right-click (contextmenu) cancels active wiring cleanly
  canvas.emit('pointerdown', toClient(startPin.x, startPin.y))
  canvas.emit('pointerdown', toClient(60, 40))
  let prevented = false
  canvas.emit('contextmenu', { preventDefault: () => { prevented = true } })
  assert.equal(prevented, true)
  assert.equal(st.wireFrom, null)
  assert.equal(st.wireWaypoints.length, 0)

  // Single-bend adaptive elbow: H-incoming -> V-first then H preserves manual bend
  const oneBendHV = sch.buildWirePoints(
    { x: 240, y: 140 },
    [{ x: 160, y: 140 }],
    { x: 240, y: 180 },
  )
  assert.deepEqual(JSON.parse(JSON.stringify(oneBendHV)), [
    { x: 240, y: 140 },
    { x: 160, y: 140 },
    { x: 160, y: 180 },
    { x: 240, y: 180 },
  ])
  const oneBendVH = sch.buildWirePoints(
    { x: 100, y: 100 },
    [{ x: 100, y: 200 }],
    { x: 180, y: 100 },
  )
  assert.deepEqual(JSON.parse(JSON.stringify(oneBendVH)), [
    { x: 100, y: 100 },
    { x: 100, y: 200 },
    { x: 180, y: 200 },
    { x: 180, y: 100 },
  ])
})

test('schematic-ui.js: T-junction split (wire->pin & pin->wire), Esc leaves zero orphan junctions, atomic undo/redo, and dot render', async () => {
  const { sch, byId } = loadSandbox()
  sch.open()
  await new Promise((r) => setTimeout(r, 10))
  const st = sch._getState()
  const canvas = byId.get('schematic-canvas')

  const toClient = (wx, wy) => ({
    button: 0,
    clientX: st.panX + wx * st.zoom,
    clientY: st.panY + wy * st.zoom,
  })

  // w1 connects U1.P1.0 (240,120) -> D1.K (200,120), so midpoint is (220,120)
  const midPt = { x: 220, y: 120 }
  const probe = { id: 'PR1', type: 'PROBE', x: 200, y: 260, rotation: 0, props: { label: 'PR1' } }
  st.circuit.components.push(probe)
  const probePin = { x: probe.x, y: probe.y + 20 }

  // Starting on a wire then pressing Esc leaves ZERO stray JUNCTION components
  const compsBefore = st.circuit.components.length
  const wiresBefore = st.circuit.wires.length
  canvas.emit('pointerdown', toClient(midPt.x, midPt.y))
  assert.equal(st.wireFrom?.kind, 'wire')
  assert.equal(st.circuit.components.length, compsBefore)
  assert.equal(sch.handleEscape(), true)
  assert.equal(st.wireFrom, null)
  assert.equal(st.circuit.components.filter((c) => c.type === 'JUNCTION').length, 0)

  // Case A: start on wire -> finish on pin (1 atomic undo step)
  canvas.emit('pointerdown', toClient(midPt.x, midPt.y))
  canvas.emit('pointerdown', toClient(probePin.x, probePin.y))
  assert.equal(st.circuit.components.length, compsBefore + 1)
  assert.equal(st.circuit.wires.length, wiresBefore + 2)
  const j1 = st.circuit.components.find((c) => c.type === 'JUNCTION')
  assert.ok(j1)
  assert.equal(j1.x, 220)
  assert.equal(j1.y, 120)

  // JUNCTION dot renders an arc call on Canvas 2D
  assert.ok(canvas._canvasOps.some((op) => op[0] === 'arc' && op[3] >= 4.5))

  // Atomic undo restores exact prior counts; redo reapplies split + branch
  assert.equal(sch.undo(), true)
  assert.equal(st.circuit.components.length, compsBefore)
  assert.equal(st.circuit.wires.length, wiresBefore)
  assert.equal(sch.redo(), true)
  assert.equal(st.circuit.components.length, compsBefore + 1)
  assert.equal(st.circuit.wires.length, wiresBefore + 2)

  // Case B: start on pin -> finish on the branch wire (J1.J -> PR1.IN)
  const probe2 = { id: 'PR2', type: 'PROBE', x: 80, y: 260, rotation: 0, props: { label: 'PR2' } }
  st.circuit.components.push(probe2)
  const branch = st.circuit.wires.find((w) => w.from?.comp === 'PR1' || w.to?.comp === 'PR1')
  assert.ok(branch && branch.points.length >= 2)
  // Pick midpoint along branch's longest segment (avoids landing right on J1.J pin)
  let segA = branch.points[0]
  let segB = branch.points[1]
  let bestLen = -1
  for (let i = 0; i < branch.points.length - 1; i += 1) {
    const a = branch.points[i]
    const b = branch.points[i + 1]
    const len = Math.hypot(b.x - a.x, b.y - a.y)
    if (len > bestLen) {
      bestLen = len
      segA = a
      segB = b
    }
  }
  const p2Mid = {
    x: Math.round(((segA.x + segB.x) / 2) / 20) * 20,
    y: Math.round(((segA.y + segB.y) / 2) / 20) * 20,
  }
  const c2 = st.circuit.components.length
  const nw2 = st.circuit.wires.length
  canvas.emit('pointerdown', toClient(probe2.x, probe2.y + 20))
  canvas.emit('pointerdown', toClient(p2Mid.x, p2Mid.y))
  assert.equal(st.circuit.components.length, c2 + 1)
  assert.equal(st.circuit.wires.length, nw2 + 2)
  assert.equal(st.circuit.components.filter((c) => c.type === 'JUNCTION').length, 2)
})
