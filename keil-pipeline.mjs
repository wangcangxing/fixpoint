/**
 * Build -> Flash -> Verify closed-loop pipeline for Fixpoint (`keil-ai-loop`).
 *
 * Orchestrates:
 *   (a) Project inspection / optional UV4 build (`keil-core.mjs`)
 *   (b) Hex artifact verification (existence, size, SHA-256)
 *   (c) Flash command preparation / execution (`keil-universal-flasher.mjs`)
 *   (d) Optional serial capture window after flashing (boot log feedback for the AI loop)
 *   (e) Read-back verification: when the flasher mode supports reading Flash, read the
 *       chip back via `universal-flasher read`, compare bytes against the artifact, and
 *       annotate the first mismatch with the nearest BL51 linker-map symbol
 *   (f) Optional Proteus simulation (`proteus-bridge auto`): bind the built firmware to
 *       a project copy, run it on an isolated hidden Proteus instance, collect the
 *       Simulation Log / SDF netlist, and analyse the exported netlist
 *   (g) Structured JSON + Markdown pipeline report
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildProject, makeNodeRunner, readProjectInfo } from './keil-core.mjs';
import {
  listUniversalModes,
  resolveUniversalFlasherRoot,
  startUniversalFlash,
  startUniversalRead,
} from './keil-universal-flasher.mjs';
import { compareReadback, loadExpectedFirmware, suggestReadRange } from './keil-firmware-verify.mjs';
import { resolveProteusBridgeRoot, startProteusAuto } from './keil-proteus-bridge.mjs';
import { annotateAddressesForProject, formatSymbolLocation } from './keil-symbol-locate.mjs';
import { captureSerialWindow } from './keil-serial-capture.mjs';
import { analyzeNetlistFile } from './keil-netlist-analyze.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NEXT_COPY_FLASHER = path.resolve(__dirname, '..', 'universal-flasher');

/**
 * Prefer explicit override, then sibling `../universal-flasher` (e.g. inside `workspace-next-copy`),
 * then standard `resolveUniversalFlasherRoot()`.
 */
export function resolvePipelineFlasherDir(overrideDir = '') {
  if (overrideDir) return overrideDir;
  if (fs.existsSync(path.join(NEXT_COPY_FLASHER, 'src', 'cli', 'flasher-cli.js'))) {
    return NEXT_COPY_FLASHER;
  }
  const resolved = resolveUniversalFlasherRoot();
  return resolved ? resolved.root : '';
}

