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

/** Build argv for `proteus-bridge build` (design JSON -> .pdsprj, offline; pure function). */
export function buildProteusBuildArgs({
  cliPath,
  design,
  out,
  template,
  labelFallback = true,
  title,
  exe,
}) {
  const args = [cliPath, 'build', String(design ?? '')];
  if (out) args.push('-o', String(out));
  if (template) args.push('--template', String(template));
  if (labelFallback === false) args.push('--no-label-fallback');
  if (title) args.push('--title', String(title));
  if (exe) args.push('--exe', String(exe));
  args.push('--json');
  return args;
}

/** Build argv for `proteus-bridge verify` (real Proteus SDF connectivity check; pure function). */
export function buildProteusVerifyArgs({
  cliPath,
  project,
  design,
  template,
  workdir,
  exe,
}) {
  const args = [cliPath, 'verify', String(project ?? ''), '--design', String(design ?? '')];
  if (template) args.push('--template', String(template));
  if (workdir) args.push('--workdir', String(workdir));
  if (exe) args.push('--exe', String(exe));
  args.push('--json');
  return args;
}

/**
 * Build argv for `proteus-bridge export-design` (reverse-convert .pdsprj; pure function).
 * `viaProteus: true` appends `--via-proteus` (isolated hidden Proteus SDF netlist
 * fallback); without it the argv is unchanged.
 */
export function buildProteusExportDesignArgs({ cliPath, project, out, viaProteus }) {
  const args = [cliPath, 'export-design', String(project ?? '')];
  if (out) args.push('-o', String(out));
  if (viaProteus) args.push('--via-proteus');
  args.push('--json');
  return args;
}

/** Build argv for `proteus-bridge design validate` (offline; pure function). */
export function buildProteusDesignValidateArgs({ cliPath, design, exe }) {
  const args = [cliPath, 'design', 'validate', String(design ?? '')];
  if (exe) args.push('--exe', String(exe));
  args.push('--json');
  return args;
}

/** Build argv for `proteus-bridge library search|pins` (offline catalogue query; pure function). */
export function buildProteusLibraryArgs({
  cliPath,
  action,
  query,
  device,
  library,
  limit,
  exe,
}) {
  const args = [cliPath, 'library', String(action ?? '')];
  if (action === 'pins') {
    args.push(String(device ?? ''));
    if (library) args.push('--library', String(library));
  } else {
    args.push(String(query ?? ''));
    if (limit !== undefined && limit !== null && Number.isFinite(Number(limit))) {
      args.push('--limit', String(Number(limit)));
    }
  }
  if (exe) args.push('--exe', String(exe));
  args.push('--json');
  return args;
}

function parseJsonOutput(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // fall through to the last JSON-looking line
  }
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue;
    try {
      return JSON.parse(lines[i]);
    } catch {
      // keep scanning
    }
  }
  return null;
}

