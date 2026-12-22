#!/usr/bin/env node
/**
 * One-command virtual end-to-end acceptance for the Fixpoint closed loop.
 *
 *   node tools/e2e-virtual.mjs [--no-proteus] [--keep]
 *
 * What it does (NO physical hardware is touched):
 *   1. Copies demo/ into a temp workspace and runs a REAL Keil UV4 build.
 *   2. Flashes through a fake universal-flasher CLI (no COM port / no hardware),
 *      captures serial output through a fake capture runner, reads the chip back
 *      and verifies it against the freshly built HEX.
 *   3. Runs a REAL isolated Proteus simulation (proteus-bridge auto) on the
 *      LCD1602 sample with the freshly built firmware, exports the SDF netlist
 *      and analyses it.
 *   4. Persists the report with keil-pipeline-history.
 *   5. Demonstrates the bounded self-heal loop: a mismatching read-back is
 *      summarised (first mismatch -> symbol) and a repair callback fixes it,
 *      then the second attempt passes.
 *
 * Heavy (starts UV4 + a hidden PDS.EXE) — not part of tools/run-checks.mjs.
 * Exit code 0 only when every stage and the repair loop succeed.
 */
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runBuildFlashPipeline } from '../keil-pipeline.mjs';
import { createPipelineHistory } from '../keil-pipeline-history.mjs';
import { runPipelineWithRepair, summarizePipelineFailure } from '../keil-pipeline-loop.mjs';
import { loadExpectedFirmware } from '../keil-firmware-verify.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const args = new Set(process.argv.slice(2));
const withProteus = !args.has('--no-proteus');
const keep = args.has('--keep');

const PROTEUS_SAMPLE =
  'E:/qrs/software/Proteus 8 Professional/DATA/SAMPLES/VSM for 8051/8051 with LCD1602 LCD controller/LCD1602.pdsprj';

const log = (message) => console.log(`[e2e] ${message}`);
const results = { ok: true, steps: {} };

