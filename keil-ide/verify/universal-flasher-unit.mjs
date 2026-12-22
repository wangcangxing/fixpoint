import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildUniversalFlashArgs,
  buildUniversalReadArgs,
  discoverUniversalFlasher,
  listUniversalModes,
  resolveUniversalFlasherRoot,
  startUniversalFlash,
  startUniversalRead,
} from '../../keil-universal-flasher.mjs';
import { makeNodeRunner } from '../../keil-core.mjs';

const hasSiblingFlasher = Boolean(resolveUniversalFlasherRoot());

test('resolveUniversalFlasherRoot: 找不到外置工程时返回 null 不抛错', () => {
  const missing = resolveUniversalFlasherRoot(path.join(os.tmpdir(), '__non_existent_uf__'));
  assert.equal(missing, null);
});

test('buildUniversalFlashArgs: 构造带 dry-run 与多参数的 CLI 命令', () => {
  const args = buildUniversalFlashArgs({
    cliPath: 'D:\\program\\universal-flasher\\src\\cli\\flasher-cli.js',
    mode: 'esp',
    filePath: 'D:\\fw\\app.bin',
    port: 'COM4',
    baud: 460800,
    target: 'esp32s3',
    address: '0x10000',
    dryRun: true,
  });
  assert.deepEqual(args, [
    'D:\\program\\universal-flasher\\src\\cli\\flasher-cli.js',
    'flash', '--mode', 'esp', '--file', 'D:\\fw\\app.bin',
    '--port', 'COM4', '--baud', '460800', '--target', 'esp32s3',
    '--address', '0x10000', '--dry-run', '--json',
  ]);
});

test('discoverUniversalFlasher: 在缺少外置工程时优雅降级为 linked=false', async () => {
  const run = makeNodeRunner();
  const info = await discoverUniversalFlasher(run, path.join(os.tmpdir(), '__non_existent_uf__'));
  assert.equal(info.linked, false);
  assert.ok(info.error);
  assert.deepEqual(info.modes, []);
});

test('discoverUniversalFlasher & dryRun: 仅在同级存在 universal-flasher 时验证真实联动', async (t) => {
  if (!hasSiblingFlasher) {
    t.skip('CI 或独立环境未同级放置 universal-flasher，跳过联动断言');
    return;
  }
  const run = makeNodeRunner();
  const info = await discoverUniversalFlasher(run);
  assert.equal(info.linked, true);
  assert.equal(info.modes.length, 6);

  const task = startUniversalFlash({
    mode: 'stm32-swd',
    filePath: 'D:\\fw\\demo.bin',
    target: 'stm32f103rc',
    address: '0x08000000',
    dryRun: true,
  });
  const outcome = await task.done;
  assert.equal(outcome.ok, true);
  assert.equal(outcome.dryRun, true);
  assert.equal(outcome.preview?.mode, 'stm32-swd');
  assert.ok(outcome.preview?.args.includes('0x08000000'));
});

test('discoverUniversalFlasher: 传入打包安装目录也可自动识别模式与 7/7 引擎', async (t) => {
  const installedDir = 'D:\\program\\universal-flasher\\dist\\Universal-MCU-Flasher-win32-x64';
  if (!fs.existsSync(installedDir)) {
    t.skip('CI 或独立环境未包含打包安装目录，跳过实机目录断言');
    return;
  }
  const run = makeNodeRunner();
  const info = await discoverUniversalFlasher(run, installedDir);
  assert.equal(info.linked, true);
  assert.equal(info.layout, 'installed');
  assert.equal(info.hasExe, true);
  assert.equal(info.modes.length, 6);
  assert.equal(info.doctor?.readyCount, 7);
});

test('discoverUniversalFlasher: 传入无效文件夹时明确返回 linked=false', async () => {
  const run = makeNodeRunner();
  const info = await discoverUniversalFlasher(run, 'D:\\program\\not-a-flasher-dir');
  assert.equal(info.linked, false);
  assert.equal(info.modes.length, 0);
});

