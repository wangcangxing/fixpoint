#!/usr/bin/env node
/**
 * Round-2 pipeline integration tests:
 *   1) serial capture stage (success / failure / skip reasons)
 *   2) read-back mismatch annotated with the nearest BL51 linker-map symbol
 *   3) Proteus netlist analysis attached to the simulation stage
 *   4) pipeline history persistence through POST/GET /api/pipeline/run(s)
 *
 * Everything runs against fake flasher CLIs, fake serial runners and the fixture
 * netlist — no hardware is touched.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBuildFlashPipeline } from '../../keil-pipeline.mjs';
import { loadExpectedFirmware } from '../../keil-firmware-verify.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const demoProject = join(root, 'demo', 'led.uvproj');
const fixtureHex = join(here, 'fixtures', 'demo-led.hex');
const fixtureMap = join(here, 'fixtures', 'demo-led.m51');
const netlistFixture = join(here, 'fixtures', 'proteus-lcd1602.sdf');

const freePort = () => new Promise((resolvePort, reject) => {
  const probe = createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const port = probe.address().port;
    probe.close(() => resolvePort(port));
  });
});

function ihexRecord(type, addr16, data) {
  const bytes = [data.length, (addr16 >> 8) & 0xff, addr16 & 0xff, type, ...data];
  const sum = bytes.reduce((acc, b) => (acc + b) & 0xff, 0);
  bytes.push((0x100 - sum) & 0xff);
  return ':' + bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join('');
}

async function createFakeVerifyEnv(t, prefix = 'keil-r2-pipe-') {
  if (t) {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    const flasherDir = join(dir, 'fake-flasher');
    const cliDir = join(flasherDir, 'src', 'cli');
    const objDir = join(dir, 'Objects');
    await mkdir(cliDir, { recursive: true });
    await mkdir(objDir, { recursive: true });

    const hexFile = join(objDir, 'app.hex');
    await writeFile(
      hexFile,
      [
        ihexRecord(0x04, 0, [0x08, 0x00]),
        ihexRecord(0x00, 0x0000, [0x11, 0x22, 0x33, 0x44]),
        ':00000001FF',
        '',
      ].join('\n'),
      'utf8',
    );
    const uvproj = join(dir, 'app.uvproj');
    await writeFile(
      uvproj,
      '<Project><Targets><Target><TargetName>Target 1</TargetName><TargetOption><TargetCommonOption><Device>STM32F103RC</Device><OutputName>app</OutputName><CreateHexFile>1</CreateHexFile></TargetCommonOption></TargetOption></Target></Targets></Project>',
      'utf8',
    );

    const fakeCli = join(cliDir, 'flasher-cli.js');
    await writeFile(
      fakeCli,
      [
        "import fs from 'node:fs';",
        'const argv = process.argv.slice(2);',
        'const cmd = argv[0];',
        'const val = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };',
        "if (process.argv.includes('--dry-run')) { console.log(JSON.stringify({ ok: true, dryRun: true, action: cmd })); process.exit(0); }",
        "if (cmd === 'list-modes') { console.log(JSON.stringify([{ mode: 'stm32-swd', name: 'STM32 (SWD)', capabilities: { flash: true, read: true } }])); process.exit(0); }",
        "if (cmd === 'flash') { console.log('[progress 100%] flashed'); process.exit(0); }",
        "if (cmd === 'read') {",
        "  const out = val('--out');",
        "  const bytes = JSON.parse(fs.readFileSync(process.env.KEIL_R2_FAKE_READBACK, 'utf8'));",
        '  fs.writeFileSync(out, Buffer.from(bytes));',
        "  console.log(JSON.stringify({ ok: true, success: true, action: 'read', mode: 'stm32-swd' }));",
        '  process.exit(0);',
        '}',
        'process.exit(0);',
        '',
      ].join('\n'),
      'utf8',
    );

    const readbackFile = join(dir, 'readback.json');
    await writeFile(readbackFile, JSON.stringify([0x11, 0x22, 0x33, 0x44]), 'utf8');
    const prevUv4 = process.env.KEIL_UV4_PATH;
    const prevReadback = process.env.KEIL_R2_FAKE_READBACK;
    process.env.KEIL_UV4_PATH = join(dir, 'UV4.exe');
    process.env.KEIL_R2_FAKE_READBACK = readbackFile;
    t.after(async () => {
      if (prevUv4 === undefined) delete process.env.KEIL_UV4_PATH;
      else process.env.KEIL_UV4_PATH = prevUv4;
      if (prevReadback === undefined) delete process.env.KEIL_R2_FAKE_READBACK;
      else process.env.KEIL_R2_FAKE_READBACK = prevReadback;
      await rm(dir, { recursive: true, force: true });
    });
    return { dir, uvproj, hexFile, flasherDir, readbackFile };
  }
}

test('serial stage: captures lines after flash, before read-back, and reports them', async (t) => {
  const env = await createFakeVerifyEnv(t, 'keil-r2-serial-');
  const events = [];
  let runnerArgs = null;
  const report = await runBuildFlashPipeline({
    project: env.uvproj,
    mode: 'stm32-swd',
    target: 'stm32f103rc',
    overrideDir: env.flasherDir,
    dryRun: false,
    skipBuild: true,
    serialCapture: true,
    serialPort: 'COM5',
    serialDurationMs: 200,
    serialCaptureRunner: async (opts) => {
      runnerArgs = opts;
      return {
        ok: true,
        opened: true,
        port: opts.port,
        baudRate: opts.baudRate,
        durationMs: opts.durationMs,
        count: 2,
        totalLines: 2,
        lines: [
          { ts: 1, source: 'rx', text: 'BOOT OK' },
          { ts: 2, source: 'rx', text: 'READY' },
        ],
      };
    },
    send: (event) => events.push(event),
  });

  assert.equal(report.ok, true);
  assert.equal(report.stages.serial.status, 'passed');
  assert.equal(report.stages.serial.ok, true);
  assert.equal(report.stages.serial.port, 'COM5');
  assert.equal(report.stages.serial.count, 2);
  assert.deepEqual(
    report.stages.serial.lines.map((line) => line.text),
    ['BOOT OK', 'READY'],
  );
  assert.equal(runnerArgs.port, 'COM5');
  assert.equal(runnerArgs.durationMs, 200);
  assert.equal(runnerArgs.baudRate, 115200);

  const stages = events.filter((e) => e.type === 'stage').map((e) => `${e.stage}:${e.status}`);
  assert.ok(stages.includes('serial:running'));
  assert.ok(stages.includes('serial:ok'));
  assert.ok(stages.indexOf('flash:ok') < stages.indexOf('serial:running'));
  assert.ok(stages.indexOf('serial:ok') < stages.indexOf('verify:running'));

  assert.match(report.reportMarkdown, /## 5\. Serial Capture/);
  assert.match(report.reportMarkdown, /BOOT OK/);
  assert.match(report.reportMarkdown, /## 6\. Read-back Verify/);
});

test('serial stage: capture failure fails the stage and the overall report', async (t) => {
  const env = await createFakeVerifyEnv(t, 'keil-r2-serial-fail-');
  const report = await runBuildFlashPipeline({
    project: env.uvproj,
    mode: 'stm32-swd',
    target: 'stm32f103rc',
    overrideDir: env.flasherDir,
    dryRun: false,
    skipBuild: true,
    serialCapture: true,
    serialPort: 'COM5',
    serialCaptureRunner: async () => ({ ok: false, code: 'PORT_BUSY', error: 'COM5 被其他程序占用' }),
  });

  assert.equal(report.stages.flash.ok, true);
  assert.equal(report.stages.serial.ok, false);
  assert.equal(report.stages.serial.status, 'failed');
  assert.match(report.stages.serial.error, /COM5 被其他程序占用/);
  assert.equal(report.ok, false);
  assert.match(report.reportMarkdown, /FAIL/);
  assert.match(report.reportMarkdown, /^\s*$/m);
  assert.match(report.reportMarkdown, /COM5 被其他程序占用/);
});

test('serial stage: skip reasons (not-requested, dry-run, no-serial-service, no-port)', async (t) => {
  const env = await createFakeVerifyEnv(t, 'keil-r2-serial-skip-');

  const notRequested = await runBuildFlashPipeline({
    project: env.uvproj,
    mode: 'stm32-swd',
    target: 'stm32f103rc',
    overrideDir: env.flasherDir,
    dryRun: true,
    skipBuild: true,
  });
  assert.equal(notRequested.stages.serial.status, 'skipped');
  assert.equal(notRequested.stages.serial.reason, 'not-requested');
  assert.equal(notRequested.ok, true);

  const dryRunSkip = await runBuildFlashPipeline({
    project: env.uvproj,
    mode: 'stm32-swd',
    target: 'stm32f103rc',
    overrideDir: env.flasherDir,
    dryRun: true,
    skipBuild: true,
    serialCapture: true,
    serialPort: 'COM5',
    serialCaptureRunner: async () => ({ ok: true, lines: [] }),
  });
  assert.equal(dryRunSkip.stages.serial.status, 'skipped');
  assert.equal(dryRunSkip.stages.serial.reason, 'dry-run');

  const noService = await runBuildFlashPipeline({
    project: env.uvproj,
    mode: 'stm32-swd',
    target: 'stm32f103rc',
    overrideDir: env.flasherDir,
    dryRun: false,
    skipBuild: true,
    serialCapture: true,
    serialPort: 'COM5',
  });
  assert.equal(noService.stages.serial.status, 'skipped');
  assert.equal(noService.stages.serial.reason, 'no-serial-service');
  assert.equal(noService.ok, true);

  const noPort = await runBuildFlashPipeline({
    project: env.uvproj,
    mode: 'stm32-swd',
    target: 'stm32f103rc',
    overrideDir: env.flasherDir,
    dryRun: false,
    skipBuild: true,
    serialCapture: true,
    serialCaptureRunner: async () => ({ ok: true, lines: [] }),
  });
  assert.equal(noPort.stages.serial.status, 'skipped');
  assert.equal(noPort.stages.serial.reason, 'no-port');
});

test('read-back mismatch is annotated with the nearest linker-map symbol (tracked fixture)', async (t) => {
  const env = await createFakeVerifyEnv(t, 'keil-r2-symbols-');
  // Swap the synthetic app.hex for the real demo firmware fixture and provide
  // its BL51 map next to the temp project, so no gitignored demo outputs are needed.
  await copyFile(fixtureHex, env.hexFile);
  await mkdir(join(env.dir, 'Listings'), { recursive: true });
  await copyFile(fixtureMap, join(env.dir, 'Listings', 'app.m51'));
  const expected = loadExpectedFirmware(fixtureHex);
  const bytes = new Array(expected.maxAddr - expected.minAddr + 1).fill(0xff);
  for (const [addr, value] of expected.bytes) bytes[addr - expected.minAddr] = value;
  // Flip address 0x0005: `main` starts at C:0003H in demo-led.m51 -> main+0x2.
  const original = expected.bytes.get(0x0005);
  bytes[0x0005] = original ^ 0xff;
  await writeFile(env.readbackFile, JSON.stringify(bytes), 'utf8');

  const report = await runBuildFlashPipeline({
    project: env.uvproj,
    mode: 'stm32-swd',
    target: 'stm32f103rc',
    overrideDir: env.flasherDir,
    dryRun: false,
    skipBuild: true,
  });

  assert.equal(report.stages.flash.ok, true);
  assert.equal(report.stages.verify.ok, false);
  assert.equal(report.stages.verify.status, 'failed');
  assert.equal(Number.parseInt(report.stages.verify.firstMismatch.address, 16), 0x0005);
  assert.equal(report.ok, false);

  const locations = report.stages.verify.symbolLocations;
  assert.ok(Array.isArray(locations) && locations.length === 1);
  assert.equal(locations[0].found, true);
  assert.equal(locations[0].symbol, 'main');
  assert.equal(locations[0].offset, 2);
  assert.equal(locations[0].offsetHex, '0x2');
  assert.match(report.stages.verify.symbolMapFile, /app\.m51$/i);
  assert.match(report.stages.verify.error, /main\+0x2/);
  assert.match(report.reportMarkdown, /Source Location/);
  assert.match(report.reportMarkdown, /main\+0x2/);
});

test('Proteus simulation stage attaches the analysed netlist (fixture, fake SimulateRunner)', async (t) => {
  const env = await createFakeVerifyEnv(t, 'keil-r2-netlist-');
  const report = await runBuildFlashPipeline({
    project: env.uvproj,
    mode: 'c51',
    port: 'COM3',
    overrideDir: env.flasherDir,
    dryRun: true,
    skipBuild: true,
    simulate: true,
    proteus: 'X:/does-not-matter/LCD1602.pdsprj',
    proteusSeconds: 1,
    simulateRunner: () => ({
      cancel() {},
      done: Promise.resolve({
        ok: true,
        exitCode: 0,
        result: {
          ok: true,
          exit_code: 0,
          firmware: { ref: 'U1', property: 'PROGRAM', path: fixtureHex, applied: true, in_netlist: true },
          simulation: { started: true, stopped: true, ran_wall_seconds: 1 },
          log: { count: 1, lines: ['Read total of 83 bytes'] },
          netlist: { path: netlistFixture, parts: 11, nets: 41, bytes: 2712 },
          errors: [],
          warnings: [],
        },
      }),
    }),
  });

  assert.equal(report.stages.simulate.status, 'passed');
  const analysis = report.stages.simulate.netlistAnalysis;
  assert.ok(analysis && analysis.ok === true, 'netlist analysis should be attached');
  assert.ok(analysis.summary.parts > 0);
  assert.ok(analysis.summary.nets > 0);
  assert.ok(Array.isArray(analysis.issues));
  assert.match(report.reportMarkdown, /## 7\. Proteus Simulation/);
  assert.match(report.reportMarkdown, /Netlist Analysis/);
  assert.match(report.reportMarkdown, /Read total of 83 bytes/);
});

test('pipeline runs are persisted and exposed via /api/pipeline/runs', async (t) => {
  const env = await createFakeVerifyEnv(t, 'keil-r2-hist-flasher-');
  const sandbox = await mkdtemp(join(tmpdir(), 'keil-r2-hist-http-'));
  const settingsPath = join(sandbox, 'settings.json');
  await writeFile(settingsPath, '{}\n', 'utf8');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: join(root, 'keil-ide'),
    env: {
      ...process.env,
      KEIL_IDE_PORT: String(port),
      KEIL_IDE_SETTINGS: settingsPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    try {
      child.kill();
    } catch {
      // ignore
    }
    await rm(sandbox, { recursive: true, force: true });
  });

  let healthy = false;
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) {
        healthy = true;
        break;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(healthy, true, 'server.mjs failed to start');

  const runRes = await fetch(`${base}/api/pipeline/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      project: demoProject,
      mode: 'c51',
      port: 'COM3',
      baud: 115200,
      dryRun: true,
      skipBuild: true,
      overrideDir: env.flasherDir,
    }),
  });
  const runText = await runRes.text();
  assert.equal(runRes.status, 200, `pipeline run returned ${runRes.status}: ${runText.slice(0, 1200)}`);
  const result = JSON.parse(runText);
  assert.equal(result.ok, true);
  assert.match(String(result.runId ?? ''), /^\d{8}-\d{6}-\d{3}-[0-9a-f]{4}$/);

  const listRes = await fetch(`${base}/api/pipeline/runs?limit=5`);
  assert.equal(listRes.status, 200);
  const list = await listRes.json();
  assert.equal(list.ok, true);
  assert.ok(list.runs.some((entry) => entry.id === result.runId));

  const oneRes = await fetch(`${base}/api/pipeline/runs/${encodeURIComponent(result.runId)}`);
  assert.equal(oneRes.status, 200);
  const one = await oneRes.json();
  assert.equal(one.ok, true);
  assert.equal(one.run.id, result.runId);
  assert.equal(one.run.summary.mode, 'c51');
  assert.equal(one.run.summary.dryRun, true);
  assert.match(one.run.report.reportMarkdown, /Build -> Flash -> Verify Pipeline Report/);

  const missing = await fetch(`${base}/api/pipeline/runs/20990101-000000-000-dead`);
  assert.equal(missing.status, 404);

  // Plugin tool surface: keil_pipeline_history list/get/compare through the injected history service.
  const toolList = await fetch(`${base}/api/tools/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'keil_pipeline_history', args: { action: 'list', limit: 5 } }),
  });
  assert.equal(toolList.status, 200);
  const toolListBody = await toolList.json();
  assert.equal(toolListBody.ok, true);
  assert.ok(toolListBody.result.runs.some((entry) => entry.id === result.runId));

  const toolGet = await fetch(`${base}/api/tools/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'keil_pipeline_history', args: { action: 'get', id: result.runId } }),
  });
  const toolGetBody = await toolGet.json();
  assert.equal(toolGetBody.ok, true);
  assert.equal(toolGetBody.result.run.id, result.runId);

  const toolCompare = await fetch(`${base}/api/tools/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'keil_pipeline_history', args: { action: 'compare', idA: result.runId, idB: result.runId } }),
  });
  const toolCompareBody = await toolCompare.json();
  assert.equal(toolCompareBody.ok, true);
  assert.equal(toolCompareBody.result.identical, true);

  const stored = await readFile(join(sandbox, 'pipeline-runs', `${result.runId}.json`), 'utf8');
  assert.match(stored, /"schema":\s*1/);
});
