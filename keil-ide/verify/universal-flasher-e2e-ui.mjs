#!/usr/bin/env node
/**
 * Full-chain E2E acceptance:
 * 1. Launches staged `build/app/server.mjs` (verifying packaged artifact works standalone).
 * 2. Launches headless Chrome + CDP against it.
 * 3. Opens `#flash-modal`, verifies `#btn-flash-open-gui`, `#flash-mode` (7 options), `#flash-target`,
 *    triggers `dryRun` universal flash SSE via browser `fetch('/api/universal-flash/start')` from the page context,
 *    and verifies `/api/universal-flash/cancel` + 400 error guards.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const stagedServer = join(root, 'build', 'app', 'server.mjs');
if (!existsSync(stagedServer)) {
  console.error(`Missing staged server: ${stagedServer}. Run 'npm run stage' first.`);
  process.exit(1);
}

const port = 4891;
const chromePort = 9341;
const base = `http://127.0.0.1:${port}`;
const work = await mkdtemp(join(tmpdir(), 'uf-e2e-'));
const home = join(work, 'home');
await mkdir(home, { recursive: true });
await writeFile(join(work, 'settings.json'), '{}\n', 'utf8');

let failed = 0;
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      got      ${JSON.stringify(actual)}\n      expected ${JSON.stringify(expected)}`}`);
};

const children = [];
const cleanup = () => {
  for (const c of children) {
    try { c.kill(); } catch {}
  }
};
process.on('exit', cleanup);

children.push(
  spawn(process.execPath, [stagedServer], {
    cwd: join(root, 'build', 'app'),
    env: {
      ...process.env,
      USERPROFILE: home,
      HOME: home,
      KEIL_IDE_PORT: String(port),
      KEIL_IDE_SETTINGS: join(work, 'settings.json'),
      KEIL_IDE_INLINE: '0',
    },
    stdio: 'ignore',
    windowsHide: true,
  })
);

const waitFor = async (url, attempts = 80) => {
  for (let i = 0; i < attempts; i++) {
    const ok = await fetch(url).then((r) => r.ok).catch(() => false);
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
};

if (!(await waitFor(`${base}/api/health`))) {
  console.error(`Staged server failed to listen on ${base}`);
  process.exit(2);
}
check('暂存产物 build/app/server.mjs 启动就绪', true, true);

// HTTP 边界验证: cancel & 400
const cancelRes = await fetch(`${base}/api/universal-flash/cancel`, { method: 'POST' });
check('POST /api/universal-flash/cancel 返回 200', cancelRes.status, 200);

const badStartRes = await fetch(`${base}/api/universal-flash/start`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({}),
});
check('POST /api/universal-flash/start 缺 mode 返回 400', badStartRes.status, 400);

// 启动 headless Chrome CDP
const chromeExe = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => existsSync(p));

if (!chromeExe) {
  console.error('No Chrome/Edge found for CDP verification');
  process.exit(1);
}

children.push(
  spawn(
    chromeExe,
    [
      '--headless=new',
      '--disable-gpu',
      `--remote-debugging-port=${chromePort}`,
      `--user-data-dir=${join(work, 'chrome')}`,
      `${base}/`,
    ],
    { stdio: 'ignore', windowsHide: true }
  )
);

if (!(await waitFor(`http://127.0.0.1:${chromePort}/json/list`))) {
  console.error('Headless browser CDP failed to start');
  process.exit(2);
}

const targets = await (await fetch(`http://127.0.0.1:${chromePort}/json/list`)).json();
const page = targets.find((t) => t.type === 'page' && t.url.startsWith(base));
if (!page) throw new Error('No CDP page target found');

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => { ws.onopen = r; });

let msgId = 0;
const cdp = (method, params = {}) =>
  new Promise((resolveCdp, rejectCdp) => {
    const id = ++msgId;
    const onMsg = (ev) => {
      const data = JSON.parse(ev.data);
      if (data.id === id) {
        ws.removeEventListener('message', onMsg);
        if (data.error) rejectCdp(new Error(data.error.message));
        else resolveCdp(data.result);
      }
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id, method, params }));
  });

const evalPage = async (expression) => {
  const res = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (res.exceptionDetails) {
    throw new Error(`Page eval error: ${res.exceptionDetails.text}`);
  }
  return res.result?.value;
};

await cdp('Runtime.enable');
await new Promise((r) => setTimeout(r, 800));

const uiCheck = await evalPage(`(async () => {
  document.getElementById('btn-flash').click();
  await new Promise(r => setTimeout(r, 300));
  const modalOpen = !document.getElementById('flash-modal').classList.contains('hidden');
  const openGuiExists = Boolean(document.getElementById('btn-flash-open-gui'));
  const modes = [...document.getElementById('flash-mode').options].map(o => o.value);
  document.getElementById('flash-mode').value = 'esp';
  document.getElementById('flash-target').value = 'esp32s3';

  // 从真实浏览器页面上下文发起 dryRun SSE 全链路请求
  const resp = await fetch('/api/universal-flash/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({
      mode: document.getElementById('flash-mode').value,
      port: 'COM4',
      filePath: 'D:\\\\fw\\\\app.bin',
      target: document.getElementById('flash-target').value,
      address: '0x10000',
      dryRun: true
    })
  });
  const sseText = await resp.text();
  return { modalOpen, openGuiExists, modes, hasDryRunDone: sseText.includes('"dryRun":true') && sseText.includes('"success":true') };
})()`);

check('真实浏览器打开烧录弹窗', uiCheck.modalOpen, true);
check('存在「打开独立烧录器」按钮', uiCheck.openGuiExists, true);
check('烧录通道包含 7 个模式', uiCheck.modes, ['stc-native', 'c51', 'stm32-swd', 'stm32-isp', 'esp', 'wch', 'avr']);
check('浏览器上下文发起通用烧录 dryRun SSE 成功', uiCheck.hasDryRunDone, true);

ws.close();
cleanup();
await rm(work, { recursive: true, force: true }).catch(() => {});

if (failed > 0) process.exit(1);
console.log('\nall E2E checks passed');