test('R6 index.html: 烧录弹窗包含动态通道字段、无重复 id 且 div 开闭平衡', () => {
  const indexPath = path.resolve('keil-ide/public/index.html');
  const html = fs.readFileSync(indexPath, 'utf8');

  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  const counts = new Map();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  const duplicates = [...counts.entries()].filter(([, n]) => n > 1);
  assert.deepEqual(duplicates, [], `index.html 存在重复 id: ${JSON.stringify(duplicates)}`);

  const requiredIds = [
    'flash-modal',
    'flash-mode',
    'flash-target',
    'flash-port',
    'flash-port-field',
    'btn-flash-ports',
    'flash-baud',
    'flash-baud-field',
    'flash-protocol',
    'flash-protocol-field',
    'flash-autoreset',
    'flash-autoreset-field',
    'flash-probe',
    'flash-probe-field',
    'flash-transport',
    'flash-transport-field',
    'flash-address',
    'flash-address-field',
    'flash-tip',
    'btn-flash-open-gui',
  ];
  for (const id of requiredIds) {
    assert.ok(counts.has(id), `index.html 缺少必需元素 #${id}`);
  }

  for (const mode of ['stc-native', 'c51', 'stm32-swd', 'stm32-isp', 'esp', 'wch', 'avr']) {
    assert.ok(html.includes(`value="${mode}"`), `index.html #flash-mode 缺少选项 ${mode}`);
  }
  assert.ok(html.includes('<option value="usb">'), '#flash-transport 缺少 usb 选项');
  assert.ok(html.includes('<option value="serial">'), '#flash-transport 缺少 serial 选项');

  const openDivs = (html.match(/<div\b/gi) || []).length;
  const closeDivs = (html.match(/<\/div\s*>/gi) || []).length;
  assert.equal(openDivs, closeDivs, `index.html div 开闭不平衡: ${openDivs} vs ${closeDivs}`);
});

