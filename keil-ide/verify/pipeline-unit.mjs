#!/usr/bin/env node
/** Unit + HTTP integration tests for keil-pipeline.mjs and POST /api/pipeline/run. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePipelineFlasherDir, runBuildFlashPipeline } from '../../keil-pipeline.mjs';
import { resolveUniversalFlasherRoot } from '../../keil-universal-flasher.mjs';
import { handleFlashRoute } from '../routes/flash-routes.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const demoProject = join(root, 'demo', 'led.uvproj');
const flasherDir = resolvePipelineFlasherDir();
const hasFlasher = Boolean(resolveUniversalFlasherRoot(flasherDir));

const freePort = () => new Promise((resolvePort, reject) => {
  const probe = createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const port = probe.address().port;
    probe.close(() => resolvePort(port));
  });
});

test('runBuildFlashPipeline: dryRun against demo/led.uvproj produces JSON + Markdown report', async (t) => {
  if (!hasFlasher) {
    t.skip('universal-flasher not present beside workspace');
    return;
  }
  const report = await runBuildFlashPipeline({
    project: demoProject,
    mode: 'c51',
    port: 'COM3',
    baud: 115200,
    dryRun: true,
  });

  assert.equal(report.ok, true);
  assert.equal(report.dryRun, true);
  assert.equal(report.mode, 'c51');
  assert.equal(report.stages.inspect.ok, true);
  assert.equal(report.stages.inspect.device, 'AT89C51');
  assert.equal(report.stages.build.status, 'skipped');
  assert.equal(report.stages.build.reason, 'dry-run');
  assert.ok(report.stages.artifact.hexPath.endsWith('.hex'));
  assert.equal(report.stages.flash.ok, true);
  assert.equal(report.stages.flash.preview?.mode, 'c51');
  assert.match(report.reportMarkdown, /# Build -> Flash -> Verify Pipeline Report/);
  assert.match(report.reportMarkdown, /PASS \(DRY-RUN\)/);
});

test('runBuildFlashPipeline: computes SHA-256 and size when hex artifact exists', async (t) => {
  if (!hasFlasher) {
    t.skip('universal-flasher not present beside workspace');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'keil-pipe-art-'));
  try {
    const objDir = join(dir, 'Objects');
    await mkdir(objDir, { recursive: true });
    const hexFile = join(objDir, 'app.hex');
    await writeFile(hexFile, ':00000001FF\n', 'utf8');
    const uvproj = join(dir, 'app.uvproj');
    await writeFile(
      uvproj,
      '<Project><Targets><Target><TargetName>Target 1</TargetName><TargetOption><TargetCommonOption><Device>STC89C52RC</Device><OutputName>app</OutputName><CreateHexFile>1</CreateHexFile></TargetCommonOption></TargetOption></Target></Targets></Project>',
      'utf8',
    );

    const report = await runBuildFlashPipeline({
      project: uvproj,
      mode: 'stm32-swd',
      target: 'stm32f103rc',
      dryRun: true,
    });
    assert.equal(report.ok, true);
    assert.equal(report.stages.artifact.exists, true);
    assert.ok(report.stages.artifact.bytes > 0);
    assert.match(report.stages.artifact.sha256, /^[0-9A-F]{64}$/);
    assert.match(report.reportMarkdown, new RegExp(report.stages.artifact.sha256));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runBuildFlashPipeline: dryRun emits ordered stage events via send', async (t) => {
  if (!hasFlasher) {
    t.skip('universal-flasher not present beside workspace');
    return;
  }
  const events = [];
  const report = await runBuildFlashPipeline({
    project: demoProject,
    mode: 'c51',
    port: 'COM3',
    baud: 115200,
    dryRun: true,
    send: (event) => {
      events.push(event);
    },
  });

  assert.equal(report.ok, true);
  assert.ok(events.length >= 6);
  assert.ok(events.every((e) => e.type === 'stage'));
  const artifactStatus = report.stages.artifact.exists ? 'ok' : 'skipped';
  assert.deepEqual(
    events.map((e) => `${e.stage}:${e.status}`),
    ['inspect:running', 'inspect:ok', 'build:skipped', `artifact:${artifactStatus}`, 'flash:running', 'flash:ok', 'serial:skipped', 'verify:skipped', 'simulate:skipped'],
  );
  const inspectOk = events.find((e) => e.stage === 'inspect' && e.status === 'ok');
  assert.match(inspectOk.detail, /AT89C51/);
  assert.match(inspectOk.detail, /sources: \d+/);
  const buildSkipped = events.find((e) => e.stage === 'build' && e.status === 'skipped');
  assert.equal(buildSkipped.detail, 'dry-run');
  const artifactEvent = events.find((e) => e.stage === 'artifact');
  if (artifactStatus === 'ok') {
    assert.match(artifactEvent.detail, /^\d+ B$/);
  } else {
    assert.match(artifactEvent.detail, /not found/);
  }
  const flashOk = events.find((e) => e.stage === 'flash' && e.status === 'ok');
  assert.equal(flashOk.detail, 'dry-run');
});

test('runBuildFlashPipeline: throwing send listener does not affect report', async (t) => {
  if (!hasFlasher) {
    t.skip('universal-flasher not present beside workspace');
    return;
  }
  const report = await runBuildFlashPipeline({
    project: demoProject,
    mode: 'c51',
    port: 'COM3',
    baud: 115200,
    dryRun: true,
    send() {
      throw new Error('listener boom');
    },
  });
  assert.equal(report.ok, true);
  assert.equal(report.stages.inspect.ok, true);
  assert.equal(report.stages.build.status, 'skipped');
  assert.equal(report.stages.flash.ok, true);
  assert.match(report.reportMarkdown, /PASS \(DRY-RUN\)/);
});

test('POST /api/pipeline/run: Accept text/event-stream streams stage frames then done', async (t) => {
  if (!hasFlasher) {
    t.skip('universal-flasher not present beside workspace');
    return;
  }
  const sandbox = await mkdtemp(join(tmpdir(), 'keil-pipe-sse-'));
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

  try {
    let healthy = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${base}/api/health`);
        if (r.ok) {
          healthy = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(healthy, true, 'server.mjs failed to start');

    const sseRes = await fetch(`${base}/api/pipeline/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({
        project: demoProject,
        mode: 'c51',
        port: 'COM3',
        baud: 115200,
        dryRun: true,
      }),
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
    assert.match(sseRes.headers.get('cache-control') || '', /no-cache/);

    const raw = await sseRes.text();
    const frames = raw
      .split('\n\n')
      .map((chunk) => chunk.trim())
      .filter((chunk) => chunk.startsWith('data: '))
      .map((chunk) => JSON.parse(chunk.slice('data: '.length)));
    assert.ok(frames.length >= 2, `expected SSE frames, got: ${raw}`);

    const stageFrames = frames.filter((f) => f && f.type === 'stage');
    assert.ok(stageFrames.some((f) => f.stage === 'inspect' && f.status === 'running'));
    assert.ok(stageFrames.some((f) => f.stage === 'inspect' && f.status === 'ok'));
    assert.ok(stageFrames.some((f) => f.stage === 'build' && f.status === 'skipped' && f.detail === 'dry-run'));
    assert.ok(stageFrames.some((f) => f.stage === 'artifact' && (f.status === 'ok' || f.status === 'skipped')));
    assert.ok(stageFrames.some((f) => f.stage === 'flash' && f.status === 'running'));
    assert.ok(stageFrames.some((f) => f.stage === 'flash' && f.status === 'ok'));

    const done = frames[frames.length - 1];
    assert.equal(done.type, 'done');
    assert.equal(done.result.ok, true);
    assert.equal(done.result.stages.inspect.device, 'AT89C51');
    assert.equal(done.result.stages.flash.preview?.mode, 'c51');
  } finally {
    try {
      child.kill();
    } catch {
      // ignore
    }
    await rm(sandbox, { recursive: true, force: true });
  }
});

test('POST /api/pipeline/run: HTTP contract, method guard, validation, and dryRun execution', async (t) => {
  if (!hasFlasher) {
    t.skip('universal-flasher not present beside workspace');
    return;
  }
  const sandbox = await mkdtemp(join(tmpdir(), 'keil-pipe-http-'));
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

  try {
    let healthy = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${base}/api/health`);
        if (r.ok) {
          healthy = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(healthy, true, 'server.mjs failed to start');

    // GET -> 405
    const getRes = await fetch(`${base}/api/pipeline/run`);
    assert.equal(getRes.status, 405);

    // POST missing mode -> 400
    const badRes = await fetch(`${base}/api/pipeline/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: demoProject }),
    });
    assert.equal(badRes.status, 400);

    // POST valid dryRun -> 200
    const okRes = await fetch(`${base}/api/pipeline/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project: demoProject,
        mode: 'c51',
        port: 'COM3',
        baud: 115200,
        dryRun: true,
      }),
    });
    assert.equal(okRes.status, 200);
    const data = await okRes.json();
    assert.equal(data.ok, true);
    assert.equal(data.dryRun, true);
    assert.equal(data.stages.inspect.device, 'AT89C51');
    assert.equal(data.stages.flash.preview?.mode, 'c51');
    assert.match(data.reportMarkdown, /Build -> Flash -> Verify Pipeline Report/);
  } finally {
    try {
      child.kill();
    } catch {
      // ignore
    }
    await rm(sandbox, { recursive: true, force: true });
  }
});

async function createFakePipelineEnv({ flasherDelayMs = 0 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'keil-pipe-m2c-'));
  const objDir = join(dir, 'Objects');
  const flasherDir = join(dir, 'fake-flasher');
  const cliDir = join(flasherDir, 'src', 'cli');
  await mkdir(objDir, { recursive: true });
  await mkdir(cliDir, { recursive: true });

  const hexFile = join(objDir, 'app.hex');
  await writeFile(hexFile, ':00000001FF\n', 'utf8');
  const uvproj = join(dir, 'app.uvproj');
  await writeFile(
    uvproj,
    '<Project><Targets><Target><TargetName>Target 1</TargetName><TargetOption><TargetCommonOption><Device>STC89C52RC</Device><OutputName>app</OutputName><CreateHexFile>1</CreateHexFile></TargetCommonOption></TargetOption></Target></Targets></Project>',
    'utf8',
  );
  const fakeUv4 = join(dir, 'UV4.exe');
  await writeFile(fakeUv4, 'stub', 'utf8');

  const cliScript = join(cliDir, 'flasher-cli.js');
  await writeFile(
    cliScript,
    flasherDelayMs > 0
      ? `if (process.argv.includes('--dry-run')) { console.log('{"ok":true}'); process.exit(0); } console.log('[progress 10%] starting'); setTimeout(() => { console.log('[progress 100%] done'); process.exit(0); }, ${flasherDelayMs});`
      : `if (process.argv.includes('--dry-run')) { console.log('{"ok":true}'); process.exit(0); } console.log('[progress 100%] flashed'); process.exit(0);`,
    'utf8',
  );

  return { dir, uvproj, hexFile, fakeUv4, flasherDir };
}

test('runBuildFlashPipeline: buildProject exitCode 0/1 without .ok succeeds in non-dry-run mode', async () => {
  const env = await createFakePipelineEnv();
  const prevUv4 = process.env.KEIL_UV4_PATH;
  process.env.KEIL_UV4_PATH = env.fakeUv4;
  try {
    const okRun = async () => ({
      exitCode: 0,
      signal: null,
      stdout: 'compiling main.c...\n0 Error(s), 0 Warning(s).\n',
      stderr: '',
    });
    const reportOk = await runBuildFlashPipeline({
      project: env.uvproj,
      mode: 'c51',
      port: 'COM3',
      overrideDir: env.flasherDir,
      dryRun: false,
      run: okRun,
    });
    assert.equal(reportOk.ok, true);
    assert.equal(reportOk.dryRun, false);
    assert.equal(reportOk.stages.build.ok, true);
    assert.equal(reportOk.stages.build.status, 'passed');
    assert.equal(reportOk.stages.build.exitCode, 0);
    assert.equal(reportOk.stages.flash.ok, true);

    const warnRun = async () => ({
      exitCode: 1,
      signal: null,
      stdout: 'compiling main.c...\n0 Error(s), 1 Warning(s).\n',
      stderr: '',
    });
    const reportWarn = await runBuildFlashPipeline({
      project: env.uvproj,
      mode: 'c51',
      port: 'COM3',
      overrideDir: env.flasherDir,
      dryRun: false,
      run: warnRun,
    });
    assert.equal(reportWarn.ok, true);
    assert.equal(reportWarn.stages.build.ok, true);
    assert.equal(reportWarn.stages.build.exitCode, 1);

    const errRun = async () => ({
      exitCode: 2,
      signal: null,
      stdout: 'main.c(1): error C202: undefined\n1 Error(s), 0 Warning(s).\n',
      stderr: '',
    });
    const reportErr = await runBuildFlashPipeline({
      project: env.uvproj,
      mode: 'c51',
      port: 'COM3',
      overrideDir: env.flasherDir,
      dryRun: false,
      run: errRun,
    });
    assert.equal(reportErr.ok, false);
    assert.equal(reportErr.stages.build.ok, false);
    assert.equal(reportErr.stages.build.status, 'failed');
    assert.equal(reportErr.stages.flash.ok, false);
  } finally {
    if (prevUv4 === undefined) delete process.env.KEIL_UV4_PATH;
    else process.env.KEIL_UV4_PATH = prevUv4;
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('runBuildFlashPipeline: signal aborts between stages and cancels active flash + removes listener', async () => {
  const env = await createFakePipelineEnv({ flasherDelayMs: 10000 });
  const prevUv4 = process.env.KEIL_UV4_PATH;
  process.env.KEIL_UV4_PATH = env.fakeUv4;
  try {
    // 1. Abort between inspect and build
    const ac1 = new AbortController();
    let buildCalled = false;
    const events1 = [];
    const r1 = await runBuildFlashPipeline({
      project: env.uvproj,
      mode: 'c51',
      port: 'COM3',
      overrideDir: env.flasherDir,
      dryRun: false,
      signal: ac1.signal,
      run: async () => {
        buildCalled = true;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      send: (ev) => {
        events1.push(ev);
        if (ev.stage === 'inspect' && ev.status === 'ok') ac1.abort();
      },
    });
    assert.equal(buildCalled, false);
    assert.equal(r1.ok, false);
    assert.equal(r1.cancelled, true);
    assert.ok(events1.some((e) => e.stage === 'build' && e.status === 'cancelled' && e.detail === 'aborted'));

    // 2. Abort during active flash and verify abort listener cleanup
    const ac2 = new AbortController();
    let added = 0;
    let removed = 0;
    const origAdd = ac2.signal.addEventListener.bind(ac2.signal);
    const origRemove = ac2.signal.removeEventListener.bind(ac2.signal);
    ac2.signal.addEventListener = (type, listener, opts) => {
      if (type === 'abort') added += 1;
      return origAdd(type, listener, opts);
    };
    ac2.signal.removeEventListener = (type, listener, opts) => {
      if (type === 'abort') removed += 1;
      return origRemove(type, listener, opts);
    };

    const events2 = [];
    const started = Date.now();
    const r2 = await runBuildFlashPipeline({
      project: env.uvproj,
      mode: 'c51',
      port: 'COM3',
      overrideDir: env.flasherDir,
      dryRun: false,
      skipBuild: true,
      signal: ac2.signal,
      send: (ev) => {
        events2.push(ev);
        if (ev.stage === 'flash' && ev.status === 'running') {
          setTimeout(() => ac2.abort(), 80);
        }
      },
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 5000, `expected quick cancellation, took ${elapsed}ms`);
    assert.equal(r2.ok, false);
    assert.equal(r2.cancelled, true);
    assert.equal(r2.stages.flash.cancelled, true);
    assert.ok(events2.some((e) => e.stage === 'flash' && e.status === 'cancelled' && e.detail === 'aborted'));
    assert.equal(added, 1);
    assert.equal(removed, 1);
  } finally {
    if (prevUv4 === undefined) delete process.env.KEIL_UV4_PATH;
    else process.env.KEIL_UV4_PATH = prevUv4;
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('flash-routes: COM-port 409 lock and POST /api/pipeline/run SSE disconnect abort cleanup', async () => {
  const env = await createFakePipelineEnv({ flasherDelayMs: 10000 });
  const prevUv4 = process.env.KEIL_UV4_PATH;
  process.env.KEIL_UV4_PATH = env.fakeUv4;

  let activeFlash = null;
  let serialSnap = { connected: true, port: 'COM5', baudRate: 115200 };
  const serialMonitor = { getSnapshot: () => serialSnap };

  const readBody = (req) => new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const txt = Buffer.concat(chunks).toString('utf8').trim();
        resolveBody(txt ? JSON.parse(txt) : {});
      } catch (err) {
        rejectBody(err);
      }
    });
    req.on('error', rejectBody);
  });
  const sendJson = (res, status, payload) => {
    const data = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(data);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const handled = await handleFlashRoute({
      req,
      res,
      url,
      settings: { project: env.uvproj, flash: { universalDir: env.flasherDir } },
      saveSettings: async () => {},
      run: async () => ({ exitCode: 0, stdout: '0 Error(s), 0 Warning(s).\n', stderr: '' }),
      readBody,
      sendJson,
      readProjectInfo: async () => ({ project: env.uvproj, hexPath: env.hexFile, createHexFile: true }),
      statOrNull: async () => ({ isFile: () => true }),
      getActiveFlash: () => activeFlash,
      setActiveFlash: (next) => { activeFlash = next; },
      serialMonitor,
    });
    if (!handled) sendJson(res, 404, { error: 'not found' });
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. COM port 409 lock across /api/flash/start, /api/universal-flash/start, and non-dryRun /api/pipeline/run
    const rFlash = await fetch(`${base}/api/flash/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ port: 'COM5', filePath: env.hexFile }),
    });
    assert.equal(rFlash.status, 409);
    assert.match((await rFlash.json()).error, /串口监控正在占用 COM 口/);

    // Missing mode must return 400 BEFORE checking serial monitor lock
    const rUnivNoMode = await fetch(`${base}/api/universal-flash/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePath: env.hexFile }),
    });
    assert.equal(rUnivNoMode.status, 400);

    const rUnivSame = await fetch(`${base}/api/universal-flash/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'c51', port: 'com5', filePath: env.hexFile }),
    });
    assert.equal(rUnivSame.status, 409);

    const rUnivUnspec = await fetch(`${base}/api/universal-flash/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'c51', filePath: env.hexFile }),
    });
    assert.equal(rUnivUnspec.status, 409);

    // wch with transport: 'serial' still returns 409 (both unspecified port and COM5)
    const rUnivWchSerialUnspec = await fetch(`${base}/api/universal-flash/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'wch', transport: 'serial', filePath: env.hexFile }),
    });
    assert.equal(rUnivWchSerialUnspec.status, 409);

    const rUnivWchSerialCom5 = await fetch(`${base}/api/universal-flash/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'wch', transport: 'serial', port: 'COM5', filePath: env.hexFile }),
    });
    assert.equal(rUnivWchSerialCom5.status, 409);

    // stm32-swd and wch (transport: 'usb') without port are NOT blocked by 409 (dryRun)
    const rUnivSwdDry = await fetch(`${base}/api/universal-flash/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'stm32-swd', filePath: env.hexFile, dryRun: true }),
    });
    assert.equal(rUnivSwdDry.status, 200);
    const swdDryText = await rUnivSwdDry.text();
    assert.match(swdDryText, /"success":true/);

    const rUnivWchUsbDry = await fetch(`${base}/api/universal-flash/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'wch', transport: 'usb', filePath: env.hexFile, dryRun: true }),
    });
    assert.equal(rUnivWchUsbDry.status, 200);
    const wchUsbDryText = await rUnivWchUsbDry.text();
    assert.match(wchUsbDryText, /"success":true/);

    const rPipeReal = await fetch(`${base}/api/pipeline/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'c51', port: 'COM5', filePath: env.hexFile, dryRun: false }),
    });
    assert.equal(rPipeReal.status, 409);
    assert.match((await rPipeReal.json()).error, /串口监控正在占用 COM 口/);

    const rPipeC51Unspec = await fetch(`${base}/api/pipeline/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'c51', filePath: env.hexFile, dryRun: false }),
    });
    assert.equal(rPipeC51Unspec.status, 409);

    const rPipeSwdWithCapture = await fetch(`${base}/api/pipeline/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'stm32-swd',
        filePath: env.hexFile,
        dryRun: false,
        serialCapture: true,
        serialPort: 'COM5',
      }),
    });
    assert.equal(rPipeSwdWithCapture.status, 409);

    // dryRun is NOT blocked by serialMonitor
    const rPipeDry = await fetch(`${base}/api/pipeline/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'c51', port: 'COM5', filePath: env.hexFile, dryRun: true }),
    });
    assert.equal(rPipeDry.status, 200);

    // Disconnect serial monitor for SSE abort & activeFlash lock tests
    serialSnap = { connected: false, port: '', baudRate: 115200 };

    // 2. Active flash lock blocks concurrent non-dryRun /api/pipeline/run with 409
    activeFlash = { cancel() {} };
    const rPipeBusy = await fetch(`${base}/api/pipeline/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'c51', port: 'COM5', filePath: env.hexFile, dryRun: false }),
    });
    assert.equal(rPipeBusy.status, 409);
    assert.match((await rPipeBusy.json()).error, /已有烧录任务在运行/);
    activeFlash = null;

    // 3. SSE client disconnect aborts pipeline & clears activeFlash quickly
    const clientAbort = new AbortController();
    const sseRes = await fetch(`${base}/api/pipeline/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({
        project: env.uvproj,
        mode: 'c51',
        port: 'COM5',
        dryRun: false,
        skipBuild: true,
        overrideDir: env.flasherDir,
      }),
      signal: clientAbort.signal,
    });
    assert.equal(sseRes.status, 200);

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let seenFlashRunning = false;
    while (!seenFlashRunning) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      if (chunk.includes('"flash"') && chunk.includes('"running"')) {
        seenFlashRunning = true;
      }
    }
    assert.equal(seenFlashRunning, true);
    assert.ok(activeFlash, 'activeFlash must be registered during non-dryRun pipeline');

    const abortAt = Date.now();
    clientAbort.abort();
    await reader.cancel().catch(() => {});

    for (let i = 0; i < 60 && activeFlash !== null; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const cleanupMs = Date.now() - abortAt;
    assert.equal(activeFlash, null, 'activeFlash must be cleared after SSE client disconnect');
    assert.ok(cleanupMs < 3000, `expected SSE abort cleanup < 3000ms, took ${cleanupMs}ms`);
  } finally {
    if (prevUv4 === undefined) delete process.env.KEIL_UV4_PATH;
    else process.env.KEIL_UV4_PATH = prevUv4;
    server.closeAllConnections?.();
    await new Promise((resolveClose) => server.close(resolveClose));
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('flash-routes: non-dryRun non-serial modes (stm32-swd, wch usb) bypass 409 lock when serial monitor is connected (mock cli)', async () => {
  const env = await createFakePipelineEnv({ flasherDelayMs: 0 });
  const prevUv4 = process.env.KEIL_UV4_PATH;
  process.env.KEIL_UV4_PATH = env.fakeUv4;

  let activeFlash = null;
  const serialMonitor = { getSnapshot: () => ({ connected: true, port: 'COM5', baudRate: 115200 }) };

  const readBody = (req) => new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const txt = Buffer.concat(chunks).toString('utf8').trim();
        resolveBody(txt ? JSON.parse(txt) : {});
      } catch (err) {
        rejectBody(err);
      }
    });
    req.on('error', rejectBody);
  });
  const sendJson = (res, status, payload) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const handled = await handleFlashRoute({
      req,
      res,
      url,
      settings: { project: env.uvproj, flash: { universalDir: env.flasherDir } },
      saveSettings: async () => {},
      run: async () => ({ exitCode: 0, stdout: '0 Error(s), 0 Warning(s).\n', stderr: '' }),
      readBody,
      sendJson,
      readProjectInfo: async () => ({ project: env.uvproj, hexPath: env.hexFile, createHexFile: true }),
      statOrNull: async () => ({ isFile: () => true }),
      getActiveFlash: () => activeFlash,
      setActiveFlash: (next) => { activeFlash = next; },
      serialMonitor,
    });
    if (!handled) sendJson(res, 404, { error: 'not found' });
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const rSwd = await fetch(`${base}/api/universal-flash/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'stm32-swd', filePath: env.hexFile, dryRun: false }),
    });
    assert.equal(rSwd.status, 200);
    assert.match(await rSwd.text(), /"success":true/);

    const rWchUsb = await fetch(`${base}/api/universal-flash/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'wch', transport: 'usb', filePath: env.hexFile, dryRun: false }),
    });
    assert.equal(rWchUsb.status, 200);
    assert.match(await rWchUsb.text(), /"success":true/);

    const rPipeSwd = await fetch(`${base}/api/pipeline/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project: env.uvproj,
        mode: 'stm32-swd',
        dryRun: false,
        skipBuild: true,
        verify: false,
        overrideDir: env.flasherDir,
      }),
    });
    assert.equal(rPipeSwd.status, 200);
    assert.equal((await rPipeSwd.json()).ok, true);

    const rPipeWchUsb = await fetch(`${base}/api/pipeline/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project: env.uvproj,
        mode: 'wch',
        transport: 'usb',
        dryRun: false,
        skipBuild: true,
        verify: false,
        overrideDir: env.flasherDir,
      }),
    });
    assert.equal(rPipeWchUsb.status, 200);
    assert.equal((await rPipeWchUsb.json()).ok, true);
  } finally {
    if (prevUv4 === undefined) delete process.env.KEIL_UV4_PATH;
    else process.env.KEIL_UV4_PATH = prevUv4;
    server.closeAllConnections?.();
    await new Promise((resolveClose) => server.close(resolveClose));
    await rm(env.dir, { recursive: true, force: true });
  }
});

function ihexRecord(type, addr16, data) {
  const bytes = [data.length, (addr16 >> 8) & 0xff, addr16 & 0xff, type, ...data];
  const sum = bytes.reduce((acc, b) => (acc + b) & 0xff, 0);
  bytes.push((0x100 - sum) & 0xff);
  return ':' + bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join('');
}

test('runBuildFlashPipeline: read-back verify passes on matching read-back and fails on mismatch (fake flasher, no hardware)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keil-pipe-verify-'));
  const prevUv4 = process.env.KEIL_UV4_PATH;
  const prevReadback = process.env.FAKE_READBACK_FILE;
  const prevArgv = process.env.FAKE_VERIFY_ARGV_FILE;
  try {
    const flasherDir = join(dir, 'fake-flasher');
    const cliDir = join(flasherDir, 'src', 'cli');
    const objDir = join(dir, 'Objects');
    await mkdir(cliDir, { recursive: true });
    await mkdir(objDir, { recursive: true });

    const hexFile = join(objDir, 'app.hex');
    const hexText = [
      ihexRecord(0x04, 0, [0x08, 0x00]),
      ihexRecord(0x00, 0x0000, [0x11, 0x22, 0x33, 0x44]),
      ':00000001FF',
      '',
    ].join('\n');
    await writeFile(hexFile, hexText, 'utf8');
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
        "if (cmd === 'list-modes') { console.log(JSON.stringify([{ mode: 'stm32-swd', name: 'STM32 (SWD)', capabilities: { flash: true, read: true } }])); process.exit(0); }",
        "if (cmd === 'flash') { console.log('[progress 100%] flashed'); process.exit(0); }",
        "if (cmd === 'read') {",
        '  const out = val(\'--out\');',
        '  fs.writeFileSync(process.env.FAKE_VERIFY_ARGV_FILE, JSON.stringify(argv), \'utf8\');',
        '  const bytes = JSON.parse(fs.readFileSync(process.env.FAKE_READBACK_FILE, \'utf8\'));',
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
    const argvFile = join(dir, 'read-argv.json');
    process.env.KEIL_UV4_PATH = join(dir, 'UV4.exe');
    process.env.FAKE_READBACK_FILE = readbackFile;
    process.env.FAKE_VERIFY_ARGV_FILE = argvFile;
    // 1. Matching read-back -> verify passes and args carry read range derived from the HEX.
    await writeFile(readbackFile, JSON.stringify([0x11, 0x22, 0x33, 0x44]), 'utf8');
    const okReport = await runBuildFlashPipeline({
      project: uvproj,
      mode: 'stm32-swd',
      target: 'stm32f103rc',
      overrideDir: flasherDir,
      dryRun: false,
      skipBuild: true,
    });
    assert.equal(okReport.ok, true);
    assert.equal(okReport.stages.verify.ok, true);
    assert.equal(okReport.stages.verify.status, 'passed');
    assert.equal(okReport.stages.verify.readBaseAddress, '0x08000000');
    assert.equal(okReport.stages.verify.readLength, 4);
    assert.equal(okReport.stages.verify.readBytes, 4);
    assert.equal(okReport.stages.verify.matchedBytes, 4);
    assert.equal(okReport.stages.verify.mismatchedBytes, 0);
    assert.match(okReport.reportMarkdown, /## 6\. Read-back Verify/);
    const readArgv = JSON.parse(await readFile(argvFile, 'utf8'));
    assert.equal(readArgv[0], 'read');
    assert.ok(readArgv.includes('--length') && readArgv[readArgv.indexOf('--length') + 1] === '4');
    assert.ok(readArgv.includes('--address') && readArgv[readArgv.indexOf('--address') + 1] === '0x08000000');

    // 2. One byte differs -> verify fails, first mismatch points at 0x08000001.
    await writeFile(readbackFile, JSON.stringify([0x11, 0x99, 0x33, 0x44]), 'utf8');
    const badReport = await runBuildFlashPipeline({
      project: uvproj,
      mode: 'stm32-swd',
      target: 'stm32f103rc',
      overrideDir: flasherDir,
      dryRun: false,
      skipBuild: true,
    });
    assert.equal(badReport.ok, false);
    assert.equal(badReport.stages.flash.ok, true);
    assert.equal(badReport.stages.verify.ok, false);
    assert.equal(badReport.stages.verify.status, 'failed');
    assert.equal(badReport.stages.verify.mismatchedBytes, 1);
    assert.equal(badReport.stages.verify.firstMismatch.address, '0x08000001');
    assert.equal(badReport.stages.verify.firstMismatch.expected, 0x22);
    assert.equal(badReport.stages.verify.firstMismatch.actual, 0x99);
    assert.match(badReport.reportMarkdown, /FAIL/);

    // 3. verify:false -> skipped(disabled), overall still ok.
    await writeFile(readbackFile, JSON.stringify([0x11, 0x22, 0x33, 0x44]), 'utf8');
    const disabledReport = await runBuildFlashPipeline({
      project: uvproj,
      mode: 'stm32-swd',
      target: 'stm32f103rc',
      overrideDir: flasherDir,
      dryRun: false,
      skipBuild: true,
      verify: false,
    });
    assert.equal(disabledReport.ok, true);
    assert.equal(disabledReport.stages.verify.status, 'skipped');
    assert.equal(disabledReport.stages.verify.reason, 'disabled');

    // 4. Mode without read capability -> skipped(read-unsupported), overall ok.
    const unsupportedReport = await runBuildFlashPipeline({
      project: uvproj,
      mode: 'c51',
      port: 'COM3',
      overrideDir: flasherDir,
      dryRun: false,
      skipBuild: true,
    });
    assert.equal(unsupportedReport.ok, true);
    assert.equal(unsupportedReport.stages.verify.status, 'skipped');
    assert.equal(unsupportedReport.stages.verify.reason, 'read-unsupported');
  } finally {
    if (prevUv4 === undefined) delete process.env.KEIL_UV4_PATH;
    else process.env.KEIL_UV4_PATH = prevUv4;
    if (prevReadback === undefined) delete process.env.FAKE_READBACK_FILE;
    else process.env.FAKE_READBACK_FILE = prevReadback;
    if (prevArgv === undefined) delete process.env.FAKE_VERIFY_ARGV_FILE;
    else process.env.FAKE_VERIFY_ARGV_FILE = prevArgv;
    await rm(dir, { recursive: true, force: true });
  }
});
