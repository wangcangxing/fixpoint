/**
 * Clean-room MCS-51 (8051) Instruction Set Architecture table,
 * standard SFR/bit definitions, and disassembler.
 *
 * Zero external dependencies. Written directly from the public Intel MCS-51
 * instruction set specification.
 *
 * @module fp51/isa
 */

/** @type {Record<string, number>} */
export const STANDARD_SFRS = {
  P0: 0x80,
  SP: 0x81,
  DPL: 0x82,
  DPH: 0x83,
  PCON: 0x87,
  TCON: 0x88,
  TMOD: 0x89,
  TL0: 0x8a,
  TL1: 0x8b,
  TH0: 0x8c,
  TH1: 0x8d,
  P1: 0x90,
  SCON: 0x98,
  SBUF: 0x99,
  P2: 0xa0,
  IE: 0xa8,
  P3: 0xb0,
  IP: 0xb8,
  T2CON: 0xc8,
  RCAP2L: 0xca,
  RCAP2H: 0xcb,
  TL2: 0xcc,
  TH2: 0xcd,
  PSW: 0xd0,
  ACC: 0xe0,
  B: 0xf0,
}

/** Reverse map of standard SFR names for disassembly annotations (optional). */
export const SFR_NAMES_BY_ADDR = Object.fromEntries(
  Object.entries(STANDARD_SFRS).map(([name, addr]) => [addr, name]),
)

/** @type {Record<string, number>} */
export const STANDARD_BITS = {
  // PSW (0xD0)
  P: 0xd0,
  F1: 0xd1,
  OV: 0xd2,
  RS0: 0xd3,
  RS1: 0xd4,
  F0: 0xd5,
  AC: 0xd6,
  CY: 0xd7,
  // IE (0xA8)
  EX0: 0xa8,
  ET0: 0xa9,
  EX1: 0xaa,
  ET1: 0xab,
  ES: 0xac,
  ET2: 0xad,
  EA: 0xaf,
  // IP (0xB8)
  PX0: 0xb8,
  PT0: 0xb9,
  PX1: 0xba,
  PT1: 0xbb,
  PS: 0xbc,
  PT2: 0xbd,
  // TCON (0x88)
  IT0: 0x88,
  IE0: 0x89,
  IT1: 0x8a,
  IE1: 0x8b,
  TR0: 0x8c,
  TF0: 0x8d,
  TR1: 0x8e,
  TF1: 0x8f,
  // SCON (0x98)
  RI: 0x98,
  TI: 0x99,
  RB8: 0x9a,
  TB8: 0x9b,
  REN: 0x9c,
  SM2: 0x9d,
  SM1: 0x9e,
  SM0: 0x9f,
  // T2CON (0xC8)
  CP_RL2: 0xc8,
  C_T2: 0xc9,
  TR2: 0xca,
  EXEN2: 0xcb,
  TCLK: 0xcc,
  RCLK: 0xcd,
  EXF2: 0xce,
  TF2: 0xcf,
  // P3 alternate functions
  RXD: 0xb0,
  TXD: 0xb1,
  INT0: 0xb2,
  INT1: 0xb3,
  T0: 0xb4,
  T1: 0xb5,
  WR: 0xb6,
  RD: 0xb7,
}

// Populate bit-addressable SFR dotted bit names (P0.0..P3.7, ACC.0..7, B.0..7, PSW.0..7, etc.)
const BIT_ADDRESSABLE_SFRS = ['P0', 'TCON', 'P1', 'SCON', 'P2', 'IE', 'P3', 'IP', 'T2CON', 'PSW', 'ACC', 'B']
for (const sfrName of BIT_ADDRESSABLE_SFRS) {
  const base = STANDARD_SFRS[sfrName]
  for (let bit = 0; bit < 8; bit += 1) {
    STANDARD_BITS[`${sfrName}.${bit}`] = base + bit
  }
}

/**
 * Resolve a bit-addressable SFR address + bit index (0..7) to its bit address.
 * Returns `null` if `sfrAddr` is not bit-addressable.
 * @param {number} sfrAddr
 * @param {number} bitIndex
 * @returns {number | null}
 */
