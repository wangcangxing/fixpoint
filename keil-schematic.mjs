/**
 * Clean-room classic schematic netlist engine & 6-state electrical simulator
 * for MCS-51 (`fp51`) circuits.
 *
 * Supports:
 * - 12 classic schematic parts on a 20px grid (`SCHEMATIC_PARTS`)
 * - 3 ready-to-run schematic presets (`SCHEMATIC_PRESETS`: `blink`, `button_led`, `lcd1602_demo`)
 * - Union-Find 6-state electrical solver (`H`, `L`, `WH`, `WL`, `Z`, `X`)
 * - Authentic AT89C51 `P1..P3` quasi-bidirectional & `P0` open-drain electrical models
 * - Real-time ERC (`SHORT_CIRCUIT`, `FLOATING_P0_OUTPUT`, `LED_REVERSED`, `DANGLING_WIRE`)
 * - Pin-agnostic HD44780 LCD1602, 7-segment display, LED, resistor, button/switch,
 *   buzzer, logic probe, and UART terminal models
 *
 * Zero external dependencies.
 *
 * @module keil-schematic
 */
import { assemble } from './fp51/asm.mjs'
import { compileC51 } from './fp51/c51.mjs'
import { STANDARD_SFRS } from './fp51/isa.mjs'
import { Mcs51Simulator } from './fp51/sim.mjs'

const PORT_ADDRS = [STANDARD_SFRS.P0, STANDARD_SFRS.P1, STANDARD_SFRS.P2, STANDARD_SFRS.P3]

const SEG7_GLYPHS = new Map([
  [0x00, ' '],
  [0x3f, '0'],
  [0x06, '1'],
  [0x5b, '2'],
  [0x4f, '3'],
  [0x66, '4'],
  [0x6d, '5'],
  [0x7d, '6'],
  [0x07, '7'],
  [0x7f, '8'],
  [0x6f, '9'],
  [0x77, 'A'],
  [0x7c, 'b'],
  [0x39, 'C'],
  [0x5e, 'd'],
  [0x79, 'E'],
  [0x71, 'F'],
  [0x40, '-'],
  [0x08, '_'],
])

const UTF8_ENCODER = new TextEncoder()
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false })

const MCU_QUASI_OHMS = 50_000
const DEFAULT_RES_OHMS = 10_000

const isHigh = (s) => s === 'H' || s === 'WH'
const isLow = (s) => s === 'L' || s === 'WL'

// ---------------------------------------------------------------------------
// 1. Classic schematic part library (12 parts, 20px grid pin offsets)
// ---------------------------------------------------------------------------

function buildAt89c51Pins() {
  const pins = []
  // Left edge (x = 0): P1.0..P1.7 (1..8), RST (9), P3.0..P3.7 (10..17), GND (20)
  for (let i = 0; i < 8; i += 1) {
    pins.push({ name: `P1.${i}`, number: 1 + i, x: 0, y: 40 + i * 20, side: 'left', dir: 'bidi' })
  }
  pins.push({ name: 'RST', number: 9, x: 0, y: 220, side: 'left', dir: 'input' })
  for (let i = 0; i < 8; i += 1) {
    pins.push({ name: `P3.${i}`, number: 10 + i, x: 0, y: 260 + i * 20, side: 'left', dir: 'bidi' })
  }
  pins.push({ name: 'GND', number: 20, x: 0, y: 440, side: 'left', dir: 'power' })

  // Right edge (x = 240): VCC (40), P0.0..P0.7 (39..32), P2.0..P2.7 (21..28)
  pins.push({ name: 'VCC', number: 40, x: 240, y: 40, side: 'right', dir: 'power' })
  for (let i = 0; i < 8; i += 1) {
    pins.push({ name: `P0.${i}`, number: 39 - i, x: 240, y: 80 + i * 20, side: 'right', dir: 'bidi' })
  }
  for (let i = 0; i < 8; i += 1) {
    pins.push({ name: `P2.${i}`, number: 21 + i, x: 240, y: 260 + i * 20, side: 'right', dir: 'bidi' })
  }
  return pins
}

function buildLcd1602Pins() {
  const pins = [
    { name: 'RS', number: 4, x: 0, y: 20, side: 'left', dir: 'input' },
    { name: 'RW', number: 5, x: 0, y: 40, side: 'left', dir: 'input' },
    { name: 'E', number: 6, x: 0, y: 60, side: 'left', dir: 'input' },
  ]
  for (let i = 0; i < 8; i += 1) {
    pins.push({ name: `D${i}`, number: 7 + i, x: 0, y: 80 + i * 20, side: 'left', dir: 'input' })
  }
  return pins
}

function buildSeg7Pins() {
  const segs = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'dp']
  const pins = segs.map((name, i) => ({
    name,
    number: i + 1,
    x: 0,
    y: 20 + i * 20,
    side: 'left',
    dir: 'input',
  }))
  pins.push({ name: 'COM', number: 9, x: 60, y: 200, side: 'bottom', dir: 'input' })
  return pins
}

