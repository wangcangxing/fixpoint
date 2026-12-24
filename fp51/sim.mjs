/**
 * Clean-room MCS-51 (8051) CPU & Core Peripheral Simulator.
 *
 * Implements:
 * - Full 255-instruction execution (0xA5 treated as NOP/fault per option)
 * - Authentic dual 0x80..0xFF space (direct -> SFR, indirect @Ri/SP -> IDATA)
 * - Authentic read-modify-write port latch semantics for P0..P3
 * - Register banks (RS1:RS0), Parity flag (PSW.0) auto-update
 * - Timer 0 / Timer 1 (Modes 0, 1, 2, 3)
 * - Two-level interrupt controller (IE / IP; INT0, TF0, INT1, TF1, UART)
 * - UART SBUF transmit buffer & callback
 * - Breakpoint & step/run debugger API
 *
 * Zero external dependencies.
 *
 * @module fp51/sim
 */
import { decodeIntelHex } from './hex.mjs'
import { OPCODE_TABLE, STANDARD_SFRS } from './isa.mjs'

const SFR_P0 = STANDARD_SFRS.P0
const SFR_SP = STANDARD_SFRS.SP
const SFR_DPL = STANDARD_SFRS.DPL
const SFR_DPH = STANDARD_SFRS.DPH
const SFR_TCON = STANDARD_SFRS.TCON
const SFR_TMOD = STANDARD_SFRS.TMOD
const SFR_TL0 = STANDARD_SFRS.TL0
const SFR_TL1 = STANDARD_SFRS.TL1
const SFR_TH0 = STANDARD_SFRS.TH0
const SFR_TH1 = STANDARD_SFRS.TH1
const SFR_P1 = STANDARD_SFRS.P1
const SFR_SCON = STANDARD_SFRS.SCON
const SFR_SBUF = STANDARD_SFRS.SBUF
const SFR_P2 = STANDARD_SFRS.P2
const SFR_IE = STANDARD_SFRS.IE
const SFR_P3 = STANDARD_SFRS.P3
const SFR_IP = STANDARD_SFRS.IP
const SFR_PSW = STANDARD_SFRS.PSW
const SFR_ACC = STANDARD_SFRS.ACC
const SFR_B = STANDARD_SFRS.B

const PORT_SFRS = [SFR_P0, SFR_P1, SFR_P2, SFR_P3]

// Interrupt sources in hardware polling priority order
const INTERRUPTS = [
  { name: 'INT0', vector: 0x03, ieBit: 0x01, ipBit: 0x01, flagSfr: SFR_TCON, flagMask: 0x02, edgeMask: 0x01, autoClear: true },
  { name: 'TF0', vector: 0x0b, ieBit: 0x02, ipBit: 0x02, flagSfr: SFR_TCON, flagMask: 0x20, edgeMask: 0, autoClear: true },
  { name: 'INT1', vector: 0x13, ieBit: 0x04, ipBit: 0x04, flagSfr: SFR_TCON, flagMask: 0x08, edgeMask: 0x04, autoClear: true },
  { name: 'TF1', vector: 0x1b, ieBit: 0x08, ipBit: 0x08, flagSfr: SFR_TCON, flagMask: 0x80, edgeMask: 0, autoClear: true },
  { name: 'UART', vector: 0x23, ieBit: 0x10, ipBit: 0x10, flagSfr: SFR_SCON, flagMask: 0x03, edgeMask: 0, autoClear: false },
]

function oddParity(byte) {
  let x = byte & 0xff
  x ^= x >> 4
  x ^= x >> 2
  x ^= x >> 1
  return x & 1
}

function toSigned8(b) {
  return b >= 0x80 ? b - 0x100 : b
}

export class Mcs51Simulator {
  /**
   * @param {{ onPortWrite?: (port: number, value: number, prev: number) => void, onSerialTx?: (byte: number) => void, strictReserved?: boolean }} [options]
   */
  constructor(options = {}) {
    this.code = new Uint8Array(65536)
    this.iram = new Uint8Array(256)
    this.sfr = new Uint8Array(128)
    this.xdata = new Uint8Array(65536)
    this.extPins = new Uint8Array([0xff, 0xff, 0xff, 0xff])
    this.serialTx = []
    this.serialRx = []
    this.onPortWrite = typeof options.onPortWrite === 'function' ? options.onPortWrite : null
    this.onSerialTx = typeof options.onSerialTx === 'function' ? options.onSerialTx : null
    this.strictReserved = Boolean(options.strictReserved)
    this.pc = 0
    this.cycles = 0
    this.steps = 0
    this._activeHigh = 0
    this._activeLow = 0
    this._prevInt0 = 1
    this._prevInt1 = 1
    this.reset()
  }

  /** Reset CPU registers, SFRs, IRAM, interrupt state, and counters (preserves loaded CODE ROM). */
  reset() {
    this.iram.fill(0)
    this.sfr.fill(0)
    this.xdata.fill(0)
    this.extPins.fill(0xff)
    this.pc = 0
    this.cycles = 0
    this.steps = 0
    this._activeHigh = 0
    this._activeLow = 0
    this._prevInt0 = 1
    this._prevInt1 = 1
    this.serialTx.length = 0
    this.serialRx.length = 0
    this.sfr[SFR_SP - 0x80] = 0x07
    this.sfr[SFR_P0 - 0x80] = 0xff
    this.sfr[SFR_P1 - 0x80] = 0xff
    this.sfr[SFR_P2 - 0x80] = 0xff
    this.sfr[SFR_P3 - 0x80] = 0xff
  }