function formatPipelineMarkdown(report) {
  const { ok, cancelled, dryRun, mode, stages } = report;
  const statusLabel = cancelled ? 'CANCELLED' : (ok ? (dryRun ? 'PASS (DRY-RUN)' : 'PASS') : 'FAIL');
  const lines = [
    '# Build -> Flash -> Verify Pipeline Report',
    '',
    `- **Status**: ${statusLabel}`,
    `- **Mode**: \`${mode || '(none)'}\``,
    `- **Dry Run**: ${dryRun ? 'yes' : 'no'}`,
    '',
    '## 1. Project Inspect',
  ];

  if (stages.inspect.ok) {
    lines.push(
      `- **Project**: \`${stages.inspect.project}\``,
      `- **Target**: ${stages.inspect.targetName || '(default)'}`,
      `- **Device**: ${stages.inspect.device || '(unknown)'}`,
      `- **CreateHexFile**: ${stages.inspect.createHexFile ? 'enabled' : 'disabled'}`,
      `- **Declared Sources**: ${stages.inspect.sourceCount}`,
    );
  } else {
    lines.push(`- **Error**: ${stages.inspect.error}`);
  }

  lines.push('', '## 2. Build');
  lines.push(`- **Status**: ${stages.build.status}${stages.build.reason ? ` (${stages.build.reason})` : ''}`);
  if (stages.build.error) lines.push(`- **Error**: ${stages.build.error}`);

  lines.push('', '## 3. Artifact Verify');
  lines.push(`- **Path**: \`${stages.artifact.hexPath || '(none)'}\``);
  lines.push(`- **Exists**: ${stages.artifact.exists ? 'yes' : 'no'}`);
  if (stages.artifact.exists) {
    lines.push(`- **Size**: ${stages.artifact.bytes} bytes`);
    lines.push(`- **SHA-256**: \`${stages.artifact.sha256}\``);
  }

  lines.push('', '## 4. Flash');
  lines.push(`- **OK**: ${stages.flash.ok ? 'yes' : 'no'}`);
  if (stages.flash.root) lines.push(`- **Flasher Root**: \`${stages.flash.root}\``);
  if (stages.flash.preview?.args) {
    lines.push(`- **Command Preview**: \`${stages.flash.preview.args.join(' ')}\``);
  }
  if (stages.flash.error) lines.push(`- **Error**: ${stages.flash.error}`);

  lines.push('', '## 5. Serial Capture');
  const ser = stages.serial ?? { ok: true, status: 'skipped', reason: 'not-run' };
  lines.push(`- **Status**: ${ser.status || (ser.ok ? 'passed' : 'failed')}${ser.reason ? ` (${ser.reason})` : ''}`);
  if (ser.port) lines.push(`- **Port**: ${ser.port} @ ${ser.baudRate ?? 115200}`);
  if (ser.durationMs !== undefined && ser.status !== 'skipped') lines.push(`- **Window**: ${ser.durationMs} ms`);
  if (ser.status !== 'skipped') {
    lines.push(`- **Lines**: ${ser.count ?? 0}${ser.totalLines !== undefined && ser.totalLines !== ser.count ? ` (captured ${ser.totalLines})` : ''}`);
    for (const line of (ser.lines || []).slice(0, 20)) lines.push(`  - ${line.text ?? line}`);
    if ((ser.lines || []).length > 20) lines.push(`  - ... ${ser.lines.length - 20} more`);
  }
  if (ser.error) lines.push(`- **Error**: ${ser.error}`);

  lines.push('', '## 6. Read-back Verify');
  const v = stages.verify ?? { ok: true, status: 'skipped', reason: 'not-run' };
  lines.push(`- **Status**: ${v.status || (v.ok ? 'passed' : 'failed')}${v.reason ? ` (${v.reason})` : ''}`);
  if (v.readBaseAddress) lines.push(`- **Read Range**: ${v.readBaseAddress} + ${v.readLength} bytes`);
  if (v.readBytes !== undefined) lines.push(`- **Read Bytes**: ${v.readBytes} bytes`);
  if (v.expectedBytes !== undefined) {
    lines.push(
      `- **Compare**: expected ${v.expectedBytes} B | matched ${v.matchedBytes} B | mismatched ${v.mismatchedBytes} B | missing ${v.missingBytes} B`,
    );
  }
  if (v.firstMismatch) {
    lines.push(
      `- **First Mismatch**: addr ${v.firstMismatch.address} expected 0x${Number(v.firstMismatch.expected).toString(16).padStart(2, '0')} got ${v.firstMismatch.actual === null ? '(missing)' : `0x${Number(v.firstMismatch.actual).toString(16).padStart(2, '0')}`}`,
    );
  }
  if (Array.isArray(v.symbolLocations) && v.symbolLocations.length) {
    for (const loc of v.symbolLocations.slice(0, 10)) {
      lines.push(`- **Source Location**: ${loc.addressHex || loc.address} → ${formatSymbolLocation(loc)}`);
    }
    if (v.symbolMapFile) lines.push(`- **Symbol Map**: \`${v.symbolMapFile}\``);
  } else if (v.symbolLocationsUnavailable) {
    lines.push(`- **Source Location**: unavailable (${v.symbolLocationsUnavailable})`);
  }
  if (v.error) lines.push(`- **Error**: ${v.error}`);

  lines.push('', '## 7. Proteus Simulation');
  const sim = stages.simulate ?? { ok: true, status: 'skipped', reason: 'not-run' };
  lines.push(`- **Status**: ${sim.status || (sim.ok ? 'passed' : 'failed')}${sim.reason ? ` (${sim.reason})` : ''}`);
  if (sim.project) lines.push(`- **Project**: \`${sim.project}\``);
  if (sim.root) lines.push(`- **Bridge Root**: \`${sim.root}\``);
  if (sim.seconds !== undefined && sim.status !== 'skipped') lines.push(`- **Duration**: ${sim.seconds}s wall clock`);
  if (sim.firmware) {
    const netlistNote = sim.firmware.inNetlist === null ? '' : `, in netlist: ${sim.firmware.inNetlist ? 'yes' : 'no'}`;
    lines.push(
      `- **Firmware**: \`${sim.firmware.ref}.${sim.firmware.property}\` = \`${sim.firmware.path}\` (applied: ${sim.firmware.applied ? 'yes' : 'no'}${netlistNote})`,
    );
  }
  if (sim.simulation) {
    lines.push(
      `- **Simulation**: started ${sim.simulation.started ? 'yes' : 'no'}, stopped ${sim.simulation.stopped ? 'yes' : 'no'}, ran ${sim.simulation.ran_wall_seconds ?? 0}s`,
    );
  }
  if (sim.log) {
    lines.push(`- **Simulation Log**: ${sim.log.count} lines`);
    for (const line of (sim.log.lines || []).slice(0, 20)) lines.push(`  - ${line}`);
    if ((sim.log.lines || []).length > 20) lines.push(`  - ... ${sim.log.lines.length - 20} more`);
  }
  if (sim.netlist) {
    lines.push(`- **Netlist**: \`${sim.netlist.path || ''}\` (${sim.netlist.parts} parts / ${sim.netlist.nets} nets)`);
  }
  if (sim.netlistAnalysis?.ok) {
    const na = sim.netlistAnalysis;
    lines.push(
      `- **Netlist Analysis**: ${na.summary?.parts ?? 0} parts, ${na.summary?.nets ?? 0} nets, ${(na.issues || []).length} issue(s)`,
    );
    for (const issue of (na.issues || []).slice(0, 10)) {
      lines.push(`  - [${issue.severity}] ${issue.code}: ${issue.message}`);
    }
    if ((na.issues || []).length > 10) lines.push(`  - ... ${na.issues.length - 10} more`);
    if (na.mcu) lines.push(`- **MCU Netlist**: ${na.mcu.ref} → ${(na.mcu.pins || []).length} pin connection(s)`);
  } else if (sim.netlistAnalysis?.error) {
    lines.push(`- **Netlist Analysis**: unavailable (${sim.netlistAnalysis.error})`);
  }
  if (sim.screenshot) lines.push(`- **Screenshot**: \`${sim.screenshot.path || ''}\``);
  for (const w of sim.warnings || []) lines.push(`- **Warning**: ${w}`);
  if (sim.error) lines.push(`- **Error**: ${sim.error}`);

  return `${lines.join('\n')}\n`;
}

