import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildUniversalFlashArgs,
  discoverUniversalFlasher,
  resolveUniversalFlasherRoot,
  startUniversalFlash,
} from '../../keil-universal-flasher.mjs';
import { makeNodeRunner } from '../../keil-core.mjs';

test('resolveUniversalFlasherRoot: 自动定位同级 universal-flasher 工程', () => {
  const resolved = resolveUniversalFlasherRoot();
  assert.ok(resolved, '应能定位到 universal-flasher 根目录');
  assert.ok(resolved.cliPath.endsWith('flasher-cli.js'));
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

test('discoverUniversalFlasher: 成功获取 6 种烧录模式与打包 exe 状态', async () => {
  const run = makeNodeRunner();
  const info = await discoverUniversalFlasher(run);
  assert.equal(info.linked, true);
  assert.equal(info.hasExe, true);
  assert.equal(info.modes.length, 6);
});

test('startUniversalFlash: dryRun=true 全链路预演不触碰硬件', async () => {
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
