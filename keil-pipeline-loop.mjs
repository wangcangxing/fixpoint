/**
 * Bounded self-healing retry orchestration for the Keil build->flash->verify pipeline
 * (`keil-ai-loop`).
 *
 * - `summarizePipelineFailure(report)`: pure, never-throwing diagnosis of a pipeline
 *   report (failed stages, first failure, compact per-stage messages, stable failure
 *   signature, verify mismatch / symbol-location pass-through for repair).
 * - `runPipelineWithRepair({ runPipeline, repair, maxAttempts, signal, onEvent })`:
 *   runs the injected pipeline, diagnoses failures, and hands the diagnosis to the
 *   injected `repair` callback. Stops on success, cancellation, a repeated failure
 *   signature, exhausted attempts, no repair progress, or a repair error, so it can
 *   never retry unboundedly. No AI / repair logic lives here (caller injected), no
 *   third-party dependencies (pure Node ESM).
 */

const STAGE_ORDER = ['inspect', 'build', 'artifact', 'flash', 'serial', 'verify', 'simulate'];

const STAGE_LABELS = {
  inspect: '项目检查',
  build: '编译',
  artifact: '固件产物',
  flash: '烧录',
  serial: '串口采集',
  verify: '回读校验',
  simulate: 'Proteus 仿真',
};

const MAX_MESSAGE_CHARS = 240;
const DEFAULT_MAX_ATTEMPTS = 3;
const MIN_ATTEMPTS = 1;
const MAX_ATTEMPTS = 5;

const INVALID_REPORT_SIGNATURE = 'invalid-report';
const NO_STAGE_FAILURE_SIGNATURE = 'no-stage-failure';

function collapseWhitespace(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Compact, single-line message for diagnostics / UI / repair prompts. */
function compactMessage(value) {
  const text = collapseWhitespace(value);
  if (text.length <= MAX_MESSAGE_CHARS) return text;
  return `${text.slice(0, MAX_MESSAGE_CHARS)}…`;
}

/**
 * Normalize a failure message for the stable signature:
 * collapse whitespace, replace timestamp / random temp-file noise, truncate.
 * Case is preserved on purpose (symbol names are case-sensitive).
 */
function normalizeForSignature(text) {
  const normalized = collapseWhitespace(text)
    // Random read-back temp files, e.g. keil-readback-1234-1700000000000-ab12cd.bin
    .replace(/keil-readback-\d+-\d+-[a-z0-9]+(?:\.[a-z0-9]+)?/gi, '<tmp>')
    // ISO-8601 / date-time stamps, e.g. 2026-12-22T15:00:00.123Z or 2026-12-22 15:00:00
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<ts>')
    // Bare wall-clock times, e.g. 15:00:00.123
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, '<ts>')
    // 10-13 digit epoch timestamps (seconds / milliseconds)
    .replace(/\b\d{10,13}\b/g, '<ts>');
  return normalized.slice(0, MAX_MESSAGE_CHARS);
}

function toText(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof value.message === 'string') return value.message;
  return '';
}

/** A stage is failed only when it says `ok === false` or `status === 'failed'`. */
function isFailedStage(stage) {
  if (!stage || typeof stage !== 'object') return false;
  const status = typeof stage.status === 'string' ? stage.status.toLowerCase() : '';
  if (status === 'skipped' || status === 'cancelled' || stage.cancelled === true) return false;
  if (stage.ok === true) return false;
  if (stage.ok === false) return true;
  return status === 'failed';
}

/** Compact message for one failed stage: `error` first, then `reason`, then fallback. */
function stageMessage(stage, name) {
  const record = stage && typeof stage === 'object' ? stage : {};
  const error = compactMessage(toText(record.error));
  if (error) return error;
  const reason = compactMessage(toText(record.reason));
  if (reason) return reason;
  return `${name} failed`;
}

/** Pass verify mismatch / symbol-location fields through only when verify itself failed. */
function summarizeVerify(verifyStage, verifyFailed) {
  if (!verifyFailed || !verifyStage || typeof verifyStage !== 'object') return null;
  const hasFirstMismatch = verifyStage.firstMismatch !== undefined && verifyStage.firstMismatch !== null;
  const hasSymbolLocations = verifyStage.symbolLocations !== undefined && verifyStage.symbolLocations !== null;
  const hasSymbolLocationsUnavailable = verifyStage.symbolLocationsUnavailable !== undefined
    && verifyStage.symbolLocationsUnavailable !== null
    && verifyStage.symbolLocationsUnavailable !== false;
  if (!hasFirstMismatch && !hasSymbolLocations && !hasSymbolLocationsUnavailable) return null;

  const info = {
    firstMismatch: hasFirstMismatch ? verifyStage.firstMismatch : null,
    symbolLocations: hasSymbolLocations ? verifyStage.symbolLocations : null,
  };
  if (hasSymbolLocationsUnavailable) info.symbolLocationsUnavailable = verifyStage.symbolLocationsUnavailable;
  for (const key of ['matchedBytes', 'mismatchedBytes', 'missingBytes']) {
    if (Number.isFinite(verifyStage[key])) info[key] = verifyStage[key];
  }
  return info;
}