  /** Load raw bytes into CODE memory at `baseAddr`. */
  loadBytes(bytes, baseAddr = 0) {
    this.code.set(bytes, baseAddr & 0xffff)
  }

  /** Load an Intel HEX program into CODE memory (clears CODE to 0xFF first). */
  loadHex(hexText) {
    const parsed = decodeIntelHex(hexText)
    this.code.fill(0xff)
    for (const seg of parsed.segments) {
      this.code.set(seg.bytes, seg.addr & 0xffff)
    }
    return parsed
  }

  /** Drive an external pin level (0 or 1) on port `0..3`, bit `0..7`. */
  setPin(portIndex, bit, level) {
    if (portIndex < 0 || portIndex > 3 || bit < 0 || bit > 7) return
    const mask = 1 << bit
    if (level) this.extPins[portIndex] |= mask
    else this.extPins[portIndex] &= ~mask

    // Detect falling edge on P3.2 (INT0) / P3.3 (INT1)
    if (portIndex === 3 && bit === 2) {
      const cur = level ? 1 : 0
      if (this._prevInt0 === 1 && cur === 0 && (this.sfr[SFR_TCON - 0x80] & 0x01)) {
        this.sfr[SFR_TCON - 0x80] |= 0x02 // IE0
      }
      this._prevInt0 = cur
    } else if (portIndex === 3 && bit === 3) {
      const cur = level ? 1 : 0
      if (this._prevInt1 === 1 && cur === 0 && (this.sfr[SFR_TCON - 0x80] & 0x04)) {
        this.sfr[SFR_TCON - 0x80] |= 0x08 // IE1
      }
      this._prevInt1 = cur
    }
  }

  /** Queue a received UART byte into SBUF and raise RI. */
  receiveSerialByte(byte) {
    this.serialRx.push(byte & 0xff)
    this.sfr[SFR_SBUF - 0x80] = byte & 0xff
    this.sfr[SFR_SCON - 0x80] |= 0x01 // RI
  }

  // ---- Internal register/memory helpers ----

  _bankBase() {
    return ((this.sfr[SFR_PSW - 0x80] >> 3) & 0x03) * 8
  }

  _getR(n) {
    return this.iram[this._bankBase() + (n & 7)]
  }

  _setR(n, val) {
    this.iram[this._bankBase() + (n & 7)] = val & 0xff
  }

  _getAcc() {
    return this.sfr[SFR_ACC - 0x80]
  }

  _setAcc(val) {
    const v = val & 0xff
    this.sfr[SFR_ACC - 0x80] = v
    if (oddParity(v)) this.sfr[SFR_PSW - 0x80] |= 0x01
    else this.sfr[SFR_PSW - 0x80] &= ~0x01
  }

  _getDptr() {
    return (this.sfr[SFR_DPH - 0x80] << 8) | this.sfr[SFR_DPL - 0x80]
  }

  _setDptr(val) {
    this.sfr[SFR_DPH - 0x80] = (val >> 8) & 0xff
    this.sfr[SFR_DPL - 0x80] = val & 0xff
  }

  _getCY() { return (this.sfr[SFR_PSW - 0x80] >> 7) & 1 }
  _setCY(v) { if (v) this.sfr[SFR_PSW - 0x80] |= 0x80; else this.sfr[SFR_PSW - 0x80] &= ~0x80 }
  _getAC() { return (this.sfr[SFR_PSW - 0x80] >> 6) & 1 }
  _setAC(v) { if (v) this.sfr[SFR_PSW - 0x80] |= 0x40; else this.sfr[SFR_PSW - 0x80] &= ~0x40 }
  _getOV() { return (this.sfr[SFR_PSW - 0x80] >> 2) & 1 }
  _setOV(v) { if (v) this.sfr[SFR_PSW - 0x80] |= 0x04; else this.sfr[SFR_PSW - 0x80] &= ~0x04 }

  readRam(addr) { return this.iram[addr & 0xff] }
  writeRam(addr, val) { this.iram[addr & 0xff] = val & 0xff }
  readXdata(addr) { return this.xdata[addr & 0xffff] }
  writeXdata(addr, val) { this.xdata[addr & 0xffff] = val & 0xff }

  readSfr(addr, useLatch = false) {
    const a = addr & 0xff
    if (a < 0x80) return this.iram[a]
    if (!useLatch) {
      const portIdx = PORT_SFRS.indexOf(a)
      if (portIdx !== -1) return this.sfr[a - 0x80] & this.extPins[portIdx]
    }
    return this.sfr[a - 0x80]
  }

  writeSfr(addr, val) {
    const a = addr & 0xff
    let v = val & 0xff
    if (a < 0x80) {
      this.iram[a] = v
      return
    }
    if (a === SFR_ACC) {
      this._setAcc(v)
      return
    }
    if (a === SFR_PSW) {
      // PSW.0 (P) is hardware-driven from odd parity of ACC on MCS-51
      v = (v & ~0x01) | oddParity(this._getAcc())
    }
    const prev = this.sfr[a - 0x80]
    this.sfr[a - 0x80] = v
    if (a === SFR_SBUF) {
      this.sfr[SFR_SCON - 0x80] |= 0x02 // Set TI immediately for fast virtual UART TX
      this.serialTx.push(v)
      if (this.onSerialTx) this.onSerialTx(v)
      return
    }
    const portIdx = PORT_SFRS.indexOf(a)
    if (portIdx !== -1 && this.onPortWrite) {
      this.onPortWrite(portIdx, v, prev)
    }
  }

