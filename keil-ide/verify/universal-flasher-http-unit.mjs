#!/usr/bin/env node
/** Real HTTP + SSE regression for /api/universal-flash/* endpoints. */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { resolveUniversalFlasherRoot } from '../../keil-universal-flasher.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const sandbox = await mkdtemp(join(tmpdir(), 'uf-http-'));
const settingsPath = join(sandbox, 'settings.json');
await writeFile(settingsPath, '{}\n', 'utf8');

const hasSiblingFlasher = Boolean(resolveUniversalFlasherRoot());

const freePort = () => new Promise((resolvePort, reject) => {
  const probe = createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const port = probe.address().port;
    probe.close(() => resolvePort(port));
  });
});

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

async function waitHealth() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server.mjs failed to start in time');
}

try {
  await waitHealth();

  // 1. GET /api/universal-flash/status
  const statusRes = await fetch(`${base}/api/universal-flash/status`);
  assert.equal(statusRes.status, 200);
  const statusData = await statusRes.json();
  assert.equal(statusData.busy, false);

  if (hasSiblingFlasher) {
    assert.equal(statusData.linked, true);
    assert.equal(statusData.modes.length, 6);
  } else {
    assert.equal(statusData.linked, false);
    assert.deepEqual(statusData.modes, []);
  }

  // 2. Method guard: GET /api/universal-flash/start -> 405
  const methodRes = await fetch(`${base}/api/universal-flash/start`);
  assert.equal(methodRes.status, 405);

  // 3. POST /api/universal-flash/start (dryRun SSE)
  const sseRes = await fetch(`${base}/api/universal-flash/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({
      mode: 'esp',
      port: 'COM4',
      filePath: 'D:\\fw\\app.bin',
      target: 'esp32s3',
      address: '0x10000',
      dryRun: true,
    }),
  });
  assert.equal(sseRes.status, 200);
  assert.ok(String(sseRes.headers.get('content-type')).includes('text/event-stream'));
  const sseText = await sseRes.text();
  const doneLine = sseText.split('\n').find((l) => l.startsWith('data:') && l.includes('"done"'));
  assert.ok(doneLine, `Expected done SSE frame, got: ${sseText}`);
  const donePayload = JSON.parse(doneLine.slice(5).trim());

  if (hasSiblingFlasher) {
    assert.equal(donePayload.done.success, true);
    assert.equal(donePayload.done.dryRun, true);
    assert.ok(donePayload.done.preview.args.includes('write-flash'));
  } else {
    assert.equal(donePayload.done.success, false);
    assert.ok(donePayload.done.error);
  }

  console.log(`PASS  /api/universal-flash/* HTTP + SSE regression (linked=${hasSiblingFlasher})`);
} finally {
  child.kill();
  await rm(sandbox, { recursive: true, force: true }).catch(() => {});
}
