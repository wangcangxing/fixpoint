#!/usr/bin/env node
/**
 * Unit tests for keil-vboard.mjs (Virtual 8051 Development Board).
 * Pure Node.js, zero external dependencies.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  VirtualBoard,
  getSharedVirtualBoard,
  resetSharedVirtualBoard,
} from '../../keil-vboard.mjs'

test('Shared virtual board singleton and initial JSON-serializable snapshot schema', () => {
  const b1 = resetSharedVirtualBoard()
  const b2 = getSharedVirtualBoard()
  assert.equal(b1, b2)

  const snap = b1.getSnapshot()
  const cloned = JSON.parse(JSON.stringify(snap))
  assert.deepEqual(cloned, snap)

  assert.equal(snap.loaded, false)
  assert.equal(snap.meta, null)
  assert.equal(snap.runReason, 'idle')
  assert.equal(snap.leds.length, 8)
  assert.equal(snap.keys.length, 4)
  assert.equal(snap.seg7.digits.length, 4)
  assert.equal(snap.lcd1602.lines.length, 2)
  assert.equal(snap.lcd1602.lines[0].length, 16)
  assert.equal(snap.lcd1602.lines[1].length, 16)
  assert.equal(snap.lcd1602.ddram.length, 128)
  assert.deepEqual(snap.uart, { txBytes: [], txText: '', rxBytes: [], rxText: '' })
  assert.deepEqual(snap.waveform, [])
  assert.equal(snap.config.waveformCap, 512)
  assert.ok(Array.isArray(snap.ports) && snap.ports.length === 4)
  assert.equal(snap.cpu.sp, 0x07)

  const b3 = resetSharedVirtualBoard({ config: { leds: { activeLow: false } } })
  assert.notEqual(b3, b1)
  assert.equal(b3.getSnapshot().config.leds.activeLow, false)
})

test('LEDs reflect P1 polarity (active-low default and active-high config)', () => {
  const board = new VirtualBoard()
  const loaded = board.loadSource({
    language: 'c51',
    file: 'leds.c',
    source: [
      '#include <reg51.h>',
      'void main(void) {',
      '  P1 = 0xAA;', // active-low: bits 0,2,4,6 are 0 (ON), bits 1,3,5,7 are 1 (OFF)
      '  while (1);',
      '}',
    ].join('\n'),
  })
  assert.equal(loaded.ok, true, loaded.diagnostics.map((d) => d.message).join('\n'))
  assert.equal(loaded.snapshot.loaded, true)

  const run = board.run({ maxSteps: 500, maxCycles: 2000 })
  assert.deepEqual(
    run.snapshot.leds.map((l) => l.on),
    [true, false, true, false, true, false, true, false],
  )
  assert.equal(run.snapshot.ports[1], 0xaa)

  // Switch to active-high LEDs
  const hiSnap = board.setConfig({ leds: { activeLow: false } })
  assert.deepEqual(
    hiSnap.leds.map((l) => l.on),
    [false, true, false, true, false, true, false, true],
  )
})

test('Tactile keys K0..K3 drive P3.2..P3.5 active-low and are readable from C51', () => {
  const board = new VirtualBoard()
  const loaded = board.loadSource({
    language: 'c51',
    file: 'keys.c',
    source: [
      '#include <reg51.h>',
      'void main(void) {',
      '  while (1) {',
      '    P1 = P3;',
      '  }',
      '}',
    ].join('\n'),
  })
  assert.equal(loaded.ok, true)

  assert.throws(() => board.setKey(-1, true), RangeError)
  assert.throws(() => board.setKey(4, true), RangeError)

  // Press K0 (P3.2) and K2 (P3.4) -> bits 2 and 4 pulled low
  board.setKey(0, true)
  board.setKey(2, true)
  const snap = board.run({ maxSteps: 200, maxCycles: 1000 }).snapshot
  assert.equal(snap.keys[0].pressed, true)
  assert.equal(snap.keys[0].level, 0)
  assert.equal(snap.keys[1].pressed, false)
  assert.equal(snap.keys[1].level, 1)
  assert.equal(snap.keys[2].pressed, true)
  assert.equal(snap.keys[2].level, 0)
  assert.equal(snap.keys[3].pressed, false)
  assert.equal(snap.keys[3].level, 1)
  assert.equal(snap.ports[1], 0xeb) // 1110_1011

  // Release K0, press K3 (P3.5) -> bits 4 and 5 low
  board.setKey(0, false)
  board.setKey(3, true)
  const snap2 = board.run({ maxSteps: 200, maxCycles: 1000 }).snapshot
  assert.equal(snap2.ports[1], 0xcf) // 1100_1111
})

test('4-digit 7-segment display preserves multiplexed digits across scan cycles', () => {
  const board = new VirtualBoard({ config: { mode: 'seg7' } })
  const loaded = board.loadSource({
    language: 'c51',
    file: 'seg7.c',
    source: [
      '#include <reg51.h>',
      'unsigned char code DIGITS[4] = { 0x06, 0xDB, 0x4F, 0x66 };', // "1", "2.", "3", "4"
      'void main(void) {',
      '  unsigned char i;',
      '  for (i = 0; i < 4; i++) {',
      '    P2 = 0xFF;',
      '    P0 = DIGITS[i];',
      '    P2 = ~(1 << i);',
      '  }',
      '  P2 = 0xFF;', // blanking must preserve last lit segment per digit
      '  while (1);',
      '}',
    ].join('\n'),
  })
  assert.equal(loaded.ok, true, loaded.diagnostics.map((d) => d.message).join('\n'))

  const snap = board.run({ maxSteps: 2000, maxCycles: 10000 }).snapshot
  assert.equal(snap.seg7.enabled, true)
  assert.equal(snap.lcd1602.enabled, false)
  assert.equal(snap.seg7.text, '12.34')
  assert.equal(snap.seg7.digits[1].dp, true)
  assert.equal(snap.seg7.digits[0].char, '1')
  assert.equal(snap.seg7.digits[2].char, '3')
  assert.equal(snap.seg7.digits[3].char, '4')

  // Verify common-anode (activeLowSeg: true) inversion
  const caBoard = new VirtualBoard({ config: { mode: 'seg7', seg7: { activeLowSeg: true } } })
  caBoard.loadSource({
    language: 'asm',
    file: 'seg7_ca.asm',
    source: [
      'MOV P2, #0xFF',
      'MOV P0, #0xC0', // ~0x3F -> '0'
      'MOV P2, #0xFE',
      'SJMP $',
    ].join('\n'),
  })
  assert.equal(caBoard.run().snapshot.seg7.digits[0].char, '0')
})

test('HD44780 LCD1602 displays "Hello Fixpoint" and "8051 Virtual" from compiled C51', () => {
  const board = new VirtualBoard({ config: { mode: 'lcd1602' } })
  const loaded = board.loadSource({
    language: 'c51',
    file: 'lcd.c',
    source: [
      '#include <reg51.h>',
      'sbit RS = P2^0;',
      'sbit RW = P2^1;',
      'sbit EN = P2^2;',
      'void lcd_pulse(void) { EN = 1; EN = 0; }',
      'void lcd_cmd(unsigned char c) { RS = 0; RW = 0; P0 = c; lcd_pulse(); }',
      'void lcd_data(unsigned char d) { RS = 1; RW = 0; P0 = d; lcd_pulse(); }',
      'void lcd_puts(char *s) { while (*s) { lcd_data(*s++); } }',
      'void main(void) {',
      '  EN = 0;',
      '  lcd_cmd(0x38);', // 8-bit, 2 lines
      '  lcd_cmd(0x0C);', // display on, cursor off
      '  lcd_cmd(0x06);', // entry mode increment
      '  lcd_cmd(0x01);', // clear display
      '  lcd_cmd(0x80);', // line 0 col 0
      '  lcd_puts("Hello Fixpoint");',
      '  lcd_cmd(0xC0);', // line 1 col 0
      '  lcd_puts("8051 Virtual");',
      '  // Verify RW=1 read cycle does not corrupt DDRAM',
      '  RS = 1; RW = 1; P0 = 0x58; lcd_pulse();',
      '  // Verify CGRAM write (0x40) does not corrupt DDRAM',
      '  lcd_cmd(0x40); lcd_data(0xFF);',
      '  while (1);',
      '}',
    ].join('\n'),
  })
  assert.equal(loaded.ok, true, loaded.diagnostics.map((d) => d.message).join('\n'))

  const snap = board.run({ maxSteps: 10_000, maxCycles: 50_000 }).snapshot
  assert.equal(snap.lcd1602.enabled, true)
  assert.equal(snap.seg7.enabled, false)
  assert.equal(snap.lcd1602.initialized, true)
  assert.equal(snap.lcd1602.bus8Bit, true)
  assert.equal(snap.lcd1602.twoLines, true)
  assert.equal(snap.lcd1602.displayOn, true)
  assert.equal(snap.lcd1602.lines[0], 'Hello Fixpoint  ')
  assert.equal(snap.lcd1602.lines[1], '8051 Virtual    ')
  assert.equal(snap.lcd1602.ddram[0], 'H'.charCodeAt(0))
  assert.equal(snap.lcd1602.ddram[0x40], '8'.charCodeAt(0))

  // Also test return home (0x02) + rising-edge sampling
  const rBoard = new VirtualBoard({ config: { mode: 'lcd1602', lcd1602: { sampleEdge: 'rising' } } })
  rBoard.loadSource({
    language: 'asm',
    file: 'lcd_rise.asm',
    source: [
      'MOV P2, #0x00', // E=0
      'MOV P0, #0x01', // clear
      'MOV P2, #0x04', // E=1 rising
      'MOV P2, #0x00', // E=0
      'MOV P0, #0x82', // DDRAM 0x02
      'MOV P2, #0x04',
      'MOV P2, #0x00',
      'MOV P0, #0x02', // Return home -> cursor 0x00
      'MOV P2, #0x04',
      'MOV P2, #0x00',
      'MOV P0, #0x41', // 'A'
      'MOV P2, #0x05', // RS=1, RW=0, E=1 rising
      'SJMP $',
    ].join('\n'),
  })
  const rSnap = rBoard.run().snapshot
  assert.equal(rSnap.lcd1602.lines[0].trimEnd(), 'A')
  assert.equal(rSnap.lcd1602.cursor, 1)
})

test('UART TX/RX round-trip and clearUart', () => {
  const board = new VirtualBoard()
  const loaded = board.loadSource({
    language: 'c51',
    file: 'uart.c',
    source: [
      '#include <reg51.h>',
      'void main(void) {',
      '  unsigned char c;',
      '  SCON = 0x50;',
      '  SBUF = \'!\';',
      '  while (!TI);',
      '  TI = 0;',
      '  while (1) {',
      '    while (!RI);',
      '    c = SBUF;',
      '    RI = 0;',
      '    SBUF = c;',
      '    while (!TI);',
      '    TI = 0;',
      '  }',
      '}',
    ].join('\n'),
  })
  assert.equal(loaded.ok, true, loaded.diagnostics.map((d) => d.message).join('\n'))

  // Run until waiting for RI
  const s1 = board.run({ maxSteps: 200, maxCycles: 1000 }).snapshot
  assert.equal(s1.uart.txText, '!')

  board.sendUart('A')
  const s2 = board.run({ maxSteps: 200, maxCycles: 1000 }).snapshot
  board.sendUart([0x42])
  const s3 = board.run({ maxSteps: 200, maxCycles: 1000 }).snapshot

  assert.equal(s2.uart.txText, '!A')
  assert.equal(s3.uart.txText, '!AB')
  assert.equal(s3.uart.rxText, 'AB')
  assert.deepEqual(s3.uart.rxBytes, [0x41, 0x42])

  const cleared = board.clearUart()
  assert.deepEqual(cleared.uart, { txBytes: [], txText: '', rxBytes: [], rxText: '' })
})

test('Waveform ring buffer caps at 512 transition events keeping latest', () => {
  const board = new VirtualBoard()
  const loaded = board.loadSource({
    language: 'asm',
    file: 'wave.asm',
    source: [
      'ORG 0x0000',
      '  MOV R1, #0',
      '  MOV R2, #3',    // outer loop 3 * 256 = 768 transitions on P1
      'LOOP:',
      '  MOV P1, R1',
      '  INC R1',
      '  CJNE R1, #0, LOOP',
      '  DJNZ R2, LOOP',
      '  SJMP $',
    ].join('\n'),
  })
  assert.equal(loaded.ok, true)

  const snap = board.run({ maxSteps: 20_000, maxCycles: 100_000 }).snapshot
  assert.equal(snap.waveform.length, 512)
  assert.equal(snap.waveform[snap.waveform.length - 1].port, 1)
  assert.equal(snap.waveform[snap.waveform.length - 1].value, 0xff)
  assert.ok(snap.waveform[0].cycle < snap.waveform[511].cycle)
  assert.ok(snap.waveform.every((e) => typeof e.cycle === 'number' && e.port >= 0 && e.port <= 3))
})

test('reset() preserves ROM/meta while clearing CPU and peripherals; breakpoints & errors work cleanly', () => {
  const board = new VirtualBoard()
  const loaded = board.loadSource({
    language: 'asm',
    file: 'bp.asm',
    source: [
      'ORG 0x0000',       // line 1
      'MOV P1, #0xF0',    // line 2
      'MOV A, #0x12',     // line 3
      'MOV P1, #0x0F',    // line 4 <-- breakpoint
      'MOV 0x30, A',      // line 5
      'SJMP $',           // line 6
    ].join('\n'),
  })
  assert.equal(loaded.ok, true)
  const bpLine = loaded.lineMap.find((m) => m.line === 4)
  assert.ok(bpLine)

  const hit = board.run({ breakpoints: [bpLine.addr] })
  assert.equal(hit.reason, 'breakpoint')
  assert.equal(hit.pc, bpLine.addr)
  assert.equal(hit.snapshot.ports[1], 0xf0)
  assert.equal(hit.snapshot.cpu.a, 0x12)

  // Invalid language / compile error / invalid HEX must NOT clobber loaded program
  const badLang = board.loadSource({ source: 'x', language: 'rust' })
  assert.equal(badLang.ok, false)
  const badC = board.loadSource({ source: 'void main( { ???', language: 'c51', file: 'bad.c' })
  assert.equal(badC.ok, false)
  assert.ok(badC.diagnostics.length > 0)
  const badHex = board.loadHex('NOT_HEX')
  assert.equal(badHex.ok, false)
  assert.equal(board.getSnapshot().meta.file, 'bp.asm')

  // Reset clears peripherals & CPU but keeps loaded ROM/meta
  board.setKey(1, true)
  board.sendUart('X')
  const rst = board.reset()
  assert.equal(rst.loaded, true)
  assert.equal(rst.meta.file, 'bp.asm')
  assert.equal(rst.runReason, 'loaded')
  assert.equal(rst.cpu.pc, 0)
  assert.equal(rst.ports[1], 0xff)
  assert.equal(rst.keys[1].pressed, false)
  assert.deepEqual(rst.uart.rxBytes, [])
  assert.deepEqual(rst.waveform, [])

  // Program still executes cleanly after reset
  const done = board.run({ stopOnHaltLoop: true })
  assert.equal(done.reason, 'halt-loop')
  assert.equal(done.snapshot.ports[1], 0x0f)
  assert.equal(board.sim.readRam(0x30), 0x12)
})