export function sfrBitAddress(sfrAddr, bitIndex) {
  if (!Number.isInteger(sfrAddr) || !Number.isInteger(bitIndex) || bitIndex < 0 || bitIndex > 7) return null
  if (sfrAddr >= 0x80 && sfrAddr <= 0xff && sfrAddr % 8 === 0) {
    return sfrAddr + bitIndex
  }
  if (sfrAddr >= 0x20 && sfrAddr <= 0x2f) {
    return (sfrAddr - 0x20) * 8 + bitIndex
  }
  return null
}

/**
 * @typedef {object} OpcodeEntry
 * @property {number} opcode
 * @property {string} mnemonic
 * @property {string[]} operands
 * @property {number} length
 * @property {number} cycles
 * @property {boolean} [reserved]
 */

/**
 * Build the 256-entry MCS-51 opcode table.
 * @returns {OpcodeEntry[]}
 */
function buildOpcodeTable() {
  /** @type {OpcodeEntry[]} */
  const t = new Array(256)
  const def = (opcode, mnemonic, operands, length, cycles, reserved = false) => {
    t[opcode] = { opcode, mnemonic, operands, length, cycles, ...(reserved ? { reserved: true } : {}) }
  }

  // Row 0x0_
  def(0x00, 'NOP', [], 1, 1)
  def(0x01, 'AJMP', ['addr11'], 2, 2)
  def(0x02, 'LJMP', ['addr16'], 3, 2)
  def(0x03, 'RR', ['A'], 1, 1)
  def(0x04, 'INC', ['A'], 1, 1)
  def(0x05, 'INC', ['direct'], 2, 1)
  def(0x06, 'INC', ['@R0'], 1, 1)
  def(0x07, 'INC', ['@R1'], 1, 1)
  for (let r = 0; r < 8; r += 1) def(0x08 + r, 'INC', [`R${r}`], 1, 1)

  // Row 0x1_
  def(0x10, 'JBC', ['bit', 'rel'], 3, 2)
  def(0x11, 'ACALL', ['addr11'], 2, 2)
  def(0x12, 'LCALL', ['addr16'], 3, 2)
  def(0x13, 'RRC', ['A'], 1, 1)
  def(0x14, 'DEC', ['A'], 1, 1)
  def(0x15, 'DEC', ['direct'], 2, 1)
  def(0x16, 'DEC', ['@R0'], 1, 1)
  def(0x17, 'DEC', ['@R1'], 1, 1)
  for (let r = 0; r < 8; r += 1) def(0x18 + r, 'DEC', [`R${r}`], 1, 1)

  // Row 0x2_
  def(0x20, 'JB', ['bit', 'rel'], 3, 2)
  def(0x21, 'AJMP', ['addr11'], 2, 2)
  def(0x22, 'RET', [], 1, 2)
  def(0x23, 'RL', ['A'], 1, 1)
  def(0x24, 'ADD', ['A', 'imm8'], 2, 1)
  def(0x25, 'ADD', ['A', 'direct'], 2, 1)
  def(0x26, 'ADD', ['A', '@R0'], 1, 1)
  def(0x27, 'ADD', ['A', '@R1'], 1, 1)
  for (let r = 0; r < 8; r += 1) def(0x28 + r, 'ADD', ['A', `R${r}`], 1, 1)

  // Row 0x3_
  def(0x30, 'JNB', ['bit', 'rel'], 3, 2)
  def(0x31, 'ACALL', ['addr11'], 2, 2)
  def(0x32, 'RETI', [], 1, 2)
  def(0x33, 'RLC', ['A'], 1, 1)
  def(0x34, 'ADDC', ['A', 'imm8'], 2, 1)
  def(0x35, 'ADDC', ['A', 'direct'], 2, 1)
  def(0x36, 'ADDC', ['A', '@R0'], 1, 1)
  def(0x37, 'ADDC', ['A', '@R1'], 1, 1)
  for (let r = 0; r < 8; r += 1) def(0x38 + r, 'ADDC', ['A', `R${r}`], 1, 1)

  // Row 0x4_
  def(0x40, 'JC', ['rel'], 2, 2)
  def(0x41, 'AJMP', ['addr11'], 2, 2)
  def(0x42, 'ORL', ['direct', 'A'], 2, 1)
  def(0x43, 'ORL', ['direct', 'imm8'], 3, 2)
  def(0x44, 'ORL', ['A', 'imm8'], 2, 1)
  def(0x45, 'ORL', ['A', 'direct'], 2, 1)
  def(0x46, 'ORL', ['A', '@R0'], 1, 1)
  def(0x47, 'ORL', ['A', '@R1'], 1, 1)
  for (let r = 0; r < 8; r += 1) def(0x48 + r, 'ORL', ['A', `R${r}`], 1, 1)

  // Row 0x5_
  def(0x50, 'JNC', ['rel'], 2, 2)
  def(0x51, 'ACALL', ['addr11'], 2, 2)
  def(0x52, 'ANL', ['direct', 'A'], 2, 1)
  def(0x53, 'ANL', ['direct', 'imm8'], 3, 2)
  def(0x54, 'ANL', ['A', 'imm8'], 2, 1)
  def(0x55, 'ANL', ['A', 'direct'], 2, 1)
  def(0x56, 'ANL', ['A', '@R0'], 1, 1)
  def(0x57, 'ANL', ['A', '@R1'], 1, 1)
  for (let r = 0; r < 8; r += 1) def(0x58 + r, 'ANL', ['A', `R${r}`], 1, 1)

  // Row 0x6_
  def(0x60, 'JZ', ['rel'], 2, 2)
  def(0x61, 'AJMP', ['addr11'], 2, 2)
  def(0x62, 'XRL', ['direct', 'A'], 2, 1)
  def(0x63, 'XRL', ['direct', 'imm8'], 3, 2)
  def(0x64, 'XRL', ['A', 'imm8'], 2, 1)
  def(0x65, 'XRL', ['A', 'direct'], 2, 1)
  def(0x66, 'XRL', ['A', '@R0'], 1, 1)
  def(0x67, 'XRL', ['A', '@R1'], 1, 1)
  for (let r = 0; r < 8; r += 1) def(0x68 + r, 'XRL', ['A', `R${r}`], 1, 1)

  // Row 0x7_
  def(0x70, 'JNZ', ['rel'], 2, 2)
  def(0x71, 'ACALL', ['addr11'], 2, 2)
  def(0x72, 'ORL', ['C', 'bit'], 2, 2)
  def(0x73, 'JMP', ['@A+DPTR'], 1, 2)
  def(0x74, 'MOV', ['A', 'imm8'], 2, 1)
  def(0x75, 'MOV', ['direct', 'imm8'], 3, 2)
  def(0x76, 'MOV', ['@R0', 'imm8'], 2, 1)
  def(0x77, 'MOV', ['@R1', 'imm8'], 2, 1)
  for (let r = 0; r < 8; r += 1) def(0x78 + r, 'MOV', [`R${r}`, 'imm8'], 2, 1)

  // Row 0x8_
  def(0x80, 'SJMP', ['rel'], 2, 2)
  def(0x81, 'AJMP', ['addr11'], 2, 2)
  def(0x82, 'ANL', ['C', 'bit'], 2, 2)
  def(0x83, 'MOVC', ['A', '@A+PC'], 1, 2)
  def(0x84, 'DIV', ['AB'], 1, 4)
  // NOTE: opcode 0x85 encodes [0x85, src_direct, dst_direct] in ROM!
  def(0x85, 'MOV', ['direct', 'direct'], 3, 2)
  def(0x86, 'MOV', ['direct', '@R0'], 2, 2)
  def(0x87, 'MOV', ['direct', '@R1'], 2, 2)
  for (let r = 0; r < 8; r += 1) def(0x88 + r, 'MOV', ['direct', `R${r}`], 2, 2)

  // Row 0x9_
  def(0x90, 'MOV', ['DPTR', 'imm16'], 3, 2)
  def(0x91, 'ACALL', ['addr11'], 2, 2)
  def(0x92, 'MOV', ['bit', 'C'], 2, 2)
  def(0x93, 'MOVC', ['A', '@A+DPTR'], 1, 2)
  def(0x94, 'SUBB', ['A', 'imm8'], 2, 1)
  def(0x95, 'SUBB', ['A', 'direct'], 2, 1)
  def(0x96, 'SUBB', ['A', '@R0'], 1, 1)
  def(0x97, 'SUBB', ['A', '@R1'], 1, 1)
  for (let r = 0; r < 8; r += 1) def(0x98 + r, 'SUBB', ['A', `R${r}`], 1, 1)

  // Row 0xA_
  def(0xa0, 'ORL', ['C', '/bit'], 2, 2)
  def(0xa1, 'AJMP', ['addr11'], 2, 2)
  def(0xa2, 'MOV', ['C', 'bit'], 2, 1)
  def(0xa3, 'INC', ['DPTR'], 1, 2)
  def(0xa4, 'MUL', ['AB'], 1, 4)
  def(0xa5, 'RESERVED', [], 1, 1, true)
  def(0xa6, 'MOV', ['@R0', 'direct'], 2, 2)
  def(0xa7, 'MOV', ['@R1', 'direct'], 2, 2)
  for (let r = 0; r < 8; r += 1) def(0xa8 + r, 'MOV', [`R${r}`, 'direct'], 2, 2)

  // Row 0xB_
  def(0xb0, 'ANL', ['C', '/bit'], 2, 2)
  def(0xb1, 'ACALL', ['addr11'], 2, 2)
  def(0xb2, 'CPL', ['bit'], 2, 1)
  def(0xb3, 'CPL', ['C'], 1, 1)
  def(0xb4, 'CJNE', ['A', 'imm8', 'rel'], 3, 2)
  def(0xb5, 'CJNE', ['A', 'direct', 'rel'], 3, 2)
  def(0xb6, 'CJNE', ['@R0', 'imm8', 'rel'], 3, 2)
  def(0xb7, 'CJNE', ['@R1', 'imm8', 'rel'], 3, 2)
  for (let r = 0; r < 8; r += 1) def(0xb8 + r, 'CJNE', [`R${r}`, 'imm8', 'rel'], 3, 2)

  // Row 0xC_
  def(0xc0, 'PUSH', ['direct'], 2, 2)
  def(0xc1, 'AJMP', ['addr11'], 2, 2)
  def(0xc2, 'CLR', ['bit'], 2, 1)
  def(0xc3, 'CLR', ['C'], 1, 1)
  def(0xc4, 'SWAP', ['A'], 1, 1)
  def(0xc5, 'XCH', ['A', 'direct'], 2, 1)
  def(0xc6, 'XCH', ['A', '@R0'], 1, 1)
  def(0xc7, 'XCH', ['A', '@R1'], 1, 1)
  for (let r = 0; r < 8; r += 1) def(0xc8 + r, 'XCH', ['A', `R${r}`], 1, 1)

  // Row 0xD_
  def(0xd0, 'POP', ['direct'], 2, 2)
  def(0xd1, 'ACALL', ['addr11'], 2, 2)
  def(0xd2, 'SETB', ['bit'], 2, 1)
  def(0xd3, 'SETB', ['C'], 1, 1)
  def(0xd4, 'DA', ['A'], 1, 1)
  def(0xd5, 'DJNZ', ['direct', 'rel'], 3, 2)
  def(0xd6, 'XCHD', ['A', '@R0'], 1, 1)
  def(0xd7, 'XCHD', ['A', '@R1'], 1, 1)
  for (let r = 0; r < 8; r += 1) def(0xd8 + r, 'DJNZ', [`R${r}`, 'rel'], 2, 2)

  // Row 0xE_
  def(0xe0, 'MOVX', ['A', '@DPTR'], 1, 2)
  def(0xe1, 'AJMP', ['addr11'], 2, 2)
  def(0xe2, 'MOVX', ['A', '@R0'], 1, 2)
  def(0xe3, 'MOVX', ['A', '@R1'], 1, 2)
  def(0xe4, 'CLR', ['A'], 1, 1)
  def(0xe5, 'MOV', ['A', 'direct'], 2, 1)
  def(0xe6, 'MOV', ['A', '@R0'], 1, 1)
  def(0xe7, 'MOV', ['A', '@R1'], 1, 1)
  for (let r = 0; r < 8; r += 1) def(0xe8 + r, 'MOV', ['A', `R${r}`], 1, 1)

  // Row 0xF_
  def(0xf0, 'MOVX', ['@DPTR', 'A'], 1, 2)
  def(0xf1, 'ACALL', ['addr11'], 2, 2)
  def(0xf2, 'MOVX', ['@R0', 'A'], 1, 2)
  def(0xf3, 'MOVX', ['@R1', 'A'], 1, 2)
  def(0xf4, 'CPL', ['A'], 1, 1)
  def(0xf5, 'MOV', ['direct', 'A'], 2, 1)
  def(0xf6, 'MOV', ['@R0', 'A'], 1, 1)
  def(0xf7, 'MOV', ['@R1', 'A'], 1, 1)
  for (let r = 0; r < 8; r += 1) def(0xf8 + r, 'MOV', [`R${r}`, 'A'], 1, 1)

  return t
}