export const SCHEMATIC_PARTS = Object.freeze({
  AT89C51: {
    type: 'AT89C51',
    label: 'AT89C51',
    category: 'MCU',
    width: 240,
    height: 480,
    defaultProps: { label: 'U1' },
    pins: buildAt89c51Pins(),
  },
  VCC: {
    type: 'VCC',
    label: 'VCC',
    category: 'Power',
    width: 40,
    height: 40,
    defaultProps: { label: 'VCC' },
    pins: [{ name: 'OUT', number: 1, x: 20, y: 40, side: 'bottom', dir: 'output' }],
  },
  GND: {
    type: 'GND',
    label: 'GND',
    category: 'Power',
    width: 40,
    height: 40,
    defaultProps: { label: 'GND' },
    pins: [{ name: 'OUT', number: 1, x: 20, y: 0, side: 'top', dir: 'output' }],
  },
  LED: {
    type: 'LED',
    label: 'LED',
    category: 'Output',
    width: 80,
    height: 40,
    defaultProps: { color: 'red', label: 'D1' },
    pins: [
      { name: 'A', number: 1, x: 0, y: 20, side: 'left', dir: 'input' },
      { name: 'K', number: 2, x: 80, y: 20, side: 'right', dir: 'input' },
    ],
  },
  RESISTOR: {
    type: 'RESISTOR',
    label: 'RES',
    category: 'Passive',
    width: 80,
    height: 40,
    defaultProps: { ohms: 330, label: 'R1' },
    pins: [
      { name: '1', number: 1, x: 0, y: 20, side: 'left', dir: 'passive' },
      { name: '2', number: 2, x: 80, y: 20, side: 'right', dir: 'passive' },
    ],
  },
  BUTTON: {
    type: 'BUTTON',
    label: 'BTN',
    category: 'Input',
    width: 80,
    height: 40,
    defaultProps: { active: false, label: 'K0' },
    pins: [
      { name: '1', number: 1, x: 0, y: 20, side: 'left', dir: 'passive' },
      { name: '2', number: 2, x: 80, y: 20, side: 'right', dir: 'passive' },
    ],
  },
  SWITCH: {
    type: 'SWITCH',
    label: 'SW',
    category: 'Input',
    width: 80,
    height: 40,
    defaultProps: { active: false, label: 'SW1' },
    pins: [
      { name: '1', number: 1, x: 0, y: 20, side: 'left', dir: 'passive' },
      { name: '2', number: 2, x: 80, y: 20, side: 'right', dir: 'passive' },
    ],
  },
  SEG7: {
    type: 'SEG7',
    label: '7SEG',
    category: 'Output',
    width: 120,
    height: 200,
    defaultProps: { common: 'commonCathode', label: 'DS1' },
    pins: buildSeg7Pins(),
  },
  LCD1602: {
    type: 'LCD1602',
    label: 'LCD1602',
    category: 'Output',
    width: 240,
    height: 240,
    defaultProps: { label: 'LCD1' },
    pins: buildLcd1602Pins(),
  },
  BUZZER: {
    type: 'BUZZER',
    label: 'BUZ',
    category: 'Output',
    width: 80,
    height: 40,
    defaultProps: { label: 'BZ1' },
    pins: [
      { name: '+', number: 1, x: 0, y: 20, side: 'left', dir: 'input' },
      { name: '-', number: 2, x: 80, y: 20, side: 'right', dir: 'input' },
    ],
  },
  PROBE: {
    type: 'PROBE',
    label: 'PROBE',
    category: 'Instrument',
    width: 40,
    height: 40,
    defaultProps: { label: 'PR1' },
    pins: [{ name: 'IN', number: 1, x: 0, y: 20, side: 'left', dir: 'input' }],
  },
  UART_TERM: {
    type: 'UART_TERM',
    label: 'UART',
    category: 'Instrument',
    width: 120,
    height: 80,
    defaultProps: { label: 'TERM1' },
    pins: [
      { name: 'RXD', number: 1, x: 0, y: 20, side: 'left', dir: 'input' },
      { name: 'TXD', number: 2, x: 0, y: 60, side: 'left', dir: 'output' },
    ],
  },
  JUNCTION: {
    type: 'JUNCTION',
    label: 'J',
    category: 'wiring',
    width: 20,
    height: 20,
    defaultProps: {},
    pins: [{ name: 'J', number: 1, x: 0, y: 0, side: 'center', dir: 'passive' }],
  },
})

const PART_PIN_SETS = Object.fromEntries(
  Object.entries(SCHEMATIC_PARTS).map(([type, def]) => [type, new Set(def.pins.map((p) => p.name))]),
)

// ---------------------------------------------------------------------------
// 2. Built-in presets (20px grid, zero component overlap)
// ---------------------------------------------------------------------------

function buildLcd1602Preset() {
  const components = [
    { id: 'U1', type: 'AT89C51', x: 260, y: 60, rotation: 0, props: { label: 'U1' } },
    { id: 'VCC1', type: 'VCC', x: 540, y: 0, rotation: 0, props: { label: 'VCC' } },
    { id: 'GND1', type: 'GND', x: 180, y: 540, rotation: 0, props: { label: 'GND' } },
    { id: 'D1', type: 'LED', x: 140, y: 80, rotation: 0, props: { color: 'green', label: 'D1' } },
    { id: 'R_LED', type: 'RESISTOR', x: 40, y: 80, rotation: 0, props: { ohms: 330, label: 'R_LED' } },
    { id: 'VCC2', type: 'VCC', x: 0, y: 20, rotation: 0, props: { label: 'VCC' } },
    { id: 'TERM1', type: 'UART_TERM', x: 80, y: 300, rotation: 0, props: { label: 'TERM1' } },
    // Place LCD1 horizontally aligned with U1.P0.0..7 and pull-up bank below LCD1
    // with dedicated VCC_PU bus at x=900 (60px right of RP0..RP7) so zero labels overlap the rail.
    { id: 'LCD1', type: 'LCD1602', x: 760, y: 60, rotation: 0, props: { label: 'LCD1' } },
    { id: 'VCC_PU', type: 'VCC', x: 880, y: 320, rotation: 0, props: { label: 'VCC' } },
  ]
  const wires = [
    {
      id: 'w_vcc',
      from: { comp: 'U1', pin: 'VCC' },
      to: { comp: 'VCC1', pin: 'OUT' },
      points: [{ x: 500, y: 100 }, { x: 560, y: 100 }, { x: 560, y: 40 }],
      manual: true,
    },
    {
      id: 'w_gnd',
      from: { comp: 'U1', pin: 'GND' },
      to: { comp: 'GND1', pin: 'OUT' },
      points: [{ x: 260, y: 500 }, { x: 200, y: 500 }, { x: 200, y: 540 }],
      manual: true,
    },
    { id: 'w_led_k', from: { comp: 'U1', pin: 'P1.0' }, to: { comp: 'D1', pin: 'K' }, points: [] },
    { id: 'w_led_a', from: { comp: 'D1', pin: 'A' }, to: { comp: 'R_LED', pin: '2' }, points: [] },
    { id: 'w_led_v', from: { comp: 'R_LED', pin: '1' }, to: { comp: 'VCC2', pin: 'OUT' }, points: [] },
    { id: 'w_txd', from: { comp: 'U1', pin: 'P3.1' }, to: { comp: 'TERM1', pin: 'RXD' }, points: [] },
    { id: 'w_rxd', from: { comp: 'U1', pin: 'P3.0' }, to: { comp: 'TERM1', pin: 'TXD' }, points: [] },
    {
      id: 'w_rs',
      from: { comp: 'U1', pin: 'P2.0' },
      to: { comp: 'LCD1', pin: 'RS' },
      points: [{ x: 500, y: 320 }, { x: 680, y: 320 }, { x: 680, y: 80 }, { x: 760, y: 80 }],
      manual: true,
    },
    {
      id: 'w_rw',
      from: { comp: 'U1', pin: 'P2.1' },
      to: { comp: 'LCD1', pin: 'RW' },
      points: [{ x: 500, y: 340 }, { x: 700, y: 340 }, { x: 700, y: 100 }, { x: 760, y: 100 }],
      manual: true,
    },
    {
      id: 'w_e',
      from: { comp: 'U1', pin: 'P2.2' },
      to: { comp: 'LCD1', pin: 'E' },
      points: [{ x: 500, y: 360 }, { x: 720, y: 360 }, { x: 720, y: 120 }, { x: 760, y: 120 }],
      manual: true,
    },
  ]

  for (let i = 0; i < 8; i += 1) {
    const rid = `RP${i}`
    const ry = 380 + i * 40
    const pinY = ry + 20
    const dataY = 140 + i * 20
    const laneX = 520 + i * 20
    components.push({
      id: rid,
      type: 'RESISTOR',
      x: 760,
      y: ry,
      rotation: 0,
      props: { ohms: 10000, label: rid },
    })
    wires.push(
      {
        id: `w_d${i}`,
        from: { comp: 'U1', pin: `P0.${i}` },
        to: { comp: 'LCD1', pin: `D${i}` },
        points: [{ x: 500, y: dataY }, { x: 760, y: dataY }],
        manual: true,
      },
      {
        id: `w_rp${i}_1`,
        from: { comp: 'U1', pin: `P0.${i}` },
        to: { comp: rid, pin: '1' },
        points: [{ x: 500, y: dataY }, { x: laneX, y: dataY }, { x: laneX, y: pinY }, { x: 760, y: pinY }],
        manual: true,
      },
      {
        id: `w_rp${i}_2`,
        from: { comp: rid, pin: '2' },
        to: { comp: 'VCC_PU', pin: 'OUT' },
        points: [{ x: 840, y: pinY }, { x: 900, y: pinY }, { x: 900, y: 360 }],
        manual: true,
      },
    )
  }

  return {
    version: 1,
    name: 'lcd1602_demo',
    components,
    wires,
  }
}

