/**
 * Persistent history for Build -> Flash -> Verify (-> Simulate) pipeline runs.
 *
 * Every run is stored as one JSON file `<id>.json` inside the history
 * directory (override with `KEIL_PIPELINE_RUNS_DIR`, default
 * `~/.keil-ai/pipeline-runs`). Writes use a temp file + rename so a crash can
 * never leave a half-written record behind. Records look like:
 *
 *   {
 *     schema: 1,
 *     id: 'YYYYMMDD-HHmmss-SSS-<4 hex>',
 *     savedAt: '<ISO-8601>',
 *     summary: { ok, cancelled, dryRun, mode, project, hexPath, hexSha256,
 *                artifactBytes, stages: { inspect, build, artifact, flash,
 *                verify, simulate }, ...extraMeta },
 *     report: { ...full pipeline report, oversized data truncated... }
 *   }
 *
 * Oversized report data is truncated on save (the caller's report object is
 * never mutated): `stages.simulate.log.lines` keeps at most the first 100
 * lines, serial `lines` keep at most the first 200, and `reportMarkdown`
 * larger than 64 KiB is cut and marked with a trailing HTML comment.
 * `stages.verify.symbolLocations` is always preserved.
 *
 * @module keil-pipeline-history
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const PIPELINE_RUNS_DIR_ENV = 'KEIL_PIPELINE_RUNS_DIR';
export const HISTORY_SCHEMA = 1;
export const MAX_REPORT_MARKDOWN_BYTES = 64 * 1024;
export const MAX_SIMULATE_LOG_LINES = 100;
export const MAX_SERIAL_LINES = 200;

const SAFE_RUN_ID = /^[A-Za-z0-9._-]+$/;
const SUMMARY_RESERVED_KEYS = new Set([
  'schema',
  'id',
  'savedAt',
  'summary',
  'report',
  'ok',
  'cancelled',
  'dryRun',
  'mode',
  'project',
  'hexPath',
  'hexSha256',
  'artifactBytes',
  'stages',
]);

const COMPARE_FIELDS = [
  'ok',
  'cancelled',
  'dryRun',
  'mode',
  'project',
  'hexPath',
  'hexSha256',
  'artifactBytes',
  'stages.inspect.ok',
  'stages.inspect.status',
  'stages.build.ok',
  'stages.build.status',
  'stages.artifact.ok',
  'stages.artifact.status',
  'stages.flash.ok',
  'stages.flash.status',
  'stages.verify.ok',
  'stages.verify.status',
  'stages.verify.matchedBytes',
  'stages.verify.mismatchedBytes',
  'stages.simulate.ok',
  'stages.simulate.status',
  'stages.simulate.logCount',
  'stages.simulate.netlistParts',
  'stages.simulate.netlistNets',
  'stages.simulate.netlistIssues',
];

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cloneValue(value) {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

function firstNonEmptyText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

function defaultRandomSuffix() {
  return randomBytes(2).toString('hex');
}

function normalizeSuffix(value) {
  const hex = String(value ?? '').toLowerCase().replace(/[^0-9a-f]/g, '');
  return hex.padEnd(4, '0').slice(0, 4);
}

function formatRunId(timestampMs, suffix) {
  const date = new Date(timestampMs);
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  const stamp = `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`
    + `-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
    + `-${pad(date.getUTCMilliseconds(), 3)}`;
  return `${stamp}-${normalizeSuffix(suffix)}`;
}

function isSafeRunId(id) {
  return typeof id === 'string'
    && id.length > 0
    && id.length <= 128
    && SAFE_RUN_ID.test(id)
    && id !== '.'
    && !id.includes('..');
}

/** Default history directory: `KEIL_PIPELINE_RUNS_DIR` or `~/.keil-ai/pipeline-runs`. */
export function defaultPipelineHistoryDir() {
  const override = String(process.env[PIPELINE_RUNS_DIR_ENV] ?? '').trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), '.keil-ai', 'pipeline-runs');
}

function simulateLogCount(simulate) {
  const log = simulate.log;
  if (isPlainObject(log)) {
    const count = finiteNumber(log.count);
    if (count !== null) return count;
    if (Array.isArray(log.lines)) return log.lines.length;
  }
  return 0;
}

function netlistIssueCount(simulate) {
  const candidates = [
    simulate.netlist?.issues,
    simulate.netlist?.issueCount,
    simulate.netlistIssues,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate.length;
    const count = finiteNumber(candidate);
    if (count !== null) return count;
  }
  return 0;
}

function stageCore(raw) {
  const source = isPlainObject(raw) ? raw : {};
  return {
    ok: Boolean(source.ok),
    status: text(source.status),
    reason: text(source.reason),
    error: text(source.error),
  };
}

