/**
 * Universal MCU Flasher integration bridge for Fixpoint (`keil-ai-loop`).
 *
 * Links `keil-ai-loop` with `D:\program\universal-flasher` via its stable CLI / EXE
 * boundary (zero code duplication, preserves PolyForm-Noncommercial / GPL process separation).
 *
 * @module keil-universal-flasher
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Resolve the `universal-flasher` project root on disk.
 * Order: `UNIVERSAL_FLASHER_DIR` env -> sibling `../universal-flasher` -> `D:\program\universal-flasher`.
 */
export function resolveUniversalFlasherRoot(overrideDir = '') {
  const candidates = overrideDir
    ? [overrideDir]
    : [
        process.env.UNIVERSAL_FLASHER_DIR,
        path.resolve(__dirname, '..', 'universal-flasher'),
        'D:\\program\\universal-flasher',
      ].filter(Boolean);

  for (const dir of candidates) {
    // 1. 源码工程布局
    const srcCli = path.join(dir, 'src', 'cli', 'flasher-cli.js');
    if (fs.existsSync(srcCli)) {
      return {
        root: dir,
        layout: 'source',
        cliPath: srcCli,
        exePath: path.join(dir, 'dist', 'Universal-MCU-Flasher-win32-x64', 'Universal-MCU-Flasher.exe'),
        launcherCmd: path.join(dir, '启动烧录器.cmd'),
      };
    }
    // 2. 打包后的安装文件夹布局（Universal-MCU-Flasher-win32-x64）
    const installedCli = path.join(dir, 'resources', 'app', 'src', 'cli', 'flasher-cli.js');
    if (fs.existsSync(installedCli)) {
      return {
        root: dir,
        layout: 'installed',
        cliPath: installedCli,
        exePath: path.join(dir, 'Universal-MCU-Flasher.exe'),
        launcherCmd: path.join(dir, 'flasher-cli.cmd'),
      };
    }
  }
  return null;
}

/**
 * Build CLI arguments for `universal-flasher` (pure function, easy to unit-test).
 */
export function buildUniversalFlashArgs({
  cliPath,
  mode,
  filePath,
  port,
  baud,
  target,
  address,
  transport,
  programmer,
  handshake,
  trim,
  eepromFile,
  probeId,
  dryRun = false,
}) {
  const args = [cliPath, 'flash', '--mode', mode, '--file', filePath];
  if (port) args.push('--port', port);
  if (baud) args.push('--baud', String(baud));
  if (target) args.push('--target', target);
  if (address) args.push('--address', address);
  if (transport) args.push('--transport', transport);
  if (programmer) args.push('--programmer', programmer);
  if (handshake) args.push('--handshake', String(handshake));
  if (trim) args.push('--trim', String(trim));
  if (eepromFile) args.push('--eeprom', eepromFile);
  if (probeId) args.push('--probe', probeId);
  if (dryRun) args.push('--dry-run', '--json');
  return args;
}

/**
 * Build CLI arguments for `universal-flasher read` (flash read-back / backup).
 * Mirrors `buildUniversalFlashArgs`; `--json` is always passed so the caller can parse the result.
 */
export function buildUniversalReadArgs({
  cliPath,
  mode,
  outFile,
  length,
  port,
  baud,
  target,
  address,
  transport,
  programmer,
  probeId,
  dryRun = false,
}) {
  const args = [cliPath, 'read', '--mode', mode, '--out', outFile, '--json'];
  if (length) args.push('--length', String(length));
  if (port) args.push('--port', port);
  if (baud) args.push('--baud', String(baud));
  if (target) args.push('--target', target);
  if (address) args.push('--address', address);
  if (transport) args.push('--transport', transport);
  if (programmer) args.push('--programmer', programmer);
  if (probeId) args.push('--probe', probeId);
  if (dryRun) args.push('--dry-run');
  return args;
}

/**
 * Probe whether `universal-flasher` is linked and return supported modes & packaged exe availability.
 */