export const SCHEMATIC_PRESETS = Object.freeze({
  blink: {
    version: 1,
    name: 'blink',
    components: [
      { id: 'U1', type: 'AT89C51', x: 240, y: 80, rotation: 0, props: { label: 'U1' } },
      { id: 'VCC1', type: 'VCC', x: 520, y: 40, rotation: 0, props: { label: 'VCC' } },
      { id: 'GND1', type: 'GND', x: 160, y: 540, rotation: 0, props: { label: 'GND' } },
      { id: 'D1', type: 'LED', x: 120, y: 100, rotation: 0, props: { color: 'red', label: 'D1' } },
      { id: 'R1', type: 'RESISTOR', x: 20, y: 100, rotation: 0, props: { ohms: 330, label: 'R1' } },
      { id: 'VCC2', type: 'VCC', x: 0, y: 40, rotation: 0, props: { label: 'VCC' } },
    ],
    wires: [
      { id: 'w1', from: { comp: 'U1', pin: 'P1.0' }, to: { comp: 'D1', pin: 'K' }, points: [] },
      { id: 'w2', from: { comp: 'D1', pin: 'A' }, to: { comp: 'R1', pin: '2' }, points: [] },
      { id: 'w3', from: { comp: 'R1', pin: '1' }, to: { comp: 'VCC2', pin: 'OUT' }, points: [] },
      { id: 'w4', from: { comp: 'U1', pin: 'VCC' }, to: { comp: 'VCC1', pin: 'OUT' }, points: [] },
      { id: 'w5', from: { comp: 'U1', pin: 'GND' }, to: { comp: 'GND1', pin: 'OUT' }, points: [] },
    ],
  },
  button_led: {
    version: 1,
    name: 'button_led',
    components: [
      { id: 'U1', type: 'AT89C51', x: 240, y: 80, rotation: 0, props: { label: 'U1' } },
      { id: 'VCC1', type: 'VCC', x: 520, y: 40, rotation: 0, props: { label: 'VCC' } },
      { id: 'GND1', type: 'GND', x: 160, y: 540, rotation: 0, props: { label: 'GND' } },
      { id: 'D1', type: 'LED', x: 120, y: 100, rotation: 0, props: { color: 'red', label: 'D1' } },
      { id: 'R1', type: 'RESISTOR', x: 20, y: 100, rotation: 0, props: { ohms: 330, label: 'R1' } },
      { id: 'VCC2', type: 'VCC', x: 0, y: 40, rotation: 0, props: { label: 'VCC' } },
      { id: 'K0', type: 'BUTTON', x: 100, y: 340, rotation: 0, props: { active: false, label: 'K0' } },
      { id: 'GND2', type: 'GND', x: 40, y: 380, rotation: 0, props: { label: 'GND' } },
    ],
    wires: [
      { id: 'w1', from: { comp: 'U1', pin: 'P1.0' }, to: { comp: 'D1', pin: 'K' }, points: [] },
      { id: 'w2', from: { comp: 'D1', pin: 'A' }, to: { comp: 'R1', pin: '2' }, points: [] },
      { id: 'w3', from: { comp: 'R1', pin: '1' }, to: { comp: 'VCC2', pin: 'OUT' }, points: [] },
      { id: 'w4', from: { comp: 'U1', pin: 'VCC' }, to: { comp: 'VCC1', pin: 'OUT' }, points: [] },
      { id: 'w5', from: { comp: 'U1', pin: 'GND' }, to: { comp: 'GND1', pin: 'OUT' }, points: [] },
      { id: 'w6', from: { comp: 'U1', pin: 'P3.2' }, to: { comp: 'K0', pin: '2' }, points: [] },
      { id: 'w7', from: { comp: 'K0', pin: '1' }, to: { comp: 'GND2', pin: 'OUT' }, points: [] },
    ],
  },
  lcd1602_demo: buildLcd1602Preset(),
})

// ---------------------------------------------------------------------------
// 3. Helpers
// ---------------------------------------------------------------------------

function cloneCircuit(circuit) {
  const src = circuit && typeof circuit === 'object' ? circuit : SCHEMATIC_PRESETS.blink
  const components = Array.isArray(src.components)
    ? src.components.map((c) => {
      const def = SCHEMATIC_PARTS[c.type]
      return {
        id: String(c.id),
        type: String(c.type),
        x: Number(c.x) || 0,
        y: Number(c.y) || 0,
        rotation: [0, 90, 180, 270].includes(Number(c.rotation)) ? Number(c.rotation) : 0,
        props: { ...(def?.defaultProps ?? {}), ...(c.props ?? {}) },
      }
    })
    : []
  const wires = Array.isArray(src.wires)
    ? src.wires.map((w) => {
      const out = {
        id: String(w.id),
        from: { comp: String(w.from?.comp ?? ''), pin: String(w.from?.pin ?? '') },
        to: { comp: String(w.to?.comp ?? ''), pin: String(w.to?.pin ?? '') },
        points: Array.isArray(w.points)
          ? w.points.map((p) => ({ x: Number(p.x) || 0, y: Number(p.y) || 0 }))
          : [],
      }
      if (w.manual) out.manual = true
      return out
    })
    : []
  return {
    version: 1,
    name: String(src.name ?? 'untitled'),
    components,
    wires,
  }
}

