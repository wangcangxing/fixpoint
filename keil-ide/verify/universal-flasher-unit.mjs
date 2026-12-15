import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildUniversalFlashArgs,
  discoverUniversalFlasher,
  resolveUniversalFlasherRoot,
  startUniversalFlash,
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