  _readDirect(addr, useLatch = false) {
    return addr < 0x80 ? this.iram[addr] : this.readSfr(addr, useLatch)
  }

  _writeDirect(addr, val) {
    if (addr < 0x80) this.iram[addr] = val & 0xff
    else this.writeSfr(addr, val)
  }

  _readBit(bitAddr, useLatch = false) {
    const b = bitAddr & 0xff
    const mask = 1 << (b & 7)
    if (b < 0x80) {
      const byteAddr = 0x20 + (b >> 3)
      return (this.iram[byteAddr] & mask) ? 1 : 0
    }
    const sfrAddr = b & 0xf8
    return (this.readSfr(sfrAddr, useLatch) & mask) ? 1 : 0
  }

  _writeBit(bitAddr, val) {
    const b = bitAddr & 0xff
    const mask = 1 << (b & 7)
    if (b < 0x80) {
      const byteAddr = 0x20 + (b >> 3)
      if (val) this.iram[byteAddr] |= mask
      else this.iram[byteAddr] &= ~mask
      return
    }
    const sfrAddr = b & 0xf8
    const cur = this.readSfr(sfrAddr, true)
    const next = val ? (cur | mask) : (cur & ~mask)
    this.writeSfr(sfrAddr, next)
  }

  _push(val) {
    const sp = (this.sfr[SFR_SP - 0x80] + 1) & 0xff
    this.sfr[SFR_SP - 0x80] = sp
    this.iram[sp] = val & 0xff
  }

  _pop() {
    const sp = this.sfr[SFR_SP - 0x80]
    const val = this.iram[sp]
    this.sfr[SFR_SP - 0x80] = (sp - 1) & 0xff
    return val
  }

  _fetch() {
    const b = this.code[this.pc & 0xffff]
    this.pc = (this.pc + 1) & 0xffff
    return b
  }

  _add(operand, withCarry) {
    const a = this._getAcc()
    const b = operand & 0xff
    const c = withCarry ? this._getCY() : 0
    const sum = a + b + c
    this._setAC(((a & 0x0f) + (b & 0x0f) + c) > 0x0f ? 1 : 0)
    const c6 = ((a & 0x7f) + (b & 0x7f) + c) >> 7
    const c7 = sum >> 8
    this._setOV(c6 ^ c7)
    this._setCY(c7)
    this._setAcc(sum & 0xff)
  }

  _subb(operand) {
    const a = this._getAcc()
    const b = operand & 0xff
    const c = this._getCY()
    const diff = a - b - c
    const cy = diff < 0 ? 1 : 0
    const ac = ((a & 0x0f) - (b & 0x0f) - c) < 0 ? 1 : 0
    const c6 = ((a & 0x7f) - (b & 0x7f) - c) < 0 ? 1 : 0
    this._setCY(cy)
    this._setAC(ac)
    this._setOV(c6 ^ cy)
    this._setAcc(diff & 0xff)
  }

