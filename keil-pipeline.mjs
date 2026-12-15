/**
 * Build -> Flash -> Verify closed-loop pipeline for Fixpoint (`keil-ai-loop`).
 *
 * Orchestrates:
 *   (a) Project inspection / optional UV4 build (`keil-core.mjs`)
 *   (b) Hex artifact verification (existence, size, SHA-256)
 *   (c) Flash command preparation / execution (`keil-universal-flasher.mjs`)
 *   (d) Structured JSON + Markdown pipeline report
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildProject, makeNodeRunner, readProjectInfo } from './keil-core.mjs';
import {
  resolveUniversalFlasherRoot,
  startUniversalFlash,
} from './keil-universal-flasher.mjs';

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
  const { ok, dryRun, mode, stages } = report;
  const statusLabel = ok ? (dryRun ? 'PASS (DRY-RUN)' : 'PASS') : 'FAIL';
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
  run = makeNodeRunner(),
} = {}) {
  const cleanMode = String(mode ?? '').trim();
  const cleanProject = String(project ?? '').trim();
  const cleanFile = String(filePath ?? '').trim();

  // (a) Inspect project
  let inspectStage = { ok: false, project: cleanProject, error: 'no project provided' };
  let projectInfo = null;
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

  // (a2) Optional build
  let buildStage;
  if (dryRun) {
    buildStage = { ok: true, status: 'skipped', reason: 'dry-run' };
  } else if (skipBuild || !cleanProject) {
    buildStage = { ok: true, status: 'skipped', reason: skipBuild ? 'skipBuild' : 'no-project' };
  } else if (!inspectStage.ok) {
    buildStage = { ok: false, status: 'failed', error: inspectStage.error };
  } else {
    try {
      const buildRes = await buildProject(run, { project: cleanProject });
      buildStage = {
        ok: Boolean(buildRes?.ok),
        status: buildRes?.ok ? 'passed' : 'failed',
        exitCode: buildRes?.exitCode ?? null,
        error: buildRes?.ok ? '' : (buildRes?.error || 'build failed'),
      };
    } catch (err) {
      buildStage = { ok: false, status: 'failed', error: err.message };
    }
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

  // (c) Flash preparation / execution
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
    const outcome = await task.done;
    flashStage = {
      ok: Boolean(outcome.ok),
      dryRun,
      root: resolvedRoot?.root ?? '',
      preview: outcome.preview ?? null,
      error: outcome.ok ? '' : (outcome.error || 'flash failed'),
    };
  }

  const ok = inspectStage.ok && buildStage.ok && flashStage.ok && (dryRun || artifactStage.exists);
  const report = {
    ok,
    dryRun,
    mode: cleanMode,
    stages: {
      inspect: inspectStage,
      build: buildStage,
      artifact: artifactStage,
      flash: flashStage,
    },
    reportMarkdown: '',
  };
  report.reportMarkdown = formatPipelineMarkdown(report);
  return report;
}