function makeTimeoutSignal(timeoutMs, signal) {
  if (signal) return signal;
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

/**
 * Shared CLI runner for the offline/online schematic commands. `verify` exits 1
 * when the project compiles but connectivity mismatches — its stdout still holds
 * a complete `{ ok:false, comparison }` report, so `acceptNegativeResult` returns
 * that instead of collapsing it into a generic failure.
 */
async function callSchematicCli({
  overrideDir = '',
  buildArgs,
  run,
  signal,
  timeoutMs = 120000,
  acceptNegativeResult = false,
  failureCode,
} = {}) {
  const resolved = resolveProteusBridgeRoot(overrideDir);
  if (!resolved) {
    return {
      ok: false,
      code: 'BRIDGE_UNAVAILABLE',
      error: '未找到 proteus-bridge 工程（请检查同级目录或设置 PROTEUS_BRIDGE_DIR）',
    };
  }
  const runner = run ?? makeNodeRunner();
  const cliArgs = buildArgs(resolved.cliPath);
  const args = [process.execPath, ...cliArgs];
  const res = await runner(args, {
    graceMs: timeoutMs,
    signal: makeTimeoutSignal(timeoutMs, signal),
  }).catch((err) => ({
    exitCode: -1,
    stdout: '',
    stderr: err?.message || String(err),
  }));
  const parsed = parseJsonOutput(res?.stdout);
  const exitCode = res?.exitCode ?? -1;

  if (parsed && typeof parsed === 'object') {
    if (exitCode === 0 && parsed.ok !== false) {
      return { ...parsed, ok: true, linked: true, root: resolved.root };
    }
    if (acceptNegativeResult && parsed.ok === false) {
      return { ...parsed, ok: false, linked: true, root: resolved.root };
    }
    if (parsed.error) {
      return {
        ok: false,
        code: parsed.code ? String(parsed.code) : failureCode,
        error: String(parsed.error),
        ...(parsed.fallback ? { fallback: String(parsed.fallback), fallbackHint: String(parsed.fallbackHint || '') } : {}),
        ...pickBridgeExtras(parsed),
        linked: true,
        root: resolved.root,
      };
    }
    if (exitCode === 0) {
      return { ...parsed, ok: parsed.ok !== false, linked: true, root: resolved.root };
    }
  }
  if (exitCode === 0 && !parsed) {
    return {
      ok: false,
      code: 'INVALID_OUTPUT',
      error: `proteus-bridge ${cliArgs[1] || 'CLI'} 输出不是合法 JSON`,
    };
  }
  const failure = parseBridgeFailure(res?.stdout ?? '', res?.stderr ?? '', exitCode);
  return {
    ok: false,
    code: failure.code || failureCode,
    error: failure.error,
    ...(failure.fallback ? { fallback: failure.fallback, fallbackHint: failure.fallbackHint } : {}),
    ...(failure.extras || {}),
  };
}

/**
 * Offline schematic compiler: design JSON (parts/nets/terminals) -> placed and
 * A*-routed `.pdsprj`. Never launches Proteus or modifies the installation.
 */
export async function buildProteusSchematicViaBridge({
  overrideDir = '',
  design,
  out,
  template,
  labelFallback,
  title,
  exe,
  run,
  signal,
} = {}) {
  const cleanDesign = String(design ?? '').trim();
  if (!cleanDesign) {
    return { ok: false, code: 'INVALID_INPUT', error: '需要提供 design（设计 JSON 路径）' };
  }
  return callSchematicCli({
    overrideDir,
    run,
    signal,
    timeoutMs: 180000,
    failureCode: 'BUILD_FAILED',
    buildArgs: (cliPath) => buildProteusBuildArgs({
      cliPath,
      design: cleanDesign,
      out: out ? String(out).trim() : undefined,
      template: template ? String(template).trim() : undefined,
      labelFallback: labelFallback === undefined ? true : Boolean(labelFallback),
      title: title ? String(title).trim() : undefined,
      exe: exe ? String(exe).trim() : undefined,
    }),
  });
}

/**
 * Real-Proteus verification: isolated hidden instance opens a project copy,
 * exports its native SDF netlist and compares connectivity with the design.
 * A connectivity mismatch returns `{ ok:false, comparison, ... }` (not an error).
 */
export async function verifyProteusSchematicViaBridge({
  overrideDir = '',
  project,
  design,
  template,
  workdir,
  exe,
  run,
  signal,
} = {}) {
  const cleanProject = String(project ?? '').trim();
  const cleanDesign = String(design ?? '').trim();
  if (!cleanProject) {
    return { ok: false, code: 'INVALID_INPUT', error: '需要提供 project（.pdsprj 路径）' };
  }
  if (!cleanDesign) {
    return { ok: false, code: 'INVALID_INPUT', error: '需要提供 design（设计 JSON 路径）' };
  }
  return callSchematicCli({
    overrideDir,
    run,
    signal,
    timeoutMs: 300000,
    acceptNegativeResult: true,
    failureCode: 'VERIFY_FAILED',
    buildArgs: (cliPath) => buildProteusVerifyArgs({
      cliPath,
      project: cleanProject,
      design: cleanDesign,
      template: template ? String(template).trim() : undefined,
      workdir: workdir ? String(workdir).trim() : undefined,
      exe: exe ? String(exe).trim() : undefined,
    }),
  });
}

/**
 * Reverse-convert an existing .pdsprj into a buildable design JSON offline.
 * When the sheet cannot be decoded, the bridge surfaces the explicit
 * `fallback: "image"` contract and an instruction to switch to image reading.
 * With `viaProteus: true` the CLI may fall back to an isolated hidden Proteus
 * SDF netlist export (`source: "sdf-netlist"`, connectivity-only design JSON,
 * `layout: null`, possibly missing library/model info); any extra failure
 * fields reported by the bridge (e.g. SDF stage details) are passed through.
 */
export async function exportProteusDesignViaBridge({
  overrideDir = '',
  project,
  out,
  viaProteus = false,
  run,
  signal,
} = {}) {
  const cleanProject = String(project ?? '').trim();
  if (!cleanProject) {
    return { ok: false, code: 'INVALID_INPUT', error: '需要提供 project（.pdsprj 路径）' };
  }
  const useViaProteus = Boolean(viaProteus);
  const result = await callSchematicCli({
    overrideDir,
    run,
    signal,
    // The via-Proteus path launches a hidden Proteus instance, so allow more time.
    timeoutMs: useViaProteus ? 300000 : 120000,
    failureCode: 'READ_FAILED',
    buildArgs: (cliPath) => buildProteusExportDesignArgs({
      cliPath,
      project: cleanProject,
      out: out ? String(out).trim() : undefined,
      viaProteus: useViaProteus,
    }),
  });
  if (!result.ok && result.fallback === 'image') {
    return {
      ...result,
      nextStep: 'image-understanding',
      instruction: '离线读取工程失败：无法把该 .pdsprj 解码成原理图结构。已转向图片理解——请明确告知用户，并请其在 Proteus 中打开原理图后截图（粘贴或拖入聊天）；如果用户已经随消息附上原理图图片，直接基于图片分析，不要猜测连接关系。',
    };
  }
  return result;
}

/** Offline validation of a design JSON against installed symbol pins. */
export async function validateProteusDesignViaBridge({
  overrideDir = '',
  design,
  exe,
  run,
  signal,
} = {}) {
  const cleanDesign = String(design ?? '').trim();
  if (!cleanDesign) {
    return { ok: false, code: 'INVALID_INPUT', error: '需要提供 design（设计 JSON 路径）' };
  }
  return callSchematicCli({
    overrideDir,
    run,
    signal,
    timeoutMs: 120000,
    failureCode: 'VALIDATE_FAILED',
    buildArgs: (cliPath) => buildProteusDesignValidateArgs({
      cliPath,
      design: cleanDesign,
      exe: exe ? String(exe).trim() : undefined,
    }),
  });
}

/** Query the locally installed Proteus device catalogue (`search` or `pins`). */
export async function libraryProteusViaBridge({
  overrideDir = '',
  action,
  query,
  device,
  library,
  limit,
  exe,
  run,
  signal,
} = {}) {
  const cleanAction = String(action ?? '').trim();
  if (cleanAction !== 'search' && cleanAction !== 'pins') {
    return { ok: false, code: 'INVALID_INPUT', error: 'action 必须是 search 或 pins' };
  }
  if (cleanAction === 'search' && !String(query ?? '').trim()) {
    return { ok: false, code: 'INVALID_INPUT', error: 'library search 需要提供 query' };
  }
  if (cleanAction === 'pins' && !String(device ?? '').trim()) {
    return { ok: false, code: 'INVALID_INPUT', error: 'library pins 需要提供 device' };
  }
  return callSchematicCli({
    overrideDir,
    run,
    signal,
    timeoutMs: 120000,
    failureCode: 'LIBRARY_FAILED',
    buildArgs: (cliPath) => buildProteusLibraryArgs({
      cliPath,
      action: cleanAction,
      query: query ? String(query).trim() : undefined,
      device: device ? String(device).trim() : undefined,
      library: library ? String(library).trim() : undefined,
      limit,
      exe: exe ? String(exe).trim() : undefined,
    }),
  });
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

/**
 * Extra fields carried by a bridge error JSON (anything besides the known
 * ok/error/code/fallback/fallbackHint keys), e.g. SDF stage details from
 * `export-design --via-proteus`. Passed through untouched.
 */
function pickBridgeExtras(source) {
  if (!source || typeof source !== 'object') return {};
  const { ok, error, code, fallback, fallbackHint, ...extras } = source;
  return extras;
}

function parseBridgeFailure(stdoutBuf, stderrBuf, exitCode) {
  const lines = `${stderrBuf}\n${stdoutBuf}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object' && parsed.error) {
        return {
          error: String(parsed.error),
          code: parsed.code ? String(parsed.code) : '',
          fallback: parsed.fallback ? String(parsed.fallback) : '',
          fallbackHint: parsed.fallbackHint ? String(parsed.fallbackHint) : '',
          extras: pickBridgeExtras(parsed),
        };
      }
    } catch {
      // keep looking upwards
    }
  }
  return {
    error: stderrBuf.trim() || `proteus-bridge CLI exited with code ${exitCode}`,
    code: '',
    fallback: '',
    fallbackHint: '',
    extras: {},
  };
}

function parseBridgeError(stdoutBuf, stderrBuf, exitCode) {
  return parseBridgeFailure(stdoutBuf, stderrBuf, exitCode).error;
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
