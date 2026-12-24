#!/usr/bin/env node
/**
 * Unit tests for keil-schematic.mjs (classic Proteus-style netlist engine
 * & 6-state electrical simulator).
 *
 * Pure Node.js, zero external dependencies.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  SCHEMATIC_PARTS,
  SCHEMATIC_PRESETS,
  SchematicSimulator,
  getSharedSchematicSim,
  resetSharedSchematicSim,
} from '../../keil-schematic.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEMO_MAIN_C = join(HERE, '..', '..', 'demo', 'main.c')

test('SCHEMATIC_PARTS (13 parts, 20px grid, authentic DIP-40 pins), presets (zero ERC & overlap), and singleton', () => {
  const partNames = Object.keys(SCHEMATIC_PARTS)
  assert.deepEqual(partNames.sort(), [
    'AT89C51',
    'BUTTON',
    'BUZZER',
    'GND',
    'JUNCTION',
    'LCD1602',
    'LED',
    'PROBE',
    'RESISTOR',
    'SEG7',
    'SWITCH',
    'UART_TERM',
    'VCC',
  ])

  // All pin offsets must sit on the 20px grid
  for (const def of Object.values(SCHEMATIC_PARTS)) {
    assert.equal(def.width % 20, 0, `${def.type} width not 20px aligned`)
    assert.equal(def.height % 20, 0, `${def.type} height not 20px aligned`)
    for (const pin of def.pins) {
      assert.equal(pin.x % 20, 0, `${def.type}.${pin.name} x not 20px aligned`)
      assert.equal(pin.y % 20, 0, `${def.type}.${pin.name} y not 20px aligned`)
    }
  }

  // Spot-check authentic AT89C51 DIP-40 pin numbers
  const mcuPins = new Map(SCHEMATIC_PARTS.AT89C51.pins.map((p) => [p.name, p.number]))
  assert.equal(mcuPins.get('P1.0'), 1)
  assert.equal(mcuPins.get('P1.7'), 8)
  assert.equal(mcuPins.get('RST'), 9)
  assert.equal(mcuPins.get('P3.0'), 10)
  assert.equal(mcuPins.get('P3.7'), 17)
  assert.equal(mcuPins.get('GND'), 20)
  assert.equal(mcuPins.get('P2.0'), 21)
  assert.equal(mcuPins.get('P2.7'), 28)
  assert.equal(mcuPins.get('P0.7'), 32)
  assert.equal(mcuPins.get('P0.0'), 39)
  assert.equal(mcuPins.get('VCC'), 40)

  // All 3 presets must have zero ERC issues and zero component interior overlap
  assert.deepEqual(Object.keys(SCHEMATIC_PRESETS).sort(), ['blink', 'button_led', 'lcd1602_demo'])
  for (const [name, preset] of Object.entries(SCHEMATIC_PRESETS)) {
    const sim = new SchematicSimulator({ preset: name })
    const snap = sim.getSnapshot()
    assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap)
    assert.deepEqual(snap.erc, [], `Preset ${name} had unexpected ERC: ${JSON.stringify(snap.erc)}`)

    const compsById = new Map(preset.components.map((c) => [c.id, c]))
    const snap20 = (v) => Math.round(v / 20) * 20
    const pinPos = (c, pinName) => {
      const p = SCHEMATIC_PARTS[c.type].pins.find((x) => x.name === pinName)
      return { x: c.x + p.x, y: c.y + p.y }
    }
    const route = (a, b) => {
      if (a.x === b.x || a.y === b.y) return [a, b]
      const midX = snap20((a.x + b.x) / 2)
      return [a, { x: midX, y: a.y }, { x: midX, y: b.y }, b]
    }
    const segHitsRect = (a, b, r) => {
      if (a.x === b.x) {
        const y0 = Math.min(a.y, b.y)
        const y1 = Math.max(a.y, b.y)
        return a.x > r.x && a.x < r.x + r.w && y1 > r.y && y0 < r.y + r.h
      }
      const x0 = Math.min(a.x, b.x)
      const x1 = Math.max(a.x, b.x)
      return a.y > r.y && a.y < r.y + r.h && x1 > r.x && x0 < r.x + r.w
    }

    for (let i = 0; i < preset.components.length; i += 1) {
      const a = preset.components[i]
      const da = SCHEMATIC_PARTS[a.type]
      for (let j = i + 1; j < preset.components.length; j += 1) {
        const b = preset.components[j]
        const db = SCHEMATIC_PARTS[b.type]
        const overlaps = a.x < b.x + db.width && a.x + da.width > b.x && a.y < b.y + db.height && a.y + da.height > b.y
        assert.equal(overlaps, false, `Preset ${name}: ${a.id} overlaps ${b.id}`)
      }
    }

    for (const w of preset.wires) {
      const fc = compsById.get(w.from.comp)
      const tc = compsById.get(w.to.comp)
      const pFrom = pinPos(fc, w.from.pin)
      const pTo = pinPos(tc, w.to.pin)
      const pts = Array.isArray(w.points) && w.points.length >= 2
        ? w.points
        : route(pFrom, pTo)
      assert.deepEqual(pts[0], pFrom, `Preset ${name}: wire ${w.id} start point mismatch`)
      assert.deepEqual(pts[pts.length - 1], pTo, `Preset ${name}: wire ${w.id} end point mismatch`)
      for (let i = 0; i < pts.length - 1; i += 1) {
        assert.ok(
          pts[i].x === pts[i + 1].x || pts[i].y === pts[i + 1].y,
          `Preset ${name}: wire ${w.id} segment ${i} is not orthogonal`,
        )
        for (const c of preset.components) {
          if (c.id === w.from.comp || c.id === w.to.comp || c.type === 'JUNCTION') continue
          const d = SCHEMATIC_PARTS[c.type]
          assert.equal(
            segHitsRect(pts[i], pts[i + 1], { x: c.x, y: c.y, w: d.width, h: d.height }),
            false,
            `Preset ${name}: wire ${w.id} crosses body of ${c.id} (${c.type})`,
          )
        }
      }
    }
  }

  const s1 = resetSharedSchematicSim()
  const s2 = getSharedSchematicSim()
  assert.equal(s1, s2)
})

test('6-state net solver handles H, L, WH, WL, Z, X, resistor chains, and P0 open-drain pull-ups', () => {
  const circuit = {
    version: 1,
    name: 'six_state',
    components: [
      { id: 'U1', type: 'AT89C51', x: 200, y: 0, rotation: 0, props: {} },
      { id: 'V1', type: 'VCC', x: 0, y: 0, rotation: 0, props: {} },
      { id: 'G1', type: 'GND', x: 0, y: 100, rotation: 0, props: {} },
      { id: 'R_PU', type: 'RESISTOR', x: 80, y: 0, rotation: 0, props: { ohms: 10000 } },
      { id: 'R_PD', type: 'RESISTOR', x: 80, y: 100, rotation: 0, props: { ohms: 10000 } },
      { id: 'R_CH1', type: 'RESISTOR', x: 80, y: 200, rotation: 0, props: { ohms: 1000 } },
      { id: 'R_CH2', type: 'RESISTOR', x: 180, y: 200, rotation: 0, props: { ohms: 1000 } },
      { id: 'PR_H', type: 'PROBE', x: 40, y: 40, rotation: 0, props: {} },
      { id: 'PR_L', type: 'PROBE', x: 40, y: 140, rotation: 0, props: {} },
      { id: 'PR_P0_Z', type: 'PROBE', x: 500, y: 80, rotation: 0, props: {} },
      { id: 'PR_P0_PU', type: 'PROBE', x: 500, y: 120, rotation: 0, props: {} },
      { id: 'PR_P1_PD', type: 'PROBE', x: 40, y: 240, rotation: 0, props: {} },
      { id: 'PR_CHAIN', type: 'PROBE', x: 300, y: 200, rotation: 0, props: {} },
      { id: 'R_EQUAL_H', type: 'RESISTOR', x: 80, y: 300, rotation: 0, props: { ohms: 1000 } },
      { id: 'R_EQUAL_L', type: 'RESISTOR', x: 180, y: 300, rotation: 0, props: { ohms: 1000 } },
      { id: 'PR_X', type: 'PROBE', x: 300, y: 300, rotation: 0, props: {} },
    ],
    wires: [
      { id: 'w1', from: { comp: 'V1', pin: 'OUT' }, to: { comp: 'PR_H', pin: 'IN' }, points: [] },
      { id: 'w2', from: { comp: 'G1', pin: 'OUT' }, to: { comp: 'PR_L', pin: 'IN' }, points: [] },
      // P0.0 floating open-drain (Z)
      { id: 'w3', from: { comp: 'U1', pin: 'P0.0' }, to: { comp: 'PR_P0_Z', pin: 'IN' }, points: [] },
      // P0.1 with 10k pull-up (WH)
      { id: 'w4', from: { comp: 'U1', pin: 'P0.1' }, to: { comp: 'R_PU', pin: '2' }, points: [] },
      { id: 'w5', from: { comp: 'R_PU', pin: '1' }, to: { comp: 'V1', pin: 'OUT' }, points: [] },
      { id: 'w6', from: { comp: 'U1', pin: 'P0.1' }, to: { comp: 'PR_P0_PU', pin: 'IN' }, points: [] },
      // P1.0 quasi-bidi WH pulled down by 10k (< 50k internal) -> WL
      { id: 'w7', from: { comp: 'U1', pin: 'P1.0' }, to: { comp: 'R_PD', pin: '2' }, points: [] },
      { id: 'w8', from: { comp: 'R_PD', pin: '1' }, to: { comp: 'G1', pin: 'OUT' }, points: [] },
      { id: 'w9', from: { comp: 'U1', pin: 'P1.0' }, to: { comp: 'PR_P1_PD', pin: 'IN' }, points: [] },
      // Multi-hop resistor chain from VCC -> R_CH1 -> R_CH2 -> PR_CHAIN (WH)
      { id: 'w10', from: { comp: 'V1', pin: 'OUT' }, to: { comp: 'R_CH1', pin: '1' }, points: [] },
      { id: 'w11', from: { comp: 'R_CH1', pin: '2' }, to: { comp: 'R_CH2', pin: '1' }, points: [] },
      { id: 'w12', from: { comp: 'R_CH2', pin: '2' }, to: { comp: 'PR_CHAIN', pin: 'IN' }, points: [] },
      // Equal pull-up and pull-down -> X conflict
      { id: 'w13', from: { comp: 'V1', pin: 'OUT' }, to: { comp: 'R_EQUAL_H', pin: '1' }, points: [] },
      { id: 'w14', from: { comp: 'G1', pin: 'OUT' }, to: { comp: 'R_EQUAL_L', pin: '1' }, points: [] },
      { id: 'w15', from: { comp: 'R_EQUAL_H', pin: '2' }, to: { comp: 'R_EQUAL_L', pin: '2' }, points: [] },
      { id: 'w16', from: { comp: 'R_EQUAL_H', pin: '2' }, to: { comp: 'PR_X', pin: 'IN' }, points: [] },
    ],
  }

  const sch = new SchematicSimulator({ circuit })
  const snap = sch.getSnapshot()
  assert.equal(snap.compStates.PR_H.state, 'H')
  assert.equal(snap.compStates.PR_L.state, 'L')
  assert.equal(snap.compStates.PR_P0_Z.state, 'Z')
  assert.equal(snap.compStates.PR_P0_PU.state, 'WH')
  assert.equal(snap.compStates.PR_P1_PD.state, 'WL')
  assert.equal(snap.compStates.PR_CHAIN.state, 'WH')
  assert.equal(snap.compStates.PR_X.state, 'X')
  assert.ok(snap.erc.some((e) => e.code === 'FLOATING_P0_OUTPUT'))
  assert.ok(snap.erc.some((e) => e.code === 'SHORT_CIRCUIT'))

  // Driving P0.0 low resolves it strongly to L (clears FLOATING_P0_OUTPUT)
  sch.loadSource({ language: 'asm', file: 'p0.asm', source: 'MOV P0, #0xFE\nSJMP $' })
  const snapLow = sch.run().snapshot
  assert.equal(snapLow.compStates.PR_P0_Z.state, 'L')
  assert.equal(snapLow.erc.some((e) => e.code === 'FLOATING_P0_OUTPUT'), false)
})

test('demo/main.c on blink preset toggles LED D1 between on and off', async () => {
  const mainC = await readFile(DEMO_MAIN_C, 'utf8')
  const sch = new SchematicSimulator({ preset: 'blink' })
  const loaded = sch.loadSource({ source: mainC, language: 'c51', file: 'main.c' })
  assert.equal(loaded.ok, true, loaded.diagnostics.map((d) => d.message).join('\n'))

  const states = new Set()
  for (let i = 0; i < 40; i += 1) {
    const res = sch.run({ maxCycles: 50, maxSteps: 50, stopOnHaltLoop: false })
    states.add(res.snapshot.compStates.D1.on)
    if (states.size === 2) break
  }
  assert.deepEqual(Array.from(states).sort(), [false, true])
  assert.deepEqual(sch.getSnapshot().erc, [])
})

test('button_led preset: pressing K0 makes firmware read P3.2==0 and light D1', () => {
  const sch = new SchematicSimulator({ preset: 'button_led' })
  const loaded = sch.loadSource({
    language: 'c51',
    file: 'btn.c',
    source: [
      '#include <reg51.h>',
      'sbit LED = P1^0;',
      'sbit K0 = P3^2;',
      'void main(void) {',
      '  while (1) {',
      '    LED = K0;', // K0 pressed (0) -> LED=0 -> active-low D1 ON!
      '  }',
      '}',
    ].join('\n'),
  })
  assert.equal(loaded.ok, true, loaded.diagnostics.map((d) => d.message).join('\n'))

  const openSnap = sch.run({ maxCycles: 500, maxSteps: 500 }).snapshot
  assert.equal(openSnap.pinStates['U1.P3.2'], 'WH')
  assert.equal(openSnap.compStates.D1.on, false)

  sch.interact('K0', true)
  const pressedSnap = sch.run({ maxCycles: 500, maxSteps: 500 }).snapshot
  assert.equal(pressedSnap.pinStates['U1.P3.2'], 'L')
  assert.equal(pressedSnap.compStates.D1.on, true)

  sch.interact('K0', false)
  const relSnap = sch.run({ maxCycles: 500, maxSteps: 500 }).snapshot
  assert.equal(relSnap.pinStates['U1.P3.2'], 'WH')
  assert.equal(relSnap.compStates.D1.on, false)
})

test('lcd1602_demo renders text via P0+pullups and P2.0..2, bridges UART_TERM, and supports dynamic rewiring of E', () => {
  const lcdSrc = (ePinBit) => [
    '#include <reg51.h>',
    'sbit RS = P2^0;',
    'sbit RW = P2^1;',
    `sbit EN = P2^${ePinBit};`,
    'void pulse(void) { EN = 1; EN = 0; }',
    'void cmd(unsigned char c) { RS = 0; RW = 0; P0 = c; pulse(); }',
    'void putc_lcd(unsigned char d) { RS = 1; RW = 0; P0 = d; pulse(); }',
    'void puts_lcd(char *s) { while (*s) putc_lcd(*s++); }',
    'void main(void) {',
    '  EN = 0;',
    '  cmd(0x38); cmd(0x0C); cmd(0x06); cmd(0x01);',
    '  cmd(0x80); puts_lcd("Hello Netlist");',
    '  cmd(0xC0); puts_lcd("Line Two");',
    '  SCON = 0x50;',
    '  SBUF = \'O\'; while (!TI); TI = 0;',
    '  SBUF = \'K\'; while (!TI); TI = 0;',
    '  while (1);',
    '}',
  ].join('\n')

  const sch = new SchematicSimulator({ preset: 'lcd1602_demo' })
  assert.equal(sch.loadSource({ source: lcdSrc(2), language: 'c51', file: 'lcd.c' }).ok, true)
  const snap = sch.run({ maxCycles: 50_000, maxSteps: 20_000 }).snapshot
  assert.equal(snap.compStates.LCD1.lines[0], 'Hello Netlist   ')
  assert.equal(snap.compStates.LCD1.lines[1], 'Line Two        ')
  assert.equal(snap.compStates.TERM1.connected, true)
  assert.equal(snap.compStates.TERM1.txText, 'OK')
  assert.equal(snap.uart.txText, 'OK')
  assert.deepEqual(snap.erc, [])

  // Dynamically rewire LCD1.E from U1.P2.2 to U1.P2.3
  const rewired = JSON.parse(JSON.stringify(SCHEMATIC_PRESETS.lcd1602_demo))
  const eWire = rewired.wires.find((w) => w.id === 'w_e')
  eWire.from = { comp: 'U1', pin: 'P2.3' }
  sch.setCircuit(rewired)

  // Old firmware toggling P2.2 must NOT update LCD1 anymore
  sch.reset()
  const staleSnap = sch.run({ maxCycles: 50_000, maxSteps: 20_000 }).snapshot
  assert.equal(staleSnap.compStates.LCD1.lines[0], '                ')

  // Firmware toggling P2.3 MUST update LCD1 cleanly
  assert.equal(sch.loadSource({ source: lcdSrc(3), language: 'c51', file: 'lcd_p23.c' }).ok, true)
  const newSnap = sch.run({ maxCycles: 50_000, maxSteps: 20_000 }).snapshot
  assert.equal(newSnap.compStates.LCD1.lines[0], 'Hello Netlist   ')
  assert.equal(newSnap.compStates.LCD1.lines[1], 'Line Two        ')
})

test('SEG7 (CC & CA), BUZZER, PROBE, SWITCH, and ERC checks (SHORT_CIRCUIT, LED_REVERSED, DANGLING_WIRE)', () => {
  const circuit = {
    version: 1,
    name: 'misc_parts',
    components: [
      { id: 'V1', type: 'VCC', x: 0, y: 0, rotation: 0, props: {} },
      { id: 'G1', type: 'GND', x: 0, y: 120, rotation: 0, props: {} },
      { id: 'SW1', type: 'SWITCH', x: 80, y: 0, rotation: 0, props: { active: false } },
      { id: 'BZ1', type: 'BUZZER', x: 200, y: 0, rotation: 0, props: {} },
      { id: 'PR1', type: 'PROBE', x: 200, y: 80, rotation: 0, props: {} },
      { id: 'D_REV', type: 'LED', x: 200, y: 140, rotation: 0, props: { color: 'amber' } },
      { id: 'DS_CC', type: 'SEG7', x: 400, y: 0, rotation: 0, props: { common: 'commonCathode' } },
      { id: 'DS_CA', type: 'SEG7', x: 600, y: 0, rotation: 0, props: { common: 'commonAnode' } },
    ],
    wires: [
      // Switch gates VCC into buzzer + probe
      { id: 'w1', from: { comp: 'V1', pin: 'OUT' }, to: { comp: 'SW1', pin: '1' }, points: [] },
      { id: 'w2', from: { comp: 'SW1', pin: '2' }, to: { comp: 'BZ1', pin: '+' }, points: [] },
      { id: 'w3', from: { comp: 'BZ1', pin: '-' }, to: { comp: 'G1', pin: 'OUT' }, points: [] },
      { id: 'w4', from: { comp: 'SW1', pin: '2' }, to: { comp: 'PR1', pin: 'IN' }, points: [] },
      // Reverse-biased LED: A -> GND, K -> VCC
      { id: 'w5', from: { comp: 'D_REV', pin: 'A' }, to: { comp: 'G1', pin: 'OUT' }, points: [] },
      { id: 'w6', from: { comp: 'D_REV', pin: 'K' }, to: { comp: 'V1', pin: 'OUT' }, points: [] },
      // Common-cathode SEG7 showing '1' (b, c high; COM low)
      { id: 'w7', from: { comp: 'DS_CC', pin: 'COM' }, to: { comp: 'G1', pin: 'OUT' }, points: [] },
      { id: 'w8', from: { comp: 'DS_CC', pin: 'b' }, to: { comp: 'V1', pin: 'OUT' }, points: [] },
      { id: 'w9', from: { comp: 'DS_CC', pin: 'c' }, to: { comp: 'V1', pin: 'OUT' }, points: [] },
      // Common-anode SEG7 showing '1' (b, c low; COM high)
      { id: 'w10', from: { comp: 'DS_CA', pin: 'COM' }, to: { comp: 'V1', pin: 'OUT' }, points: [] },
      { id: 'w11', from: { comp: 'DS_CA', pin: 'b' }, to: { comp: 'G1', pin: 'OUT' }, points: [] },
      { id: 'w12', from: { comp: 'DS_CA', pin: 'c' }, to: { comp: 'G1', pin: 'OUT' }, points: [] },
      // Dangling wire
      { id: 'w_bad', from: { comp: 'V1', pin: 'OUT' }, to: { comp: 'NO_SUCH', pin: 'X' }, points: [] },
    ],
  }

  const sch = new SchematicSimulator({ circuit })
  let snap = sch.getSnapshot()
  assert.equal(snap.compStates.BZ1.on, false)
  assert.equal(snap.compStates.PR1.state, 'Z')
  assert.equal(snap.compStates.D_REV.reversed, true)
  assert.equal(snap.compStates.D_REV.on, false)
  assert.equal(snap.compStates.DS_CC.char, '1')
  assert.equal(snap.compStates.DS_CA.char, '1')
  assert.ok(snap.erc.some((e) => e.code === 'LED_REVERSED'))
  assert.ok(snap.erc.some((e) => e.code === 'DANGLING_WIRE'))

  // Toggle SW1 closed -> buzzer turns on, probe reads H
  snap = sch.interact('SW1', true)
  assert.equal(snap.compStates.BZ1.on, true)
  assert.equal(snap.compStates.PR1.state, 'H')
  assert.equal(snap.compStates.PR1.level, 1)

  // Add direct short VCC -> GND via addWire -> SHORT_CIRCUIT
  snap = sch.addWire({ comp: 'V1', pin: 'OUT' }, { comp: 'G1', pin: 'OUT' })
  assert.ok(snap.erc.some((e) => e.code === 'SHORT_CIRCUIT' && e.severity === 'error'))
  assert.equal(snap.wireStates[snap.circuit.wires[snap.circuit.wires.length - 1].id], 'X')

  // Non-interactive component throws
  assert.throws(() => sch.interact('D_REV', true), /not interactive/)
})

test('UART send/clear, step, breakpoints, and error handling preserve loaded ROM', () => {
  const sch = new SchematicSimulator({ preset: 'blink' })
  const loaded = sch.loadSource({
    language: 'asm',
    file: 'bp.asm',
    source: [
      'ORG 0x0000',
      'MOV P1, #0xFE',
      'MOV P1, #0xFF',
      'SJMP $',
    ].join('\n'),
  })
  assert.equal(loaded.ok, true)

  const s1 = sch.step(1)
  assert.equal(s1.steps, 1)
  assert.equal(s1.snapshot.compStates.D1.on, true)

  sch.sendUart('Hi')
  assert.equal(sch.getSnapshot().uart.rxText, 'Hi')
  assert.equal(sch.clearUart().uart.rxText, '')

  assert.equal(sch.loadSource({ source: 'bad', language: 'python' }).ok, false)
  assert.equal(sch.loadHex('INVALID').ok, false)
  assert.equal(sch.getSnapshot().meta.file, 'bp.asm')
})

test('JUNCTION T-junction propagates H/L/WH/X, tracks degree, omits FLOATING_P0_OUTPUT alone, and preserves wire.manual', () => {
  const circuit = {
    version: 1,
    name: 'junction_test',
    components: [
      { id: 'U1', type: 'AT89C51', x: 240, y: 80, rotation: 0, props: {} },
      { id: 'V1', type: 'VCC', x: 40, y: 20, rotation: 0, props: {} },
      { id: 'G1', type: 'GND', x: 160, y: 540, rotation: 0, props: {} },
      { id: 'J_LED', type: 'JUNCTION', x: 200, y: 120, rotation: 0, props: {} },
      { id: 'J_VCC', type: 'JUNCTION', x: 60, y: 80, rotation: 0, props: {} },
      { id: 'J_P0', type: 'JUNCTION', x: 520, y: 160, rotation: 0, props: {} },
      { id: 'D1', type: 'LED', x: 120, y: 100, rotation: 0, props: { color: 'red' } },
      { id: 'D2', type: 'LED', x: 120, y: 160, rotation: 0, props: { color: 'green' } },
      { id: 'R1', type: 'RESISTOR', x: 20, y: 100, rotation: 0, props: { ohms: 330 } },
      { id: 'R2', type: 'RESISTOR', x: 20, y: 160, rotation: 0, props: { ohms: 330 } },
    ],
    wires: [
      { id: 'w_p1', from: { comp: 'U1', pin: 'P1.0' }, to: { comp: 'J_LED', pin: 'J' }, points: [], manual: true },
      { id: 'w_d1', from: { comp: 'J_LED', pin: 'J' }, to: { comp: 'D1', pin: 'K' }, points: [] },
      { id: 'w_d2', from: { comp: 'J_LED', pin: 'J' }, to: { comp: 'D2', pin: 'K' }, points: [{ x: 200, y: 120 }, { x: 200, y: 180 }], manual: true },
      { id: 'w_v', from: { comp: 'V1', pin: 'OUT' }, to: { comp: 'J_VCC', pin: 'J' }, points: [] },
      { id: 'w_r1', from: { comp: 'J_VCC', pin: 'J' }, to: { comp: 'R1', pin: '1' }, points: [] },
      { id: 'w_r2', from: { comp: 'J_VCC', pin: 'J' }, to: { comp: 'R2', pin: '1' }, points: [] },
      { id: 'w_a1', from: { comp: 'R1', pin: '2' }, to: { comp: 'D1', pin: 'A' }, points: [] },
      { id: 'w_a2', from: { comp: 'R2', pin: '2' }, to: { comp: 'D2', pin: 'A' }, points: [] },
      { id: 'w_gnd', from: { comp: 'U1', pin: 'GND' }, to: { comp: 'G1', pin: 'OUT' }, points: [] },
      // P0.0 connected ONLY to a JUNCTION must NOT emit FLOATING_P0_OUTPUT
      { id: 'w_p0j', from: { comp: 'U1', pin: 'P0.0' }, to: { comp: 'J_P0', pin: 'J' }, points: [] },
    ],
  }

  const sch = new SchematicSimulator({ circuit })
  let snap = sch.getSnapshot()
  assert.deepEqual(snap.erc, [])
  assert.equal(snap.compStates.J_LED.state, 'WH')
  assert.equal(snap.compStates.J_LED.degree, 3)
  assert.equal(snap.compStates.J_VCC.state, 'H')
  assert.equal(snap.compStates.J_VCC.degree, 3)
  assert.equal(snap.compStates.J_P0.state, 'Z')
  assert.equal(snap.compStates.J_P0.degree, 1)
  assert.equal(snap.compStates.D1.on, false)
  assert.equal(snap.compStates.D2.on, false)

  // Verify wire.manual preservation (omitted when false/unset)
  const wP1 = snap.circuit.wires.find((w) => w.id === 'w_p1')
  const wD1 = snap.circuit.wires.find((w) => w.id === 'w_d1')
  assert.equal(wP1.manual, true)
  assert.equal('manual' in wD1, false)

  // Driving P1.0 low pulls J_LED to L and lights both D1 and D2
  sch.loadSource({ language: 'asm', file: 'both.asm', source: 'MOV P1, #0xFE\nSJMP $' })
  snap = sch.run().snapshot
  assert.equal(snap.compStates.J_LED.state, 'L')
  assert.equal(snap.compStates.D1.on, true)
  assert.equal(snap.compStates.D2.on, true)

  // Shorting J_LED to J_VCC propagates X conflict across the junctions
  snap = sch.addWire({ comp: 'J_LED', pin: 'J' }, { comp: 'J_VCC', pin: 'J' }, [], { manual: true })
  assert.equal(snap.compStates.J_LED.state, 'X')
  assert.equal(snap.compStates.J_VCC.state, 'X')
  assert.equal(snap.circuit.wires[snap.circuit.wires.length - 1].manual, true)
  assert.ok(snap.erc.some((e) => e.code === 'SHORT_CIRCUIT'))
})

test('splitWireWithJunction splits a wire cleanly into 2 wires + JUNCTION and preserves electrical behavior', () => {
  const sch = new SchematicSimulator({ preset: 'blink' })
  // Attach manual polyline to w1 (U1.P1.0 (240,120) -> D1.K (200,120))
  const c = sch.getSnapshot().circuit
  const w1 = c.wires.find((w) => w.id === 'w1')
  w1.points = [{ x: 240, y: 120 }, { x: 220, y: 120 }, { x: 200, y: 120 }]
  w1.manual = true
  sch.setCircuit(c)

  const split = sch.splitWireWithJunction('w1', 219, 121)
  assert.equal(split.junctionId, 'J1')
  assert.equal(split.wireIds.length, 2)
  assert.equal(split.snapshot.circuit.wires.some((w) => w.id === 'w1'), false)

  const j = split.snapshot.circuit.components.find((comp) => comp.id === 'J1')
  assert.ok(j)
  assert.equal(j.type, 'JUNCTION')
  assert.equal(j.x, 220)
  assert.equal(j.y, 120)

  const sW1 = split.snapshot.circuit.wires.find((w) => w.id === split.wireIds[0])
  const sW2 = split.snapshot.circuit.wires.find((w) => w.id === split.wireIds[1])
  assert.deepEqual(sW1.from, { comp: 'U1', pin: 'P1.0' })
  assert.deepEqual(sW1.to, { comp: 'J1', pin: 'J' })
  assert.deepEqual(sW1.points, [{ x: 240, y: 120 }, { x: 220, y: 120 }])
  assert.equal(sW1.manual, true)
  assert.deepEqual(sW2.from, { comp: 'J1', pin: 'J' })
  assert.deepEqual(sW2.to, { comp: 'D1', pin: 'K' })
  assert.deepEqual(sW2.points, [{ x: 220, y: 120 }, { x: 200, y: 120 }])
  assert.equal(sW2.manual, true)
  assert.equal(split.snapshot.compStates.J1.degree, 2)
  assert.deepEqual(split.snapshot.erc, [])

  // Electrical behavior identical: P1.0=0 still turns D1 on through J1
  sch.loadSource({ language: 'asm', file: 'j_blink.asm', source: 'MOV P1, #0xFE\nSJMP $' })
  const runSnap = sch.run().snapshot
  assert.equal(runSnap.compStates.J1.state, 'L')
  assert.equal(runSnap.compStates.D1.on, true)
  assert.throws(() => sch.splitWireWithJunction('no_such_wire', 0, 0), /Wire not found/)
})