  _tickTimers(machineCycles) {
    const tmod = this.sfr[SFR_TMOD - 0x80]
    const tcon = this.sfr[SFR_TCON - 0x80]
    const p3Pins = this.sfr[SFR_P3 - 0x80] & this.extPins[3]

    for (let i = 0; i < machineCycles; i += 1) {
      // Timer 0
      const m0 = tmod & 0x03
      const gate0 = (tmod & 0x08) !== 0
      const ct0 = (tmod & 0x04) !== 0
      if (!ct0 && (tcon & 0x10) && (!gate0 || (p3Pins & 0x04))) {
        if (m0 === 0) {
          let v = (this.sfr[SFR_TH0 - 0x80] << 5) | (this.sfr[SFR_TL0 - 0x80] & 0x1f)
          v = (v + 1) & 0x1fff
          if (v === 0) this.sfr[SFR_TCON - 0x80] |= 0x20
          this.sfr[SFR_TH0 - 0x80] = (v >> 5) & 0xff
          this.sfr[SFR_TL0 - 0x80] = v & 0x1f
        } else if (m0 === 1) {
          let v = (this.sfr[SFR_TH0 - 0x80] << 8) | this.sfr[SFR_TL0 - 0x80]
          v = (v + 1) & 0xffff
          if (v === 0) this.sfr[SFR_TCON - 0x80] |= 0x20
          this.sfr[SFR_TH0 - 0x80] = (v >> 8) & 0xff
          this.sfr[SFR_TL0 - 0x80] = v & 0xff
        } else if (m0 === 2) {
          const tl = (this.sfr[SFR_TL0 - 0x80] + 1) & 0xff
          if (tl === 0) {
            this.sfr[SFR_TL0 - 0x80] = this.sfr[SFR_TH0 - 0x80]
            this.sfr[SFR_TCON - 0x80] |= 0x20
          } else {
            this.sfr[SFR_TL0 - 0x80] = tl
          }
        } else if (m0 === 3) {
          const tl = (this.sfr[SFR_TL0 - 0x80] + 1) & 0xff
          this.sfr[SFR_TL0 - 0x80] = tl
          if (tl === 0) this.sfr[SFR_TCON - 0x80] |= 0x20
        }
      }

      // Timer 1 (or TH0 in Timer 0 Mode 3)
      if (m0 === 3) {
        if (tcon & 0x40) {
          const th = (this.sfr[SFR_TH0 - 0x80] + 1) & 0xff
          this.sfr[SFR_TH0 - 0x80] = th
          if (th === 0) this.sfr[SFR_TCON - 0x80] |= 0x80
        }
      } else {
        const m1 = (tmod >> 4) & 0x03
        const gate1 = (tmod & 0x80) !== 0
        const ct1 = (tmod & 0x40) !== 0
        if (!ct1 && (tcon & 0x40) && (!gate1 || (p3Pins & 0x08))) {
          if (m1 === 0) {
            let v = (this.sfr[SFR_TH1 - 0x80] << 5) | (this.sfr[SFR_TL1 - 0x80] & 0x1f)
            v = (v + 1) & 0x1fff
            if (v === 0) this.sfr[SFR_TCON - 0x80] |= 0x80
            this.sfr[SFR_TH1 - 0x80] = (v >> 5) & 0xff
            this.sfr[SFR_TL1 - 0x80] = v & 0x1f
          } else if (m1 === 1) {
            let v = (this.sfr[SFR_TH1 - 0x80] << 8) | this.sfr[SFR_TL1 - 0x80]
            v = (v + 1) & 0xffff
            if (v === 0) this.sfr[SFR_TCON - 0x80] |= 0x80
            this.sfr[SFR_TH1 - 0x80] = (v >> 8) & 0xff
            this.sfr[SFR_TL1 - 0x80] = v & 0xff
          } else if (m1 === 2) {
            const tl = (this.sfr[SFR_TL1 - 0x80] + 1) & 0xff
            if (tl === 0) {
              this.sfr[SFR_TL1 - 0x80] = this.sfr[SFR_TH1 - 0x80]
              this.sfr[SFR_TCON - 0x80] |= 0x80
            } else {
              this.sfr[SFR_TL1 - 0x80] = tl
            }
          }
        }
      }
    }
  }

  _checkInterrupts() {
    const ie = this.sfr[SFR_IE - 0x80]
    if ((ie & 0x80) === 0) return false
    const ip = this.sfr[SFR_IP - 0x80]

    // Level-triggered INT0/INT1 sampling
    const p3 = this.sfr[SFR_P3 - 0x80] & this.extPins[3]
    if ((this.sfr[SFR_TCON - 0x80] & 0x01) === 0) {
      if ((p3 & 0x04) === 0) this.sfr[SFR_TCON - 0x80] |= 0x02
      else this.sfr[SFR_TCON - 0x80] &= ~0x02
    }
    if ((this.sfr[SFR_TCON - 0x80] & 0x04) === 0) {
      if ((p3 & 0x08) === 0) this.sfr[SFR_TCON - 0x80] |= 0x08
      else this.sfr[SFR_TCON - 0x80] &= ~0x08
    }

    // Check high-priority pending first, then low-priority
    for (const highPass of [true, false]) {
      if (highPass && this._activeHigh > 0) continue
      if (!highPass && (this._activeHigh > 0 || this._activeLow > 0)) continue

      for (const irq of INTERRUPTS) {
        if ((ie & irq.ieBit) === 0) continue
        const isHigh = (ip & irq.ipBit) !== 0
        if (isHigh !== highPass) continue
        if ((this.sfr[irq.flagSfr - 0x80] & irq.flagMask) === 0) continue

        if (irq.autoClear) {
          if (irq.edgeMask === 0 || (this.sfr[SFR_TCON - 0x80] & irq.edgeMask) !== 0) {
            this.sfr[irq.flagSfr - 0x80] &= ~irq.flagMask
          }
        }
        this._push(this.pc & 0xff)
        this._push((this.pc >> 8) & 0xff)
        this.pc = irq.vector
        if (isHigh) this._activeHigh += 1
        else this._activeLow += 1
        this.cycles += 2
        this._tickTimers(2)
        return true
      }
    }
    return false
  }

