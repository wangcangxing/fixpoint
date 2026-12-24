#!/usr/bin/env node
/**
 * Differential verification: clean-room `fp51` (`compileC51`) vs local Keil C51 (`UV4.exe`).
 *
 * Compiles the exact same C51 programs with BOTH `fp51` and Keil `UV4.exe` (inside
 * temporary directories, never modifying `demo/Objects/`), executes both resulting
 * Intel HEX images inside `Mcs51Simulator`, and asserts identical observable outputs
 * (port write sequences / final port values / UART TX bytes).
 *
 * If Keil `UV4.exe` is not installed (e.g. headless CI), the Keil comparison skips
 * gracefully with an explicit notice while `fp51` execution is still verified.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildProject, makeNodeRunner, resolveUv4 } from '../../keil-core.mjs'
import { c51ProjectXml } from '../../keil-project.mjs'
import { Mcs51Simulator, compileC51 } from '../../fp51/index.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..')
const run = makeNodeRunner()
const uv4Info = await resolveUv4(run).catch(() => ({ uv4: undefined, tried: [] }))
const HAS_KEIL = Boolean(uv4Info?.uv4)

if (!HAS_KEIL) {
  console.log('# [fp51-diff-unit] Keil UV4.exe not found; running fp51 side only and skipping Keil comparison.')
} else {
  console.log(`# [fp51-diff-unit] Differential check enabled with Keil UV4: ${uv4Info.uv4} (${uv4Info.source})`)
}

function dedupeConsecutive(arr) {
  const out = []
  for (const v of arr) {
    if (out.length === 0 || out[out.length - 1] !== v) out.push(v)
  }
  return out
}

async function compileWithKeil(source, stem) {
  const dir = await mkdtemp(join(tmpdir(), `fp51-diff-${stem}-`))
  try {
    const mainC = join(dir, 'main.c')
    const uvproj = join(dir, `${stem}.uvproj`)
    await writeFile(mainC, source, 'utf8')
    await writeFile(
      uvproj,
      c51ProjectXml({
        outputName: stem,
        files: [{ name: 'main.c', fileType: 1 }],
      }),
      'utf8',
    )
    const build = await buildProject(run, {
      project: uvproj,
      mode: 'rebuild',
      uv4Path: uv4Info.uv4,
    })
    assert.ok(
      build.exitCode === 0 || build.exitCode === 1,
      `Keil build failed for ${stem} (exit ${build.exitCode}):\n${build.log}`,
    )
    const hexPath = join(dir, 'Objects', `${stem}.hex`)
    return await readFile(hexPath, 'utf8')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function runHex(hexText, runOptions = {}) {
  const ports = { p0: [], p1: [], p2: [], p3: [] }
  const tx = []
  const sim = new Mcs51Simulator({
    onPortWrite(port, value) {
      if (port === 0) ports.p0.push(value)
      else if (port === 1) ports.p1.push(value)
      else if (port === 2) ports.p2.push(value)
      else if (port === 3) ports.p3.push(value)
    },
    onSerialTx(b) {
      tx.push(b)
    },
  })
  sim.loadHex(hexText)
  const result = sim.run({ maxSteps: 100_000, maxCycles: 200_000, stopOnHaltLoop: true, ...runOptions })
  return {
    result,
    ports,
    tx,
    txText: String.fromCharCode(...tx),
    p0: sim.readSfr(0x80, true),
    p1: sim.readSfr(0x90, true),
    p2: sim.readSfr(0xa0, true),
    p3: sim.readSfr(0xb0, true),
  }
}

async function runDifferential(stem, source, runOptions, checkFn) {
  const fp = compileC51(source, { file: `${stem}.c` })
  assert.equal(fp.ok, true, `fp51 compile failed for ${stem}: ${JSON.stringify(fp.diagnostics)}`)
  const fpRun = runHex(fp.hex, runOptions)

  if (!HAS_KEIL) {
    checkFn(fpRun, null)
    return
  }

  const keilHex = await compileWithKeil(source, stem)
  const keilRun = runHex(keilHex, runOptions)
  checkFn(fpRun, keilRun)
}

test('diff 1: demo/main.c toggles P1 between 0xFE and 0xFF identically', async () => {
  const source = await readFile(join(repoRoot, 'demo', 'main.c'), 'utf8')
  await runDifferential(
    'demo_main',
    source,
    { maxSteps: 80_000, maxCycles: 200_000, stopOnHaltLoop: false },
    (fpRun, keilRun) => {
      const fpSeq = dedupeConsecutive(fpRun.ports.p1)
      assert.ok(fpSeq.length >= 2, `fp51 P1 transitions too short: ${JSON.stringify(fpSeq)}`)
      assert.equal(fpSeq[0], 0xfe)
      assert.ok(fpSeq.every((v) => v === 0xfe || v === 0xff))
      if (keilRun) {
        const keilSeq = dedupeConsecutive(keilRun.ports.p1)
        const n = Math.min(fpSeq.length, keilSeq.length, 6)
        assert.ok(n >= 2, `Keil P1 transitions too short: ${JSON.stringify(keilSeq)}`)
        assert.deepEqual(fpSeq.slice(0, n), keilSeq.slice(0, n))
      }
    },
  )
})

test('diff 2: 16-bit arithmetic (+, -, *, /, %, <<, >>) and signed vs unsigned compare', async () => {
  const source = `
#include <reg51.h>

unsigned int fold_results(void)
{
    unsigned int a;
    unsigned int b;
    unsigned int acc;
    int s1;
    int s2;
    unsigned int u1;

    a = 1000;
    b = 300;
    s1 = -10;
    s2 = 3;
    u1 = 40000;

    acc = 0;
    acc += (a + b);            /* 1300 */
    acc += (a - b);            /* +700 = 2000 */
    acc += (123 * 45);         /* +5535 = 7535 */
    acc += (5535 / 45);        /* +123 = 7658 */
    acc += (1000 % 300);       /* +100 = 7758 */
    acc += (0x0015 << 4);      /* +336 = 8094 */
    acc += (0x0840 >> 3);      /* +264 = 8358 */
    acc += (unsigned int)(s1 / s2); /* +(-3) = 8355 */
    acc += (unsigned int)(s1 % s2); /* +(-1) = 8354 */
    if (s1 < s2) acc += 100;   /* +100 = 8454 */
    if (u1 > 30000) acc += 50; /* +50 = 8504 (0x2138) */
    return acc;
}

