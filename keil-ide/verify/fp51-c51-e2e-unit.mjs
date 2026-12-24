#!/usr/bin/env node
/**
 * End-to-end tests for clean-room C51 compiler (`fp51/c51.mjs`, `fp51/c51-codegen.mjs`),
 * barrel export (`fp51/index.mjs`), and Fixpoint compiler adapter (`keil-fp51.mjs` + `keil-compiler.mjs`).
 *
 * Pure Node ESM, zero external deps. Compiles C51 -> ASM -> Intel HEX and executes
 * every generated HEX inside `Mcs51Simulator`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Mcs51Simulator, compileC51 } from '../../fp51/index.mjs'
import { buildWithFp51, discoverFp51 } from '../../keil-fp51.mjs'
import {
  COMPILER_ADAPTERS,
  compileProject,
  getCompilerAdapter,
  inspectAllCompilers,
} from '../../keil-compiler.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..')

function compileAndRun(source, simOptions = {}, runOptions = {}, compileOptions = {}) {
  const compiled = compileC51(source, compileOptions)
  assert.equal(
    compiled.ok,
    true,
    `compileC51 failed:\n${JSON.stringify(compiled.diagnostics, null, 2)}\n--- ASM ---\n${compiled.asm}`,
  )
  assert.ok(compiled.hex.includes(':00000001FF'), 'Intel HEX missing EOF record')
  const sim = new Mcs51Simulator(simOptions)
  sim.loadHex(compiled.hex)
  const runResult = sim.run({ maxSteps: 200_000, maxCycles: 500_000, stopOnHaltLoop: true, ...runOptions })
  return { compiled, sim, runResult }
}

const readX16 = (sim, addr) => (sim.readXdata(addr) << 8) | sim.readXdata(addr + 1)

test('demo/main.c compiles cleanly and toggles P1 between 0xFE and 0xFF', async () => {
  const demoSource = await readFile(join(repoRoot, 'demo', 'main.c'), 'utf8')
  const p1Writes = []
  const { compiled, sim } = compileAndRun(
    demoSource,
    {
      onPortWrite(port, value) {
        if (port === 1) p1Writes.push(value)
      },
    },
    { maxSteps: 80_000, maxCycles: 200_000, stopOnHaltLoop: false },
    { file: 'demo/main.c' },
  )

  assert.ok(compiled.bytes.length > 0)
  assert.ok(p1Writes.length >= 4, `expected at least 4 P1 writes, got ${JSON.stringify(p1Writes)}`)
  assert.equal(p1Writes[0], 0xfe, 'apply_config() must set P1 = cfg.mode (0xFE)')
  assert.ok(p1Writes.every((v) => v === 0xfe || v === 0xff), `unexpected P1 values: ${p1Writes}`)
  assert.ok(p1Writes.includes(0xfe) && p1Writes.includes(0xff), 'P1 must toggle between 0xFE and 0xFF')
  assert.ok(p1Writes.some((v, i) => i > 0 && v !== p1Writes[i - 1]), 'P1 must transition value')
  assert.ok(sim.steps > 1000)
})

test('16-bit arithmetic, signed vs unsigned compare, and control flow (for/while/do-while/switch)', () => {
  const src = `
#include <reg51.h>

unsigned int xdata res[16];

void main(void)
{
    unsigned int a = 1000;
    unsigned int b = 300;
    int s1 = -10;
    int s2 = 3;
    unsigned int u1 = 40000;
    unsigned int i;
    unsigned int sum = 0;

    res[0] = a + b;            // 1300
    res[1] = a - b;            // 700
    res[2] = 123 * 45;         // 5535
    res[3] = 5535 / 45;        // 123
    res[4] = 1000 % 300;       // 100
    res[5] = 0x0015 << 4;      // 0x0150 (336)
    res[6] = 0x0840 >> 3;      // 0x0108 (264)
    res[7] = (unsigned int)(s1 / s2);     // -3 (0xFFFD)
    res[8] = (unsigned int)(s1 % s2);     // -1 (0xFFFF)
    res[9] = (s1 < s2) ? 1 : 0;           // signed: 1
    res[10] = (u1 > 30000) ? 1 : 0;       // unsigned: 1

    // for + continue
    for (i = 0; i < 6; i++) {
        if (i == 3) continue;
        sum += i;              // 0+1+2+4+5 = 12
    }
    res[11] = sum;

    // while + break
    i = 0;
    sum = 0;
    while (1) {
        if (i >= 5) break;
        sum += 10;
        i++;
    }
    res[12] = sum;             // 50

    // do-while (runs once even when false)
    i = 9;
    sum = 0;
    do {
        sum += 7;
    } while (i < 5);
    res[13] = sum;             // 7

    // switch with break and default
    for (i = 0; i < 3; i++) {
        switch (i) {
            case 0: res[14] += 1; break;
            case 1: res[14] += 10; break;
            default: res[14] += 100; break;
        }
    }
    // res[14] = 111

    // short-circuit && / ||
    sum = 0;
    if (0 && (++sum)) {}
    if (1 || (++sum)) {}
    res[15] = sum;             // 0 (must have short-circuited)

    P1 = (unsigned char)(res[14] & 0xFF);
}
`
  const { sim, runResult } = compileAndRun(src)
  assert.equal(runResult.reason, 'halt-loop')
  assert.equal(readX16(sim, 0), 1300)
  assert.equal(readX16(sim, 2), 700)
  assert.equal(readX16(sim, 4), 5535)
  assert.equal(readX16(sim, 6), 123)
  assert.equal(readX16(sim, 8), 100)
  assert.equal(readX16(sim, 10), 0x0150)
  assert.equal(readX16(sim, 12), 0x0108)
  assert.equal(readX16(sim, 14), 0xfffd)
  assert.equal(readX16(sim, 16), 0xffff)
  assert.equal(readX16(sim, 18), 1)
  assert.equal(readX16(sim, 20), 1)
  assert.equal(readX16(sim, 22), 12)
  assert.equal(readX16(sim, 24), 50)
  assert.equal(readX16(sim, 26), 7)
  assert.equal(readX16(sim, 28), 111)
  assert.equal(readX16(sim, 30), 0)
  assert.equal(sim.readSfr(0x90, true), 111)
})

test('struct read/write, pointer arrow access, and global passing', () => {
  const src = `
#include <reg51.h>

struct Config {
    unsigned char mode;
    unsigned int period;
};

struct Config gcfg;

void update_cfg(struct Config *p, unsigned char m, unsigned int per)
{
    p->mode = m;
    p->period = per;
}

void apply_cfg(void)
{
    P1 = gcfg.mode;
    P2 = (unsigned char)(gcfg.period >> 8);
    P3 = (unsigned char)(gcfg.period & 0xFF);
}

void main(void)
{
    gcfg.mode = 0x5A;
    gcfg.period = 0x1234;
    apply_cfg();
    update_cfg(&gcfg, 0xA5, 0x4567);
    apply_cfg();
}
`
  const p1 = []
  const { sim, runResult } = compileAndRun(src, {
    onPortWrite(port, value) {
      if (port === 1) p1.push(value)
    },
  })
  assert.equal(runResult.reason, 'halt-loop')
  assert.deepEqual(p1, [0x5a, 0xa5])
  assert.equal(sim.readSfr(0x90, true), 0xa5)
  assert.equal(sim.readSfr(0xa0, true), 0x45)
  assert.equal(sim.readSfr(0xb0, true), 0x67)
})

test('multi-arg function call with unsigned int return value and nested calls', () => {
  const src = `
#include <reg51.h>

unsigned int combine(unsigned int a, unsigned char b, unsigned int c)
{
    return (a * b) + c;
}

unsigned int add16(unsigned int x, unsigned int y)
{
    return x + y;
}

void main(void)
{
    unsigned int r;
    r = add16(combine(100, 3, 50), combine(20, 4, 5)); // 350 + 85 = 435 (0x01B3)
    P2 = (unsigned char)(r >> 8);
    P1 = (unsigned char)(r & 0xFF);
}
`
  const { sim, runResult } = compileAndRun(src)
  assert.equal(runResult.reason, 'halt-loop')
  assert.equal((sim.readSfr(0xa0, true) << 8) | sim.readSfr(0x90, true), 435)
})

test('sbit LED = P1^0 toggles P1.0 cleanly and preserves other P1 bits', () => {
  const src = `
#include <reg51.h>

sbit LED = P1^0;

void main(void)
{
    P1 = 0xAA;
    LED = 1;
    LED = 0;
    LED = !LED;
    LED = !LED;
}
`
  const p1 = []
  const { runResult } = compileAndRun(src, {
    onPortWrite(port, value) {
      if (port === 1) p1.push(value)
    },
  })
  assert.equal(runResult.reason, 'halt-loop')
  assert.deepEqual(p1, [0xaa, 0xab, 0xaa, 0xab, 0xaa])
})

test('Timer 0 interrupt 1 ISR increments counter and updates P2', () => {
  const src = `
#include <reg51.h>

unsigned char ticks = 0;

void timer0_isr(void) interrupt 1
{
    TH0 = 0xFE;
    TL0 = 0x00;
    ticks++;
    P2 = ticks;
}

void main(void)
{
    P2 = 0;
    TMOD = 0x01;
    TH0 = 0xFE;
    TL0 = 0x00;
    ET0 = 1;
    EA = 1;
    TR0 = 1;
    while (ticks < 3) {
        P1 = ticks;
    }
    TR0 = 0;
}
`
  const { sim, runResult } = compileAndRun(src, {}, { maxSteps: 10_000, maxCycles: 20_000 })
  assert.equal(runResult.reason, 'halt-loop')
  assert.equal(sim.readSfr(0xa0, true), 3)
})

test('Timer 0 interrupt 1 using 1 preserves main registers across bank switch', () => {
  const src = `
#include <reg51.h>

unsigned char hits = 0;

void t0_bank1(void) interrupt 1 using 1
{
    TH0 = 0xFE;
    TL0 = 0x00;
    hits++;
}

void main(void)
{
    unsigned int acc_sum = 0;
    TMOD = 0x01;
    TH0 = 0xFE;
    TL0 = 0x00;
    ET0 = 1;
    EA = 1;
    TR0 = 1;
    while (hits < 2) {
        acc_sum += 1;
    }
    TR0 = 0;
    P2 = hits;
    P1 = (acc_sum > 0) ? 0x01 : 0x00;
}
`
  const { sim, runResult } = compileAndRun(src, {}, { maxSteps: 10_000, maxCycles: 20_000 })
  assert.equal(runResult.reason, 'halt-loop')
  assert.equal(sim.readSfr(0xa0, true), 2)
  assert.equal(sim.readSfr(0x90, true), 1)
})

test('UART transmit writes "OK!" to SBUF via generic char * pointer from CODE ROM', () => {
  const src = `
#include <reg51.h>

void send_char(unsigned char ch)
{
    SBUF = ch;
    while (!TI);
    TI = 0;
}

void send_str(char *s)
{
    while (*s) {
        send_char(*s++);
    }
}

void main(void)
{
    SCON = 0x50;
    send_str("OK!");
}
`
  const tx = []
  const { runResult } = compileAndRun(src, {
    onSerialTx(b) {
      tx.push(b)
    },
  })
  assert.equal(runResult.reason, 'halt-loop')
  assert.equal(String.fromCharCode(...tx), 'OK!')
})

test('<intrins.h> intrinsics (_nop_, _crol_, _cror_) execute accurately', () => {
  const src = `
#include <reg51.h>
#include <intrins.h>

void main(void)
{
    unsigned char v = 0x81;
    _nop_();
    P1 = _crol_(v, 1); // 0x03
    P2 = _cror_(v, 1); // 0xC0
}
`
  const { sim, runResult } = compileAndRun(src)
  assert.equal(runResult.reason, 'halt-loop')
  assert.equal(sim.readSfr(0x90, true), 0x03)
  assert.equal(sim.readSfr(0xa0, true), 0xc0)
})

test('keil-fp51.mjs and keil-compiler.mjs adapter contract, auto fallback, and demo/led.uvproj build', async () => {
  const disc = await discoverFp51()
  assert.equal(disc.status, 'ok')
  assert.equal(disc.available, true)
  assert.equal(disc.source, 'builtin')

  assert.ok(COMPILER_ADAPTERS.fp51)
  assert.equal(getCompilerAdapter('FP51')?.id, 'fp51')

  const noToolsRun = async () => {
    throw new Error('no external tools')
  }
  const inspected = await inspectAllCompilers(noToolsRun, { sdccPath: join(tmpdir(), 'missing-sdcc.exe') })
  assert.equal(inspected.fp51.available, true)
  assert.equal(inspected.fp51.status, 'ok')

  const tempOut = await mkdtemp(join(tmpdir(), 'fp51-adapter-'))
  try {
    // Build demo/led.uvproj with output redirected to tempOut (so demo/Objects/ is untouched)
    const uvprojPath = join(repoRoot, 'demo', 'led.uvproj')
    const built = await compileProject(noToolsRun, {
      compiler: 'auto',
      project: uvprojPath,
      outputDir: tempOut,
      sdccPath: join(tempOut, 'nonexistent-sdcc.exe'),
      uv4Path: join(tempOut, 'nonexistent-uv4.exe'),
    })
    assert.equal(built.ok, true)
    assert.equal(built.exitCode, 0)
    assert.equal(built.compiler, 'fp51')
    assert.equal(built.status, 'ok')
    assert.deepEqual(built.skipped, ['STARTUP.A51'])
    assert.deepEqual(built.translated, ['main.c'])
    assert.equal(built.errorCount, 0)
    assert.ok(built.programSize.startsWith('Program Size:'))
    assert.equal(built.hexPath, join(tempOut, 'led.hex'))
    assert.ok((await stat(built.hexPath)).isFile())
    assert.ok((await stat(built.listingPath)).isFile())
    assert.ok((await stat(built.mapPath)).isFile())

    const hexText = await readFile(built.hexPath, 'utf8')
    const sim = new Mcs51Simulator()
    sim.loadHex(hexText)
    const res = sim.run({ maxSteps: 20_000, maxCycles: 50_000 })
    assert.ok(res.steps > 100)

    // Standalone .asm file support
    const asmPath = join(tempOut, 'blink.asm')
    await writeFile(asmPath, 'ORG 0x0000\nMOV P1, #0x55\nSJMP $\nEND\n', 'utf8')
    const asmBuilt = await buildWithFp51(noToolsRun, { project: asmPath, outputDir: tempOut })
    assert.equal(asmBuilt.ok, true)
    assert.equal(asmBuilt.translated[0], 'blink.asm')
    assert.ok((await stat(asmBuilt.hexPath)).isFile())

    // Clean mode
    const cleaned = await buildWithFp51(noToolsRun, { project: asmPath, outputDir: tempOut, mode: 'clean' })
    assert.equal(cleaned.ok, true)
    assert.equal(cleaned.mode, 'clean')
  } finally {
    await rm(tempOut, { recursive: true, force: true })
  }
})

test('invalid C51 source produces clean diagnostics without throwing', () => {
  const res = compileC51('void main(void) { int x = ; }', { file: 'bad.c' })
  assert.equal(res.ok, false)
  assert.ok(res.diagnostics.length > 0)
  assert.ok(res.diagnostics.some((d) => d.severity === 'error'))
  assert.equal(res.hex, '')
  assert.equal(res.bytes.length, 0)
})
