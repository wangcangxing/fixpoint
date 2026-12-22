/**
 * Proteus simulation bridge for Fixpoint (`keil-ai-loop`).
 *
 * Links `keil-ai-loop` with `D:\program\proteus-bridge` through its stable CLI
 * boundary (`node src/cli.mjs inspect|auto --json`), mirroring the
 * `universal-flasher` bridge: no code duplication, process-level isolation,
 * injectable `run` / `spawnImpl` seams for pure-Node unit tests.
 *
 * @module keil-proteus-bridge
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeNodeRunner } from './keil-core.mjs';
import { PROTEUS_FALLBACKS } from './keil-proteus.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Resolve the `proteus-bridge` project root on disk.
 * Order: explicit override -> `PROTEUS_BRIDGE_DIR` -> sibling `../proteus-bridge`
 * -> packaged `./proteus-bridge` -> `D:\program\proteus-bridge`.
 */
export function resolveProteusBridgeRoot(overrideDir = '') {
  const candidates = overrideDir
    ? [overrideDir]
    : [
        process.env.PROTEUS_BRIDGE_DIR,
        path.resolve(__dirname, '..', 'proteus-bridge'),
        path.resolve(__dirname, 'proteus-bridge'),
        'D:\\program\\proteus-bridge',
      ].filter(Boolean);

  for (const dir of candidates) {
    const cliPath = path.join(dir, 'src', 'cli.mjs');
    const driverPath = path.join(dir, 'driver', 'proteus_driver.py');
    if (fs.existsSync(cliPath) && fs.existsSync(driverPath)) {
      return {
        root: dir,
        layout: 'source',
        cliPath,
        driverPath,
        mcpPath: path.join(dir, 'src', 'mcp.mjs'),
      };
    }
  }
  return null;
}

/** Build argv for `proteus-bridge inspect` (pure function). */
export function buildProteusInspectArgs({ cliPath, project }) {
  return [cliPath, 'inspect', String(project ?? ''), '--json'];
}

/** Build argv for `proteus-bridge auto` (pure function). */
export function buildProteusAutoArgs({
  cliPath,
  project,
  seconds = 0,
  log = false,
  netlist,
  screenshot,
  firmware,
  mcu,
  workdir,
  exe,
}) {
  const args = [cliPath, 'auto', String(project ?? ''), '--seconds', String(seconds ?? 0), '--json'];
  if (log) args.push('--log');
  if (netlist) args.push('--netlist', String(netlist));
  if (screenshot) args.push('--screenshot', String(screenshot));
  if (firmware) args.push('--firmware', String(firmware));
  if (mcu) args.push('--mcu', String(mcu));
  if (workdir) args.push('--workdir', String(workdir));
  if (exe) args.push('--exe', String(exe));
  return args;
}

function findLocalPython(run) {
  if (!run) return Promise.resolve('');
  const candidates = [];
  if (process.env.PROTEUS_PYTHON) candidates.push([process.env.PROTEUS_PYTHON]);
  candidates.push(['python'], ['python3'], ['py', '-3']);
  const probe = 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)';
  return (async () => {
    for (const cmd of candidates) {
      const res = await run([...cmd, '-c', probe], { graceMs: 4000 }).catch(() => null);
      if (res && res.exitCode === 0) return cmd.join(' ');
    }
    return '';
  })();
}

function findPdsPath(explicitPath = '') {
  const candidates = [
    explicitPath,
    process.env.PROTEUS_EXE,
    process.env.PROTEUS_PDS_PATH,
    ...PROTEUS_FALLBACKS,
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // keep probing fallbacks
    }
  }
  return '';
}

/**
 * Discover the linked `proteus-bridge` repo plus local Proteus / Python availability.
 * Never throws when absent.
 */
export async function discoverProteusBridge({ overrideDir = '', run, explicitPdsPath = '' } = {}) {
  const resolved = resolveProteusBridgeRoot(overrideDir);
  if (!resolved) {
    return {
      linked: false,
      root: '',
      cliPath: '',
      error: '未找到 proteus-bridge 工程（请检查同级目录、D:\\program\\proteus-bridge 或设置 PROTEUS_BRIDGE_DIR）',
      pdsAvailable: false,
      pdsPath: '',
      python: '',
    };
  }
  const runner = run ?? makeNodeRunner();
  const python = await findLocalPython(runner);
  const pdsPath = findPdsPath(explicitPdsPath);
  return {
    linked: true,
    root: resolved.root,
    layout: resolved.layout,
    cliPath: resolved.cliPath,
    hasMcp: fs.existsSync(resolved.mcpPath),
    pdsAvailable: Boolean(pdsPath),
    pdsPath,
    python,
  };
}