void main(void)
{
    unsigned int r;
    r = fold_results();
    P2 = (unsigned char)(r >> 8);
    P1 = (unsigned char)(r & 0xFF);
    while (1) {}
}
`
  await runDifferential(
    'arith16',
    source,
    { maxSteps: 20_000, maxCycles: 50_000, stopOnHaltLoop: false },
    (fpRun, keilRun) => {
      assert.equal((fpRun.p2 << 8) | fpRun.p1, 8504)
      if (keilRun) {
        assert.equal((keilRun.p2 << 8) | keilRun.p1, 8504)
        assert.equal(fpRun.p2, keilRun.p2)
        assert.equal(fpRun.p1, keilRun.p1)
      }
    },
  )
})

test('diff 3: struct and pointer (->) read/write match Keil', async () => {
  const source = `
#include <reg51.h>

struct LedCfg {
    unsigned char mode;
    unsigned int period;
};

struct LedCfg gcfg;

void set_cfg(struct LedCfg *p, unsigned char m, unsigned int per)
{
    p->mode = m;
    p->period = per;
}

void main(void)
{
    gcfg.mode = 0x5A;
    gcfg.period = 0x1234;
    P1 = gcfg.mode;
    set_cfg(&gcfg, 0xA5, 0x4321);
    P1 = gcfg.mode;
    P2 = (unsigned char)(gcfg.period >> 8);
    P3 = (unsigned char)(gcfg.period & 0xFF);
    while (1) {}
}
`
  await runDifferential(
    'struct_ptr',
    source,
    { maxSteps: 20_000, maxCycles: 50_000, stopOnHaltLoop: false },
    (fpRun, keilRun) => {
      assert.deepEqual(dedupeConsecutive(fpRun.ports.p1), [0x5a, 0xa5])
      assert.equal(fpRun.p2, 0x43)
      assert.equal(fpRun.p3, 0x21)
      if (keilRun) {
        assert.deepEqual(dedupeConsecutive(fpRun.ports.p1), dedupeConsecutive(keilRun.ports.p1))
        assert.equal(fpRun.p2, keilRun.p2)
        assert.equal(fpRun.p3, keilRun.p3)
      }
    },
  )
})

test('diff 4: multi-arg function call returning unsigned int matches Keil', async () => {
  const source = `