  /**
   * Execute a single MCS-51 instruction (or service a pending interrupt first).
   * @returns {{ prevPc: number, pc: number, opcode: number, cycles: number, irq: boolean }}
   */
  step() {
    if (this._checkInterrupts()) {
      this.steps += 1
      return { prevPc: this.pc, pc: this.pc, opcode: -1, cycles: 2, irq: true }
    }

    const prevPc = this.pc
    const op = this._fetch()
    const meta = OPCODE_TABLE[op]
    const cycles = meta.cycles

    // Handle AJMP (odd low nibble 0x_1, even high nibble) & ACALL (odd low nibble 0x_1, odd high nibble)
    if ((op & 0x0f) === 0x01) {
      const lo = this._fetch()
      const target = (this.pc & 0xf800) | ((op & 0xe0) << 3) | lo
      if ((op & 0x10) === 0) {
        this.pc = target // AJMP
      } else {
        this._push(this.pc & 0xff)
        this._push((this.pc >> 8) & 0xff)
        this.pc = target // ACALL
      }
    } else if (op === 0x00) {
      // NOP
    } else if (op === 0x02) {
      const hi = this._fetch()
      const lo = this._fetch()
      this.pc = (hi << 8) | lo // LJMP
    } else if (op === 0x03) {
      const a = this._getAcc()
      this._setAcc(((a >> 1) | ((a & 1) << 7)) & 0xff) // RR A
    } else if (op === 0x04) {
      this._setAcc((this._getAcc() + 1) & 0xff) // INC A
    } else if (op === 0x05) {
      const d = this._fetch()
      this._writeDirect(d, (this._readDirect(d, true) + 1) & 0xff) // INC direct
    } else if (op === 0x06 || op === 0x07) {
      const addr = this._getR(op & 1)
      this.iram[addr] = (this.iram[addr] + 1) & 0xff // INC @Ri
    } else if (op >= 0x08 && op <= 0x0f) {
      const r = op & 7
      this._setR(r, (this._getR(r) + 1) & 0xff) // INC Rn
    } else if (op === 0x10) {
      const b = this._fetch()
      const rel = toSigned8(this._fetch())
      // JBC is a read-modify-write instruction: read the port latch, not external pins
      if (this._readBit(b, true)) {
        this._writeBit(b, 0)
        this.pc = (this.pc + rel) & 0xffff // JBC bit, rel
      }
    } else if (op === 0x12) {
      const hi = this._fetch()
      const lo = this._fetch()
      this._push(this.pc & 0xff)
      this._push((this.pc >> 8) & 0xff)
      this.pc = (hi << 8) | lo // LCALL
    } else if (op === 0x13) {
      const a = this._getAcc()
      const oldCy = this._getCY()
      this._setCY(a & 1)
      this._setAcc((a >> 1) | (oldCy << 7)) // RRC A
    } else if (op === 0x14) {
      this._setAcc((this._getAcc() - 1) & 0xff) // DEC A
    } else if (op === 0x15) {
      const d = this._fetch()
      this._writeDirect(d, (this._readDirect(d, true) - 1) & 0xff) // DEC direct
    } else if (op === 0x16 || op === 0x17) {
      const addr = this._getR(op & 1)
      this.iram[addr] = (this.iram[addr] - 1) & 0xff // DEC @Ri
    } else if (op >= 0x18 && op <= 0x1f) {
      const r = op & 7
      this._setR(r, (this._getR(r) - 1) & 0xff) // DEC Rn
    } else if (op === 0x20) {
      const b = this._fetch()
      const rel = toSigned8(this._fetch())
      if (this._readBit(b, false)) this.pc = (this.pc + rel) & 0xffff // JB
    } else if (op === 0x22) {
      const hi = this._pop()
      const lo = this._pop()
      this.pc = (hi << 8) | lo // RET
    } else if (op === 0x23) {
      const a = this._getAcc()
      this._setAcc(((a << 1) | ((a >> 7) & 1)) & 0xff) // RL A
    } else if (op === 0x24) {
      this._add(this._fetch(), false)
    } else if (op === 0x25) {
      this._add(this._readDirect(this._fetch(), false), false)
    } else if (op === 0x26 || op === 0x27) {
      this._add(this.iram[this._getR(op & 1)], false)
    } else if (op >= 0x28 && op <= 0x2f) {
      this._add(this._getR(op & 7), false)
    } else if (op === 0x30) {
      const b = this._fetch()
      const rel = toSigned8(this._fetch())
      if (!this._readBit(b, false)) this.pc = (this.pc + rel) & 0xffff // JNB
    } else if (op === 0x32) {
      const hi = this._pop()
      const lo = this._pop()
      this.pc = (hi << 8) | lo
      if (this._activeHigh > 0) this._activeHigh -= 1
      else if (this._activeLow > 0) this._activeLow -= 1 // RETI
    } else if (op === 0x33) {
      const a = this._getAcc()
      const oldCy = this._getCY()
      this._setCY((a >> 7) & 1)
      this._setAcc(((a << 1) | oldCy) & 0xff) // RLC A
    } else if (op === 0x34) {
      this._add(this._fetch(), true)
    } else if (op === 0x35) {
      this._add(this._readDirect(this._fetch(), false), true)
    } else if (op === 0x36 || op === 0x37) {
      this._add(this.iram[this._getR(op & 1)], true)
    } else if (op >= 0x38 && op <= 0x3f) {
      this._add(this._getR(op & 7), true)
    } else if (op === 0x40) {
      const rel = toSigned8(this._fetch())
      if (this._getCY()) this.pc = (this.pc + rel) & 0xffff // JC
    } else if (op === 0x42) {
      const d = this._fetch()
      this._writeDirect(d, this._readDirect(d, true) | this._getAcc())
    } else if (op === 0x43) {
      const d = this._fetch()
      const imm = this._fetch()
      this._writeDirect(d, this._readDirect(d, true) | imm)
    } else if (op === 0x44) {
      this._setAcc(this._getAcc() | this._fetch())
    } else if (op === 0x45) {
      this._setAcc(this._getAcc() | this._readDirect(this._fetch(), false))
    } else if (op === 0x46 || op === 0x47) {
      this._setAcc(this._getAcc() | this.iram[this._getR(op & 1)])
    } else if (op >= 0x48 && op <= 0x4f) {
      this._setAcc(this._getAcc() | this._getR(op & 7))
    } else if (op === 0x50) {
      const rel = toSigned8(this._fetch())
      if (!this._getCY()) this.pc = (this.pc + rel) & 0xffff // JNC
    } else if (op === 0x52) {
      const d = this._fetch()
      this._writeDirect(d, this._readDirect(d, true) & this._getAcc())
    } else if (op === 0x53) {
      const d = this._fetch()
      const imm = this._fetch()
      this._writeDirect(d, this._readDirect(d, true) & imm)
    } else if (op === 0x54) {
      this._setAcc(this._getAcc() & this._fetch())
    } else if (op === 0x55) {
      this._setAcc(this._getAcc() & this._readDirect(this._fetch(), false))
    } else if (op === 0x56 || op === 0x57) {
      this._setAcc(this._getAcc() & this.iram[this._getR(op & 1)])
    } else if (op >= 0x58 && op <= 0x5f) {
      this._setAcc(this._getAcc() & this._getR(op & 7))
    } else if (op === 0x60) {
      const rel = toSigned8(this._fetch())
      if (this._getAcc() === 0) this.pc = (this.pc + rel) & 0xffff // JZ
    } else if (op === 0x62) {
      const d = this._fetch()
      this._writeDirect(d, this._readDirect(d, true) ^ this._getAcc())
    } else if (op === 0x63) {
      const d = this._fetch()
      const imm = this._fetch()
      this._writeDirect(d, this._readDirect(d, true) ^ imm)
    } else if (op === 0x64) {
      this._setAcc(this._getAcc() ^ this._fetch())
    } else if (op === 0x65) {
      this._setAcc(this._getAcc() ^ this._readDirect(this._fetch(), false))
    } else if (op === 0x66 || op === 0x67) {
      this._setAcc(this._getAcc() ^ this.iram[this._getR(op & 1)])
    } else if (op >= 0x68 && op <= 0x6f) {
      this._setAcc(this._getAcc() ^ this._getR(op & 7))
    } else if (op === 0x70) {
      const rel = toSigned8(this._fetch())
      if (this._getAcc() !== 0) this.pc = (this.pc + rel) & 0xffff // JNZ
    } else if (op === 0x72) {
      this._setCY(this._getCY() | this._readBit(this._fetch(), false)) // ORL C, bit
    } else if (op === 0x73) {
      this.pc = (this._getAcc() + this._getDptr()) & 0xffff // JMP @A+DPTR
    } else if (op === 0x74) {
      this._setAcc(this._fetch()) // MOV A, #imm8
    } else if (op === 0x75) {
      const d = this._fetch()
      const imm = this._fetch()
      this._writeDirect(d, imm) // MOV direct, #imm8
    } else if (op === 0x76 || op === 0x77) {
      this.iram[this._getR(op & 1)] = this._fetch() // MOV @Ri, #imm8
    } else if (op >= 0x78 && op <= 0x7f) {
      this._setR(op & 7, this._fetch()) // MOV Rn, #imm8
    } else if (op === 0x80) {
      const rel = toSigned8(this._fetch())
      this.pc = (this.pc + rel) & 0xffff // SJMP
    } else if (op === 0x82) {
      this._setCY(this._getCY() & this._readBit(this._fetch(), false)) // ANL C, bit
    } else if (op === 0x83) {
      this._setAcc(this.code[(this.pc + this._getAcc()) & 0xffff]) // MOVC A, @A+PC
    } else if (op === 0x84) {
      const a = this._getAcc()
      const b = this.sfr[SFR_B - 0x80]
      this._setCY(0)
      if (b === 0) {
        this._setOV(1)
      } else {
        this._setAcc(Math.floor(a / b))
        this.sfr[SFR_B - 0x80] = a % b
        this._setOV(0)
      } // DIV AB
    } else if (op === 0x85) {
      // Classic MCS-51 byte order: [0x85, src_direct, dst_direct]
      const src = this._fetch()
      const dst = this._fetch()
      this._writeDirect(dst, this._readDirect(src, false))
    } else if (op === 0x86 || op === 0x87) {
      const dst = this._fetch()
      this._writeDirect(dst, this.iram[this._getR(op & 1)]) // MOV direct, @Ri
    } else if (op >= 0x88 && op <= 0x8f) {
      const dst = this._fetch()
      this._writeDirect(dst, this._getR(op & 7)) // MOV direct, Rn
    } else if (op === 0x90) {
      const hi = this._fetch()
      const lo = this._fetch()
      this._setDptr((hi << 8) | lo) // MOV DPTR, #imm16
    } else if (op === 0x92) {
      this._writeBit(this._fetch(), this._getCY()) // MOV bit, C
    } else if (op === 0x93) {
      this._setAcc(this.code[(this._getAcc() + this._getDptr()) & 0xffff]) // MOVC A, @A+DPTR
    } else if (op === 0x94) {
      this._subb(this._fetch())
    } else if (op === 0x95) {
      this._subb(this._readDirect(this._fetch(), false))
    } else if (op === 0x96 || op === 0x97) {
      this._subb(this.iram[this._getR(op & 1)])
    } else if (op >= 0x98 && op <= 0x9f) {
      this._subb(this._getR(op & 7))
    } else if (op === 0xa0) {
      this._setCY(this._getCY() | (this._readBit(this._fetch(), false) ^ 1)) // ORL C, /bit
    } else if (op === 0xa2) {
      this._setCY(this._readBit(this._fetch(), false)) // MOV C, bit
    } else if (op === 0xa3) {
      this._setDptr((this._getDptr() + 1) & 0xffff) // INC DPTR
    } else if (op === 0xa4) {
      const prod = this._getAcc() * this.sfr[SFR_B - 0x80]
      this._setAcc(prod & 0xff)
      this.sfr[SFR_B - 0x80] = (prod >> 8) & 0xff
      this._setCY(0)
      this._setOV(this.sfr[SFR_B - 0x80] !== 0 ? 1 : 0) // MUL AB
    } else if (op === 0xa5) {
      if (this.strictReserved) {
        throw new Error(`Executed reserved opcode 0xA5 at PC=0x${prevPc.toString(16).toUpperCase().padStart(4, '0')}`)
      }
    } else if (op === 0xa6 || op === 0xa7) {
      this.iram[this._getR(op & 1)] = this._readDirect(this._fetch(), false) // MOV @Ri, direct
    } else if (op >= 0xa8 && op <= 0xaf) {
      this._setR(op & 7, this._readDirect(this._fetch(), false)) // MOV Rn, direct
    } else if (op === 0xb0) {
      this._setCY(this._getCY() & (this._readBit(this._fetch(), false) ^ 1)) // ANL C, /bit
    } else if (op === 0xb2) {
      const b = this._fetch()
      this._writeBit(b, this._readBit(b, true) ^ 1) // CPL bit
    } else if (op === 0xb3) {
      this._setCY(this._getCY() ^ 1) // CPL C
    } else if (op === 0xb4) {
      const a = this._getAcc()
      const imm = this._fetch()
      const rel = toSigned8(this._fetch())
      if (a !== imm) this.pc = (this.pc + rel) & 0xffff
      this._setCY(a < imm ? 1 : 0) // CJNE A, #imm, rel
    } else if (op === 0xb5) {
      const a = this._getAcc()
      const d = this._readDirect(this._fetch(), false)
      const rel = toSigned8(this._fetch())
      if (a !== d) this.pc = (this.pc + rel) & 0xffff
      this._setCY(a < d ? 1 : 0) // CJNE A, direct, rel
    } else if (op === 0xb6 || op === 0xb7) {
      const v = this.iram[this._getR(op & 1)]
      const imm = this._fetch()
      const rel = toSigned8(this._fetch())
      if (v !== imm) this.pc = (this.pc + rel) & 0xffff
      this._setCY(v < imm ? 1 : 0) // CJNE @Ri, #imm, rel
    } else if (op >= 0xb8 && op <= 0xbf) {
      const v = this._getR(op & 7)
      const imm = this._fetch()
      const rel = toSigned8(this._fetch())
      if (v !== imm) this.pc = (this.pc + rel) & 0xffff
      this._setCY(v < imm ? 1 : 0) // CJNE Rn, #imm, rel
    } else if (op === 0xc0) {
      this._push(this._readDirect(this._fetch(), false)) // PUSH direct
    } else if (op === 0xc2) {
      this._writeBit(this._fetch(), 0) // CLR bit
    } else if (op === 0xc3) {
      this._setCY(0) // CLR C
    } else if (op === 0xc4) {
      const a = this._getAcc()
      this._setAcc(((a << 4) | (a >> 4)) & 0xff) // SWAP A
    } else if (op === 0xc5) {
      const d = this._fetch()
      const tmp = this._getAcc()
      this._setAcc(this._readDirect(d, false))
      this._writeDirect(d, tmp) // XCH A, direct
    } else if (op === 0xc6 || op === 0xc7) {
      const addr = this._getR(op & 1)
      const tmp = this._getAcc()
      this._setAcc(this.iram[addr])
      this.iram[addr] = tmp // XCH A, @Ri
    } else if (op >= 0xc8 && op <= 0xcf) {
      const r = op & 7
      const tmp = this._getAcc()
      this._setAcc(this._getR(r))
      this._setR(r, tmp) // XCH A, Rn
    } else if (op === 0xd0) {
      const d = this._fetch()
      this._writeDirect(d, this._pop()) // POP direct
    } else if (op === 0xd2) {
      this._writeBit(this._fetch(), 1) // SETB bit
    } else if (op === 0xd3) {
      this._setCY(1) // SETB C
    } else if (op === 0xd4) {
      let a = this._getAcc()
      let cy = this._getCY()
      const ac = this._getAC()
      if ((a & 0x0f) > 9 || ac) {
        const s = a + 6
        a = s & 0xff
        if (s > 0xff) cy = 1
      }
      if ((a >> 4) > 9 || cy) {
        const s = a + 0x60
        a = s & 0xff
        if (s > 0xff) cy = 1
      }
      this._setAcc(a)
      this._setCY(cy) // DA A
    } else if (op === 0xd5) {
      const d = this._fetch()
      const rel = toSigned8(this._fetch())
      const v = (this._readDirect(d, true) - 1) & 0xff
      this._writeDirect(d, v)
      if (v !== 0) this.pc = (this.pc + rel) & 0xffff // DJNZ direct, rel
    } else if (op === 0xd6 || op === 0xd7) {
      const addr = this._getR(op & 1)
      const a = this._getAcc()
      const m = this.iram[addr]
      this._setAcc((a & 0xf0) | (m & 0x0f))
      this.iram[addr] = (m & 0xf0) | (a & 0x0f) // XCHD A, @Ri
    } else if (op >= 0xd8 && op <= 0xdf) {
      const r = op & 7
      const rel = toSigned8(this._fetch())
      const v = (this._getR(r) - 1) & 0xff
      this._setR(r, v)
      if (v !== 0) this.pc = (this.pc + rel) & 0xffff // DJNZ Rn, rel
    } else if (op === 0xe0) {
      this._setAcc(this.xdata[this._getDptr()]) // MOVX A, @DPTR
    } else if (op === 0xe2 || op === 0xe3) {
      const addr = (this.sfr[SFR_P2 - 0x80] << 8) | this._getR(op & 1)
      this._setAcc(this.xdata[addr]) // MOVX A, @Ri
    } else if (op === 0xe4) {
      this._setAcc(0) // CLR A
    } else if (op === 0xe5) {
      this._setAcc(this._readDirect(this._fetch(), false)) // MOV A, direct
    } else if (op === 0xe6 || op === 0xe7) {
      this._setAcc(this.iram[this._getR(op & 1)]) // MOV A, @Ri
    } else if (op >= 0xe8 && op <= 0xef) {
      this._setAcc(this._getR(op & 7)) // MOV A, Rn
    } else if (op === 0xf0) {
      this.xdata[this._getDptr()] = this._getAcc() // MOVX @DPTR, A
    } else if (op === 0xf2 || op === 0xf3) {
      const addr = (this.sfr[SFR_P2 - 0x80] << 8) | this._getR(op & 1)
      this.xdata[addr] = this._getAcc() // MOVX @Ri, A
    } else if (op === 0xf4) {
      this._setAcc(this._getAcc() ^ 0xff) // CPL A
    } else if (op === 0xf5) {
      this._writeDirect(this._fetch(), this._getAcc()) // MOV direct, A
    } else if (op === 0xf6 || op === 0xf7) {
      this.iram[this._getR(op & 1)] = this._getAcc() // MOV @Ri, A
    } else if (op >= 0xf8 && op <= 0xff) {
      this._setR(op & 7, this._getAcc()) // MOV Rn, A
    }

    this.cycles += cycles
    this.steps += 1
    this._tickTimers(cycles)
    return { prevPc, pc: this.pc, opcode: op, cycles, irq: false }
  }