export async function discoverUniversalFlasher(run, overrideDir = '', signal) {
  const resolved = resolveUniversalFlasherRoot(overrideDir);
  if (!resolved) {
    return {
      linked: false,
      error: '未找到 universal-flasher 工程（请检查同级目录或设置 UNIVERSAL_FLASHER_DIR）',
      modes: [],
    };
  }

  const [modesRes, doctorRes] = await Promise.all([
    run([process.execPath, resolved.cliPath, 'list-modes', '--json'], { graceMs: 6000, signal }).catch(() => undefined),
    run([process.execPath, resolved.cliPath, 'doctor', '--json'], { graceMs: 8000, signal }).catch(() => undefined),
  ]);

  let modes = [];
  if (modesRes && modesRes.exitCode === 0) {
    try {
      modes = JSON.parse(modesRes.stdout);
    } catch {
      modes = [];
    }
  }

  let doctor = null;
  if (doctorRes && doctorRes.exitCode === 0) {
    try {
      doctor = JSON.parse(doctorRes.stdout);
    } catch {
      doctor = null;
    }
  }

  return {
    linked: true,
    root: resolved.root,
    layout: resolved.layout,
    cliPath: resolved.cliPath,
    hasExe: fs.existsSync(resolved.exePath),
    exePath: fs.existsSync(resolved.exePath) ? resolved.exePath : '',
    hasLauncher: fs.existsSync(resolved.launcherCmd),
    modes,
    doctor,
  };
}

/**
 * List flasher modes + capabilities via `universal-flasher list-modes --json`
 * (cheaper than `discoverUniversalFlasher`, which also runs `doctor`).
 */