/** Complete 256-entry MCS-51 opcode table (255 valid instructions + 0xA5 reserved). */
export const OPCODE_TABLE = buildOpcodeTable()

const hex2 = (n) => (n & 0xff).toString(16).toUpperCase().padStart(2, '0')
const hex4 = (n) => (n & 0xffff).toString(16).toUpperCase().padStart(4, '0')

/** Convert an unsigned byte to signed 8-bit integer. */
function toSigned8(b) {
  return b >= 0x80 ? b - 0x100 : b
}

/**
 * Disassemble a single MCS-51 instruction at `offset` within `bytes`.
 * @param {Uint8Array | number[]} bytes
 * @param {number} [offset=0]
 * @param {number} [baseAddr=0]
 * @returns {{ addr: number, opcode: number, length: number, cycles: number, mnemonic: string, operands: string[], text: string, bytes: number[], reserved?: boolean }}
 */
export function disassembleOne(bytes, offset = 0, baseAddr = 0) {
  const addr = (baseAddr + offset) & 0xffff
  const opcode = bytes[offset] & 0xff
  const entry = OPCODE_TABLE[opcode]
  const raw = []
  for (let i = 0; i < entry.length; i += 1) {
    raw.push(offset + i < bytes.length ? bytes[offset + i] & 0xff : 0)
  }

  if (entry.reserved) {
    return {
      addr,
      opcode,
      length: 1,
      cycles: entry.cycles,
      mnemonic: 'DB',
      operands: [`0x${hex2(opcode)}`],
      text: `DB 0x${hex2(opcode)} ; RESERVED`,
      bytes: [opcode],
      reserved: true,
    }
  }

  const b1 = raw[1] ?? 0
  const b2 = raw[2] ?? 0
  const nextPc = (addr + entry.length) & 0xffff

  /** @type {string[]} */
  const formatted = []

  if (opcode === 0x85) {
    // Classic MCS-51 quirk: 0x85 encodes [0x85, src_direct, dst_direct]
    formatted.push(`0x${hex2(b2)}`, `0x${hex2(b1)}`)
  } else {
    let cursor = 1
    for (const kind of entry.operands) {
      switch (kind) {
        case 'imm8':
          formatted.push(`#0x${hex2(raw[cursor++] ?? 0)}`)
          break
        case 'imm16': {
          const hi = raw[cursor++] ?? 0
          const lo = raw[cursor++] ?? 0
          formatted.push(`#0x${hex4((hi << 8) | lo)}`)
          break
        }
        case 'direct':
          formatted.push(`0x${hex2(raw[cursor++] ?? 0)}`)
          break
        case 'bit':
          formatted.push(`0x${hex2(raw[cursor++] ?? 0)}`)
          break
        case '/bit':
          formatted.push(`/0x${hex2(raw[cursor++] ?? 0)}`)
          break
        case 'rel': {
          const target = (nextPc + toSigned8(raw[cursor++] ?? 0)) & 0xffff
          formatted.push(`0x${hex4(target)}`)
          break
        }
        case 'addr11': {
          const lo = raw[cursor++] ?? 0
          const target = (nextPc & 0xf800) | ((opcode & 0xe0) << 3) | lo
          formatted.push(`0x${hex4(target)}`)
          break
        }
        case 'addr16': {
          const hi = raw[cursor++] ?? 0
          const lo = raw[cursor++] ?? 0
          formatted.push(`0x${hex4((hi << 8) | lo)}`)
          break
        }
        default:
          formatted.push(kind)
          break
      }
    }
  }

  const text = formatted.length > 0 ? `${entry.mnemonic} ${formatted.join(', ')}` : entry.mnemonic
  return {
    addr,
    opcode,
    length: entry.length,
    cycles: entry.cycles,
    mnemonic: entry.mnemonic,
    operands: formatted,
    text,
    bytes: raw,
  }
}

/**
 * Disassemble a contiguous byte buffer starting at `baseAddr`.
 * @param {Uint8Array | number[]} bytes
 * @param {number} [baseAddr=0]
 */
export function disassemble(bytes, baseAddr = 0) {
  const out = []
  let offset = 0
  while (offset < bytes.length) {
    const inst = disassembleOne(bytes, offset, baseAddr)
    out.push(inst)
    offset += inst.length
  }
  return out
}