test('R6 app.js: 烧录弹窗按通道动态联动并正确构造请求载荷', () => {
  const appPath = path.resolve('keil-ide/public/app.js');
  const appJs = fs.readFileSync(appPath, 'utf8');

  const fnStart = appJs.indexOf('function updateFlashModalForMode()');
  const refreshStart = appJs.indexOf('async function refreshFlashStatus(');
  const startFlashStart = appJs.indexOf('async function startFlash()');
  const cancelFlashStart = appJs.indexOf('async function cancelFlash()');
  assert.ok(fnStart >= 0 && refreshStart > fnStart, '缺少 updateFlashModalForMode()');
  assert.ok(startFlashStart >= 0 && cancelFlashStart > startFlashStart, '缺少 startFlash()');

  const modalFnBody = appJs.slice(fnStart, refreshStart);
  const refreshBody = appJs.slice(refreshStart, appJs.indexOf('function renderUniversalFlashModules('));
  const startFlashBody = appJs.slice(startFlashStart, cancelFlashStart);

  // 1. updateFlashModalForMode 覆盖 stm32-swd / wch / esp / avr / stm32-isp / c51 / stc-native 动态联动
  assert.match(modalFnBody, /stm32-swd/);
  assert.match(modalFnBody, /flash-probe-field/);
  assert.match(modalFnBody, /flash-address-field/);
  assert.match(modalFnBody, /0x08000000/);
  assert.match(modalFnBody, /flash-transport-field/);
  assert.match(modalFnBody, /transport === 'serial'/);
  assert.match(modalFnBody, /460800/);
  assert.match(modalFnBody, /921600/);
  assert.match(modalFnBody, /0x0 \(App 常用 0x10000\)/);
  assert.match(modalFnBody, /57600/);
  assert.match(modalFnBody, /115200/);
  assert.match(modalFnBody, /3\.3V/);
  assert.match(modalFnBody, /BOOT/);

  // 2. refreshFlashStatus 在 fillSelect($('flash-baud'), ...) 之后调用 updateFlashModalForMode()，并填充 #flash-probe
  const fillBaudIdx = refreshBody.indexOf("fillSelect($('flash-baud')");
  const updateAfterBaudIdx = refreshBody.indexOf('updateFlashModalForMode()');
  assert.ok(fillBaudIdx >= 0 && updateAfterBaudIdx > fillBaudIdx, 'refreshFlashStatus 必须在填充波特率后调用 updateFlashModalForMode()');
  assert.match(refreshBody, /uData\?\.probes/);
  assert.match(refreshBody, /probe\?\.uid \|\| probe\?\.id \|\| probe\?\.name/);

  // 3. openFlash 与 change 事件绑定
  assert.match(appJs, /async function openFlash\(\)\s*\{[\s\S]*?updateFlashModalForMode\(\)/);
  assert.match(appJs, /\$\('flash-mode'\)\.onchange\s*=[\s\S]*?updateFlashModalForMode\(\)/);
  assert.match(appJs, /\$\('flash-transport'\)\.onchange\s*=[\s\S]*?updateFlashModalForMode\(\)/);

  // 4. startFlash 校验串口需求、透传 probeId/transport/address，且 SWD / WCH-USB 不发送 port/baud
  assert.match(startFlashBody, /const usesSerial = mode !== 'stm32-swd' && !\(mode === 'wch' && transport !== 'serial'\)/);
  assert.match(startFlashBody, /usesSerial \? \{ port, baud \} : \{\}/);
  assert.match(startFlashBody, /probeId/);
  assert.match(startFlashBody, /address/);
  assert.match(startFlashBody, /transport/);

  // 5. isStcNative 未记住波特率时回退 115200（避免从 esp 切回保留 460800）
  assert.match(modalFnBody, /state\.flashStatus\?\.flash\?\.baud\s*\?\?\s*115200/);

  // 6. flash-routes.mjs 按通道判定串口占用锁，不对 SWD / WCH-USB / dryRun 误报 409
  const routesPath = path.resolve('keil-ide/routes/flash-routes.mjs');
  const routesJs = fs.readFileSync(routesPath, 'utf8');
  assert.match(routesJs, /function modeUsesSerial\s*\(\s*mode,\s*transport\s*\)/);
  assert.match(routesJs, /!body\.dryRun\s*&&\s*modeUsesSerial\(mode,\s*body\.transport\)\s*&&\s*isSerialMonitorBlocking/);
  assert.match(routesJs, /modeUsesSerial\(mode,\s*pipelineParams\.transport\)/);
  assert.match(routesJs, /pipelineParams\.serialCapture/);
});

test('buildUniversalReadArgs: 构造回读命令并始终带 --json 与 --out', () => {
  const args = buildUniversalReadArgs({
    cliPath: 'D:\\program\\universal-flasher\\src\\cli\\flasher-cli.js',
    mode: 'stm32-swd',
    outFile: 'C:\\tmp\\backup.bin',
    length: 256,
    target: 'stm32f103rc',
    address: '0x08000000',
    probeId: 'probe-1',
  });
  assert.deepEqual(args, [
    'D:\\program\\universal-flasher\\src\\cli\\flasher-cli.js',
    'read', '--mode', 'stm32-swd', '--out', 'C:\\tmp\\backup.bin', '--json',
    '--length', '256', '--target', 'stm32f103rc', '--address', '0x08000000', '--probe', 'probe-1',
  ]);
});

test('startUniversalRead: dry-run 走真实 CLI 返回回读预览，不支持回读的模式明确报错', async (t) => {
  if (!hasSiblingFlasher) {
    t.skip('CI 或独立环境未同级放置 universal-flasher，跳过联动断言');
    return;
  }
  const okTask = startUniversalRead({
    mode: 'stm32-swd',
    outFile: 'C:\\tmp\\keil-backup.bin',
    length: 256,
    target: 'cortex_m',
    address: '0x08000000',
    dryRun: true,
  });
  const okOutcome = await okTask.done;
  assert.equal(okOutcome.ok, true);
  assert.equal(okOutcome.dryRun, true);
  assert.equal(okOutcome.preview?.action, 'read');
  assert.equal(okOutcome.preview?.mode, 'stm32-swd');
  assert.ok(Array.isArray(okOutcome.preview?.args));
  assert.match(okOutcome.preview.args.join(' '), /savemem 0x08000000 256/);

  const badTask = startUniversalRead({
    mode: 'c51',
    outFile: 'C:\\tmp\\keil-backup.bin',
    port: 'COM3',
    dryRun: true,
  });
  const badOutcome = await badTask.done;
  assert.equal(badOutcome.ok, false);
  assert.match(badOutcome.error, /不支持读取|备份 Flash/);

  const run = makeNodeRunner();
  const modes = await listUniversalModes(run);
  assert.equal(modes.length, 6);
  const readCap = Object.fromEntries(modes.map((m) => [m.mode, m.capabilities?.read === true]));
  assert.deepEqual(readCap, {
    c51: false,
    'stm32-swd': true,
    'stm32-isp': true,
    esp: true,
    wch: false,
    avr: true,
  });
});
