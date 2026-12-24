#!/usr/bin/env node
/**
 * Unit tests for fp51 Milestone 1:
 * - fp51/isa.mjs  (256-entry opcode table, SFR/bit helpers, disassembler)
 * - fp51/hex.mjs  (Intel HEX encoder/decoder)
 * - fp51/asm.mjs  (2-pass MCS-51 assembler)
 * - fp51/sim.mjs  (MCS-51 CPU & core peripheral simulator)
 *
 * Pure Node.js, zero external dependencies.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  OPCODE_TABLE,
  STANDARD_BITS,
  STANDARD_SFRS,
  disassemble,
  disassembleOne,
  sfrBitAddress,
} from '../../fp51/isa.mjs'
import { decodeIntelHex, encodeIntelHex } from '../../fp51/hex.mjs'
import { assemble } from '../../fp51/asm.mjs'
import { Mcs51Simulator } from '../../fp51/sim.mjs'

function runAsm(source, simOptions = {}, runOptions = {}) {
  const res = assemble(source, { file: 'test.asm' })
  assert.equal(res.ok, true, `Assemble failed:\n${res.diagnostics.map((d) => `L${d.line}: ${d.message}`).join('\n')}`)
  const sim = new Mcs51Simulator(simOptions)
  sim.loadHex(res.hex)
  const stop = sim.run({ stopOnHaltLoop: true, maxSteps: 20_000, maxCycles: 100_000, ...runOptions })
  return { res, sim, stop }
}

// ---------------------------------------------------------------------------
// 1. ISA table & disassembler
// ---------------------------------------------------------------------------

test('ISA table has 255 valid opcodes plus 0xA5 reserved with valid lengths and cycles', () => {
  assert.equal(OPCODE_TABLE.length, 256)
  let validCount = 0
  let reservedCount = 0
  let ajmpCount = 0
  let acallCount = 0

  for (let op = 0; op < 256; op += 1) {
    const entry = OPCODE_TABLE[op]
    assert.ok(entry, `Missing opcode entry for 0x${op.toString(16)}`)
    assert.equal(entry.opcode, op)
    assert.equal(typeof entry.mnemonic, 'string')
    assert.ok(entry.mnemonic.length > 0)
    assert.ok(Array.isArray(entry.operands))
    assert.ok([1, 2, 3].includes(entry.length), `Invalid length ${entry.length} for 0x${op.toString(16)}`)
    assert.ok([1, 2, 4].includes(entry.cycles), `Invalid cycles ${entry.cycles} for 0x${op.toString(16)}`)

    if (op === 0xa5) {
      assert.equal(entry.reserved, true)
      assert.equal(entry.length, 1)
      reservedCount += 1
    } else {
      assert.equal(Boolean(entry.reserved), false)
      validCount += 1
    }

    if (entry.mnemonic === 'AJMP') ajmpCount += 1
    if (entry.mnemonic === 'ACALL') acallCount += 1
  }

  assert.equal(validCount, 255)
  assert.equal(reservedCount, 1)
  assert.equal(ajmpCount, 8)
  assert.equal(acallCount, 8)

  assert.equal(OPCODE_TABLE[0x85].mnemonic, 'MOV')
  assert.equal(OPCODE_TABLE[0x85].length, 3)
  assert.equal(OPCODE_TABLE[0x85].cycles, 2)
  assert.equal(OPCODE_TABLE[0x84].mnemonic, 'DIV')
  assert.equal(OPCODE_TABLE[0x84].cycles, 4)
  assert.equal(OPCODE_TABLE[0xa4].mnemonic, 'MUL')
  assert.equal(OPCODE_TABLE[0xa4].cycles, 4)
  assert.equal(OPCODE_TABLE[0xd4].mnemonic, 'DA')
})

test('sfrBitAddress handles SFRs, bit-addressable IRAM, and invalid inputs', () => {
  assert.equal(sfrBitAddress(STANDARD_SFRS.P1, 0), 0x90)
  assert.equal(sfrBitAddress(STANDARD_SFRS.P1, 7), 0x97)
  assert.equal(sfrBitAddress(STANDARD_SFRS.PSW, 7), STANDARD_BITS.CY)
  assert.equal(sfrBitAddress(0x20, 0), 0x00)
  assert.equal(sfrBitAddress(0x2f, 7), 0x7f)
  assert.equal(sfrBitAddress(STANDARD_SFRS.SP, 0), null)
  assert.equal(sfrBitAddress(0x1f, 0), null)
  assert.equal(sfrBitAddress(STANDARD_SFRS.P1, 8), null)
  assert.equal(sfrBitAddress(STANDARD_SFRS.P1, -1), null)
  assert.equal(sfrBitAddress(128.5, 0), null)
})

test('disassembleOne handles 0x85 byte order, 0xA5 reserved, addr11, and rel offsets', () => {
  // [0x85, src=0x30, dst=0x40] -> MOV 0x40, 0x30
  const mov = disassembleOne([0x85, 0x30, 0x40], 0, 0x0100)
  assert.equal(mov.text, 'MOV 0x40, 0x30')
  assert.deepEqual(mov.bytes, [0x85, 0x30, 0x40])
  assert.equal(mov.length, 3)

  const res = disassembleOne([0xa5], 0, 0x0000)
  assert.equal(res.reserved, true)
  assert.equal(res.mnemonic, 'DB')

  // AJMP at 0x07FE with nextPc=0x0800, opcode 0x21 (A10..A8 = 001), lo=0x34 -> 0x0934
  const ajmp = disassembleOne([0x21, 0x34], 0, 0x07fe)
  assert.equal(ajmp.text, 'AJMP 0x0934')

  // SJMP -2 at 0x0010 -> 0x0010 (nextPc=0x0012 + (-2))
  const sjmp = disassembleOne([0x80, 0xfe], 0, 0x0010)
  assert.equal(sjmp.text, 'SJMP 0x0010')
})

// ---------------------------------------------------------------------------
// 2. Intel HEX encode/decode
// ---------------------------------------------------------------------------

test('Intel HEX round-trips sparse segments and fills gaps with 0xFF', () => {
  const segs = [
    { addr: 0x0000, bytes: [0x02, 0x01, 0x00] },
    { addr: 0x000b, bytes: [0x32] },
    { addr: 0x0100, bytes: [0x74, 0xaa, 0x80, 0xfe] },
  ]
  const hex = encodeIntelHex(segs, { recordBytes: 16 })
  assert.ok(hex.endsWith(':00000001FF\n'))

  const decoded = decodeIntelHex(hex)
  assert.equal(decoded.minAddr, 0x0000)
  assert.equal(decoded.maxAddr, 0x0103)
  assert.equal(decoded.totalBytes, 8)
  assert.equal(decoded.segments.length, 3)
  assert.equal(decoded.bytes[0x0003], 0xff)
  assert.equal(decoded.bytes[0x000b], 0x32)
  assert.deepEqual(Array.from(decoded.bytes.slice(0x0100, 0x0104)), [0x74, 0xaa, 0x80, 0xfe])
})

test('Intel HEX handles >64K linear addresses with type 04 records and type 02 decode', () => {
  const data = Uint8Array.from({ length: 16 }, (_, i) => (i * 17) & 0xff)
  const hex = encodeIntelHex([{ addr: 0x0fff8, bytes: data }], { recordBytes: 16 })
  const lines = hex.trim().split('\n')
  assert.ok(lines.some((l) => l.startsWith(':020000040001')), 'Expected type 04 extended linear record')
  // First record must stop at 0xFFFF (8 bytes at 0xFFF8)
  assert.ok(lines[0].startsWith(':08FFF800'), `Expected split at 64 KiB boundary, got ${lines[0]}`)

  const decoded = decodeIntelHex(hex)
  assert.equal(decoded.minAddr, 0x0fff8)
  assert.equal(decoded.maxAddr, 0x10007)
  assert.equal(decoded.totalBytes, 16)
  assert.deepEqual(Array.from(decoded.bytes.slice(0x0fff8, 0x10008)), Array.from(data))

  // Type 02 extended segment address: 0x1000 << 4 = 0x10000, addr 0x0020 -> 0x10020
  // Checksum for :020000021000EC -> sum = 02+00+00+02+10+00 = 0x14, -0x14 & 0xFF = 0xEC
  // Checksum for :02002000ABCD86 -> 02+00+20+00+AB+CD = 0x19A, -0x9A & 0xFF = 0x66
  const type02Hex = ':020000021000EC\n:02002000ABCD66\n:00000001FF\n'
  const dec02 = decodeIntelHex(type02Hex)
  assert.equal(dec02.minAddr, 0x10020)
  assert.deepEqual(Array.from(dec02.segments[0].bytes), [0xab, 0xcd])
})

test('Intel HEX rejects bad checksum, missing EOF, malformed lines, and deduplicates overlap totalBytes', () => {
  assert.throws(() => decodeIntelHex(':01000000FF01\n:00000001FF\n'), /checksum/i)
  assert.throws(() => decodeIntelHex(':01000000FF00\n'), /EOF/i)
  assert.throws(() => decodeIntelHex('garbage\n:00000001FF\n'), /missing leading/i)
  assert.throws(() => decodeIntelHex(':02000000AA54\n:00000001FF\n'), /length mismatch/i)
  assert.throws(() => decodeIntelHex(':00000009F7\n:00000001FF\n'), /unsupported record type/i)

  const empty = decodeIntelHex(encodeIntelHex([]))
  assert.equal(empty.totalBytes, 0)
  assert.equal(empty.segments.length, 0)

  // Overlapping records: 0x0000 [1,2,3,4] and 0x0002 [9,8] -> [1,2,9,8] (4 unique bytes)
  const overlapHex = ':0400000001020304F2\n:020002000908EB\n:00000001FF\n'
  const ov = decodeIntelHex(overlapHex)
  assert.equal(ov.totalBytes, 4)
  assert.deepEqual(Array.from(ov.segments[0].bytes), [1, 2, 9, 8])
})

// ---------------------------------------------------------------------------
// 3. Assembler + disassembler round-trip & error diagnostics
// ---------------------------------------------------------------------------

test('Assembler encodes MOV dst, src as [0x85, src, dst] and round-trips through disassembler', () => {
  const src = [
    'ORG 0x0000',
    'MOV 0x40, 0x30',
    'MOV P2, P1',
    'MOV A, #0x55',
    'MOV DPTR, #0x1234',
    'MOV R7, 0x20',
    'MOV 0x21, R6',
    'MOV @R0, #0xAA',
    'MOV @R1, 0x22',
    'MOV 0x23, @R0',
    'MOV A, @R1',
    'MOV C, P1.0',
    'MOV P1.1, C',
    'ORL C, /P1.2',
    'ANL C, /P1.3',
    'MOVC A, @A+DPTR',
    'MOVC A, @A+PC',
    'MOVX A, @DPTR',
    'MOVX @DPTR, A',
    'MOVX A, @R0',
    'MOVX @R1, A',
    'JMP @A+DPTR',
    'MUL AB',
    'DIV AB',
    'DA A',
    'XCHD A, @R0',
    'DJNZ R3, $',
    'CJNE A, #0x10, NEXT',
    'NEXT:',
    'ACALL NEXT',
    'LCALL NEXT',
    'AJMP NEXT',
    'LJMP NEXT',
    'SJMP NEXT',
    'END',
  ].join('\n')

  const assembled = assemble(src, { file: 'rt.asm' })
  assert.equal(assembled.ok, true, assembled.diagnostics.map((d) => d.message).join('\n'))
  assert.deepEqual(Array.from(assembled.bytes.slice(0, 3)), [0x85, 0x30, 0x40])
  assert.deepEqual(Array.from(assembled.bytes.slice(3, 6)), [0x85, STANDARD_SFRS.P1, STANDARD_SFRS.P2])

  const dis = disassemble(assembled.bytes, 0)
  assert.equal(dis[0].text, 'MOV 0x40, 0x30')
  assert.equal(dis[1].text, 'MOV 0xA0, 0x90')

  // Re-assemble the disassembled text and verify identical machine code bytes
  const reasm = assemble(dis.map((d) => d.text).join('\n'), { file: 'reasm.asm' })
  assert.equal(reasm.ok, true, reasm.diagnostics.map((d) => d.message).join('\n'))
  assert.deepEqual(Array.from(reasm.bytes), Array.from(assembled.bytes))
})

test('Assembler enforces AJMP/ACALL 2 KiB page boundary and SJMP relative range', () => {
  const badAjmp = assemble(['ORG 0x07FE', 'AJMP 0x07FF'].join('\n'))
  assert.equal(badAjmp.ok, false)
  assert.equal(badAjmp.hex, '')
  assert.match(badAjmp.diagnostics[0].message, /2 KiB page boundary/)

  const okAjmp = assemble(['ORG 0x07FE', 'AJMP 0x0800'].join('\n'))
  assert.equal(okAjmp.ok, true)
  assert.deepEqual(Array.from(okAjmp.segments[0].bytes), [0x01, 0x00])

  const badAcall = assemble(['ORG 0x07FE', 'ACALL 0x07FF'].join('\n'))
  assert.equal(badAcall.ok, false)
  assert.match(badAcall.diagnostics[0].message, /2 KiB page boundary/)

  const badSjmpFwd = assemble(['ORG 0x0000', 'SJMP 0x0082'].join('\n'))
  assert.equal(badSjmpFwd.ok, false)
  assert.match(badSjmpFwd.diagnostics[0].message, /out of range/)

  const okSjmpFwd = assemble(['ORG 0x0000', 'SJMP 0x0081'].join('\n'))
  assert.equal(okSjmpFwd.ok, true)
  assert.deepEqual(Array.from(okSjmpFwd.bytes), [0x80, 0x7f])

  const badSjmpBack = assemble(['ORG 0x0100', 'SJMP 0x0081'].join('\n'))
  assert.equal(badSjmpBack.ok, false)
  assert.match(badSjmpBack.diagnostics[0].message, /out of range/)

  const okSjmpBack = assemble(['ORG 0x0100', 'SJMP 0x0082'].join('\n'))
  assert.equal(okSjmpBack.ok, true)
  assert.deepEqual(Array.from(okSjmpBack.segments[0].bytes), [0x80, 0x80])
})

test('Assembler supports HIGH/LOW, DB/DW/DS, compound char exprs, lineMap, and duplicate label detection', () => {
  const src = [
    'VAL EQU 0x1234',
    'ORG 0x0000',
    'START:',
    '  MOV A, #HIGH VAL',       // line 4, addr 0x0000 (2 bytes)
    '  MOV R0, #LOW VAL',       // line 5, addr 0x0002 (2 bytes)
    '  DB "Hi!", \'\\n\', 0',   // line 6, addr 0x0004 (5 bytes)
    '  DB \'A\' + \'B\'',       // line 7, addr 0x0009 (1 byte: 0x83)
    '  DS 6',                   // line 8, gap 0x000A..0x000F
    '  DW VAL, 0xABCD',         // line 9, addr 0x0010 (4 bytes big-endian)
    'END',
  ].join('\n')

  const res = assemble(src, { file: 'dir.asm' })
  assert.equal(res.ok, true, res.diagnostics.map((d) => d.message).join('\n'))
  assert.equal(res.symbols.VAL, 0x1234)
  assert.equal(res.symbols.START, 0x0000)
  assert.deepEqual(Array.from(res.segments[0].bytes), [0x74, 0x12, 0x78, 0x34, 0x48, 0x69, 0x21, 0x0a, 0x00, 0x83])
  assert.equal(res.segments[1].addr, 0x0010)
  assert.deepEqual(Array.from(res.segments[1].bytes), [0x12, 0x34, 0xab, 0xcd])

  assert.deepEqual(res.lineMap, [
    { addr: 0x0000, length: 2, file: 'dir.asm', line: 4 },
    { addr: 0x0002, length: 2, file: 'dir.asm', line: 5 },
    { addr: 0x0004, length: 5, file: 'dir.asm', line: 6 },
    { addr: 0x0009, length: 1, file: 'dir.asm', line: 7 },
    { addr: 0x0010, length: 4, file: 'dir.asm', line: 9 },
  ])

  const dup = assemble(['LOOP: NOP', 'loop: NOP'].join('\n'))
  assert.equal(dup.ok, false)
  assert.match(dup.diagnostics[0].message, /Duplicate label/i)

  const dupSfr = assemble(['P1: NOP', 'P1: NOP'].join('\n'))
  assert.equal(dupSfr.ok, false)
  assert.match(dupSfr.diagnostics[0].message, /Duplicate label/i)

  const undef = assemble('MOV A, #MISSING_SYM')
  assert.equal(undef.ok, false)
  assert.match(undef.diagnostics[0].message, /Undefined symbol/)

  const nomod = assemble(['$NOMOD51', 'MYP1 EQU 0x90', 'MOV MYP1, #0x55'].join('\n'))
  assert.equal(nomod.ok, true)
  assert.deepEqual(Array.from(nomod.bytes), [0x75, 0x90, 0x55])
})

// ---------------------------------------------------------------------------
// 4. Simulator core instructions, flags, dual space, stack, RMW, peripherals
// ---------------------------------------------------------------------------

test('Simulator arithmetic & flags: ADD, ADDC, SUBB, DA, MUL, DIV (incl. div-by-0), INC, DEC', () => {
  const { sim } = runAsm([
    // ADD signed overflow: 0x7F + 0x01 = 0x80 -> CY=0, AC=1, OV=1, P=1
    'MOV A, #0x7F',
    'ADD A, #0x01',
    'MOV 0x30, A',
    'MOV 0x31, PSW',
    // ADDC: 0xFF + 0x00 + 1 = 0x00 -> CY=1, AC=1, OV=0, P=0
    'SETB C',
    'MOV A, #0xFF',
    'ADDC A, #0x00',
    'MOV 0x32, A',
    'MOV 0x33, PSW',
    // SUBB signed overflow: 0x80 - 0x01 - 0 = 0x7F -> CY=0, AC=1, OV=1, P=1
    'CLR C',
    'MOV A, #0x80',
    'SUBB A, #0x01',
    'MOV 0x34, A',
    'MOV 0x35, PSW',
    // DA A: 0x56 + 0x67 = 123 (A=0x23, CY=1)
    'MOV A, #0x56',
    'ADD A, #0x67',
    'DA A',
    'MOV 0x36, A',
    'MOV 0x37, PSW',
    // DA A edge: 0x78 + 0x82 = 0xFA, AC=0, CY=0 -> A=0x60, CY=1
    'MOV A, #0x78',
    'ADD A, #0x82',
    'DA A',
    'MOV 0x38, A',
    'MOV 0x39, PSW',
    // MUL AB: 20 * 20 = 400 (0x0190) -> A=0x90, B=0x01, CY=0, OV=1
    'MOV A, #20',
    'MOV B, #20',
    'MUL AB',
    'MOV 0x3A, A',
    'MOV 0x3B, B',
    'MOV 0x3C, PSW',
    // DIV AB: 25 / 4 = 6 rem 1 -> A=6, B=1, CY=0, OV=0
    'MOV A, #25',
    'MOV B, #4',
    'DIV AB',
    'MOV 0x3D, A',
    'MOV 0x3E, B',
    // DIV AB by 0: CY=0, OV=1, A & B preserved
    'MOV A, #42',
    'MOV B, #0',
    'SETB C',
    'DIV AB',
    'MOV 0x3F, A',
    'MOV 0x40, PSW',
    // INC / DEC / INC DPTR
    'MOV DPTR, #0x00FF',
    'INC DPTR',
    'MOV 0x41, DPH',
    'MOV 0x42, DPL',
    'MOV R0, #0x00',
    'DEC R0',
    'INC R0',
    'MOV 0x43, R0',
    'SJMP $',
  ].join('\n'))

  assert.equal(sim.readRam(0x30), 0x80)
  assert.equal(sim.readRam(0x31) & 0xc5, 0x45) // AC=1, OV=1, P=1, CY=0
  assert.equal(sim.readRam(0x32), 0x00)
  assert.equal(sim.readRam(0x33) & 0xc5, 0xc0) // CY=1, AC=1, OV=0, P=0
  assert.equal(sim.readRam(0x34), 0x7f)
  assert.equal(sim.readRam(0x35) & 0xc5, 0x45) // CY=0, AC=1, OV=1, P=1
  assert.equal(sim.readRam(0x36), 0x23)
  assert.equal(sim.readRam(0x37) & 0x80, 0x80) // CY=1
  assert.equal(sim.readRam(0x38), 0x60)
  assert.equal(sim.readRam(0x39) & 0x80, 0x80) // CY=1
  assert.equal(sim.readRam(0x3a), 0x90)
  assert.equal(sim.readRam(0x3b), 0x01)
  assert.equal(sim.readRam(0x3c) & 0x84, 0x04) // CY=0, OV=1
  assert.equal(sim.readRam(0x3d), 6)
  assert.equal(sim.readRam(0x3e), 1)
  assert.equal(sim.readRam(0x3f), 42)
  assert.equal(sim.readRam(0x40) & 0x84, 0x04) // CY=0, OV=1
  assert.equal(sim.readRam(0x41), 0x01)
  assert.equal(sim.readRam(0x42), 0x00)
  assert.equal(sim.readRam(0x43), 0x00)
})

test('Simulator logic, rotates, bit ops, and CJNE', () => {
  const { sim } = runAsm([
    'MOV A, #0xF0',
    'ANL A, #0x3C',      // 0x30
    'ORL A, #0x05',      // 0x35
    'XRL A, #0x0F',      // 0x3A
    'SWAP A',            // 0xA3
    'RL A',              // 0x47
    'RR A',              // 0xA3
    'CLR C',
    'RRC A',             // A=0x51, C=1
    'RLC A',             // A=0xA3, C=0
    'MOV 0x30, A',
    // Bit ops
    'SETB 0x00',         // RAM 0x20.0 = 1
    'CLR 0x01',          // RAM 0x20.1 = 0
    'CPL 0x02',          // RAM 0x20.2 = 1
    'MOV C, 0x00',       // C=1
    'ANL C, /0x01',      // C = 1 & ~0 = 1
    'ORL C, /0x00',      // C = 1 | ~1 = 1
    'MOV 0x03, C',       // RAM 0x20.3 = 1
    'MOV 0x31, 0x20',    // 0x0D
    'JB 0x00, OK_JB',
    'MOV 0x32, #0xEE',
    'OK_JB:',
    'JNB 0x01, OK_JNB',
    'MOV 0x32, #0xEE',
    'OK_JNB:',
    'JBC 0x02, OK_JBC',
    'MOV 0x32, #0xEE',
    'OK_JBC:',
    'MOV 0x33, 0x20',    // 0x09 (bit 2 cleared by JBC)
    'MOV A, #0x10',
    'CJNE A, #0x20, LESS',
    'MOV 0x34, #0xEE',
    'LESS:',
    'MOV C, CY',
    'MOV 0x07, C',       // RAM 0x20.7 = 1 because 0x10 < 0x20
    'MOV 0x34, 0x20',    // 0x89
    'SJMP $',
  ].join('\n'))

  assert.equal(sim.readRam(0x30), 0xa3)
  assert.equal(sim.readRam(0x31), 0x0d)
  assert.equal(sim.readRam(0x32), 0x00)
  assert.equal(sim.readRam(0x33), 0x09)
  assert.equal(sim.readRam(0x34), 0x89)
})

test('Simulator register bank switching preserves PSW.0 parity, XCH/XCHD, dual 0x80..0xFF IDATA vs SFR', () => {
  const { sim } = runAsm([
    // Bank 0 R0 = 0x11
    'MOV R0, #0x11',
    // Set A = 0x07 (3 bits -> odd parity P=1), then write PSW directly to select Bank 3 (0x18)
    'MOV A, #0x07',
    'MOV PSW, #0x18',
    'MOV 0x30, PSW',     // must be 0x19 (P=1 preserved!)
    'MOV R0, #0x33',     // writes IRAM 0x18 (bank 3 R0)
    'MOV PSW, #0x00',
    'MOV 0x31, R0',      // still 0x11
    'MOV 0x32, 0x18',    // 0x33
    // Indirect @R0 at 0x90 writes upper IDATA, NOT P1 SFR (0x90)!
    'MOV P1, #0x5A',
    'MOV R0, #0x90',
    'MOV @R0, #0xC3',
    'MOV 0x33, @R0',     // 0xC3 from IDATA[0x90]
    'MOV 0x34, P1',      // 0x5A from SFR P1
    // XCH and XCHD
    'MOV A, #0xAB',
    'MOV R1, #0x40',
    'MOV @R1, #0xCD',
    'XCHD A, @R1',       // A=0xAD, (0x40)=0xCB
    'MOV 0x35, A',
    'MOV 0x36, 0x40',
    'XCH A, R0',         // A=0x90, R0=0xAD
    'MOV 0x37, A',
    'MOV 0x38, R0',
    'SJMP $',
  ].join('\n'))

  assert.equal(sim.readRam(0x30), 0x19)
  assert.equal(sim.readRam(0x31), 0x11)
  assert.equal(sim.readRam(0x32), 0x33)
  assert.equal(sim.readRam(0x33), 0xc3)
  assert.equal(sim.readRam(0x34), 0x5a)
  assert.equal(sim.readRam(0x90), 0xc3)
  assert.equal(sim.readSfr(STANDARD_SFRS.P1), 0x5a)
  assert.equal(sim.readRam(0x35), 0xad)
  assert.equal(sim.readRam(0x36), 0xcb)
  assert.equal(sim.readRam(0x37), 0x90)
  assert.equal(sim.readRam(0x38), 0xad)
})

test('Simulator MOVX, MOVC @A+DPTR/@A+PC, JMP @A+DPTR, and stack PUSH/POP/ACALL/LCALL/RET incl. upper IDATA SP', () => {
  const { sim } = runAsm([
    'ORG 0x0000',
    // MOVX @DPTR and @Ri (P2 high byte)
    'MOV DPTR, #0x1234',
    'MOV A, #0x7E',
    'MOVX @DPTR, A',
    'MOV A, #0x00',
    'MOVX A, @DPTR',
    'MOV 0x30, A',
    'MOV P2, #0x12',
    'MOV R0, #0x34',
    'MOVX A, @R0',
    'MOV 0x31, A',
    // MOVC @A+DPTR
    'MOV DPTR, #TBL',
    'MOV A, #2',
    'MOVC A, @A+DPTR',
    'MOV 0x32, A',
    // MOVC @A+PC (PC after fetch points to the 2-byte SJMP, so DB 0x99 is at offset +2)
    'MOV A, #2',
    'MOVC A, @A+PC',
    'SJMP AFTER_PC_TBL',
    'DB 0x99',
    'AFTER_PC_TBL:',
    'MOV 0x33, A',
    // JMP @A+DPTR jump table
    'MOV DPTR, #JTBL',
    'MOV A, #2',
    'JMP @A+DPTR',
    'JTBL:',
    '  SJMP J_BAD',
    '  SJMP J_OK',
    'J_BAD:',
    '  MOV 0x3A, #0xEE',
    '  SJMP J_DONE',
    'J_OK:',
    '  MOV 0x3A, #0x77',
    'J_DONE:',
    // Stack in upper IDATA (SP = 0x80 -> first PUSH writes 0x81)
    'MOV SP, #0x80',
    'MOV 0x40, #0xDE',
    'PUSH 0x40',
    'MOV 0x34, SP',      // 0x81
    'MOV R0, #0x81',
    'MOV 0x35, @R0',     // 0xDE from IDATA[0x81], NOT SP SFR!
    'PUSH SP',           // pushes old SP (0x81) into IDATA[0x82], SP -> 0x82
    'MOV R0, #0x82',
    'MOV 0x36, @R0',     // 0x81
    'POP 0x41',          // pops 0x81 into 0x41, SP -> 0x81
    'POP 0x42',          // pops 0xDE into 0x42, SP -> 0x80
    'MOV 0x37, 0x41',
    'MOV 0x38, 0x42',
    'MOV 0x39, SP',      // 0x80
    'ACALL SUB_A',
    'MOV 0x3B, A',
    'LCALL SUB_L',
    'MOV 0x3C, A',
    'SJMP $',
    'SUB_A:',
    '  MOV A, #0x51',
    '  RET',
    'SUB_L:',
    '  MOV A, #0x62',
    '  RET',
    'TBL:',
    '  DB 0x11, 0x22, 0x33',
    'END',
  ].join('\n'))

  assert.equal(sim.readRam(0x30), 0x7e)
  assert.equal(sim.readRam(0x31), 0x7e)
  assert.equal(sim.readRam(0x32), 0x33)
  assert.equal(sim.readRam(0x33), 0x99)
  assert.equal(sim.readRam(0x34), 0x81)
  assert.equal(sim.readRam(0x35), 0xde)
  assert.equal(sim.readRam(0x36), 0x81)
  assert.equal(sim.readRam(0x37), 0x81)
  assert.equal(sim.readRam(0x38), 0xde)
  assert.equal(sim.readRam(0x39), 0x80)
  assert.equal(sim.readRam(0x3a), 0x77)
  assert.equal(sim.readRam(0x3b), 0x51)
  assert.equal(sim.readRam(0x3c), 0x62)
  assert.equal(sim.readXdata(0x1234), 0x7e)
})

test('Simulator read-modify-write instructions read port latch while normal reads read (latch & extPins)', () => {
  const sim = new Mcs51Simulator()
  const asmRes = assemble([
    'ORG 0x0000',
    'MOV P1, #0xFF',     // latch = 0xFF
    'MOV 0x30, P1',      // normal read -> 0xFE (extPin P1.0=0)
    'MOV C, P1.0',       // normal bit read -> 0
    'MOV 0x00, C',       // RAM 0x20.0 = 0
    'JB P1.0, BAD',      // normal bit read -> 0, does NOT jump
    'CPL P1.1',          // RMW: reads latch 0xFF -> 0xFD (keeps bit 0 latch = 1!)
    'MOV 0x31, P1',      // normal read -> 0xFC (latch 0xFD & extPins 0xFE)
    'SETB P1.2',         // RMW: latch stays 0xFD
    'ANL P1, #0xFF',     // RMW: reads latch 0xFD -> stays 0xFD
    'ORL P1, #0x02',     // RMW: latch -> 0xFF
    'CLR P1.3',          // RMW: latch -> 0xF7
    'XRL P1, #0x08',     // RMW: latch -> 0xFF
    'DEC P1',            // RMW: latch -> 0xFE (bit 0 = 0!)
    'INC P1',            // RMW: latch -> 0xFF (bit 0 = 1!)
    'DJNZ P1, OK_DJNZ',  // RMW: latch -> 0xFE (reads 0xFF, NOT 0xFE!)
    'SJMP BAD',
    'OK_DJNZ:',
    'MOV 0x33, P1',      // if DJNZ read latch (0xFF->0xFE): 0xFE&0xFE=0xFE; if pin (0xFE->0xFD): 0xFC
    'ORL P1, #0x01',     // RMW: latch -> 0xFF
    'JBC P1.0, OK_JBC',  // RMW: MUST read latch bit 0 (1), clear it to 0, and jump!
    'SJMP BAD',
    'OK_JBC:',
    'MOV 0x32, #0xAA',
    'SJMP $',
    'BAD:',
    'MOV 0x32, #0xEE',
    'SJMP $',
  ].join('\n'))
  assert.equal(asmRes.ok, true)
  sim.loadHex(asmRes.hex)
  sim.setPin(1, 0, 0) // pull P1.0 low externally
  sim.run({ stopOnHaltLoop: true })

  assert.equal(sim.readRam(0x30), 0xfe)
  assert.equal(sim.readRam(0x20) & 0x01, 0)
  assert.equal(sim.readRam(0x31), 0xfc)
  assert.equal(sim.readRam(0x33), 0xfe)
  assert.equal(sim.readSfr(STANDARD_SFRS.P1, true), 0xfe) // bit 0 cleared by JBC, bit 1 restored by ORL
  assert.equal(sim.readRam(0x32), 0xaa)
})

test('Simulator Timers 0/1 Modes 0..3, 2-level interrupts with RETI priority pop, and strictReserved 0xA5', () => {
  // Timer 0 Mode 0 (13-bit), Mode 2 (auto-reload), Mode 3 (split TL0/TH0)
  const tSim = new Mcs51Simulator()
  tSim.writeSfr(STANDARD_SFRS.TMOD, 0x00) // T0 Mode 0
  tSim.writeSfr(STANDARD_SFRS.TH0, 0xff)
  tSim.writeSfr(STANDARD_SFRS.TL0, 0x1f)
  tSim.writeSfr(STANDARD_SFRS.TCON, 0x10) // TR0 = 1
  tSim._tickTimers(1)
  assert.equal(tSim.readSfr(STANDARD_SFRS.TCON) & 0x20, 0x20) // TF0 set
  assert.equal(tSim.readSfr(STANDARD_SFRS.TH0), 0x00)
  assert.equal(tSim.readSfr(STANDARD_SFRS.TL0), 0x00)

  tSim.reset()
  tSim.writeSfr(STANDARD_SFRS.TMOD, 0x22) // T0 & T1 Mode 2
  tSim.writeSfr(STANDARD_SFRS.TH0, 0xf0)
  tSim.writeSfr(STANDARD_SFRS.TL0, 0xff)
  tSim.writeSfr(STANDARD_SFRS.TH1, 0xe0)
  tSim.writeSfr(STANDARD_SFRS.TL1, 0xff)
  tSim.writeSfr(STANDARD_SFRS.TCON, 0x50) // TR0=1, TR1=1
  tSim._tickTimers(1)
  assert.equal(tSim.readSfr(STANDARD_SFRS.TL0), 0xf0)
  assert.equal(tSim.readSfr(STANDARD_SFRS.TL1), 0xe0)
  assert.equal(tSim.readSfr(STANDARD_SFRS.TCON) & 0xa0, 0xa0) // TF0 & TF1 set

  tSim.reset()
  tSim.writeSfr(STANDARD_SFRS.TMOD, 0x03) // T0 Mode 3 split 8-bit
  tSim.writeSfr(STANDARD_SFRS.TL0, 0xff)
  tSim.writeSfr(STANDARD_SFRS.TH0, 0xff)
  tSim.writeSfr(STANDARD_SFRS.TCON, 0x50) // TR0=1 (TL0), TR1=1 (TH0)
  tSim._tickTimers(1)
  assert.equal(tSim.readSfr(STANDARD_SFRS.TCON) & 0xa0, 0xa0) // both TF0 & TF1 set

  // 2-level interrupt preemption: low-priority TF0 preempted by high-priority INT0
  const { sim: iSim } = runAsm([
    'ORG 0x0000',
    'LJMP MAIN',
    'ORG 0x0003',        // INT0 (high priority via IP.0)
    '  MOV 0x31, #0xBB',
    '  MOV 0x32, 0x30',  // snapshot order: must see 0xAA already written by TF0 ISR
    '  RETI',
    'ORG 0x000B',        // TF0 (low priority)
    '  MOV 0x30, #0xAA',
    '  SETB IE0',        // trigger high-priority INT0 while inside low-priority TF0 ISR
    '  NOP',
    '  MOV 0x33, 0x31',  // after INT0 RETI, must see 0xBB
    '  RETI',
    'MAIN:',
    '  MOV IP, #0x01',   // PX0 = 1 (high), PT0 = 0 (low)
    '  MOV TCON, #0x01', // IT0 = 1 (edge)
    '  MOV IE, #0x83',   // EA=1, EX0=1, ET0=1
    '  SETB TF0',
    '  NOP',
    '  NOP',
    '  SJMP $',
  ].join('\n'))
  assert.equal(iSim.readRam(0x30), 0xaa)
  assert.equal(iSim.readRam(0x31), 0xbb)
  assert.equal(iSim.readRam(0x32), 0xaa)
  assert.equal(iSim.readRam(0x33), 0xbb)

  // Reserved 0xA5 throws when strictReserved=true
  const strict = new Mcs51Simulator({ strictReserved: true })
  strict.loadBytes([0xa5])
  assert.throws(() => strict.step(), /reserved opcode 0xA5/i)
})

// ---------------------------------------------------------------------------
// 5. End-to-end assembled program 1: Timer 0 Mode 1 ISR toggling P1.0
// ---------------------------------------------------------------------------

test('End-to-end program 1: Timer 0 Mode 1 overflow ISR (0x0B) toggles P1.0', () => {
  const writes = []
  const { sim } = runAsm(
    [
      'ORG 0x0000',
      'LJMP MAIN',
      'ORG 0x000B',
      '  CPL P1.0',
      '  MOV TH0, #0xFF',
      '  MOV TL0, #0xF0',
      '  INC R2',
      '  RETI',
      'MAIN:',
      '  MOV R2, #0',
      '  MOV TMOD, #0x01', // Timer 0 Mode 1 (16-bit)
      '  MOV TH0, #0xFF',
      '  MOV TL0, #0xF0',
      '  MOV IE, #0x82',   // EA=1, ET0=1
      '  SETB TR0',
      'WAIT:',
      '  CJNE R2, #4, WAIT',
      '  CLR TR0',
      '  SJMP $',
    ].join('\n'),
    {
      onPortWrite: (port, value, prev) => {
        if (port === 1) writes.push({ value, prev })
      },
    },
  )

  assert.equal(sim.readRam(2), 4)
  assert.deepEqual(
    writes.map((w) => w.value),
    [0xfe, 0xff, 0xfe, 0xff],
  )
})

// ---------------------------------------------------------------------------
// 6. End-to-end assembled program 2: UART "Hi!" TX from CODE ROM
// ---------------------------------------------------------------------------

test('End-to-end program 2: UART "Hi!" TX from CODE ROM via MOVC A, @A+DPTR', () => {
  const tx = []
  runAsm(
    [
      'ORG 0x0000',
      '  MOV SCON, #0x50',
      '  MOV DPTR, #MSG',
      '  MOV R0, #0',
      'SEND_LOOP:',
      '  MOV A, R0',
      '  MOVC A, @A+DPTR',
      '  JZ DONE',
      '  CLR TI',
      '  MOV SBUF, A',
      '  JNB TI, $',
      '  INC R0',
      '  SJMP SEND_LOOP',
      'DONE:',
      '  SJMP $',
      'MSG:',
      '  DB "Hi!", 0',
      'END',
    ].join('\n'),
    { onSerialTx: (byte) => tx.push(byte) },
  )

  assert.equal(Buffer.from(tx).toString('ascii'), 'Hi!')

  // Verify UART RX queues byte into SBUF and raises RI (SCON.0)
  const rxSim = new Mcs51Simulator()
  rxSim.receiveSerialByte(0x41)
  assert.equal(rxSim.readSfr(STANDARD_SFRS.SBUF), 0x41)
  assert.equal(rxSim.readSfr(STANDARD_SFRS.SCON) & 0x01, 0x01)
  assert.deepEqual(rxSim.serialRx, [0x41])
})

// ---------------------------------------------------------------------------
// 7. Breakpoint stopping & lineMap correlation
// ---------------------------------------------------------------------------

test('Breakpoint stopping correlates accurately with assembler lineMap', () => {
  const src = [
    'ORG 0x0000',         // line 1
    'MOV R0, #0x10',      // line 2
    'MOV A, #0x22',       // line 3
    'ADD A, R0',          // line 4  <-- breakpoint here
    'MOV 0x30, A',        // line 5
    'SJMP $',             // line 6
  ].join('\n')

  const asmRes = assemble(src, { file: 'bp.asm' })
  assert.equal(asmRes.ok, true)
  const line4 = asmRes.lineMap.find((m) => m.line === 4)
  assert.ok(line4, 'Expected lineMap entry for line 4')

  const sim = new Mcs51Simulator()
  sim.loadHex(asmRes.hex)

  const hit = sim.run({ breakpoints: [line4.addr], stopOnHaltLoop: true })
  assert.equal(hit.reason, 'breakpoint')
  assert.equal(hit.pc, line4.addr)
  assert.equal(sim.readRam(0), 0x10)
  assert.equal(sim.getState().a, 0x22)
  assert.equal(sim.readRam(0x30), 0x00) // line 5 has not executed yet

  const mapped = asmRes.lineMap.find((m) => hit.pc >= m.addr && hit.pc < m.addr + m.length)
  assert.equal(mapped.line, 4)
  assert.equal(mapped.file, 'bp.asm')

  // Resume to halt-loop
  const done = sim.run({ stopOnHaltLoop: true })
  assert.equal(done.reason, 'halt-loop')
  assert.equal(sim.readRam(0x30), 0x32)
})