function parseBridgeError(stdoutBuf, stderrBuf, exitCode) {
  const lines = `${stderrBuf}\n${stdoutBuf}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object' && parsed.error) return String(parsed.error);
    } catch {
      // keep looking upwards
    }
  }
  return stderrBuf.trim() || `proteus-bridge CLI exited with code ${exitCode}`;
}

/**
 * Read a Proteus project offline through `proteus-bridge inspect --json`
 * (real ZIP `.pdsprj`: PROJECT.XML metadata, FIRMWARE.XML, ROOT.DSN MCU scan).
 */
export async function inspectProteusViaBridge({ overrideDir = '', project, run, signal } = {}) {
  const cleanProject = String(project ?? '').trim();
  if (!cleanProject) {
    return { ok: false, code: 'INVALID_INPUT', error: '需要提供 Proteus 工程路径（.pdsprj）' };
  }
  const resolved = resolveProteusBridgeRoot(overrideDir);
  if (!resolved) {
    return {
      ok: false,
      code: 'BRIDGE_UNAVAILABLE',
      error: '未找到 proteus-bridge 工程（请检查同级目录或设置 PROTEUS_BRIDGE_DIR）',
    };
  }
  const runner = run ?? makeNodeRunner();
  const args = [process.execPath, ...buildProteusInspectArgs({ cliPath: resolved.cliPath, project: cleanProject })];
  const res = await runner(args, { graceMs: 15000, signal }).catch((err) => ({
    exitCode: -1,
    stdout: '',
    stderr: err?.message || String(err),
  }));
  if (!res || res.exitCode !== 0) {
    const exitCode = res?.exitCode ?? -1;
    return {
      ok: false,
      code: 'INSPECT_FAILED',
      error: parseBridgeError(res?.stdout ?? '', res?.stderr ?? '', exitCode),
    };
  }
  try {
    const parsed = JSON.parse(String(res.stdout ?? '').trim());
    return { ...parsed, ok: parsed?.ok !== false, linked: true, root: resolved.root };
  } catch (err) {
    return {
      ok: false,
      code: 'INVALID_OUTPUT',
      error: `proteus-bridge inspect 输出不是合法 JSON: ${err?.message || String(err)}`,
    };
  }
}

/**
 * Run `proteus-bridge auto` on an isolated hidden Proteus instance (copied project,
 * private desktop): optional ADI firmware binding, wall-clock simulation, Simulation
 * Log, SDF netlist export, screenshot. Returns `{ cancel(), done }`.
 */
export function startProteusAuto({
  overrideDir = '',
  project,
  seconds = 0,
  log = false,
  netlist,
  screenshot,
  firmware,
  mcu,
  workdir,
  exe,
  send = () => {},
  spawnImpl = spawn,
}) {
  const cleanProject = String(project ?? '').trim();
  if (!cleanProject) {
    return {
      cancel() {},
      done: Promise.resolve({ ok: false, error: '需要提供 Proteus 工程路径（.pdsprj）' }),
    };
  }
  const resolved = resolveProteusBridgeRoot(overrideDir);
  if (!resolved) {
    return {
      cancel() {},
      done: Promise.resolve({
        ok: false,
        code: 'BRIDGE_UNAVAILABLE',
        error: '未找到 proteus-bridge 工程（请检查同级目录或设置 PROTEUS_BRIDGE_DIR）',
      }),
    };
  }

  const args = buildProteusAutoArgs({
    cliPath: resolved.cliPath,
    project: cleanProject,
    seconds,
    log,
    netlist,
    screenshot,
    firmware,
    mcu,
    workdir,
    exe,
  });

  let cancelled = false;
  let child;
  try {
    child = spawnImpl(process.execPath, args, {
      cwd: resolved.root,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    return {
      cancel() {},
      done: Promise.resolve({ ok: false, error: err?.message || String(err) }),
    };
  }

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
        // fall back to child.kill()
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
  child.stdout?.on?.('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
  });
  child.stderr?.on?.('data', (chunk) => {
    const text = chunk.toString('utf8');
    stderrBuf += text;
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      // CLI errors are a JSON line on stderr; only forward plain log lines.
      if (trimmed && !trimmed.startsWith('{')) send({ kind: 'log', text: trimmed });
    }
  });

  const done = new Promise((resolve) => {
    child.on('error', (err) => {
      resolve({ ok: false, error: err?.message || String(err) });
    });
    child.on('close', (exitCode) => {
      if (cancelled) {
        resolve({ ok: false, cancelled: true, exitCode });
        return;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(stdoutBuf.trim());
      } catch {
        parsed = null;
      }
      if (exitCode === 0) {
        const ok = parsed ? parsed.ok !== false : false;
        const error = ok
          ? ''
          : (parsed?.error || parsed?.errors?.join('; ') || 'Proteus simulation failed');
        resolve({ ok, exitCode: 0, result: parsed, error });
        return;
      }
      resolve({
        ok: false,
        exitCode,
        error: parseBridgeError(stdoutBuf, stderrBuf, exitCode),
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
