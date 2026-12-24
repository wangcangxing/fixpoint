/**
 * Clean-room Virtual 8051 Development Board built on `fp51`.
 *
 * Peripherals (configurable pin mapping):
 * - 8x LED bar (default P1.0..P1.7, active-low)
 * - 4x tactile keys K0..K3 (default P3.2..P3.5, active-low)
 * - 4-digit 7-segment display (default segments P0, digit-select P2.0..P2.3)
 * - HD44780 LCD1602 controller (default data P0, RS=P2.0, RW=P2.1, E=P2.2)
 * - UART terminal (TX capture + RX injection)
 * - Pin waveform ring buffer (default cap 512 events)
 *
 * Zero external dependencies.
 *
 * @module keil-vboard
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

function createDefaultConfig() {
  return {
    mode: 'auto', // 'auto' | 'seg7' | 'lcd1602'
    leds: {
      port: 1,
      activeLow: true,
    },
    keys: {
      pins: [
        { port: 3, bit: 2 },
        { port: 3, bit: 3 },
        { port: 3, bit: 4 },
        { port: 3, bit: 5 },
      ],
      activeLow: true,
    },
    seg7: {
      enabled: true,
      segPort: 0,
      selPort: 2,
      selBits: [0, 1, 2, 3],
      activeLowSeg: false,
      activeLowSel: true,
    },
    lcd1602: {
      enabled: true,
      dataPort: 0,
      rsPort: 2,
      rsBit: 0,
      rwPort: 2,
      rwBit: 1,
      ePort: 2,
      eBit: 2,
      sampleEdge: 'falling', // 'falling' | 'rising'
    },
    waveformCap: 512,
  }
}

function cloneConfig(cfg) {
  return {
    mode: cfg.mode,
    leds: { ...cfg.leds },
    keys: {
      pins: cfg.keys.pins.map((p) => ({ ...p })),
      activeLow: cfg.keys.activeLow,
    },
    seg7: {
      ...cfg.seg7,
      selBits: [...cfg.seg7.selBits],
    },
    lcd1602: { ...cfg.lcd1602 },
    waveformCap: cfg.waveformCap,
  }
}

function mergeConfig(base, partial) {
  const next = cloneConfig(base)
  if (!partial || typeof partial !== 'object') return next
  if (partial.mode === 'auto' || partial.mode === 'seg7' || partial.mode === 'lcd1602') {
    next.mode = partial.mode
  }
  if (partial.leds && typeof partial.leds === 'object') {
    if (Number.isInteger(partial.leds.port) && partial.leds.port >= 0 && partial.leds.port <= 3) {
      next.leds.port = partial.leds.port
    }
    if (typeof partial.leds.activeLow === 'boolean') {
      next.leds.activeLow = partial.leds.activeLow
    }
  }
  if (partial.keys && typeof partial.keys === 'object') {
    if (Array.isArray(partial.keys.pins) && partial.keys.pins.length > 0) {
      next.keys.pins = partial.keys.pins.map((p) => ({
        port: Math.max(0, Math.min(3, Number(p.port) | 0)),
        bit: Math.max(0, Math.min(7, Number(p.bit) | 0)),
      }))
    }
    if (typeof partial.keys.activeLow === 'boolean') {
      next.keys.activeLow = partial.keys.activeLow
    }
  }
  if (partial.seg7 && typeof partial.seg7 === 'object') {
    if (typeof partial.seg7.enabled === 'boolean') next.seg7.enabled = partial.seg7.enabled
    if (Number.isInteger(partial.seg7.segPort) && partial.seg7.segPort >= 0 && partial.seg7.segPort <= 3) {
      next.seg7.segPort = partial.seg7.segPort
    }
    if (Number.isInteger(partial.seg7.selPort) && partial.seg7.selPort >= 0 && partial.seg7.selPort <= 3) {
      next.seg7.selPort = partial.seg7.selPort
    }
    if (Array.isArray(partial.seg7.selBits) && partial.seg7.selBits.length > 0) {
      next.seg7.selBits = partial.seg7.selBits.map((b) => Math.max(0, Math.min(7, Number(b) | 0)))
    }
    if (typeof partial.seg7.activeLowSeg === 'boolean') next.seg7.activeLowSeg = partial.seg7.activeLowSeg
    if (typeof partial.seg7.activeLowSel === 'boolean') next.seg7.activeLowSel = partial.seg7.activeLowSel
  }
  if (partial.lcd1602 && typeof partial.lcd1602 === 'object') {
    const l = partial.lcd1602
    if (typeof l.enabled === 'boolean') next.lcd1602.enabled = l.enabled
    for (const key of ['dataPort', 'rsPort', 'rwPort', 'ePort']) {
      if (Number.isInteger(l[key]) && l[key] >= 0 && l[key] <= 3) next.lcd1602[key] = l[key]
    }
    for (const key of ['rsBit', 'rwBit', 'eBit']) {
      if (Number.isInteger(l[key]) && l[key] >= 0 && l[key] <= 7) next.lcd1602[key] = l[key]
    }
    if (l.sampleEdge === 'falling' || l.sampleEdge === 'rising') {
      next.lcd1602.sampleEdge = l.sampleEdge
    }
  }
  if (Number.isFinite(partial.waveformCap) && partial.waveformCap >= 1) {
    next.waveformCap = Math.trunc(partial.waveformCap)
  }
  return next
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
  let next = cursor & 0x7f
  if (increment >= 0) {
    if (next === 0x27) return 0x40
    if (next === 0x67) return 0x00
    return (next + 1) & 0x7f
  }
  if (next === 0x00) return 0x67
  if (next === 0x40) return 0x27
  return (next - 1) & 0x7f
}

export class VirtualBoard {
  /**
   * @param {{ config?: object, strictReserved?: boolean }} [options]
   */
  constructor(options = {}) {
    this.config = mergeConfig(createDefaultConfig(), options.config)
    this._loaded = false
    this._meta = null
    this._lineMap = []
    this._runReason = 'idle'
    this._keys = this.config.keys.pins.map(() => false)
    this._seg7Raw = this.config.seg7.selBits.map(() => 0)
    this._seg7Active = this.config.seg7.selBits.map(() => false)
    this._lcd = createLcdState()
    this._uartTx = []
    this._uartRx = []
    this._waveform = []

    this.sim = new Mcs51Simulator({
      strictReserved: Boolean(options.strictReserved),
      onPortWrite: (port, value, prev) => this._onPortWrite(port, value, prev),
      onSerialTx: (byte) => this._onSerialTx(byte),
    })
    this._applyAllKeysToSim()
  }

  _recordWaveform(port, value) {
    this._waveform.push({ cycle: this.sim.cycles, port, value: value & 0xff })
    const cap = this.config.waveformCap
    if (this._waveform.length > cap) {
      this._waveform.splice(0, this._waveform.length - cap)
    }
  }

  _updateSeg7(port) {
    if (this.config.mode === 'lcd1602' || !this.config.seg7.enabled) return
    const { segPort, selPort, selBits, activeLowSeg, activeLowSel } = this.config.seg7
    if (port !== segPort && port !== selPort) return

    const selVal = this.sim.readSfr(PORT_ADDRS[selPort], true)
    const rawSeg = this.sim.readSfr(PORT_ADDRS[segPort], true)
    const segByte = activeLowSeg ? (~rawSeg & 0xff) : (rawSeg & 0xff)

    for (let i = 0; i < selBits.length; i += 1) {
      const bit = (selVal >> selBits[i]) & 1
      const active = activeLowSel ? bit === 0 : bit === 1
      this._seg7Active[i] = active
      if (active) {
        this._seg7Raw[i] = segByte
      }
    }
  }

  _updateLcd(port, value, prev) {
    if (this.config.mode === 'seg7' || !this.config.lcd1602.enabled) return
    const cfg = this.config.lcd1602
    if (port !== cfg.ePort) return

    const prevE = (prev >> cfg.eBit) & 1
    const curE = (value >> cfg.eBit) & 1
    const triggered = cfg.sampleEdge === 'rising'
      ? (prevE === 0 && curE === 1)
      : (prevE === 1 && curE === 0)
    if (!triggered) return

    const rs = (this.sim.readSfr(PORT_ADDRS[cfg.rsPort], true) >> cfg.rsBit) & 1
    const rw = (this.sim.readSfr(PORT_ADDRS[cfg.rwPort], true) >> cfg.rwBit) & 1
    if (rw === 1) return

    const data = this.sim.readSfr(PORT_ADDRS[cfg.dataPort], true) & 0xff
    const lcd = this._lcd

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

  _onPortWrite(port, value, prev) {
    if (value !== prev) {
      this._recordWaveform(port, value)
    }
    this._updateSeg7(port)
    this._updateLcd(port, value, prev)
  }

  _onSerialTx(byte) {
    this._uartTx.push(byte & 0xff)
  }

  _applyAllKeysToSim() {
    for (let i = 0; i < this.config.keys.pins.length; i += 1) {
      const { port, bit } = this.config.keys.pins[i]
      const pressed = Boolean(this._keys[i])
      const level = this.config.keys.activeLow ? (pressed ? 0 : 1) : (pressed ? 1 : 0)
      this.sim.setPin(port, bit, level)
    }
  }

  _resetPeripherals() {
    this._keys = this.config.keys.pins.map(() => false)
    this._seg7Raw = this.config.seg7.selBits.map(() => 0)
    this._seg7Active = this.config.seg7.selBits.map(() => false)
    this._lcd = createLcdState()
    this._uartTx = []
    this._uartRx = []
    this._waveform = []
  }

  /**
   * Compile C51 or MCS-51 assembly source and load the resulting HEX onto the board.
   * @param {{ source: string, language?: 'c51'|'c'|'asm'|'a51', file?: string, options?: object }} params
   */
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

  /**
   * Load an Intel HEX image onto the board and reset CPU + peripherals.
   * @param {string} hexText
   * @param {{ meta?: object, lineMap?: object[] }} [options]
   */
  loadHex(hexText, { meta = null, lineMap = [] } = {}) {
    try {
      const parsed = this.sim.loadHex(String(hexText ?? ''))
      this.sim.reset()
      this._resetPeripherals()
      this._applyAllKeysToSim()
      this._loaded = true
      this._meta = meta ? { ...meta } : { language: 'hex', file: 'program.hex' }
      this._lineMap = Array.isArray(lineMap) ? lineMap.map((m) => ({ ...m })) : []
      this._runReason = 'loaded'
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

  /** Reset CPU registers, RAM, SFRs, and peripherals while preserving loaded ROM and metadata. */
  reset() {
    this.sim.reset()
    this._resetPeripherals()
    this._applyAllKeysToSim()
    this._runReason = this._loaded ? 'loaded' : 'idle'
    return this.getSnapshot()
  }

  /** Execute `count` single instructions (or pending interrupt services). */
  step(count = 1) {
    const n = Math.max(0, Math.trunc(Number(count) || 0))
    let last = null
    for (let i = 0; i < n; i += 1) {
      last = this.sim.step()
    }
    this._runReason = 'step'
    return { steps: n, last, snapshot: this.getSnapshot() }
  }

  /** Run the CPU until breakpoint, halt-loop (`SJMP $`), step limit, or cycle limit. */
  run({ maxCycles = 50_000, maxSteps = 50_000, breakpoints = [], stopOnHaltLoop = true } = {}) {
    const result = this.sim.run({ maxCycles, maxSteps, breakpoints, stopOnHaltLoop })
    this._runReason = result.reason
    return { ...result, snapshot: this.getSnapshot() }
  }

  /** Press or release tactile key `index` (`0..3` by default). */
  setKey(index, pressed) {
    if (!Number.isInteger(index) || index < 0 || index >= this.config.keys.pins.length) {
      throw new RangeError(`Key index ${index} out of range (0..${this.config.keys.pins.length - 1})`)
    }
    const isPressed = Boolean(pressed)
    this._keys[index] = isPressed
    const { port, bit } = this.config.keys.pins[index]
    const level = this.config.keys.activeLow ? (isPressed ? 0 : 1) : (isPressed ? 1 : 0)
    this.sim.setPin(port, bit, level)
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
    return this.getSnapshot()
  }

  /** Clear UART TX/RX buffers. */
  clearUart() {
    this._uartTx.length = 0
    this._uartRx.length = 0
    this.sim.serialTx.length = 0
    this.sim.serialRx.length = 0
    return this.getSnapshot()
  }

  /** Update board configuration (pin mapping, polarity, mode, waveform cap). */
  setConfig(partialConfig) {
    const prevKeyLen = this.config.keys.pins.length
    const prevSegLen = this.config.seg7.selBits.length
    this.config = mergeConfig(this.config, partialConfig)

    if (this.config.keys.pins.length !== prevKeyLen) {
      this._keys = this.config.keys.pins.map((_, i) => Boolean(this._keys[i]))
    }
    if (this.config.seg7.selBits.length !== prevSegLen) {
      this._seg7Raw = this.config.seg7.selBits.map((_, i) => this._seg7Raw[i] ?? 0)
      this._seg7Active = this.config.seg7.selBits.map((_, i) => Boolean(this._seg7Active[i]))
    }
    if (this._waveform.length > this.config.waveformCap) {
      this._waveform.splice(0, this._waveform.length - this.config.waveformCap)
    }
    this._applyAllKeysToSim()
    return this.getSnapshot()
  }

  /** Return a plain JSON-serializable snapshot of the entire virtual board. */
  getSnapshot() {
    const st = this.sim.getState()
    const portLatches = PORT_ADDRS.map((addr) => this.sim.readSfr(addr, true))
    const ports = PORT_ADDRS.map((addr) => this.sim.readSfr(addr, false))

    const ledPortVal = portLatches[this.config.leds.port]
    const leds = []
    for (let pin = 0; pin < 8; pin += 1) {
      const level = (ledPortVal >> pin) & 1
      leds.push({
        index: pin,
        pin,
        port: this.config.leds.port,
        bit: pin,
        level,
        on: this.config.leds.activeLow ? level === 0 : level === 1,
      })
    }

    const keys = this.config.keys.pins.map(({ port, bit }, index) => {
      const pressed = Boolean(this._keys[index])
      const level = (ports[port] >> bit) & 1
      return { index, label: `K${index}`, port, bit, pressed, level }
    })

    const segDigits = this.config.seg7.selBits.map((_, index) => {
      const raw = this._seg7Raw[index] ?? 0
      const value = raw & 0x7f
      const dp = (raw & 0x80) !== 0
      const char = SEG7_GLYPHS.get(value) ?? (value === 0 ? ' ' : '?')
      return {
        index,
        active: Boolean(this._seg7Active[index]),
        raw,
        value,
        char,
        dp,
      }
    })
    const segText = segDigits.map((d) => `${d.char}${d.dp ? '.' : ''}`).join('')

    const line0 = decodeLcdLine(this._lcd.ddram, 0x00)
    const line1 = decodeLcdLine(this._lcd.ddram, 0x40)

    return {
      loaded: this._loaded,
      meta: this._meta ? { ...this._meta } : null,
      runReason: this._runReason,
      cpu: {
        ...st,
        ip: this.sim.readSfr(STANDARD_SFRS.IP, true),
        th0: this.sim.readSfr(STANDARD_SFRS.TH0, true),
        tl0: this.sim.readSfr(STANDARD_SFRS.TL0, true),
        th1: this.sim.readSfr(STANDARD_SFRS.TH1, true),
        tl1: this.sim.readSfr(STANDARD_SFRS.TL1, true),
      },
      ports,
      portLatches,
      leds,
      keys,
      seg7: {
        enabled: this.config.seg7.enabled && this.config.mode !== 'lcd1602',
        digits: segDigits,
        text: segText,
      },
      lcd1602: {
        enabled: this.config.lcd1602.enabled && this.config.mode !== 'seg7',
        lines: [line0, line1],
        cursor: this._lcd.cursor,
        ddram: Array.from(this._lcd.ddram),
        displayOn: this._lcd.displayOn,
        cursorOn: this._lcd.cursorOn,
        blinkOn: this._lcd.blinkOn,
        bus8Bit: this._lcd.bus8Bit,
        twoLines: this._lcd.twoLines,
        initialized: this._lcd.initialized,
      },
      uart: {
        txBytes: [...this._uartTx],
        txText: UTF8_DECODER.decode(Uint8Array.from(this._uartTx)),
        rxBytes: [...this._uartRx],
        rxText: UTF8_DECODER.decode(Uint8Array.from(this._uartRx)),
      },
      waveform: this._waveform.map((e) => ({ ...e })),
      lineMap: this._lineMap.map((m) => ({ ...m })),
      config: cloneConfig(this.config),
    }
  }
}

let sharedBoard = null

export function getSharedVirtualBoard() {
  if (!sharedBoard) sharedBoard = new VirtualBoard()
  return sharedBoard
}

export function resetSharedVirtualBoard(options) {
  sharedBoard = new VirtualBoard(options)
  return sharedBoard
}