function pinKey(compId, pinName) {
  return `${compId}.${pinName}`
}

function parseMcuPortPin(pinName) {
  const m = /^P([0-3])\.([0-7])$/.exec(pinName)
  if (!m) return null
  return { port: Number(m[1]), bit: Number(m[2]) }
}

function createLcdState() {
  const ddram = new Uint8Array(128)
  ddram.fill(0x20)
  return {
    ddram,
    cursor: 0,
    increment: 1,
    shiftOnWrite: false,
    displayOn: true,
    cursorOn: false,
    blinkOn: false,
    bus8Bit: true,
    twoLines: true,
    initialized: false,
    inCgram: false,
    prevE: 1,
  }
}

function decodeLcdLine(ddram, startAddr) {
  let out = ''
  for (let i = 0; i < 16; i += 1) {
    const b = ddram[(startAddr + i) & 0x7f]
    out += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ' '
  }
  return out
}

function advanceLcdCursor(cursor, increment) {
  const next = cursor & 0x7f
  if (increment >= 0) {
    if (next === 0x27) return 0x40
    if (next === 0x67) return 0x00
    return (next + 1) & 0x7f
  }
  if (next === 0x00) return 0x67
  if (next === 0x40) return 0x27
  return (next - 1) & 0x7f
}

class UnionFind {
  constructor() {
    this.parent = new Map()
  }

  ensure(x) {
    if (!this.parent.has(x)) this.parent.set(x, x)
  }

  find(x) {
    this.ensure(x)
    let root = x
    while (this.parent.get(root) !== root) root = this.parent.get(root)
    let cur = x
    while (this.parent.get(cur) !== root) {
      const next = this.parent.get(cur)
      this.parent.set(cur, root)
      cur = next
    }
    return root
  }

  union(a, b) {
    const ra = this.find(a)
    const rb = this.find(b)
    if (ra === rb) return ra
    // Deterministic lexical root so net IDs remain stable
    if (ra < rb) {
      this.parent.set(rb, ra)
      return ra
    }
    this.parent.set(ra, rb)
    return rb
  }
}

// ---------------------------------------------------------------------------
// 4. SchematicSimulator
// ---------------------------------------------------------------------------

export class SchematicSimulator {
  /**
   * @param {{ circuit?: object, preset?: string, strictReserved?: boolean }} [options]
   */
  constructor(options = {}) {
    this._loaded = false
    this._meta = null
    this._lineMap = []
    this._runReason = 'idle'
    this._uartTx = []
    this._uartRx = []
    this._lcdStates = new Map()
    this._inSolve = false
    this._wireSeq = 1
    this._lastSolved = null

    this.circuit = options.circuit
      ? cloneCircuit(options.circuit)
      : cloneCircuit(SCHEMATIC_PRESETS[options.preset] ?? SCHEMATIC_PRESETS.blink)

    this.sim = new Mcs51Simulator({
      strictReserved: Boolean(options.strictReserved),
      onPortWrite: () => {
        if (!this._inSolve) this._solveAndUpdate(true)
      },
      onSerialTx: (byte) => {
        this._uartTx.push(byte & 0xff)
      },
    })

    this._resetLcdStates()
    this._solveAndUpdate(false)
  }

  _resetLcdStates() {
    this._lcdStates.clear()
    for (const comp of this.circuit.components) {
      if (comp.type === 'LCD1602') {
        this._lcdStates.set(comp.id, createLcdState())
      }
    }
  }

  _getLcdState(compId) {
    let lcd = this._lcdStates.get(compId)
    if (!lcd) {
      lcd = createLcdState()
      this._lcdStates.set(compId, lcd)
    }
    return lcd
  }

  _stepLcd(comp, pinStates, sampleEdges) {
    const lcd = this._getLcdState(comp.id)
    const eState = pinStates[pinKey(comp.id, 'E')] ?? 'Z'
    const curE = isHigh(eState) ? 1 : 0
    const prevE = lcd.prevE
    lcd.prevE = curE

    if (!sampleEdges) return
    if (!(prevE === 1 && curE === 0)) return // HD44780 samples writes on falling E edge

    const rs = isHigh(pinStates[pinKey(comp.id, 'RS')]) ? 1 : 0
    const rw = isHigh(pinStates[pinKey(comp.id, 'RW')]) ? 1 : 0
    if (rw === 1) return

    let data = 0
    for (let i = 0; i < 8; i += 1) {
      if (isHigh(pinStates[pinKey(comp.id, `D${i}`)])) data |= 1 << i
    }

    if (rs === 0) {
      if (data === 0x01) {
        lcd.ddram.fill(0x20)
        lcd.cursor = 0
        lcd.increment = 1
        lcd.inCgram = false
      } else if (data === 0x02 || data === 0x03) {
        lcd.cursor = 0
        lcd.inCgram = false
      } else if ((data & 0xf8) === 0x04) {
        lcd.increment = (data & 0x02) ? 1 : -1
        lcd.shiftOnWrite = Boolean(data & 0x01)
      } else if ((data & 0xf8) === 0x08) {
        lcd.displayOn = Boolean(data & 0x04)
        lcd.cursorOn = Boolean(data & 0x02)
        lcd.blinkOn = Boolean(data & 0x01)
      } else if ((data & 0xf0) === 0x10) {
        if ((data & 0x08) === 0) {
          lcd.cursor = advanceLcdCursor(lcd.cursor, (data & 0x04) ? 1 : -1)
        }
      } else if ((data & 0xe0) === 0x20) {
        lcd.bus8Bit = Boolean(data & 0x10)
        lcd.twoLines = Boolean(data & 0x08)
        lcd.initialized = true
      } else if ((data & 0x80) !== 0) {
        lcd.cursor = data & 0x7f
        lcd.inCgram = false
      } else if ((data & 0x40) !== 0) {
        lcd.inCgram = true
      }
      return
    }

    if (!lcd.inCgram) {
      lcd.ddram[lcd.cursor & 0x7f] = data
      lcd.cursor = advanceLcdCursor(lcd.cursor, lcd.increment)
    }
  }