async function main() {
  const work = await mkdtemp(join(tmpdir(), 'fixpoint-e2e-'));
  log(`workspace: ${work}`);
  try {
    // ---- 1. Real UV4 build on a temp copy of demo/ ----
    const projectDir = join(work, 'proj');
    await mkdir(projectDir, { recursive: true });
    for (const name of ['led.uvproj', 'main.c', 'STARTUP.A51']) {
      await cp(join(root, 'demo', name), join(projectDir, name));
    }
    const project = join(projectDir, 'led.uvproj');
    const hexFile = join(projectDir, 'Objects', 'led.hex');

    // Fake flasher CLI: list-modes / flash / read (returns bytes parsed from the built HEX).
    const flasherDir = join(work, 'fake-flasher');
    const cliDir = join(flasherDir, 'src', 'cli');
    await mkdir(cliDir, { recursive: true });
    const verifyModuleUrl = pathToFileURL(join(root, 'keil-firmware-verify.mjs')).href;
    await writeFile(
      join(cliDir, 'flasher-cli.js'),
      [
        "import fs from 'node:fs';",
        `import { loadExpectedFirmware } from ${JSON.stringify(verifyModuleUrl)};`,
        'const argv = process.argv.slice(2);',
        'const cmd = argv[0];',
        "const val = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };",
        "if (process.argv.includes('--dry-run')) { console.log(JSON.stringify({ ok: true, dryRun: true, action: cmd })); process.exit(0); }",
        "if (cmd === 'list-modes') { console.log(JSON.stringify([{ mode: 'stm32-swd', name: 'STM32 (SWD)', capabilities: { flash: true, read: true } }])); process.exit(0); }",
        "if (cmd === 'flash') { console.log('[progress 100%] flashed (fake)'); process.exit(0); }",
        "if (cmd === 'read') {",
        "  const out = val('--out');",
        `  const expected = loadExpectedFirmware(process.env.FIXPOINT_E2E_HEX || ${JSON.stringify(hexFile)});`,
        "  const base = Number.parseInt(String(val('--address') || '0'), 16) >>> 0;",
        "  const length = Number.parseInt(String(val('--length') || '0'), 10) >>> 0;",
        '  const buf = Buffer.alloc(length, 0xff);',
        '  for (const [addr, value] of expected.bytes) {',
        '    const off = addr - base;',
        '    if (off >= 0 && off < length) buf[off] = value;',
        '  }',
        "  const flipAt = process.env.FIXPOINT_E2E_FLIP ? Number.parseInt(process.env.FIXPOINT_E2E_FLIP, 16) : -1;",
        '  if (flipAt >= 0 && flipAt - base >= 0 && flipAt - base < length) buf[flipAt - base] ^= 0xff;',
        '  fs.writeFileSync(out, buf);',
        "  console.log(JSON.stringify({ ok: true, success: true, action: 'read', mode: 'stm32-swd' }));",
        '  process.exit(0);',
        '}',
        'process.exit(0);',
        '',
      ].join('\n'),
      'utf8',
    );

    const fakeSerial = async (opts) => ({
      ok: true,
      opened: true,
      port: opts.port,
      baudRate: opts.baudRate,
      durationMs: opts.durationMs,
      count: 2,
      totalLines: 2,
      lines: [
        { ts: 1, source: 'rx', text: 'Fixpoint virtual E2E boot' },
        { ts: 2, source: 'rx', text: 'READY' },
      ],
    });

    const netlistPath = join(work, 'e2e-netlist.sdf');
    const simulateOpts = withProteus && existsSync(PROTEUS_SAMPLE)
      ? {
          simulate: true,
          proteus: PROTEUS_SAMPLE,
          proteusSeconds: 1,
          proteusMcu: 'U1',
          proteusNetlist: netlistPath,
        }
      : { simulate: false };

    log('step 1: real UV4 build + fake flash + fake serial + read-back verify' + (withProteus ? ' + real Proteus simulation' : ''));
    const report = await runBuildFlashPipeline({
      project,
      mode: 'stm32-swd',
      target: 'stm32f103rc',
      overrideDir: flasherDir,
      dryRun: false,
      skipBuild: false,
      serialCapture: true,
      serialPort: 'COM5',
      serialDurationMs: 100,
      serialCaptureRunner: fakeSerial,
      ...simulateOpts,
    });

    printStageSummary(report);
    results.steps.mainPipeline = {
      ok: report.ok,
      stages: Object.fromEntries(
        Object.entries(report.stages).map(([k, v]) => [k, `${v.ok}/${v.status || ''}${v.reason ? `(${v.reason})` : ''}`]),
      ),
      verifySymbols: report.stages.verify?.symbolLocations || null,
      netlistAnalysis: report.stages.simulate?.netlistAnalysis
        ? {
            ok: report.stages.simulate.netlistAnalysis.ok,
            parts: report.stages.simulate.netlistAnalysis.summary?.parts,
            nets: report.stages.simulate.netlistAnalysis.summary?.nets,
            issues: report.stages.simulate.netlistAnalysis.issues?.length,
          }
        : null,
    };
    if (!report.ok) {
      results.ok = false;
      console.error('\n--- reportMarkdown ---\n' + report.reportMarkdown);
      throw new Error('main pipeline failed');
    }

    // ---- 2. History persistence ----
    log('step 2: persist report to pipeline history');
    const history = createPipelineHistory({ dir: join(work, 'runs') });
    const saved = await history.saveRun(report, { project, port: 'COM5', tag: 'e2e-virtual' });
    const listed = await history.listRuns({ limit: 5 });
    const fetched = await history.getRun(saved.id);
    const disk = await readFile(join(work, 'runs', `${saved.id}.json`), 'utf8');
    const historyOk = Boolean(
      saved?.id && listed.some((entry) => entry.id === saved.id) && fetched?.report?.ok === true && disk.includes('"schema"'),
    );
    results.steps.history = { ok: historyOk, runId: saved?.id };
    log(`saved run ${saved?.id} (historyDir files listed=${listed.length})`);
    if (!historyOk) {
      results.ok = false;
      throw new Error('history persistence check failed');
    }

    // ---- 3. Self-heal loop: mismatching read-back -> symbol diagnosis -> repair -> pass ----
    log('step 3: bounded self-heal loop (read-back mismatch at 0x0005 -> repair -> pass)');
    const flipHex = '0x0005'; // demo main starts at C:0003H -> main+0x2
    process.env.FIXPOINT_E2E_FLIP = flipHex;
    let attemptSeen = 0;
    const loop = await runPipelineWithRepair({
      maxAttempts: 3,
      runPipeline: async () => {
        attemptSeen += 1;
        return runBuildFlashPipeline({
          project,
          mode: 'stm32-swd',
          target: 'stm32f103rc',
          overrideDir: flasherDir,
          dryRun: false,
          skipBuild: true, // reuse the artifacts built in step 1
          verify: true,
          simulate: false,
          serialCapture: false,
        });
      },
      repair: async ({ diagnosis }) => {
        log(`  repair called after ${diagnosis.signature}`);
        if (diagnosis.verify?.firstMismatch) {
          log(`  first mismatch @ ${diagnosis.verify.firstMismatch.address}; symbols=${JSON.stringify(diagnosis.verify.symbolLocations || [])}`);
        }
        // "Repair": stop corrupting the read-back so the next attempt matches the built HEX.
        delete process.env.FIXPOINT_E2E_FLIP;
        return { changed: true, message: 'clear read-back flip' };
      },
      onEvent: (event) => {
        if (event.type === 'attempt-end') {
          log(`  attempt ${event.attempt}: ok=${event.ok} failedStages=${JSON.stringify(event.failedStages || [])}`);
        }
      },
    });
    delete process.env.FIXPOINT_E2E_FLIP;

    const firstDiagnosis = loop.attempts?.[0]?.diagnosis || null;
    const firstLoc = firstDiagnosis?.verify?.symbolLocations?.[0] || null;
    const loopOk = Boolean(
      loop.ok === true &&
        loop.stoppedReason === 'passed' &&
        loop.attempts.length === 2 &&
        firstDiagnosis?.firstFailure?.stage === 'verify' &&
        firstLoc?.found &&
        firstLoc.symbol === 'main' &&
        firstLoc.offset === 2 &&
        attemptSeen === 2,
    );
    results.steps.selfHeal = {
      ok: loopOk,
      stoppedReason: loop.stoppedReason,
      attempts: loop.attempts.length,
      firstDiagnosis: firstDiagnosis
        ? {
            failedStages: firstDiagnosis.failedStages,
            firstFailure: firstDiagnosis.firstFailure,
            firstMismatch: firstDiagnosis.verify?.firstMismatch || null,
            symbol: firstLoc ? `${firstLoc.symbol}+${firstLoc.offsetHex}` : null,
            line: firstLoc?.line ?? null,
          }
        : null,
    };
    log(`loop: ok=${loop.ok} stoppedReason=${loop.stoppedReason} attempts=${loop.attempts.length} symbol=${firstLoc ? `${firstLoc.symbol}+${firstLoc.offsetHex}` : 'n/a'}`);
    if (!loopOk) {
      results.ok = false;
      throw new Error('self-heal loop check failed');
    }

    console.log('\nE2E RESULT:', JSON.stringify(results, null, 2));
  } finally {
    if (!keep) {
      await rm(work, { recursive: true, force: true }).catch(() => {});
    } else {
      log(`kept workspace: ${work}`);
    }
  }
}

function printStageSummary(report) {
  for (const [name, stage] of Object.entries(report.stages)) {
    const detail = stage.reason || (stage.error ? `error=${stage.error}` : '');
    log(`  stage ${name}: ok=${stage.ok} status=${stage.status || ''} ${detail}`.trimEnd());
  }
  log(`  overall ok=${report.ok} mode=${report.mode} dryRun=${report.dryRun}`);
}

main().then(
  () => {
    if (!results.ok) process.exitCode = 1;
    else log('ALL VIRTUAL E2E CHECKS PASSED');
  },
  (error) => {
    console.error('[e2e] FAILED:', error?.stack || error);
    const check = spawnSync('tasklist', ['/FI', 'IMAGENAME eq PDS.EXE', '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
    if (check.stdout && !/no tasks/i.test(check.stdout)) {
      console.error('[e2e] WARNING: PDS.EXE still running:\n' + check.stdout.trim());
    }
    process.exitCode = 1;
  },
);