#include <reg51.h>

unsigned int calc(unsigned int a, unsigned char b, unsigned int c)
{
    return (a * b) + c;
}

void main(void)
{
    unsigned int v;
    v = calc(250, 5, calc(12, 3, 4));
    P2 = (unsigned char)(v >> 8);
    P1 = (unsigned char)(v & 0xFF);
    while (1) {}
}
`
  await runDifferential(
    'multiarg',
    source,
    { maxSteps: 20_000, maxCycles: 50_000, stopOnHaltLoop: false },
    (fpRun, keilRun) => {
      assert.equal((fpRun.p2 << 8) | fpRun.p1, 1290)
      if (keilRun) {
        assert.equal(fpRun.p2, keilRun.p2)
        assert.equal(fpRun.p1, keilRun.p1)
      }
    },
  )
})

test('diff 5: sbit toggles on P1.0 and P1.3 match Keil', async () => {
  const source = `
#include <reg51.h>

sbit LED0 = P1^0;
sbit LED3 = P1^3;

void main(void)
{
    P1 = 0xFF;
    LED0 = 0;
    LED3 = 0;
    LED0 = !LED0;
    LED3 = 1;
    LED0 = 0;
    while (1) {}
}
`
  await runDifferential(
    'sbit_toggle',
    source,
    { maxSteps: 10_000, maxCycles: 20_000, stopOnHaltLoop: false },
    (fpRun, keilRun) => {
      assert.deepEqual(dedupeConsecutive(fpRun.ports.p1), [0xff, 0xfe, 0xf6, 0xf7, 0xff, 0xfe])
      if (keilRun) {
        assert.deepEqual(dedupeConsecutive(fpRun.ports.p1), dedupeConsecutive(keilRun.ports.p1))
        assert.equal(fpRun.p1, keilRun.p1)
      }
    },
  )
})

test('diff 6: Timer 0 Mode 1 interrupt 1 ISR increments counter and updates P2', async () => {
  const source = `
#include <reg51.h>

unsigned char ticks;

void timer0_isr(void) interrupt 1
{
    TH0 = 0xFE;
    TL0 = 0x00;
    ticks++;
    P2 = ticks;
}

void main(void)
{
    ticks = 0;
    P2 = 0;
    TMOD = 0x01;
    TH0 = 0xFE;
    TL0 = 0x00;
    ET0 = 1;
    EA = 1;
    TR0 = 1;
    while (ticks < 3) {}
    TR0 = 0;
    P1 = 0xCC;
    while (1) {}
}
`
  await runDifferential(
    'timer0_isr',
    source,
    { maxSteps: 20_000, maxCycles: 40_000, stopOnHaltLoop: false },
    (fpRun, keilRun) => {
      assert.deepEqual(dedupeConsecutive(fpRun.ports.p2), [0, 1, 2, 3])
      assert.equal(fpRun.p1, 0xcc)
      if (keilRun) {
        assert.deepEqual(dedupeConsecutive(fpRun.ports.p2), dedupeConsecutive(keilRun.ports.p2))
        assert.equal(fpRun.p1, keilRun.p1)
      }
    },
  )
})

test('diff 7: UART transmit sends "OK!" to SBUF matching Keil', async () => {
  const source = `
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
    while (1) {}
}
`
  await runDifferential(
    'uart_tx',
    source,
    { maxSteps: 20_000, maxCycles: 40_000, stopOnHaltLoop: false },
    (fpRun, keilRun) => {
      assert.equal(fpRun.txText, 'OK!')
      if (keilRun) {
        assert.equal(fpRun.txText, keilRun.txText)
      }
    },
  )
})