  _solveAndUpdate(sampleEdges) {
    this._inSolve = true
    try {
      const compsById = new Map()
      const uf = new UnionFind()
      const erc = []

      // Register all component pins
      for (const comp of this.circuit.components) {
        compsById.set(comp.id, comp)
        const def = SCHEMATIC_PARTS[comp.type]
        if (!def) continue
        for (const pin of def.pins) {
          uf.ensure(pinKey(comp.id, pin.name))
        }
      }

      // Union valid wires; report DANGLING_WIRE for missing component/pin endpoints
      const validWires = []
      for (const wire of this.circuit.wires) {
        const fc = compsById.get(wire.from?.comp)
        const tc = compsById.get(wire.to?.comp)
        const fpValid = Boolean(fc && PART_PIN_SETS[fc.type]?.has(wire.from.pin))
        const tpValid = Boolean(tc && PART_PIN_SETS[tc.type]?.has(wire.to.pin))
        if (!fpValid || !tpValid) {
          erc.push({
            code: 'DANGLING_WIRE',
            severity: 'error',
            message: `Wire ${wire.id} references missing endpoint (${wire.from?.comp}.${wire.from?.pin} -> ${wire.to?.comp}.${wire.to?.pin})`,
            wire: wire.id,
          })
          continue
        }
        uf.union(pinKey(fc.id, wire.from.pin), pinKey(tc.id, wire.to.pin))
        validWires.push(wire)
      }

      // Closed BUTTON / SWITCH merge both pins into the same strong net
      for (const comp of this.circuit.components) {
        if ((comp.type === 'BUTTON' || comp.type === 'SWITCH') && Boolean(comp.props?.active)) {
          uf.union(pinKey(comp.id, '1'), pinKey(comp.id, '2'))
        }
      }

      // Build net membership map
      /** @type {Map<string, string[]>} */
      const netMembers = new Map()
      for (const pk of uf.parent.keys()) {
        const root = uf.find(pk)
        let list = netMembers.get(root)
        if (!list) {
          list = []
          netMembers.set(root, list)
        }
        list.push(pk)
      }

      // Gather direct electrical drives per strong net
      /** @type {Map<string, { strongH: boolean, strongL: boolean, weakHOhms: number, weakLOhms: number }>} */
      const netInfo = new Map()
      for (const root of netMembers.keys()) {
        netInfo.set(root, {
          strongH: false,
          strongL: false,
          weakHOhms: Infinity,
          weakLOhms: Infinity,
        })
      }

      const latches = PORT_ADDRS.map((addr) => this.sim.readSfr(addr, true))
      for (const comp of this.circuit.components) {
        if (comp.type === 'VCC') {
          netInfo.get(uf.find(pinKey(comp.id, 'OUT'))).strongH = true
        } else if (comp.type === 'GND') {
          netInfo.get(uf.find(pinKey(comp.id, 'OUT'))).strongL = true
        } else if (comp.type === 'AT89C51') {
          for (let port = 0; port < 4; port += 1) {
            const latch = latches[port]
            for (let bit = 0; bit < 8; bit += 1) {
              const info = netInfo.get(uf.find(pinKey(comp.id, `P${port}.${bit}`)))
              if (((latch >> bit) & 1) === 0) {
                info.strongL = true
              } else if (port !== 0) {
                // P1..P3 are quasi-bidirectional (weak pull-up); P0 is open-drain (Z)
                info.weakHOhms = Math.min(info.weakHOhms, MCU_QUASI_OHMS)
              }
            }
          }
        }
      }

      // Iterative weak drive propagation through RESISTOR bridges (supports chains)
      const resistors = this.circuit.components.filter((c) => c.type === 'RESISTOR')
      const maxPasses = Math.max(1, resistors.length + 2)
      for (let pass = 0; pass < maxPasses; pass += 1) {
        let changed = false
        for (const res of resistors) {
          const rOhms = Math.max(1, Number(res.props?.ohms) || DEFAULT_RES_OHMS)
          const r1 = uf.find(pinKey(res.id, '1'))
          const r2 = uf.find(pinKey(res.id, '2'))
          if (r1 === r2) continue
          const i1 = netInfo.get(r1)
          const i2 = netInfo.get(r2)

          const propagate = (src, dst) => {
            if (src.strongH && rOhms < dst.weakHOhms) {
              dst.weakHOhms = rOhms
              changed = true
            }
            if (src.strongL && rOhms < dst.weakLOhms) {
              dst.weakLOhms = rOhms
              changed = true
            }
            if (!src.strongH && src.weakHOhms < Infinity && src.weakHOhms + rOhms < dst.weakHOhms) {
              dst.weakHOhms = src.weakHOhms + rOhms
              changed = true
            }
            if (!src.strongL && src.weakLOhms < Infinity && src.weakLOhms + rOhms < dst.weakLOhms) {
              dst.weakLOhms = src.weakLOhms + rOhms
              changed = true
            }
          }

          propagate(i1, i2)
          propagate(i2, i1)
        }
        if (!changed) break
      }

      // Resolve 6-state logic level for every net
      /** @type {Record<string, { id: string, state: string, pins: string[] }>} */
      const nets = {}
      const netStateByRoot = new Map()
      for (const [root, info] of netInfo.entries()) {
        let state = 'Z'
        if (info.strongH && info.strongL) state = 'X'
        else if (info.strongH) state = 'H'
        else if (info.strongL) state = 'L'
        else if (info.weakHOhms < Infinity && info.weakLOhms < Infinity) {
          if (info.weakHOhms < info.weakLOhms) state = 'WH'
          else if (info.weakLOhms < info.weakHOhms) state = 'WL'
          else state = 'X'
        } else if (info.weakHOhms < Infinity) state = 'WH'
        else if (info.weakLOhms < Infinity) state = 'WL'

        netStateByRoot.set(root, state)
        nets[root] = { id: root, state, pins: netMembers.get(root) }

        if (state === 'X') {
          erc.push({
            code: 'SHORT_CIRCUIT',
            severity: 'error',
            message: `Electrical conflict (short circuit) on net ${root}`,
            net: root,
          })
        }
      }

      /** @type {Record<string, string>} */
      const pinStates = {}
      for (const pk of uf.parent.keys()) {
        pinStates[pk] = netStateByRoot.get(uf.find(pk)) ?? 'Z'
      }

      /** @type {Record<string, string>} */
      const wireStates = {}
      for (const wire of this.circuit.wires) {
        const fc = compsById.get(wire.from?.comp)
        const fpValid = Boolean(fc && PART_PIN_SETS[fc.type]?.has(wire.from.pin))
        const tc = compsById.get(wire.to?.comp)
        const tpValid = Boolean(tc && PART_PIN_SETS[tc.type]?.has(wire.to.pin))
        if (!fpValid || !tpValid) wireStates[wire.id] = 'Z'
        else wireStates[wire.id] = pinStates[pinKey(fc.id, wire.from.pin)] ?? 'Z'
      }

      // Feed resolved external pin levels back into the AT89C51 simulator
      // and check FLOATING_P0_OUTPUT ERC warnings.
      const mcu = this.circuit.components.find((c) => c.type === 'AT89C51')
      const mcuTxdNet = mcu ? uf.find(pinKey(mcu.id, 'P3.1')) : null
      const mcuRxdNet = mcu ? uf.find(pinKey(mcu.id, 'P3.0')) : null

      if (mcu) {
        for (let port = 0; port < 4; port += 1) {
          for (let bit = 0; bit < 8; bit += 1) {
            const pk = pinKey(mcu.id, `P${port}.${bit}`)
            const st = pinStates[pk] ?? 'Z'
            const root = uf.find(pk)
            if (isLow(st)) this.sim.setPin(port, bit, 0)
            else this.sim.setPin(port, bit, 1)

            if (port === 0 && st === 'Z') {
              const hasNonJunctionPeer = (netMembers.get(root) ?? []).some((member) => {
                if (member === pk) return false
                const dot = member.lastIndexOf('.')
                const peerComp = dot > 0 ? compsById.get(member.slice(0, dot)) : null
                return Boolean(peerComp && peerComp.type !== 'JUNCTION')
              })
              if (hasNonJunctionPeer) {
                erc.push({
                  code: 'FLOATING_P0_OUTPUT',
                  severity: 'warning',
                  message: `${mcu.id}.P0.${bit} is open-drain floating (Z) without a pull-up resistor`,
                  net: root,
                  comp: mcu.id,
                })
              }
            }
          }
        }
      }

      // Evaluate peripheral component states
      /** @type {Record<string, object>} */
      const compStates = {}
      const txText = UTF8_DECODER.decode(Uint8Array.from(this._uartTx))
      const rxText = UTF8_DECODER.decode(Uint8Array.from(this._uartRx))

      for (const comp of this.circuit.components) {
        switch (comp.type) {
          case 'LED': {
            const a = pinStates[pinKey(comp.id, 'A')] ?? 'Z'
            const k = pinStates[pinKey(comp.id, 'K')] ?? 'Z'
            const on = isHigh(a) && isLow(k)
            const reversed = isLow(a) && isHigh(k)
            compStates[comp.id] = {
              on,
              reversed,
              color: comp.props?.color ?? 'red',
              anodeState: a,
              cathodeState: k,
            }
            if (reversed) {
              erc.push({
                code: 'LED_REVERSED',
                severity: 'warning',
                message: `LED ${comp.id} appears reverse-biased (A=${a}, K=${k})`,
                comp: comp.id,
              })
            }
            break
          }
          case 'RESISTOR':
            compStates[comp.id] = {
              ohms: Math.max(1, Number(comp.props?.ohms) || DEFAULT_RES_OHMS),
              state1: pinStates[pinKey(comp.id, '1')] ?? 'Z',
              state2: pinStates[pinKey(comp.id, '2')] ?? 'Z',
            }
            break
          case 'BUTTON':
          case 'SWITCH':
            compStates[comp.id] = {
              active: Boolean(comp.props?.active),
              state1: pinStates[pinKey(comp.id, '1')] ?? 'Z',
              state2: pinStates[pinKey(comp.id, '2')] ?? 'Z',
            }
            break
          case 'SEG7': {
            const isCA = comp.props?.common === 'commonAnode' || comp.props?.commonAnode === true
            const comState = pinStates[pinKey(comp.id, 'COM')] ?? 'Z'
            const comActive = isCA ? isHigh(comState) : isLow(comState)
            const segNames = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'dp']
            const segments = {}
            let mask = 0
            for (let i = 0; i < segNames.length; i += 1) {
              const name = segNames[i]
              const st = pinStates[pinKey(comp.id, name)] ?? 'Z'
              const lit = comActive && (isCA ? isLow(st) : isHigh(st))
              segments[name] = lit
              if (lit) mask |= 1 << i
            }
            const value = mask & 0x7f
            const dp = (mask & 0x80) !== 0
            const char = SEG7_GLYPHS.get(value) ?? (value === 0 ? ' ' : '?')
            compStates[comp.id] = {
              lit: mask !== 0,
              common: isCA ? 'commonAnode' : 'commonCathode',
              comState,
              mask,
              dp,
              char,
              segments,
            }
            break
          }
          case 'LCD1602': {
            this._stepLcd(comp, pinStates, sampleEdges)
            const lcd = this._getLcdState(comp.id)
            compStates[comp.id] = {
              lines: [decodeLcdLine(lcd.ddram, 0x00), decodeLcdLine(lcd.ddram, 0x40)],
              cursor: lcd.cursor,
              displayOn: lcd.displayOn,
              cursorOn: lcd.cursorOn,
              blinkOn: lcd.blinkOn,
              bus8Bit: lcd.bus8Bit,
              twoLines: lcd.twoLines,
              initialized: lcd.initialized,
            }
            break
          }
          case 'BUZZER': {
            const pos = pinStates[pinKey(comp.id, '+')] ?? 'Z'
            const neg = pinStates[pinKey(comp.id, '-')] ?? 'Z'
            compStates[comp.id] = { on: isHigh(pos) && isLow(neg), posState: pos, negState: neg }
            break
          }
          case 'PROBE': {
            const st = pinStates[pinKey(comp.id, 'IN')] ?? 'Z'
            compStates[comp.id] = { state: st, level: isHigh(st) ? 1 : isLow(st) ? 0 : null }
            break
          }
          case 'UART_TERM': {
            const rxdNet = uf.find(pinKey(comp.id, 'RXD'))
            const txdNet = uf.find(pinKey(comp.id, 'TXD'))
            const wiredTx = Boolean(mcuTxdNet && rxdNet === mcuTxdNet)
            const wiredRx = Boolean(mcuRxdNet && txdNet === mcuRxdNet)
            compStates[comp.id] = {
              connected: wiredTx || wiredRx,
              wiredTx,
              wiredRx,
              txText,
              rxText,
            }
            break
          }
          case 'AT89C51': {
            compStates[comp.id] = {
              ports: PORT_ADDRS.map((addr) => this.sim.readSfr(addr, false)),
              portLatches: PORT_ADDRS.map((addr) => this.sim.readSfr(addr, true)),
              pc: this.sim.pc,
            }
            break
          }
          case 'JUNCTION': {
            let degree = 0
            for (const wire of validWires) {
              if (wire.from.comp === comp.id && wire.from.pin === 'J') degree += 1
              if (wire.to.comp === comp.id && wire.to.pin === 'J') degree += 1
            }
            compStates[comp.id] = {
              state: pinStates[pinKey(comp.id, 'J')] ?? 'Z',
              degree,
            }
            break
          }
          default:
            compStates[comp.id] = {}
            break
        }
      }

      this._lastSolved = { nets, wireStates, pinStates, compStates, erc }
    } finally {
      this._inSolve = false
    }
  }

  /** Replace the active circuit netlist while preserving loaded ROM. */
  setCircuit(circuit) {
    this.circuit = cloneCircuit(circuit)
    const activeIds = new Set(this.circuit.components.filter((c) => c.type === 'LCD1602').map((c) => c.id))
    for (const id of Array.from(this._lcdStates.keys())) {
      if (!activeIds.has(id)) this._lcdStates.delete(id)
    }
    this._solveAndUpdate(false)
    return this.getSnapshot()
  }

  /** Load one of the built-in `SCHEMATIC_PRESETS` (`blink`, `button_led`, `lcd1602_demo`). */
  loadPreset(name) {
    const preset = SCHEMATIC_PRESETS[name]
    if (!preset) {
      throw new Error(`Unknown schematic preset: ${name} (available: ${Object.keys(SCHEMATIC_PRESETS).join(', ')})`)
    }
    this.circuit = cloneCircuit(preset)
    this._resetLcdStates()
    this._solveAndUpdate(false)
    return this.getSnapshot()
  }

  /** Add a wire between two `{ comp, pin }` endpoints and re-solve. */
  addWire(from, to, points = [], options = {}) {
    const used = new Set(this.circuit.wires.map((w) => w.id))
    let id = options?.id ? String(options.id) : `w_auto_${this._wireSeq++}`
    while (used.has(id)) id = `w_auto_${this._wireSeq++}`
    const wire = {
      id,
      from: { comp: String(from?.comp ?? ''), pin: String(from?.pin ?? '') },
      to: { comp: String(to?.comp ?? ''), pin: String(to?.pin ?? '') },
      points: Array.isArray(points) ? points.map((p) => ({ x: Number(p.x) || 0, y: Number(p.y) || 0 })) : [],
    }
    if (options?.manual) wire.manual = true
    this.circuit.wires.push(wire)
    this._solveAndUpdate(false)
    return this.getSnapshot()
  }

  /**
   * Split an existing wire at snapped `(x, y)` by inserting a `JUNCTION` tie node
   * and replacing the wire with `[from -> Jk.J, Jk.J -> to]`.
   * @param {string} wireId
   * @param {number} x
   * @param {number} y
   * @param {{ junctionId?: string, wireIds?: [string, string], leftPoints?: Array<{x:number,y:number}>, rightPoints?: Array<{x:number,y:number}>, manual?: boolean, props?: object }} [options]
   */
  splitWireWithJunction(wireId, x, y, options = {}) {
    const wireIdx = this.circuit.wires.findIndex((w) => w.id === wireId)
    if (wireIdx === -1) throw new Error(`Wire not found: ${wireId}`)
    const wire = this.circuit.wires[wireIdx]

    const snap20 = (v) => Math.round((Number(v) || 0) / 20) * 20
    const jx = snap20(x)
    const jy = snap20(y)

    const usedComps = new Set(this.circuit.components.map((c) => c.id))
    let junctionId = options?.junctionId ? String(options.junctionId) : ''
    if (!junctionId || usedComps.has(junctionId)) {
      let n = 1
      while (usedComps.has(`J${n}`)) n += 1
      junctionId = `J${n}`
    }

    const usedWires = new Set(this.circuit.wires.map((w) => w.id))
    const nextWireId = (preferred) => {
      let id = preferred ? String(preferred) : `w_auto_${this._wireSeq++}`
      while (usedWires.has(id)) id = `w_auto_${this._wireSeq++}`
      usedWires.add(id)
      return id
    }
    const w1Id = nextWireId(options?.wireIds?.[0])
    const w2Id = nextWireId(options?.wireIds?.[1])

    const splitPolyline = (pts) => {
      if (!Array.isArray(pts) || pts.length < 2) return [[], []]
      let bestIdx = 0
      let bestDist = Infinity
      for (let i = 0; i < pts.length - 1; i += 1) {
        const a = pts[i]
        const b = pts[i + 1]
        const dx = b.x - a.x
        const dy = b.y - a.y
        const lenSq = dx * dx + dy * dy
        const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((jx - a.x) * dx + (jy - a.y) * dy) / lenSq))
        const px = a.x + t * dx
        const py = a.y + t * dy
        const d = (jx - px) ** 2 + (jy - py) ** 2
        if (d < bestDist) {
          bestDist = d
          bestIdx = i
        }
      }
      const left = pts.slice(0, bestIdx + 1).map((p) => ({ x: p.x, y: p.y }))
      if (left.length === 0 || left[left.length - 1].x !== jx || left[left.length - 1].y !== jy) {
        left.push({ x: jx, y: jy })
      }
      const right = pts.slice(bestIdx + 1).map((p) => ({ x: p.x, y: p.y }))
      if (right.length === 0 || right[0].x !== jx || right[0].y !== jy) {
        right.unshift({ x: jx, y: jy })
      }
      return [left, right]
    }

    const [autoLeft, autoRight] = splitPolyline(wire.points)
    const leftPoints = Array.isArray(options?.leftPoints)
      ? options.leftPoints.map((p) => ({ x: Number(p.x) || 0, y: Number(p.y) || 0 }))
      : autoLeft
    const rightPoints = Array.isArray(options?.rightPoints)
      ? options.rightPoints.map((p) => ({ x: Number(p.x) || 0, y: Number(p.y) || 0 }))
      : autoRight
    const isManual = options?.manual !== undefined ? Boolean(options.manual) : Boolean(wire.manual)

    const junction = {
      id: junctionId,
      type: 'JUNCTION',
      x: jx,
      y: jy,
      rotation: 0,
      props: { ...(options?.props ?? {}) },
    }
    const w1 = {
      id: w1Id,
      from: { comp: wire.from.comp, pin: wire.from.pin },
      to: { comp: junctionId, pin: 'J' },
      points: leftPoints,
      ...(isManual ? { manual: true } : {}),
    }
    const w2 = {
      id: w2Id,
      from: { comp: junctionId, pin: 'J' },
      to: { comp: wire.to.comp, pin: wire.to.pin },
      points: rightPoints,
      ...(isManual ? { manual: true } : {}),
    }

    this.circuit.components.push(junction)
    this.circuit.wires.splice(wireIdx, 1, w1, w2)
    this._solveAndUpdate(false)
    return {
      junctionId,
      wireIds: [w1Id, w2Id],
      snapshot: this.getSnapshot(),
    }
  }

  /** Compile C51 or MCS-51 assembly source and load HEX onto the schematic MCU. */
  loadSource({ source, language = 'c51', file = 'main.c', options = {} } = {}) {
    const lang = String(language ?? 'c51').toLowerCase()
    let result
    if (lang === 'c51' || lang === 'c') {
      result = compileC51(String(source ?? ''), { file, ...options })
    } else if (lang === 'asm' || lang === 'a51') {
      result = assemble(String(source ?? ''), { file, ...options })
    } else {
      return {
        ok: false,
        diagnostics: [{ severity: 'error', file, line: null, column: null, message: `Unsupported language: ${language}` }],
        stats: null,
        lineMap: [],
        snapshot: this.getSnapshot(),
      }
    }

    if (!result.ok) {
      return {
        ok: false,
        diagnostics: result.diagnostics ?? [],
        stats: result.stats ?? null,
        lineMap: [],
        snapshot: this.getSnapshot(),
      }
    }

    this.loadHex(result.hex, {
      meta: { language: lang === 'c' ? 'c51' : lang === 'a51' ? 'asm' : lang, file },
      lineMap: result.lineMap ?? [],
    })
    return {
      ok: true,
      diagnostics: result.diagnostics ?? [],
      stats: result.stats ?? null,
      lineMap: this._lineMap,
      snapshot: this.getSnapshot(),
    }
  }

  /** Load an Intel HEX image into the MCU and reset CPU + peripherals. */
  loadHex(hexText, { meta = null, lineMap = [] } = {}) {
    try {
      const parsed = this.sim.loadHex(String(hexText ?? ''))
      this.sim.reset()
      this._uartTx = []
      this._uartRx = []
      this._resetLcdStates()
      this._loaded = true
      this._meta = meta ? { ...meta } : { language: 'hex', file: 'program.hex' }
      this._lineMap = Array.isArray(lineMap) ? lineMap.map((m) => ({ ...m })) : []
      this._runReason = 'loaded'
      this._solveAndUpdate(false)
      return { ok: true, parsed, diagnostics: [], snapshot: this.getSnapshot() }
    } catch (err) {
      return {
        ok: false,
        parsed: null,
        diagnostics: [{ severity: 'error', file: meta?.file ?? 'program.hex', line: null, column: null, message: err.message }],
        snapshot: this.getSnapshot(),
      }
    }
  }

  /** Reset CPU, UART, and LCD states while preserving the circuit netlist and loaded ROM. */
  reset() {
    this.sim.reset()
    this._uartTx = []
    this._uartRx = []
    this._resetLcdStates()
    this._runReason = this._loaded ? 'loaded' : 'idle'
    this._solveAndUpdate(false)
    return this.getSnapshot()
  }

  /** Execute `count` CPU instructions. */
  step(count = 1) {
    const n = Math.max(0, Math.trunc(Number(count) || 0))
    let last = null
    for (let i = 0; i < n; i += 1) {
      last = this.sim.step()
    }
    this._runReason = 'step'
    this._solveAndUpdate(false)
    return { steps: n, last, snapshot: this.getSnapshot() }
  }

  /** Run the MCU until breakpoint, halt-loop (`SJMP $`), step limit, or cycle limit. */
  run({ maxCycles = 50_000, maxSteps = 50_000, breakpoints = [], stopOnHaltLoop = true } = {}) {
    const result = this.sim.run({ maxCycles, maxSteps, breakpoints, stopOnHaltLoop })
    this._runReason = result.reason
    this._solveAndUpdate(false)
    return { ...result, snapshot: this.getSnapshot() }
  }

  /** Activate or deactivate a `BUTTON` or `SWITCH` component (`active` boolean) and re-solve. */
  interact(compId, active) {
    const comp = this.circuit.components.find((c) => c.id === compId)
    if (!comp) throw new Error(`Component not found: ${compId}`)
    if (comp.type !== 'BUTTON' && comp.type !== 'SWITCH') {
      throw new Error(`Component ${compId} (${comp.type}) is not interactive`)
    }
    comp.props = { ...(comp.props ?? {}), active: Boolean(active) }
    this._solveAndUpdate(true)
    return this.getSnapshot()
  }

  /** Inject UART RX byte(s) or a string into `SBUF` (raising `RI`). */
  sendUart(data) {
    let bytes
    if (typeof data === 'string') {
      bytes = UTF8_ENCODER.encode(data)
    } else if (data instanceof Uint8Array) {
      bytes = data
    } else if (Array.isArray(data)) {
      bytes = Uint8Array.from(data.map((b) => b & 0xff))
    } else {
      throw new TypeError('sendUart expects a string, Uint8Array, or byte array')
    }
    for (const b of bytes) {
      this._uartRx.push(b & 0xff)
      this.sim.receiveSerialByte(b & 0xff)
    }
    this._solveAndUpdate(false)
    return this.getSnapshot()
  }

  /** Clear UART TX/RX buffers. */
  clearUart() {
    this._uartTx.length = 0
    this._uartRx.length = 0
    this.sim.serialTx.length = 0
    this.sim.serialRx.length = 0
    this._solveAndUpdate(false)
    return this.getSnapshot()
  }

  /** Return a plain JSON-serializable snapshot of the schematic circuit & simulation state. */
  getSnapshot() {
    const solved = this._lastSolved ?? { nets: {}, wireStates: {}, pinStates: {}, compStates: {}, erc: [] }
    const st = this.sim.getState()
    return {
      circuit: cloneCircuit(this.circuit),
      nets: solved.nets,
      wireStates: solved.wireStates,
      pinStates: solved.pinStates,
      compStates: solved.compStates,
      erc: solved.erc,
      cpu: {
        ...st,
        ip: this.sim.readSfr(STANDARD_SFRS.IP, true),
        th0: this.sim.readSfr(STANDARD_SFRS.TH0, true),
        tl0: this.sim.readSfr(STANDARD_SFRS.TL0, true),
        th1: this.sim.readSfr(STANDARD_SFRS.TH1, true),
        tl1: this.sim.readSfr(STANDARD_SFRS.TL1, true),
      },
      uart: {
        txBytes: [...this._uartTx],
        txText: UTF8_DECODER.decode(Uint8Array.from(this._uartTx)),
        rxBytes: [...this._uartRx],
        rxText: UTF8_DECODER.decode(Uint8Array.from(this._uartRx)),
      },
      loaded: this._loaded,
      meta: this._meta ? { ...this._meta } : null,
      runReason: this._runReason,
    }
  }
}

let sharedSim = null

export function getSharedSchematicSim() {
  if (!sharedSim) sharedSim = new SchematicSimulator()
  return sharedSim
}

export function resetSharedSchematicSim(options) {
  sharedSim = new SchematicSimulator(options)
  return sharedSim
}