function buildSummary(report, meta) {
  const stages = isPlainObject(report.stages) ? report.stages : {};
  const inspect = isPlainObject(stages.inspect) ? stages.inspect : {};
  const build = isPlainObject(stages.build) ? stages.build : {};
  const artifact = isPlainObject(stages.artifact) ? stages.artifact : {};
  const flash = isPlainObject(stages.flash) ? stages.flash : {};
  const verify = isPlainObject(stages.verify) ? stages.verify : {};
  const simulate = isPlainObject(stages.simulate) ? stages.simulate : {};

  const buildSummaryStage = stageCore(build);
  if (typeof build.exitCode === 'number' && Number.isFinite(build.exitCode)) {
    buildSummaryStage.exitCode = build.exitCode;
  }

  const artifactSummary = {
    ...stageCore(artifact),
    exists: artifact.exists === true,
    bytes: finiteNumber(artifact.bytes) ?? 0,
    sha256: text(artifact.sha256),
  };

  const verifySummary = {
    ...stageCore(verify),
    matchedBytes: finiteNumber(verify.matchedBytes),
    mismatchedBytes: finiteNumber(verify.mismatchedBytes),
  };
  if (verify.firstMismatch !== undefined && verify.firstMismatch !== null) {
    verifySummary.firstMismatch = cloneValue(verify.firstMismatch);
  }

  const simulateSummary = {
    ...stageCore(simulate),
    logCount: simulateLogCount(simulate),
    netlistParts: finiteNumber(simulate.netlist?.parts) ?? 0,
    netlistNets: finiteNumber(simulate.netlist?.nets) ?? 0,
    netlistIssues: netlistIssueCount(simulate),
  };

  const metaSource = isPlainObject(meta) ? meta : {};
  const project = firstNonEmptyText(metaSource.project, report.project, inspect.project);
  const hexPath = text(artifact.hexPath) || text(report.hexPath);

  const summary = {
    ok: report.ok === true,
    cancelled: report.cancelled === true,
    dryRun: report.dryRun === true,
    mode: text(report.mode),
    project,
    hexPath,
    hexSha256: text(artifact.sha256),
    artifactBytes: finiteNumber(artifact.bytes) ?? 0,
    stages: {
      inspect: stageCore(inspect),
      build: buildSummaryStage,
      artifact: artifactSummary,
      flash: stageCore(flash),
      verify: verifySummary,
      simulate: simulateSummary,
    },
  };

  const unsafeKeys = new Set(['__proto__', 'constructor', 'prototype']);
  for (const [key, value] of Object.entries(metaSource)) {
    if (value === undefined) continue;
    if (unsafeKeys.has(key) || SUMMARY_RESERVED_KEYS.has(key)) continue;
    summary[key] = cloneValue(value);
  }
  return summary;
}

function truncateLineArray(holder, limit) {
  if (!isPlainObject(holder) || !Array.isArray(holder.lines)) return;
  const total = holder.lines.length;
  if (total <= limit) return;
  if (finiteNumber(holder.count) === null) holder.count = total;
  holder.lines = holder.lines.slice(0, limit);
  holder.truncated = true;
  holder.omittedLines = total - limit;
}

function truncateMarkdown(markdown) {
  const bytes = Buffer.from(markdown, 'utf8');
  if (bytes.length <= MAX_REPORT_MARKDOWN_BYTES) return markdown;
  const kept = bytes
    .subarray(0, MAX_REPORT_MARKDOWN_BYTES)
    .toString('utf8')
    .replace(/\uFFFD+$/u, '');
  const omitted = markdown.length - kept.length;
  const keptBytes = Buffer.byteLength(kept, 'utf8');
  return `${kept}\n\n<!-- reportMarkdown truncated: kept ${keptBytes} of ${bytes.length} bytes, omitted ${omitted} chars -->\n`;
}

function prepareReport(report) {
  let cloned;
  try {
    cloned = structuredClone(report);
  } catch (error) {
    throw new TypeError(`report must be structured-cloneable: ${error?.message || error}`);
  }
  const stages = isPlainObject(cloned.stages) ? cloned.stages : null;
  if (stages) {
    if (isPlainObject(stages.simulate)) {
      truncateLineArray(stages.simulate.log, MAX_SIMULATE_LOG_LINES);
      truncateLineArray(stages.simulate.serial, MAX_SERIAL_LINES);
    }
    truncateLineArray(stages.serial, MAX_SERIAL_LINES);
  }
  truncateLineArray(cloned.serial, MAX_SERIAL_LINES);
  if (typeof cloned.reportMarkdown === 'string') {
    cloned.reportMarkdown = truncateMarkdown(cloned.reportMarkdown);
  }
  return cloned;
}

function isValidRecord(value, expectedId = '') {
  if (!isPlainObject(value)) return false;
  if (value.schema !== HISTORY_SCHEMA) return false;
  if (!isSafeRunId(value.id)) return false;
  if (expectedId && value.id !== expectedId) return false;
  if (typeof value.savedAt !== 'string' || !value.savedAt) return false;
  if (!isPlainObject(value.summary)) return false;
  if (!isPlainObject(value.report)) return false;
  return true;
}

function compareByRecency(a, b) {
  const ta = Date.parse(a.savedAt);
  const tb = Date.parse(b.savedAt);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta;
  if (a.savedAt !== b.savedAt) return b.savedAt < a.savedAt ? -1 : 1;
  if (a.id === b.id) return 0;
  return b.id < a.id ? -1 : 1;
}