export async function listUniversalModes(run, overrideDir = '', signal) {
  const resolved = resolveUniversalFlasherRoot(overrideDir);
  if (!resolved) return [];
  const res = await run([process.execPath, resolved.cliPath, 'list-modes', '--json'], {
    graceMs: 6000,
    signal,
  }).catch(() => undefined);
  if (!res || res.exitCode !== 0) return [];
  try {
    const parsed = JSON.parse(res.stdout);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * List SWD probes via `universal-flasher` CLI.
 */
export async function listUniversalProbes(run, overrideDir = '', signal) {
  const resolved = resolveUniversalFlasherRoot(overrideDir);
  if (!resolved) return [];
  const res = await run([process.execPath, resolved.cliPath, 'scan-probes', '--json'], {
    graceMs: 8000,
    signal,
  }).catch(() => undefined);
  if (!res || res.exitCode !== 0) return [];
  try {
    return JSON.parse(res.stdout);
  } catch {
    return [];
  }
}

/**
 * Start a streaming flash (or `--dry-run` preview) through `universal-flasher` CLI.
 * Returns `{ cancel(), done }`.
 */
export function startUniversalFlash({
  overrideDir = '',
  mode,
  filePath,
  port,
  baud,
  target,
  address,
  transport,
  programmer,
  handshake,
  trim,
  eepromFile,
  probeId,
  dryRun = false,
  send = () => {},
}) {
  const resolved = resolveUniversalFlasherRoot(overrideDir);
  if (!resolved) {
    return {
      cancel() {},
      done: Promise.resolve({ ok: false, error: '未找到 universal-flasher 工程目录' }),
    };
  }

  const args = buildUniversalFlashArgs({
    cliPath: resolved.cliPath,
    mode,
    filePath,
    port,
    baud,
    target,
    address,
    transport,
    programmer,
    handshake,
    trim,
    eepromFile,
    probeId,
    dryRun,
  });

  let cancelled = false;
  const child = spawn(process.execPath, args, {
    cwd: resolved.root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const killTree = () => {
    if (!child.pid) return;
    if (process.platform === 'win32') {
      try {
        execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        return;
      } catch {
        // fallback to child.kill()
      }
    }
    try {
      child.kill();
    } catch {
      // ignore
    }
  };

  let stdoutBuf = '';
  let stderrBuf = '';
  let stdoutPartial = '';
  let stderrPartial = '';

  const emitLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    const progMatch = /^\[progress\s+(\d+)%\]\s*(.*)$/i.exec(line);
    if (progMatch) {
      send({
        kind: 'progress',
        percent: Number(progMatch[1]),
        detail: progMatch[2] || '',
      });
    } else {
      send({ kind: 'log', text: line });
    }
  };

  const onChunk = (isStderr) => (chunk) => {
    const text = chunk.toString('utf8');
    if (isStderr) {
      stderrBuf += text;
      const parts = (stderrPartial + text).split(/\r?\n/);
      stderrPartial = parts.pop() ?? '';
      for (const part of parts) emitLine(part);
    } else {
      stdoutBuf += text;
      const parts = (stdoutPartial + text).split(/\r?\n/);
      stdoutPartial = parts.pop() ?? '';
      for (const part of parts) emitLine(part);
    }
  };

  child.stdout.on('data', onChunk(false));
  child.stderr.on('data', onChunk(true));

  const done = new Promise((resolve) => {
    child.on('error', (err) => {
      resolve({ ok: false, error: err.message });
    });
    child.on('close', (exitCode) => {
      if (stdoutPartial) {
        emitLine(stdoutPartial);
        stdoutPartial = '';
      }
      if (stderrPartial) {
        emitLine(stderrPartial);
        stderrPartial = '';
      }
      if (cancelled) {
        resolve({ ok: false, cancelled: true });
        return;
      }
      if (exitCode === 0) {
        let preview = null;
        if (dryRun) {
          try {
            preview = JSON.parse(stdoutBuf);
          } catch {
            preview = null;
          }
        }
        resolve({ ok: true, dryRun, preview });
      } else {
        resolve({
          ok: false,
          exitCode,
          error: stderrBuf.trim() || `universal-flasher CLI exited with code ${exitCode}`,
        });
      }
    });
  });

  return {
    cancel() {
      cancelled = true;
      killTree();
    },
    done,
  };
}

/**
 * Run a `universal-flasher read` (flash read-back/backup to `outFile`) through the CLI.
 * Always uses `--json`; returns `{ cancel(), done }` where `done` resolves to
 * `{ ok, dryRun, result | preview, exitCode?, error? }`.
 */
export function startUniversalRead({
  overrideDir = '',
  mode,
  outFile,
  length,
  port,
  baud,
  target,
  address,
  transport,
  programmer,
  probeId,
  dryRun = false,
  send = () => {},
}) {
  const resolved = resolveUniversalFlasherRoot(overrideDir);
  if (!resolved) {
    return {
      cancel() {},
      done: Promise.resolve({ ok: false, error: '未找到 universal-flasher 工程目录' }),
    };
  }

  const args = buildUniversalReadArgs({
    cliPath: resolved.cliPath,
    mode,
    outFile,
    length,
    port,
    baud,
    target,
    address,
    transport,
    programmer,
    probeId,
    dryRun,
  });

  let cancelled = false;
  const child = spawn(process.execPath, args, {
    cwd: resolved.root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const killTree = () => {
    if (!child.pid) return;
    if (process.platform === 'win32') {
      try {
        execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        return;
      } catch {
        // fallback to child.kill()
      }
    }
    try {
      child.kill();
    } catch {
      // ignore
    }
  };

  let stdoutBuf = '';
  let stderrBuf = '';
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    stderrBuf += text;
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) send({ kind: 'log', text: trimmed });
    }
  });

  const done = new Promise((resolve) => {
    child.on('error', (err) => {
      resolve({ ok: false, error: err.message });
    });
    child.on('close', (exitCode) => {
      if (cancelled) {
        resolve({ ok: false, cancelled: true });
        return;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(stdoutBuf);
      } catch {
        parsed = null;
      }
      if (exitCode === 0) {
        if (dryRun) {
          resolve({ ok: true, dryRun: true, preview: parsed });
        } else {
          const ok = parsed ? parsed.ok !== false : true;
          resolve({
            ok,
            dryRun: false,
            result: parsed,
            error: ok ? '' : (parsed?.error || 'read failed'),
          });
        }
        return;
      }
      const parsedError = parsed && typeof parsed.error === 'string' ? parsed.error : '';
      resolve({
        ok: false,
        exitCode,
        error: parsedError || stderrBuf.trim() || `universal-flasher CLI exited with code ${exitCode}`,
      });
    });
  });

  return {
    cancel() {
      cancelled = true;
      killTree();
    },
    done,
  };
}

/**
 * Launch the standalone Universal MCU Flasher desktop window (`Universal-MCU-Flasher.exe` or cmd).
 */
export function launchUniversalFlasherGui(overrideDir = '') {
  const resolved = resolveUniversalFlasherRoot(overrideDir);
  if (!resolved) {
    throw new Error('未找到 universal-flasher 工程目录');
  }
  if (fs.existsSync(resolved.exePath)) {
    const child = spawn(resolved.exePath, [], {
      cwd: path.dirname(resolved.exePath),
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
    return { ok: true, target: resolved.exePath };
  }
  if (fs.existsSync(resolved.launcherCmd)) {
    const child = spawn('cmd.exe', ['/c', resolved.launcherCmd], {
      cwd: resolved.root,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
    return { ok: true, target: resolved.launcherCmd };
  }
  throw new Error('未找到 Universal-MCU-Flasher.exe 或 启动烧录器.cmd');
}