  /**
   * Run CPU until hitting a breakpoint, halt loop (`SJMP $`), step limit, or cycle limit.
   *
   * @param {{ maxSteps?: number, maxCycles?: number, breakpoints?: Set<number> | number[], stopOnHaltLoop?: boolean }} [options]
   * @returns {{ reason: 'breakpoint' | 'halt-loop' | 'max-steps' | 'max-cycles', steps: number, cycles: number, pc: number }}
   */
  run(options = {}) {
    const maxSteps = Number(options.maxSteps ?? 100_000)
    const maxCycles = Number(options.maxCycles ?? 1_000_000)
    const bp = options.breakpoints instanceof Set
      ? options.breakpoints
      : new Set(Array.isArray(options.breakpoints) ? options.breakpoints : [])
    const stopOnHaltLoop = Boolean(options.stopOnHaltLoop)

    const startSteps = this.steps
    const startCycles = this.cycles

    while (this.steps - startSteps < maxSteps && this.cycles - startCycles < maxCycles) {
      const res = this.step()
      if (bp.size > 0 && bp.has(this.pc)) {
        return { reason: 'breakpoint', steps: this.steps - startSteps, cycles: this.cycles - startCycles, pc: this.pc }
      }
      if (stopOnHaltLoop && !res.irq && res.opcode === 0x80 && res.pc === res.prevPc) {
        return { reason: 'halt-loop', steps: this.steps - startSteps, cycles: this.cycles - startCycles, pc: this.pc }
      }
    }

    const reason = this.steps - startSteps >= maxSteps ? 'max-steps' : 'max-cycles'
    return { reason, steps: this.steps - startSteps, cycles: this.cycles - startCycles, pc: this.pc }
  }

  /** Snapshot key registers and status flags for UI/debugger inspection. */
  getState() {
    const bank = (this.sfr[SFR_PSW - 0x80] >> 3) & 3
    const regs = []
    for (let r = 0; r < 8; r += 1) regs.push(this._getR(r))
    return {
      pc: this.pc,
      sp: this.sfr[SFR_SP - 0x80],
      a: this._getAcc(),
      b: this.sfr[SFR_B - 0x80],
      dptr: this._getDptr(),
      psw: this.sfr[SFR_PSW - 0x80],
      bank,
      regs,
      p0: this.sfr[SFR_P0 - 0x80],
      p1: this.sfr[SFR_P1 - 0x80],
      p2: this.sfr[SFR_P2 - 0x80],
      p3: this.sfr[SFR_P3 - 0x80],
      ie: this.sfr[SFR_IE - 0x80],
      tcon: this.sfr[SFR_TCON - 0x80],
      tmod: this.sfr[SFR_TMOD - 0x80],
      scon: this.sfr[SFR_SCON - 0x80],
      cycles: this.cycles,
      steps: this.steps,
    }
  }
}