/**
 * Diagnose a pipeline report produced by `keil-pipeline.mjs` (`runBuildFlashPipeline`).
 * Pure and never throws, even for empty / non-object input.
 *
 * @param {object} report
 * @returns {{
 *   ok: boolean,
 *   failedStages: string[],
 *   firstFailure: { stage: string, label: string, summary: string } | null,
 *   diagnostics: Array<{ stage: string, message: string, code?: any }>,
 *   signature: string,
 *   verify: { firstMismatch: any, symbolLocations: any, symbolLocationsUnavailable?: any } | null,
 * }}
 */
export function summarizePipelineFailure(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return {
      ok: false,
      failedStages: [],
      firstFailure: null,
      diagnostics: [],
      signature: INVALID_REPORT_SIGNATURE,
      verify: null,
    };
  }

  if (report.ok === true) {
    return {
      ok: true,
      failedStages: [],
      firstFailure: null,
      diagnostics: [],
      signature: 'ok',
      verify: null,
    };
  }

  const stages = report.stages && typeof report.stages === 'object' && !Array.isArray(report.stages)
    ? report.stages
    : {};

  const failedStages = STAGE_ORDER.filter((name) => isFailedStage(stages[name]));

  const diagnostics = failedStages.map((name) => {
    const stage = stages[name];
    const item = { stage: name, message: stageMessage(stage, name) };
    if (stage && typeof stage === 'object' && stage.code !== undefined && stage.code !== null && stage.code !== '') {
      item.code = stage.code;
    }
    return item;
  });

  const firstDiagnostic = diagnostics[0] ?? null;
  const firstFailure = firstDiagnostic
    ? {
        stage: firstDiagnostic.stage,
        label: STAGE_LABELS[firstDiagnostic.stage] || firstDiagnostic.stage,
        summary: firstDiagnostic.message,
      }
    : null;

  const signature = diagnostics.length
    ? `${failedStages.join('+')}|${diagnostics.map((item) => {
        const base = `${item.stage}:${normalizeForSignature(item.message)}`;
        return item.code !== undefined ? `${base}#${normalizeForSignature(String(item.code))}` : base;
      }).join('|')}`
    : NO_STAGE_FAILURE_SIGNATURE;

  return {
    ok: false,
    failedStages,
    firstFailure,
    diagnostics,
    signature,
    verify: summarizeVerify(stages.verify, failedStages.includes('verify')),
  };
}

function clampMaxAttempts(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_MAX_ATTEMPTS;
  const parsed = Number(value);
  if (Number.isNaN(parsed)) return DEFAULT_MAX_ATTEMPTS;
  return Math.min(MAX_ATTEMPTS, Math.max(MIN_ATTEMPTS, Math.trunc(parsed)));
}

function repairMessageOf(fix) {
  if (typeof fix === 'string') return compactMessage(fix);
  if (fix && typeof fix === 'object' && typeof fix.message === 'string') return compactMessage(fix.message);
  return '';
}

/**
 * Run the injected pipeline with a bounded diagnose -> repair -> re-run loop.
 *
 * Events (`onEvent`, listener errors are swallowed):
 *   { type: 'attempt-start', attempt, maxAttempts }
 *   { type: 'attempt-end', attempt, ok, durationMs, signature, firstFailure, failedStages[, cancelled] }
 *   { type: 'repair-start', attempt, diagnosis }
 *   { type: 'stop', reason, attempt[, error] }
 *
 * @param {object} options
 * @param {(ctx: { attempt: number, previousDiagnosis?: object, previousRepair?: any }) => Promise<object>|object} options.runPipeline
 * @param {(ctx: { attempt: number, report: object, diagnosis: object, history: Array<{ attempt: number, ok: any, signature: string }> }) => Promise<any>|any} options.repair
 * @returns {Promise<{
 *   ok: boolean,
 *   stoppedReason: 'passed'|'cancelled'|'repeated-failure'|'max-attempts'|'no-progress'|'repair-error',
 *   attempts: Array<{ attempt: number, report: any, diagnosis: object|null, durationMs: number, repair?: object }>,
 *   finalReport: any,
 *   diagnosis: object|null,
 *   totalDurationMs: number,
 *   repairMessage?: string,
 *   repairError?: string,
 * }>}
 */
export async function runPipelineWithRepair({
  runPipeline,
  repair,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  signal,
  onEvent,
} = {}) {
  if (typeof runPipeline !== 'function') throw new TypeError('runPipeline 必须是函数');
  if (typeof repair !== 'function') throw new TypeError('repair 必须是函数');

  const limit = clampMaxAttempts(maxAttempts);
  const startedAt = Date.now();
  const attempts = [];
  const seenSignatures = new Set();
  let previousDiagnosis;
  let previousRepair;

  const emit = (event) => {
    if (typeof onEvent !== 'function') return;
    try {
      onEvent(event);
    } catch {
      // Listener errors must never affect the retry loop.
    }
  };

  const finish = (ok, stoppedReason, lastReport, diagnosis, extra = {}) => ({
    ok,
    stoppedReason,
    attempts,
    finalReport: lastReport ?? null,
    diagnosis: diagnosis ?? null,
    totalDurationMs: Math.max(0, Date.now() - startedAt),
    ...extra,
  });

  for (let attempt = 1; attempt <= limit; attempt += 1) {
    if (signal?.aborted) {
      emit({ type: 'stop', reason: 'cancelled', attempt: attempt - 1 });
      return finish(false, 'cancelled', null, null);
    }

    emit({ type: 'attempt-start', attempt, maxAttempts: limit });

    const attemptStartedAt = Date.now();
    const report = await runPipeline({ attempt, previousDiagnosis, previousRepair });
    const durationMs = Math.max(0, Date.now() - attemptStartedAt);

    // Success: no repair needed.
    if (report?.ok === true && report?.cancelled !== true) {
      const diagnosis = summarizePipelineFailure(report);
      attempts.push({ attempt, report, diagnosis, durationMs });
      emit({
        type: 'attempt-end',
        attempt,
        ok: true,
        durationMs,
        signature: diagnosis.signature,
        firstFailure: null,
        failedStages: [],
      });
      emit({ type: 'stop', reason: 'passed', attempt });
      // On success the top-level diagnosis is explicitly null (nothing to repair).
      return finish(true, 'passed', report, null);
    }

    // Cancellation: the report says cancelled, or the shared signal aborted while running.
    if (report?.cancelled === true || signal?.aborted) {
      const diagnosis = summarizePipelineFailure(report);
      attempts.push({ attempt, report, diagnosis, durationMs });
      emit({
        type: 'attempt-end',
        attempt,
        ok: false,
        cancelled: true,
        durationMs,
        signature: diagnosis.signature,
        firstFailure: diagnosis.firstFailure,
        failedStages: diagnosis.failedStages,
      });
      emit({ type: 'stop', reason: 'cancelled', attempt });
      return finish(false, 'cancelled', report, diagnosis);
    }

    const diagnosis = summarizePipelineFailure(report);
    const entry = { attempt, report, diagnosis, durationMs };
    attempts.push(entry);
    emit({
      type: 'attempt-end',
      attempt,
      ok: false,
      durationMs,
      signature: diagnosis.signature,
      firstFailure: diagnosis.firstFailure,
      failedStages: diagnosis.failedStages,
    });

    // Same signature as an earlier failure: the previous repair changed nothing
    // observable, so stop before spending another repair call.
    if (seenSignatures.has(diagnosis.signature)) {
      emit({ type: 'stop', reason: 'repeated-failure', attempt });
      return finish(false, 'repeated-failure', report, diagnosis);
    }
    seenSignatures.add(diagnosis.signature);

    if (attempt >= limit) {
      emit({ type: 'stop', reason: 'max-attempts', attempt });
      return finish(false, 'max-attempts', report, diagnosis);
    }

    emit({ type: 'repair-start', attempt, diagnosis });
    let fix;
    try {
      fix = await repair({
        attempt,
        report,
        diagnosis,
        history: attempts.map((item) => ({
          attempt: item.attempt,
          ok: item.report?.ok,
          signature: item.diagnosis?.signature,
        })),
      });
    } catch (err) {
      const repairError = err && typeof err === 'object' && typeof err.message === 'string'
        ? err.message
        : String(err);
      entry.repair = { changed: null, message: '', error: repairError };
      emit({ type: 'stop', reason: 'repair-error', attempt, error: repairError });
      return finish(false, 'repair-error', report, diagnosis, { repairError });
    }

    const changed = !(fix && typeof fix === 'object' && fix.changed === false);
    const repairMessage = repairMessageOf(fix);
    entry.repair = { changed, message: repairMessage };

    if (!changed) {
      emit({ type: 'stop', reason: 'no-progress', attempt });
      return finish(false, 'no-progress', report, diagnosis, { repairMessage });
    }

    previousDiagnosis = diagnosis;
    previousRepair = fix;
  }

  // Defensive terminal state (the loop always returns at `attempt >= limit`).
  const last = attempts[attempts.length - 1] ?? null;
  return finish(false, 'max-attempts', last?.report, last?.diagnosis);
}