function summaryOf(run) {
  if (!isPlainObject(run)) return {};
  if (isPlainObject(run.summary)) return run.summary;
  return run;
}

function valueAt(source, dotted) {
  let current = source;
  for (const key of dotted.split('.')) {
    if (!isPlainObject(current)) return undefined;
    current = current[key];
  }
  return current;
}

/**
 * Compare two pipeline runs (full records or summaries) on scalar summary
 * fields. Returns `{ ok, changes }` where `ok` is true when nothing changed
 * and each change is `{ field, before, after }` using dotted paths.
 */
export function comparePipelineRuns(a, b) {
  const left = summaryOf(a);
  const right = summaryOf(b);
  const changes = [];
  for (const field of COMPARE_FIELDS) {
    const before = valueAt(left, field);
    const after = valueAt(right, field);
    if (!Object.is(before, after)) changes.push({ field, before, after });
  }
  return { ok: changes.length === 0, changes };
}

/**
 * Create a history store bound to `dir`. `now` and `randomSuffix` are
 * injectable for deterministic tests; defaults use wall clock / crypto.
 */
export function createPipelineHistory({
  dir = defaultPipelineHistoryDir(),
  now = () => Date.now(),
  randomSuffix = defaultRandomSuffix,
} = {}) {
  if (typeof dir !== 'string' || !dir.trim()) {
    throw new TypeError('dir must be a non-empty string');
  }
  const historyDir = dir;
  const timeSource = typeof now === 'function' ? now : () => Date.now();
  const suffixSource = typeof randomSuffix === 'function' ? randomSuffix : defaultRandomSuffix;

  const runPath = (id) => path.join(historyDir, `${id}.json`);

  async function readRecord(id) {
    if (!isSafeRunId(id)) return null;
    let raw;
    try {
      raw = await readFile(runPath(id), 'utf8');
    } catch {
      return null;
    }
    try {
      const parsed = JSON.parse(raw);
      return isValidRecord(parsed, id) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readAllRecords() {
    let entries;
    try {
      entries = await readdir(historyDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const ids = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.startsWith('.') || !entry.name.endsWith('.json')) continue;
      const id = entry.name.slice(0, -'.json'.length);
      if (isSafeRunId(id)) ids.push(id);
    }
    const records = await Promise.all(ids.map((id) => readRecord(id)));
    return records.filter((record) => record !== null);
  }

  async function saveRun(report, meta = {}) {
    if (!isPlainObject(report)) {
      throw new TypeError('report must be a plain object');
    }
    const rawNow = Number(timeSource());
    const timestamp = Number.isFinite(rawNow) ? rawNow : Date.now();
    const savedAt = new Date(timestamp).toISOString();
    const id = formatRunId(timestamp, suffixSource());
    const clonedReport = prepareReport(report);
    const summary = buildSummary(clonedReport, isPlainObject(meta) ? meta : {});
    const record = { schema: HISTORY_SCHEMA, id, savedAt, summary, report: clonedReport };

    await mkdir(historyDir, { recursive: true });
    const tempFile = path.join(historyDir, `.${id}.${process.pid}.${randomUUID()}.tmp`);
    try {
      await writeFile(tempFile, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
      await rename(tempFile, runPath(id));
    } finally {
      await rm(tempFile, { force: true }).catch(() => {});
    }
    return { id, savedAt, summary };
  }

  async function listRuns({ limit = 20 } = {}) {
    const requested = Math.floor(Number(limit));
    const capped = Number.isFinite(requested) ? Math.min(200, Math.max(1, requested)) : 20;
    const records = await readAllRecords();
    records.sort(compareByRecency);
    return records.slice(0, capped).map((record) => {
      const summary = cloneValue(record.summary);
      return { id: record.id, savedAt: record.savedAt, ...summary, summary };
    });
  }

  async function getRun(id) {
    return readRecord(id);
  }

  async function deleteRun(id) {
    if (!isSafeRunId(id)) return false;
    try {
      await unlink(runPath(id));
      return true;
    } catch {
      return false;
    }
  }

  async function pruneRuns(max = 100) {
    const requested = Math.floor(Number(max));
    const maxKeep = Number.isFinite(requested) ? Math.max(0, requested) : 100;
    const records = await readAllRecords();
    records.sort(compareByRecency);
    const stale = records.slice(maxKeep);
    const results = await Promise.all(stale.map((record) => deleteRun(record.id)));
    const removed = results.filter(Boolean).length;
    return { removed, kept: records.length - removed };
  }

  return { dir: historyDir, saveRun, listRuns, getRun, deleteRun, pruneRuns };
}

// Convenience wrappers using the default directory (env resolved at call time).
export function saveRun(report, meta) {
  return createPipelineHistory().saveRun(report, meta);
}

export function listRuns(options) {
  return createPipelineHistory().listRuns(options);
}

export function getRun(id) {
  return createPipelineHistory().getRun(id);
}

export function deleteRun(id) {
  return createPipelineHistory().deleteRun(id);
}

export function pruneRuns(max) {
  return createPipelineHistory().pruneRuns(max);
}