/**
 * Run the Build -> Flash -> Verify closed-loop pipeline.
 */
export async function runBuildFlashPipeline({
  project = '',
  filePath = '',
  mode = '',
  port = '',
  baud,
  target,
  address,
  transport,
  programmer,
  handshake,
  trim,
  eepromFile,
  probeId,
  overrideDir = '',
  dryRun = true,
  skipBuild = false,
  verify,
  serialCapture,
  serialPort = '',
  serialBaud,
  serialDurationMs = 1500,
  serialMaxLines = 200,
  serialCaptureRunner = null,
  proteus = '',
  proteusSeconds = 3,
  proteusLog = true,
  proteusNetlist = '',
  proteusScreenshot = '',
  proteusMcu = '',
  proteusExe = '',
  proteusWorkdir = '',
  proteusDir = '',
  simulate,
  simulateRunner = startProteusAuto,
  run = makeNodeRunner(),
  send,
  signal,
} = {}) {
  const cleanMode = String(mode ?? '').trim();
  const cleanProject = String(project ?? '').trim();
  const cleanFile = String(filePath ?? '').trim();

  // Progress events for SSE clients; listener errors must never affect the pipeline.
  const emit = (event) => {
    if (typeof send !== 'function') return;
    try {
      send(event);
    } catch {
      // ignore listener errors
    }
  };

  const makeCancelledReport = (stages) => {
    const fullStages = {
      ...stages,
      serial: stages.serial ?? { ok: false, status: 'cancelled', cancelled: true, error: 'aborted' },
      verify: stages.verify ?? { ok: false, status: 'cancelled', cancelled: true, error: 'aborted' },
      simulate: stages.simulate ?? { ok: false, status: 'cancelled', cancelled: true, error: 'aborted' },
    };
    const report = {
      ok: false,
      cancelled: true,
      dryRun,
      mode: cleanMode,
      stages: fullStages,
      reportMarkdown: '',
    };
    report.reportMarkdown = formatPipelineMarkdown(report);
    return report;
  };

  if (signal?.aborted) {
    emit({ type: 'stage', stage: 'inspect', status: 'cancelled', detail: 'aborted' });
    return makeCancelledReport({
      inspect: { ok: false, cancelled: true, project: cleanProject, error: 'aborted' },
      build: { ok: false, status: 'cancelled', reason: 'aborted' },
      artifact: { hexPath: cleanFile || '', exists: false, bytes: 0, sha256: '' },
      flash: { ok: false, cancelled: true, error: 'aborted' },
    });
  }

  // (a) Inspect project
  let inspectStage = { ok: false, project: cleanProject, error: 'no project provided' };
  let projectInfo = null;
  emit({
    type: 'stage',
    stage: 'inspect',
    status: 'running',
    detail: cleanProject ? `project: ${cleanProject}` : cleanFile ? `file: ${cleanFile}` : 'no project',
  });
  if (cleanProject) {
    try {
      projectInfo = await readProjectInfo(cleanProject);
      inspectStage = {
        ok: true,
        project: projectInfo.project,
        projectDir: projectInfo.projectDir,
        targetName: projectInfo.targetName,
        device: projectInfo.device,
        outputName: projectInfo.outputName,
        createHexFile: projectInfo.createHexFile,
        sourceCount: projectInfo.declaredSources.length,
      };
    } catch (err) {
      inspectStage = { ok: false, project: cleanProject, error: err.message };
    }
  } else if (cleanFile) {
    inspectStage = {
      ok: true,
      project: '',
      projectDir: path.dirname(cleanFile),
      targetName: '',
      device: '',
      outputName: path.basename(cleanFile),
      createHexFile: true,
      sourceCount: 0,
    };
  }
  if (inspectStage.ok) {
    emit({
      type: 'stage',
      stage: 'inspect',
      status: 'ok',
      detail: `device: ${inspectStage.device || '(unknown)'}, sources: ${inspectStage.sourceCount}`,
    });
  } else {
    emit({ type: 'stage', stage: 'inspect', status: 'failed', error: String(inspectStage.error || 'inspect failed') });
  }

  if (signal?.aborted) {
    emit({ type: 'stage', stage: 'build', status: 'cancelled', detail: 'aborted' });
    return makeCancelledReport({
      inspect: inspectStage,
      build: { ok: false, status: 'cancelled', reason: 'aborted' },
      artifact: { hexPath: cleanFile || projectInfo?.hexPath || '', exists: false, bytes: 0, sha256: '' },
      flash: { ok: false, cancelled: true, error: 'aborted' },
    });
  }

  // (a2) Optional build
  let buildStage;
  if (dryRun) {
    buildStage = { ok: true, status: 'skipped', reason: 'dry-run' };
    emit({ type: 'stage', stage: 'build', status: 'skipped', detail: 'dry-run' });
  } else if (skipBuild || !cleanProject) {
    const reason = skipBuild ? 'skipBuild' : 'no-project';
    buildStage = { ok: true, status: 'skipped', reason };
    emit({ type: 'stage', stage: 'build', status: 'skipped', detail: reason });
  } else if (!inspectStage.ok) {
    buildStage = { ok: false, status: 'failed', error: inspectStage.error };
    emit({ type: 'stage', stage: 'build', status: 'failed', error: String(inspectStage.error || 'inspect failed') });
  } else {
    emit({ type: 'stage', stage: 'build', status: 'running', detail: cleanProject });
    try {
      const buildRes = await buildProject(run, { project: cleanProject, signal });
      if (signal?.aborted) {
        buildStage = { ok: false, status: 'cancelled', cancelled: true, exitCode: buildRes?.exitCode ?? null, error: 'aborted' };
        emit({ type: 'stage', stage: 'build', status: 'cancelled', detail: 'aborted' });
        return makeCancelledReport({
          inspect: inspectStage,
          build: buildStage,
          artifact: { hexPath: cleanFile || projectInfo?.hexPath || '', exists: false, bytes: 0, sha256: '' },
          flash: { ok: false, cancelled: true, error: 'aborted' },
        });
      }
      const buildOk = buildRes?.ok ?? (buildRes?.exitCode === 0 || buildRes?.status === 'ok' || buildRes?.status === 'warnings');
      buildStage = {
        ok: Boolean(buildOk),
        status: buildOk ? 'passed' : 'failed',
        exitCode: buildRes?.exitCode ?? null,
        error: buildOk ? '' : (buildRes?.error || 'build failed'),
      };
      if (buildStage.ok) {
        emit({
          type: 'stage',
          stage: 'build',
          status: 'ok',
          detail: `exitCode: ${buildStage.exitCode ?? 0}`,
        });
      } else {
        emit({ type: 'stage', stage: 'build', status: 'failed', error: String(buildStage.error || 'build failed') });
      }
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') {
        buildStage = { ok: false, status: 'cancelled', cancelled: true, error: 'aborted' };
        emit({ type: 'stage', stage: 'build', status: 'cancelled', detail: 'aborted' });
        return makeCancelledReport({
          inspect: inspectStage,
          build: buildStage,
          artifact: { hexPath: cleanFile || projectInfo?.hexPath || '', exists: false, bytes: 0, sha256: '' },
          flash: { ok: false, cancelled: true, error: 'aborted' },
        });
      }
      buildStage = { ok: false, status: 'failed', error: err.message };
      emit({ type: 'stage', stage: 'build', status: 'failed', error: String(err.message || 'build failed') });
    }
  }

  if (signal?.aborted) {
    emit({ type: 'stage', stage: 'artifact', status: 'cancelled', detail: 'aborted' });
    return makeCancelledReport({
      inspect: inspectStage,
      build: buildStage,
      artifact: { hexPath: cleanFile || projectInfo?.hexPath || '', exists: false, bytes: 0, sha256: '' },
      flash: { ok: false, cancelled: true, error: 'aborted' },
    });
  }

  // (b) Artifact check
  const resolvedHex = cleanFile || projectInfo?.hexPath || '';
  const artifactStage = {
    hexPath: resolvedHex,
    exists: false,
    bytes: 0,
    sha256: '',
  };
  if (resolvedHex) {
    const st = await stat(resolvedHex).catch(() => null);
    if (st && st.isFile()) {
      const buf = await readFile(resolvedHex);
      artifactStage.exists = true;
      artifactStage.bytes = st.size;
      artifactStage.sha256 = createHash('sha256').update(buf).digest('hex').toUpperCase();
    }
  }
  if (artifactStage.exists) {
    emit({ type: 'stage', stage: 'artifact', status: 'ok', detail: `${artifactStage.bytes} B` });
  } else if (dryRun) {
    emit({
      type: 'stage',
      stage: 'artifact',
      status: 'skipped',
      detail: resolvedHex ? `not found: ${resolvedHex}` : 'not found: missing firmware path',
    });
  } else {
    emit({
      type: 'stage',
      stage: 'artifact',
      status: 'failed',
      error: resolvedHex ? `artifact not found: ${resolvedHex}` : 'missing firmware path',
    });
  }

  if (signal?.aborted) {
    emit({ type: 'stage', stage: 'flash', status: 'cancelled', detail: 'aborted' });
    return makeCancelledReport({
      inspect: inspectStage,
      build: buildStage,
      artifact: artifactStage,
      flash: { ok: false, cancelled: true, error: 'aborted' },
    });
  }

  // (c) Flash preparation / execution
  emit({ type: 'stage', stage: 'flash', status: 'running', detail: cleanMode ? `mode: ${cleanMode}` : 'no mode' });
  const flasherDir = resolvePipelineFlasherDir(overrideDir);
  let flashStage;
  if (!cleanMode) {
    flashStage = { ok: false, error: 'missing mode' };
  } else if (!resolvedHex) {
    flashStage = { ok: false, error: 'missing firmware path (no filePath or project hexPath)' };
  } else if (!dryRun && !artifactStage.exists) {
    flashStage = { ok: false, error: `firmware artifact not found: ${resolvedHex}` };
  } else if (!dryRun && !buildStage.ok) {
    flashStage = { ok: false, error: `build failed: ${buildStage.error}` };
  } else {
    const resolvedRoot = resolveUniversalFlasherRoot(flasherDir);
    const task = startUniversalFlash({
      overrideDir: flasherDir,
      mode: cleanMode,
      filePath: resolvedHex,
      port: String(port ?? '').trim(),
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
    const onAbort = () => {
      try {
        task.cancel();
      } catch {
        // ignore cancel errors
      }
    };
    let outcome;
    try {
      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }
      outcome = await task.done;
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    }
    if (outcome?.cancelled || signal?.aborted) {
      flashStage = {
        ok: false,
        cancelled: true,
        dryRun,
        root: resolvedRoot?.root ?? '',
        preview: outcome?.preview ?? null,
        error: 'aborted',
      };
      emit({ type: 'stage', stage: 'flash', status: 'cancelled', detail: 'aborted' });
      return makeCancelledReport({
        inspect: inspectStage,
        build: buildStage,
        artifact: artifactStage,
        flash: flashStage,
      });
    }
    flashStage = {
      ok: Boolean(outcome.ok),
      dryRun,
      root: resolvedRoot?.root ?? '',
      preview: outcome.preview ?? null,
      error: outcome.ok ? '' : (outcome.error || 'flash failed'),
    };
  }
  if (flashStage.ok) {
    const args = flashStage.preview?.args;
    emit({
      type: 'stage',
      stage: 'flash',
      status: 'ok',
      detail: dryRun ? 'dry-run' : (Array.isArray(args) ? args.join(' ') : 'ok'),
    });
  } else {
    emit({ type: 'stage', stage: 'flash', status: 'failed', error: String(flashStage.error || 'flash failed') });
  }

  // (d) Optional serial capture window (runs right after flash so boot logs are not missed)
  const serialRequested = serialCapture === undefined ? false : Boolean(serialCapture);
  const cleanSerialPort = String(serialPort ?? '').trim() || String(port ?? '').trim();
  const parsedSerialDuration = Number(serialDurationMs);
  const safeSerialDuration = Number.isFinite(parsedSerialDuration) && parsedSerialDuration >= 0
    ? Math.min(parsedSerialDuration, 60000)
    : 1500;
  const parsedSerialMaxLines = Number(serialMaxLines);
  const safeSerialMaxLines = Number.isFinite(parsedSerialMaxLines) && parsedSerialMaxLines >= 1
    ? Math.min(Math.trunc(parsedSerialMaxLines), 2000)
    : 200;
  const parsedSerialBaud = Number(serialBaud ?? baud);
  const cleanSerialBaud = Number.isFinite(parsedSerialBaud) && parsedSerialBaud > 0 ? parsedSerialBaud : 115200;
  let serialStage;
  const finishSerialSkipped = (reason) => {
    serialStage = { ok: true, status: 'skipped', reason };
    emit({ type: 'stage', stage: 'serial', status: 'skipped', detail: reason });
  };
  if (!serialRequested) {
    finishSerialSkipped('not-requested');
  } else if (dryRun) {
    finishSerialSkipped('dry-run');
  } else if (!flashStage.ok) {
    finishSerialSkipped('flash-failed');
  } else if (!cleanSerialPort) {
    finishSerialSkipped('no-port');
  } else if (typeof serialCaptureRunner !== 'function') {
    finishSerialSkipped('no-serial-service');
  } else if (signal?.aborted) {
    serialStage = { ok: false, status: 'cancelled', cancelled: true, port: cleanSerialPort, error: 'aborted' };
    emit({ type: 'stage', stage: 'serial', status: 'cancelled', detail: 'aborted' });
    return makeCancelledReport({
      inspect: inspectStage,
      build: buildStage,
      artifact: artifactStage,
      flash: flashStage,
      serial: serialStage,
    });
  } else {
    emit({ type: 'stage', stage: 'serial', status: 'running', detail: `port: ${cleanSerialPort}, ${safeSerialDuration} ms` });
    try {
      const outcome = await serialCaptureRunner({
        port: cleanSerialPort,
        baudRate: cleanSerialBaud,
        durationMs: safeSerialDuration,
        maxLines: safeSerialMaxLines,
        signal,
      });
      if (outcome?.cancelled || outcome?.code === 'ABORTED' || signal?.aborted) {
        serialStage = { ok: false, status: 'cancelled', cancelled: true, port: cleanSerialPort, error: 'aborted' };
        emit({ type: 'stage', stage: 'serial', status: 'cancelled', detail: 'aborted' });
        return makeCancelledReport({
          inspect: inspectStage,
          build: buildStage,
          artifact: artifactStage,
          flash: flashStage,
          serial: serialStage,
        });
      }
      if (!outcome?.ok) {
        serialStage = {
          ok: false,
          status: 'failed',
          port: cleanSerialPort,
          baudRate: cleanSerialBaud,
          durationMs: safeSerialDuration,
          error: outcome?.error || 'serial capture failed',
        };
      } else {
        const lines = Array.isArray(outcome.lines) ? outcome.lines : [];
        serialStage = {
          ok: true,
          status: 'passed',
          port: String(outcome.port || cleanSerialPort),
          baudRate: outcome.baudRate || cleanSerialBaud,
          durationMs: outcome.durationMs ?? safeSerialDuration,
          opened: outcome.opened === true,
          totalLines: outcome.totalLines ?? lines.length,
          count: lines.length,
          lines,
        };
      }
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        serialStage = { ok: false, status: 'cancelled', cancelled: true, port: cleanSerialPort, error: 'aborted' };
        emit({ type: 'stage', stage: 'serial', status: 'cancelled', detail: 'aborted' });
        return makeCancelledReport({
          inspect: inspectStage,
          build: buildStage,
          artifact: artifactStage,
          flash: flashStage,
          serial: serialStage,
        });
      }
      serialStage = { ok: false, status: 'failed', port: cleanSerialPort, error: err?.message || String(err) };
    }
    if (serialStage.ok) {
      emit({ type: 'stage', stage: 'serial', status: 'ok', detail: `${serialStage.count} lines` });
    } else {
      emit({
        type: 'stage',
        stage: 'serial',
        status: 'failed',
        error: String(serialStage.error || 'serial capture failed'),
      });
    }
  }

  // (e) Read-back verification (real flashes only; skipped for modes without read capability)
  const verifyRequested = verify === undefined ? true : Boolean(verify);
  let verifyStage;
  const finishVerifySkipped = (reason) => {
    verifyStage = { ok: true, status: 'skipped', reason };
    emit({ type: 'stage', stage: 'verify', status: 'skipped', detail: reason });
  };
  if (dryRun) {
    finishVerifySkipped('dry-run');
  } else if (!verifyRequested) {
    finishVerifySkipped('disabled');
  } else if (!flashStage.ok) {
    finishVerifySkipped('flash-failed');
  } else {
    emit({ type: 'stage', stage: 'verify', status: 'running', detail: `mode: ${cleanMode}` });
    const modes = await listUniversalModes(run, flasherDir, signal);
    const modeMeta = modes.find((entry) => entry && entry.mode === cleanMode);
    if (!modeMeta || modeMeta.capabilities?.read !== true) {
      finishVerifySkipped('read-unsupported');
    } else if (signal?.aborted) {
      emit({ type: 'stage', stage: 'verify', status: 'cancelled', detail: 'aborted' });
      return makeCancelledReport({
        inspect: inspectStage,
        build: buildStage,
        artifact: artifactStage,
        flash: flashStage,
        verify: { ok: false, status: 'cancelled', cancelled: true, error: 'aborted' },
      });
    } else {
      let expected = null;
      let range = null;
      let prepError = '';
      try {
        expected = loadExpectedFirmware(resolvedHex);
        range = suggestReadRange({ mode: cleanMode, address, expected });
      } catch (err) {
        prepError = err?.message || String(err);
      }
      if (prepError || !expected || !range) {
        verifyStage = {
          ok: false,
          status: 'failed',
          mode: cleanMode,
          error: prepError || 'failed to prepare read-back verification',
        };
      } else {
        const tempOut = path.join(
          tmpdir(),
          `keil-readback-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.bin`,
        );
        const readTask = startUniversalRead({
          overrideDir: flasherDir,
          mode: cleanMode,
          outFile: tempOut,
          length: range.length,
          port: String(port ?? '').trim(),
          baud,
          target,
          address: range.baseAddressHex,
          transport,
          programmer,
          probeId,
          send: (event) => emit({ type: 'verify', ...event }),
        });
        const onAbort = () => {
          try {
            readTask.cancel();
          } catch {
            // ignore cancel errors
          }
        };
        let outcome;
        try {
          if (signal) {
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
          }
          outcome = await readTask.done;
        } finally {
          if (signal) signal.removeEventListener('abort', onAbort);
        }
        if (outcome?.cancelled || signal?.aborted) {
          await rm(tempOut, { force: true }).catch(() => {});
          verifyStage = { ok: false, status: 'cancelled', cancelled: true, error: 'aborted' };
          emit({ type: 'stage', stage: 'verify', status: 'cancelled', detail: 'aborted' });
          return makeCancelledReport({
            inspect: inspectStage,
            build: buildStage,
            artifact: artifactStage,
            flash: flashStage,
            verify: verifyStage,
          });
        }
        if (!outcome?.ok) {
          await rm(tempOut, { force: true }).catch(() => {});
          verifyStage = {
            ok: false,
            status: 'failed',
            mode: cleanMode,
            readBaseAddress: range.baseAddressHex,
            readLength: range.length,
            error: outcome?.error || 'read-back command failed',
          };
        } else {
          const readBuffer = await readFile(tempOut).catch(() => null);
          await rm(tempOut, { force: true }).catch(() => {});
          if (!readBuffer || readBuffer.length === 0) {
            verifyStage = {
              ok: false,
              status: 'failed',
              mode: cleanMode,
              readBaseAddress: range.baseAddressHex,
              readLength: range.length,
              error: '回读命令完成但未生成有效的回读文件',
            };
          } else {
            const cmp = compareReadback({
              expected,
              readBuffer,
              readBaseAddress: range.baseAddress,
              expectedBaseAddress: range.baseAddress,
            });
            let symbolLocations = null;
            let symbolLocationsUnavailable = '';
            let symbolMapFile = '';
            let symbolErrorNote = '';
            if (!cmp.ok) {
              try {
                const mismatchAddr = cmp.firstMismatch?.address
                  ? Number.parseInt(String(cmp.firstMismatch.address), 16)
                  : null;
                const annotation = annotateAddressesForProject({
                  project: cleanProject,
                  projectDir: projectInfo?.projectDir || inspectStage.projectDir || (resolvedHex ? path.dirname(resolvedHex) : ''),
                  outputName: projectInfo?.outputName || inspectStage.outputName || '',
                  addresses: Number.isFinite(mismatchAddr) ? [mismatchAddr >>> 0] : [],
                });
                symbolMapFile = annotation?.mapFile || '';
                if (annotation?.usable) {
                  symbolLocations = Array.isArray(annotation.locations) ? annotation.locations : [];
                  const firstLoc = symbolLocations.find((loc) => loc.found);
                  if (firstLoc) symbolErrorNote = `（位置 ${formatSymbolLocation(firstLoc)}）`;
                } else {
                  symbolLocationsUnavailable = annotation?.reason || 'no linker map';
                }
              } catch (symbolErr) {
                symbolLocationsUnavailable = symbolErr?.message || String(symbolErr);
              }
            }
            verifyStage = {
              ok: cmp.ok,
              status: cmp.ok ? 'passed' : 'failed',
              mode: cleanMode,
              readBaseAddress: range.baseAddressHex,
              readLength: range.length,
              readBytes: readBuffer.length,
              expectedBytes: cmp.expectedBytes,
              comparedBytes: cmp.comparedBytes,
              matchedBytes: cmp.matchedBytes,
              mismatchedBytes: cmp.mismatchedBytes,
              missingBytes: cmp.missingBytes,
              firstMismatch: cmp.firstMismatch,
              symbolLocations,
              symbolLocationsUnavailable: symbolLocationsUnavailable || undefined,
              symbolMapFile: symbolMapFile || undefined,
              error: cmp.ok
                ? ''
                : `回读校验不一致：${cmp.mismatchedBytes} 字节不同，${cmp.missingBytes} 字节缺失${cmp.firstMismatch ? `，首个差异 @ ${cmp.firstMismatch.address}${symbolErrorNote}` : ''}`,
            };
          }
        }
      }
    }
    if (verifyStage && verifyStage.status !== 'skipped') {
      if (verifyStage.ok) {
        emit({
          type: 'stage',
          stage: 'verify',
          status: 'ok',
          detail: `${verifyStage.matchedBytes}/${verifyStage.expectedBytes} B matched`,
        });
      } else {
        emit({ type: 'stage', stage: 'verify', status: 'failed', error: String(verifyStage.error || 'verify failed') });
      }
    }
  }

  const verifyOk = verifyStage ? verifyStage.ok : false;
  const serialOk = serialStage ? serialStage.ok : true;

  // (e) Optional Proteus simulation on an isolated hidden instance (project copy, firmware bound by ADI)
  const cleanProteus = String(proteus ?? '').trim();
  const cleanProteusNetlist = String(proteusNetlist ?? '').trim();
  const cleanProteusScreenshot = String(proteusScreenshot ?? '').trim();
  const cleanProteusMcu = String(proteusMcu ?? '').trim() || 'U1';
  const cleanProteusExe = String(proteusExe ?? '').trim();
  const cleanProteusWorkdir = String(proteusWorkdir ?? '').trim();
  const parsedSimSeconds = Number(proteusSeconds);
  const simSeconds = Number.isFinite(parsedSimSeconds) && parsedSimSeconds >= 0
    ? Math.min(parsedSimSeconds, 300)
    : 3;
  const simulateRequested = simulate === undefined ? true : Boolean(simulate);
  let simulateStage;
  const finishSimulateSkipped = (reason) => {
    simulateStage = { ok: true, status: 'skipped', reason };
    emit({ type: 'stage', stage: 'simulate', status: 'skipped', detail: reason });
  };
  if (!cleanProteus) {
    finishSimulateSkipped('no-proteus-project');
  } else if (dryRun && simulate !== true) {
    finishSimulateSkipped('dry-run');
  } else if (!simulateRequested) {
    finishSimulateSkipped('disabled');
  } else if (!resolvedHex || !artifactStage.exists) {
    finishSimulateSkipped('no-firmware');
  } else if (!buildStage.ok) {
    finishSimulateSkipped('build-failed');
  } else if (signal?.aborted) {
    emit({ type: 'stage', stage: 'simulate', status: 'cancelled', detail: 'aborted' });
    return makeCancelledReport({
      inspect: inspectStage,
      build: buildStage,
      artifact: artifactStage,
      flash: flashStage,
      verify: verifyStage,
      simulate: { ok: false, status: 'cancelled', cancelled: true, error: 'aborted' },
    });
  } else {
    emit({
      type: 'stage',
      stage: 'simulate',
      status: 'running',
      detail: `seconds: ${simSeconds}, mcu: ${cleanProteusMcu}`,
    });
    const bridgeRoot = resolveProteusBridgeRoot(proteusDir);
    const simTask = simulateRunner({
      overrideDir: proteusDir,
      project: cleanProteus,
      seconds: simSeconds,
      log: proteusLog !== false,
      netlist: cleanProteusNetlist || undefined,
      screenshot: cleanProteusScreenshot || undefined,
      firmware: resolvedHex,
      mcu: cleanProteusMcu,
      workdir: cleanProteusWorkdir || undefined,
      exe: cleanProteusExe || undefined,
    });
    const onSimAbort = () => {
      try {
        simTask.cancel();
      } catch {
        // ignore cancel errors
      }
    };
    let simOutcome;
    try {
      if (signal) {
        if (signal.aborted) onSimAbort();
        else signal.addEventListener('abort', onSimAbort, { once: true });
      }
      simOutcome = await simTask.done;
    } finally {
      if (signal) signal.removeEventListener('abort', onSimAbort);
    }
    if (simOutcome?.cancelled || signal?.aborted) {
      simulateStage = { ok: false, status: 'cancelled', cancelled: true, error: 'aborted' };
      emit({ type: 'stage', stage: 'simulate', status: 'cancelled', detail: 'aborted' });
      return makeCancelledReport({
        inspect: inspectStage,
        build: buildStage,
        artifact: artifactStage,
        flash: flashStage,
        verify: verifyStage,
        simulate: simulateStage,
      });
    }
    if (!simOutcome?.ok) {
      simulateStage = {
        ok: false,
        status: 'failed',
        project: cleanProteus,
        root: bridgeRoot?.root ?? '',
        seconds: simSeconds,
        mcu: cleanProteusMcu,
        exitCode: simOutcome?.exitCode ?? null,
        error: simOutcome?.error || 'Proteus simulation failed',
      };
    } else {
      const result = simOutcome.result && typeof simOutcome.result === 'object' ? simOutcome.result : {};
      const firmwareInfo = result.firmware
        ? {
            ref: result.firmware.ref || cleanProteusMcu,
            property: result.firmware.property || 'PROGRAM',
            path: result.firmware.path || resolvedHex,
            applied: result.firmware.applied === true,
            inNetlist: result.firmware.in_netlist === true ? true : result.firmware.in_netlist === false ? false : null,
          }
        : null;
      const firmwareBad = Boolean(
        firmwareInfo && (firmwareInfo.applied === false || firmwareInfo.inNetlist === false),
      );
      const simulationInfo = result.simulation || null;
      const startedRequired = simSeconds > 0;
      const simOk = result.ok !== false
        && !firmwareBad
        && (!startedRequired || simulationInfo?.started === true);
      const errorParts = [];
      if (firmwareBad) {
        errorParts.push(firmwareInfo?.inNetlist === false ? '固件绑定后网表回读不一致' : '固件绑定失败');
      }
      if (startedRequired && simulationInfo?.started !== true) errorParts.push('Proteus 仿真未启动');
      if (Array.isArray(result.errors) && result.errors.length) errorParts.push(result.errors.join('; '));
      if (result.ok === false) errorParts.push(result.error || 'Proteus simulation failed');
      let netlistAnalysis = null;
      if (result.netlist?.path) {
        let analysis = null;
        try {
          analysis = analyzeNetlistFile(result.netlist.path, { mcuRef: cleanProteusMcu || 'U1' });
        } catch (analysisErr) {
          analysis = { ok: false, error: analysisErr?.message || String(analysisErr) };
        }
        if (analysis?.ok) {
          netlistAnalysis = {
            ok: true,
            format: analysis.format,
            summary: analysis.summary,
            issues: Array.isArray(analysis.issues) ? analysis.issues : [],
            mcu: analysis.mcu ?? null,
          };
        } else {
          netlistAnalysis = { ok: false, error: analysis?.error || 'netlist analysis failed' };
        }
      }
      simulateStage = {
        ok: simOk,
        status: simOk ? 'passed' : 'failed',
        project: cleanProteus,
        root: bridgeRoot?.root ?? '',
        seconds: simSeconds,
        mcu: cleanProteusMcu,
        exitCode: simOutcome.exitCode ?? result.exit_code ?? null,
        firmware: firmwareInfo,
        simulation: simulationInfo,
        log: result.log
          ? {
              count: Number.isFinite(result.log.count) ? result.log.count : (result.log.lines?.length ?? 0),
              lines: Array.isArray(result.log.lines) ? result.log.lines : [],
            }
          : null,
        netlist: result.netlist || null,
        netlistAnalysis,
        screenshot: result.screenshot || null,
        warnings: Array.isArray(result.warnings) ? result.warnings : [],
        errors: Array.isArray(result.errors) ? result.errors : [],
        error: simOk ? '' : (errorParts.filter(Boolean).join('; ') || 'Proteus simulation failed'),
      };
    }
    if (simulateStage.status !== 'skipped') {
      if (simulateStage.ok) {
        const detailParts = [
          `${simulateStage.seconds}s`,
          `log ${simulateStage.log?.count ?? 0} lines`,
          simulateStage.netlist
            ? `netlist ${simulateStage.netlist.parts} parts/${simulateStage.netlist.nets} nets`
            : '',
        ].filter(Boolean);
        emit({ type: 'stage', stage: 'simulate', status: 'ok', detail: detailParts.join(', ') });
      } else {
        emit({
          type: 'stage',
          stage: 'simulate',
          status: 'failed',
          error: String(simulateStage.error || 'simulation failed'),
        });
      }
    }
  }

  const simulateOk = simulateStage ? simulateStage.ok : false;
  const ok = inspectStage.ok && buildStage.ok && flashStage.ok && (dryRun || artifactStage.exists) && serialOk && verifyOk && simulateOk;
  const report = {
    ok,
    dryRun,
    mode: cleanMode,
    stages: {
      inspect: inspectStage,
      build: buildStage,
      artifact: artifactStage,
      flash: flashStage,
      serial: serialStage,
      verify: verifyStage,
      simulate: simulateStage,
    },
    reportMarkdown: '',
  };
  report.reportMarkdown = formatPipelineMarkdown(report);
  return report;
}
