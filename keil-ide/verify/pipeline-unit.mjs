#!/usr/bin/env node
/** Unit + HTTP integration tests for keil-pipeline.mjs and POST /api/pipeline/run. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePipelineFlasherDir, runBuildFlashPipeline } from '../../keil-pipeline.mjs';
import { resolveUniversalFlasherRoot } from '../../keil-universal-flasher.mjs';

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
    ['inspect:running', 'inspect:ok', 'build:skipped', `artifact:${artifactStatus}`, 'flash:running', 'flash:ok'],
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
