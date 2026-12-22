#!/usr/bin/env node
/** Unit tests for keil-pipeline-loop.mjs (failure diagnosis, bounded repair loop, repeat/cancel guards). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runPipelineWithRepair, summarizePipelineFailure } from '../../keil-pipeline-loop.mjs';

function baseStages() {
  return {
    inspect: { ok: true, status: 'passed' },
    build: { ok: true, status: 'passed' },
    artifact: { hexPath: 'build/app.hex', exists: true, bytes: 2048, sha256: 'DEADBEEF' },
    flash: { ok: true, status: 'passed' },
    verify: { ok: true, status: 'passed' },
    simulate: { ok: true, status: 'skipped', reason: 'no-proteus-project' },
  };
}

function makeReport({ ok = false, cancelled = false, stages = {} } = {}) {
  return {
    ok,
    cancelled,
    dryRun: false,
    mode: 'stm32-swd',
    stages: { ...baseStages(), ...stages },
    reportMarkdown: '# report',
  };
}

function buildFail(error, extra = {}) {
  return { ok: false, status: 'failed', error, ...extra };
}

function eventTypes(events) {
  return events.map((e) => e.type);
}

// ---------------------------------------------------------------------------
// summarizePipelineFailure
// ---------------------------------------------------------------------------

test('summarizePipelineFailure: ok 报告返回固定的 ok 摘要', () => {
  const summary = summarizePipelineFailure(makeReport({ ok: true }));
  assert.deepEqual(summary, {
    ok: true,
    failedStages: [],
    firstFailure: null,
    diagnostics: [],
    signature: 'ok',
    verify: null,
  });
});

test('summarizePipelineFailure: 多阶段失败按阶段顺序取首个，并生成紧凑诊断', () => {
  const report = makeReport({
    stages: {
      build: buildFail('Error: L6218E: Undefined symbol delay_ms (referred from main.o).'),
      flash: { ok: false, error: 'flash failed: no device', code: 'NO_DEVICE' },
      verify: {
        ok: false,
        status: 'failed',
        error: '回读校验不一致：2 字节不同，0 字节缺失，首个差异 @ 0x08000010',
        firstMismatch: { address: '0x08000010', expected: 0x22, actual: 0x99 },
        matchedBytes: 10,
        mismatchedBytes: 2,
        missingBytes: 0,
      },
    },
  });
  const summary = summarizePipelineFailure(report);
  assert.equal(summary.ok, false);
  assert.deepEqual(summary.failedStages, ['build', 'flash', 'verify']);
  assert.deepEqual(summary.diagnostics.map((d) => d.stage), ['build', 'flash', 'verify']);
  assert.equal(
    summary.diagnostics[0].message,
    'Error: L6218E: Undefined symbol delay_ms (referred from main.o).',
  );
  assert.equal('code' in summary.diagnostics[0], false);
  assert.equal(summary.diagnostics[1].code, 'NO_DEVICE');
  assert.equal(summary.diagnostics[2].code, undefined);
  assert.equal('code' in summary.diagnostics[2], false);

  assert.equal(summary.firstFailure.stage, 'build');
  assert.equal(summary.firstFailure.label, '编译');
  assert.equal(summary.firstFailure.summary, summary.diagnostics[0].message);
  assert.ok(summary.signature.startsWith('build+flash+verify|'));

  assert.deepEqual(summary.verify, {
    firstMismatch: { address: '0x08000010', expected: 0x22, actual: 0x99 },
    symbolLocations: null,
    matchedBytes: 10,
    mismatchedBytes: 2,
    missingBytes: 0,
  });

  // 仅尾部阶段失败时按 verify -> simulate 顺序取首个
  const tailOnly = summarizePipelineFailure(
    makeReport({
      stages: {
        verify: {
          ok: false,
          status: 'failed',
          error: 'mismatch',
          firstMismatch: { address: '0x08000000', expected: 1, actual: 2 },
        },
        simulate: { ok: false, status: 'failed', error: '固件绑定后网表回读不一致' },
      },
    }),
  );
  assert.deepEqual(tailOnly.failedStages, ['verify', 'simulate']);
  assert.equal(tailOnly.firstFailure.stage, 'verify');
  assert.equal(tailOnly.firstFailure.label, '回读校验');
});

test('summarizePipelineFailure: 跳过阶段不算失败，status failed / ok false 均可判定', () => {
  const skipped = summarizePipelineFailure(
    makeReport({
      stages: {
        build: { ok: true, status: 'skipped', reason: 'dry-run' },
        verify: { ok: true, status: 'skipped', reason: 'dry-run' },
        simulate: { ok: true, status: 'skipped', reason: 'dry-run' },
      },
    }),
  );
  assert.equal(skipped.ok, false);
  assert.deepEqual(skipped.failedStages, []);
  assert.equal(skipped.firstFailure, null);
  assert.deepEqual(skipped.diagnostics, []);
  assert.equal(skipped.signature, 'no-stage-failure');
  assert.equal(skipped.verify, null);

  const weirdSkipped = summarizePipelineFailure(
    makeReport({
      stages: {
        build: { ok: false, status: 'skipped', reason: 'dry-run' },
        artifact: { exists: false, bytes: 0 },
      },
    }),
  );
  assert.deepEqual(weirdSkipped.failedStages, []);

  const byStatus = summarizePipelineFailure(
    makeReport({
      stages: {
        inspect: { status: 'failed', reason: 'project file missing' },
        flash: { status: 'failed' },
      },
    }),
  );
  assert.deepEqual(byStatus.failedStages, ['inspect', 'flash']);
  assert.deepEqual(byStatus.diagnostics, [
    { stage: 'inspect', message: 'project file missing' },
    { stage: 'flash', message: 'flash failed' },
  ]);
  assert.equal(byStatus.firstFailure.stage, 'inspect');
  assert.equal(byStatus.firstFailure.label, '项目检查');

  // 消息优先级：error > reason > '<stage> failed'
  const priority = summarizePipelineFailure(
    makeReport({
      stages: {
        flash: {
          ok: false,
          status: 'failed',
          error: '  Error:   no probe \n found ',
          reason: 'ignored-reason',
        },
      },
    }),
  );
  assert.equal(priority.diagnostics[0].message, 'Error: no probe found');

  const reasonFallback = summarizePipelineFailure(
    makeReport({
      stages: { flash: { ok: false, status: 'failed', error: '   ', reason: 'no-device' } },
    }),
  );
  assert.equal(reasonFallback.diagnostics[0].message, 'no-device');

  const emptyFallback = summarizePipelineFailure(
    makeReport({ stages: { flash: { ok: false, status: 'failed' } } }),
  );
  assert.equal(emptyFallback.diagnostics[0].message, 'flash failed');
});

test('summarizePipelineFailure: signature 对相同失败稳定（归一化空白/时间戳/临时文件名），不同失败不同', () => {
  const msgA = 'Error: L6218E: Undefined symbol delay_ms\n  at 2026-12-22T10:00:00.123Z (keil-readback-1234-1700000000000-ab12cd.bin)';
  const msgB = '  Error:   L6218E:  Undefined symbol delay_ms at 2026-12-22 11:59:59 (keil-readback-9999-1700000009999-zz99yy.bin)';
  const a1 = summarizePipelineFailure(makeReport({ stages: { build: buildFail(msgA) } }));
  const a2 = summarizePipelineFailure(makeReport({ stages: { build: buildFail(msgA) } }));
  const b = summarizePipelineFailure(makeReport({ stages: { build: buildFail(msgB) } }));
  const other = summarizePipelineFailure(
    makeReport({ stages: { build: buildFail('Error: L6218E: Undefined symbol tick_ms') } }),
  );
  const otherStage = summarizePipelineFailure(
    makeReport({ stages: { flash: { ok: false, error: msgA } } }),
  );

  assert.equal(a1.signature, a2.signature);
  assert.equal(a1.signature, b.signature);
  assert.equal(
    a1.signature,
    'build|build:Error: L6218E: Undefined symbol delay_ms at <ts> (<tmp>)',
  );
  assert.notEqual(a1.signature, other.signature);
  assert.notEqual(a1.signature, otherStage.signature);
  assert.ok(otherStage.signature.startsWith('flash|'));

  // diagnostics 消息是单行紧凑文本
  assert.equal(a1.diagnostics[0].message.includes('\n'), false);
});

test('summarizePipelineFailure: verify.firstMismatch / symbolLocations 透传，仅 verify 失败时给出', () => {
  const mismatch = { address: '0x08000010', expected: 0x22, actual: 0x99 };
  const locations = [{ address: '0x08000010', symbol: 'delay_ms', file: 'src/main.c', line: 42 }];
  const withLocations = summarizePipelineFailure(
    makeReport({
      stages: {
        verify: {
          ok: false,
          status: 'failed',
          error: 'mismatch',
          firstMismatch: mismatch,
          symbolLocations: locations,
          symbolLocationsUnavailable: false,
          matchedBytes: 126,
          mismatchedBytes: 2,
          missingBytes: 0,
        },
      },
    }),
  );
  assert.deepEqual(withLocations.failedStages, ['verify']);
  assert.equal(withLocations.firstFailure.stage, 'verify');
  assert.equal(withLocations.verify.firstMismatch, mismatch);
  assert.equal(withLocations.verify.symbolLocations, locations);
  assert.equal('symbolLocationsUnavailable' in withLocations.verify, false);
  assert.equal(withLocations.verify.matchedBytes, 126);

  const unavailable = summarizePipelineFailure(
    makeReport({
      stages: {
        verify: { ok: false, status: 'failed', error: 'verify failed', symbolLocationsUnavailable: true },
      },
    }),
  );
  assert.deepEqual(unavailable.verify, {
    firstMismatch: null,
    symbolLocations: null,
    symbolLocationsUnavailable: true,
  });

  const plain = summarizePipelineFailure(
    makeReport({ stages: { verify: { ok: false, status: 'failed', error: 'read failed' } } }),
  );
  assert.equal(plain.verify, null);

  // 未失败的 verify 即使带有字段也不透传
  const okVerify = summarizePipelineFailure(
    makeReport({
      ok: true,
      stages: { verify: { ok: true, status: 'passed', firstMismatch: mismatch, symbolLocations: locations } },
    }),
  );
  assert.equal(okVerify.verify, null);
});

test('summarizePipelineFailure: 空 / 非对象 / 缺 stages 安全不抛错', () => {
  for (const bad of [null, undefined, 'boom', 42, [], true]) {
    const s = summarizePipelineFailure(bad);
    assert.equal(s.ok, false);
    assert.deepEqual(s.failedStages, []);
    assert.equal(s.firstFailure, null);
    assert.deepEqual(s.diagnostics, []);
    assert.equal(s.signature, 'invalid-report');
    assert.equal(s.verify, null);
  }

  const noStages = summarizePipelineFailure({ ok: false });
  assert.deepEqual(noStages.failedStages, []);
  assert.equal(noStages.signature, 'no-stage-failure');

  const badStages = summarizePipelineFailure({ ok: false, stages: null });
  assert.equal(badStages.signature, 'no-stage-failure');

  const nullStages = summarizePipelineFailure({
    ok: false,
    stages: { build: null, flash: undefined, verify: 'nope' },
  });
  assert.deepEqual(nullStages.failedStages, []);
});

// ---------------------------------------------------------------------------
// runPipelineWithRepair
// ---------------------------------------------------------------------------

test('runPipelineWithRepair: 缺少 runPipeline / repair 抛 TypeError', async () => {
  await assert.rejects(() => runPipelineWithRepair(), TypeError);
  await assert.rejects(() => runPipelineWithRepair({}), TypeError);
  await assert.rejects(
    () => runPipelineWithRepair({ runPipeline: async () => makeReport({ ok: true }) }),
    TypeError,
  );
  await assert.rejects(
    () => runPipelineWithRepair({ repair: async () => ({ changed: true }) }),
    TypeError,
  );
  await assert.rejects(
    () => runPipelineWithRepair({ runPipeline: 'nope', repair: async () => ({ changed: true }) }),
    TypeError,
  );
  await assert.rejects(
    () => runPipelineWithRepair({ runPipeline: async () => makeReport({ ok: true }), repair: 123 }),
    TypeError,
  );
});

test('runPipelineWithRepair: 首轮通过只跑 1 次且不调用 repair，事件序列正确', async () => {
  const okReport = makeReport({ ok: true });
  const pipelineCalls = [];
  let repairCalls = 0;
  const events = [];

  const result = await runPipelineWithRepair({
    runPipeline: async (ctx) => {
      pipelineCalls.push(ctx);
      return okReport;
    },
    repair: async () => {
      repairCalls += 1;
      return { changed: true, message: 'should not run' };
    },
    maxAttempts: 3,
    onEvent: (e) => events.push(e),
  });

  assert.equal(result.ok, true);
  assert.equal(result.stoppedReason, 'passed');
  assert.equal(result.attempts.length, 1);
  assert.equal(result.attempts[0].attempt, 1);
  assert.equal(result.attempts[0].report, okReport);
  assert.equal(result.attempts[0].diagnosis.signature, 'ok');
  assert.equal(typeof result.attempts[0].durationMs, 'number');
  assert.ok(result.attempts[0].durationMs >= 0);
  assert.equal(result.finalReport, okReport);
  assert.equal(result.diagnosis, null);
  assert.equal(typeof result.totalDurationMs, 'number');

  assert.equal(repairCalls, 0);
  assert.equal(pipelineCalls.length, 1);
  assert.equal(pipelineCalls[0].attempt, 1);
  assert.equal(pipelineCalls[0].previousDiagnosis, undefined);
  assert.equal(pipelineCalls[0].previousRepair, undefined);

  assert.deepEqual(eventTypes(events), ['attempt-start', 'attempt-end', 'stop']);
  assert.deepEqual(events[0], { type: 'attempt-start', attempt: 1, maxAttempts: 3 });
  assert.equal(events[1].attempt, 1);
  assert.equal(events[1].ok, true);
  assert.equal(events[1].signature, 'ok');
  assert.equal(events[1].firstFailure, null);
  assert.deepEqual(events[2], { type: 'stop', reason: 'passed', attempt: 1 });
});

test('runPipelineWithRepair: 首轮 build 失败 -> repair 修复 -> 第二轮成功', async () => {
  const failReport = makeReport({
    stages: { build: buildFail('Error: L6218E: Undefined symbol delay_ms') },
  });
  const okReport = makeReport({ ok: true });
  const fix = { changed: true, message: 'added delay_ms stub' };
  const pipelineCalls = [];
  const repairCalls = [];
  const events = [];

  const result = await runPipelineWithRepair({
    runPipeline: async (ctx) => {
      pipelineCalls.push(ctx);
      return pipelineCalls.length === 1 ? failReport : okReport;
    },
    repair: async (ctx) => {
      repairCalls.push(ctx);
      return fix;
    },
    maxAttempts: 3,
    onEvent: (e) => events.push(e),
  });

  assert.equal(result.ok, true);
  assert.equal(result.stoppedReason, 'passed');
  assert.equal(result.attempts.length, 2);
  assert.equal(result.finalReport, okReport);
  assert.equal(result.diagnosis, null);

  const first = result.attempts[0];
  assert.equal(first.attempt, 1);
  assert.equal(first.report, failReport);
  assert.equal(first.diagnosis.ok, false);
  assert.equal(first.diagnosis.firstFailure.stage, 'build');
  assert.equal(first.diagnosis.firstFailure.label, '编译');
  assert.equal(first.diagnosis.firstFailure.summary, 'Error: L6218E: Undefined symbol delay_ms');
  assert.deepEqual(first.repair, { changed: true, message: 'added delay_ms stub' });

  const second = result.attempts[1];
  assert.equal(second.attempt, 2);
  assert.equal(second.report, okReport);
  assert.equal(second.diagnosis.signature, 'ok');
  assert.equal('repair' in second, false);

  assert.equal(pipelineCalls.length, 2);
  assert.equal(pipelineCalls[0].attempt, 1);
  assert.equal(pipelineCalls[0].previousDiagnosis, undefined);
  assert.equal(pipelineCalls[0].previousRepair, undefined);
  assert.equal(pipelineCalls[1].attempt, 2);
  assert.equal(pipelineCalls[1].previousDiagnosis.firstFailure.stage, 'build');
  assert.equal(pipelineCalls[1].previousDiagnosis.signature, first.diagnosis.signature);
  assert.equal(pipelineCalls[1].previousRepair, fix);

  assert.equal(repairCalls.length, 1);
  assert.equal(repairCalls[0].attempt, 1);
  assert.equal(repairCalls[0].report, failReport);
  assert.equal(repairCalls[0].diagnosis.signature, first.diagnosis.signature);
  assert.deepEqual(repairCalls[0].history, [
    { attempt: 1, ok: false, signature: first.diagnosis.signature },
  ]);

  assert.deepEqual(eventTypes(events), [
    'attempt-start',
    'attempt-end',
    'repair-start',
    'attempt-start',
    'attempt-end',
    'stop',
  ]);
  assert.equal(events[1].ok, false);
  assert.equal(events[1].signature, first.diagnosis.signature);
  assert.equal(events[1].firstFailure.stage, 'build');
  assert.equal(events[2].attempt, 1);
  assert.equal(events[2].diagnosis.signature, first.diagnosis.signature);
  assert.deepEqual(events[3], { type: 'attempt-start', attempt: 2, maxAttempts: 3 });
  assert.equal(events[4].signature, 'ok');
  assert.deepEqual(events[5], { type: 'stop', reason: 'passed', attempt: 2 });
});

test('runPipelineWithRepair: repair 返回 changed:false 停止 no-progress', async () => {
  const failReport = makeReport({
    stages: { flash: { ok: false, error: 'flash failed: no device' } },
  });
  const events = [];
  let pipelineCalls = 0;
  let repairCalls = 0;

  const result = await runPipelineWithRepair({
    runPipeline: async () => {
      pipelineCalls += 1;
      return failReport;
    },
    repair: async () => {
      repairCalls += 1;
      return { changed: false, message: '无法自动修复：未检测到烧录器' };
    },
    maxAttempts: 4,
    onEvent: (e) => events.push(e),
  });

  assert.equal(result.ok, false);
  assert.equal(result.stoppedReason, 'no-progress');
  assert.equal(result.attempts.length, 1);
  assert.equal(result.finalReport, failReport);
  assert.equal(result.diagnosis.firstFailure.stage, 'flash');
  assert.equal(result.repairMessage, '无法自动修复：未检测到烧录器');
  assert.deepEqual(result.attempts[0].repair, {
    changed: false,
    message: '无法自动修复：未检测到烧录器',
  });
  assert.equal(pipelineCalls, 1);
  assert.equal(repairCalls, 1);
  assert.deepEqual(eventTypes(events), ['attempt-start', 'attempt-end', 'repair-start', 'stop']);
  assert.deepEqual(events[3], { type: 'stop', reason: 'no-progress', attempt: 1 });
});

test('runPipelineWithRepair: 相同失败签名再次出现时在 repair 之前停止 repeated-failure', async () => {
  const firstReport = makeReport({
    stages: { build: buildFail('Error: L6218E: Undefined symbol delay_ms at 2026-12-22 10:00:01') },
  });
  const secondReport = makeReport({
    stages: { build: buildFail('  Error:  L6218E: Undefined symbol delay_ms at 2026-12-22 10:05:59 ') },
  });
  assert.notEqual(firstReport.stages.build.error, secondReport.stages.build.error);
  const events = [];
  const repairCalls = [];
  let pipelineCalls = 0;

  const result = await runPipelineWithRepair({
    runPipeline: async () => {
      pipelineCalls += 1;
      return pipelineCalls === 1 ? firstReport : secondReport;
    },
    repair: async (ctx) => {
      repairCalls.push(ctx);
      return { changed: true, message: `patch ${ctx.attempt}` };
    },
    maxAttempts: 5,
    onEvent: (e) => events.push(e),
  });

  assert.equal(result.ok, false);
  assert.equal(result.stoppedReason, 'repeated-failure');
  assert.equal(result.attempts.length, 2);
  assert.equal(result.finalReport, secondReport);
  assert.equal(result.diagnosis.signature, result.attempts[0].diagnosis.signature);
  assert.equal(
    result.attempts[1].diagnosis.signature,
    result.attempts[0].diagnosis.signature,
  );
  assert.equal(repairCalls.length, 1);
  assert.equal(repairCalls[0].attempt, 1);
  assert.equal(pipelineCalls, 2);
  assert.deepEqual(result.attempts[0].repair, { changed: true, message: 'patch 1' });
  assert.equal('repair' in result.attempts[1], false);

  assert.deepEqual(eventTypes(events), [
    'attempt-start',
    'attempt-end',
    'repair-start',
    'attempt-start',
    'attempt-end',
    'stop',
  ]);
  assert.equal(events.filter((e) => e.type === 'repair-start').length, 1);
  assert.deepEqual(events[5], { type: 'stop', reason: 'repeated-failure', attempt: 2 });
});

test('runPipelineWithRepair: 每轮失败原因不同但一直失败 -> max-attempts 停止且最后一轮不调用 repair', async () => {
  const events = [];
  let repairCalls = 0;

  const result = await runPipelineWithRepair({
    runPipeline: async ({ attempt }) =>
      makeReport({ stages: { build: buildFail(`build error variant ${attempt}`) } }),
    repair: async () => {
      repairCalls += 1;
      return { changed: true, message: 'applied patch' };
    },
    maxAttempts: 2,
    onEvent: (e) => events.push(e),
  });

  assert.equal(result.ok, false);
  assert.equal(result.stoppedReason, 'max-attempts');
  assert.equal(result.attempts.length, 2);
  assert.deepEqual(result.attempts.map((a) => a.attempt), [1, 2]);
  assert.notEqual(
    result.attempts[0].diagnosis.signature,
    result.attempts[1].diagnosis.signature,
  );
  assert.equal(repairCalls, 1);
  assert.equal(result.finalReport, result.attempts[1].report);
  assert.equal(result.diagnosis.signature, result.attempts[1].diagnosis.signature);

  assert.deepEqual(eventTypes(events), [
    'attempt-start',
    'attempt-end',
    'repair-start',
    'attempt-start',
    'attempt-end',
    'stop',
  ]);
  assert.deepEqual(events[0], { type: 'attempt-start', attempt: 1, maxAttempts: 2 });
  assert.deepEqual(events[3], { type: 'attempt-start', attempt: 2, maxAttempts: 2 });
  assert.deepEqual(events[5], { type: 'stop', reason: 'max-attempts', attempt: 2 });
});

test('runPipelineWithRepair: maxAttempts 取整并夹在 1..5', async () => {
  async function runWith(maxAttempts, omit = false) {
    const events = [];
    let repairCalls = 0;
    const opts = {
      runPipeline: async ({ attempt }) =>
        makeReport({ stages: { build: buildFail(`unique failure #${attempt}`) } }),
      repair: async () => {
        repairCalls += 1;
        return { changed: true, message: 'tweak' };
      },
      onEvent: (e) => events.push(e),
    };
    if (!omit) opts.maxAttempts = maxAttempts;
    const result = await runPipelineWithRepair(opts);
    return { result, repairCalls, events };
  }

  const zero = await runWith(0);
  assert.equal(zero.result.stoppedReason, 'max-attempts');
  assert.equal(zero.result.attempts.length, 1);
  assert.equal(zero.repairCalls, 0);

  const negative = await runWith(-3);
  assert.equal(negative.result.attempts.length, 1);
  assert.equal(negative.result.attempts[0].attempt, 1);

  const tooBig = await runWith(99);
  assert.equal(tooBig.result.attempts.length, 5);
  assert.equal(tooBig.events[0].maxAttempts, 5);
  assert.equal(tooBig.repairCalls, 4);

  const fractional = await runWith(2.9);
  assert.equal(fractional.result.attempts.length, 2);

  const numericString = await runWith('4');
  assert.equal(numericString.result.attempts.length, 4);

  const nan = await runWith('abc');
  assert.equal(nan.result.attempts.length, 3);

  const omitted = await runWith(undefined, true);
  assert.equal(omitted.result.attempts.length, 3);
  assert.equal(omitted.events[0].maxAttempts, 3);
});

test('runPipelineWithRepair: repair 抛错停止 repair-error 并记录 repairError', async () => {
  const failReport = makeReport({
    stages: { flash: { ok: false, error: 'flash failed: timeout' } },
  });
  const events = [];
  let repairCalls = 0;

  const result = await runPipelineWithRepair({
    runPipeline: async () => failReport,
    repair: async () => {
      repairCalls += 1;
      throw new Error('LLM offline');
    },
    maxAttempts: 3,
    onEvent: (e) => events.push(e),
  });

  assert.equal(result.ok, false);
  assert.equal(result.stoppedReason, 'repair-error');
  assert.equal(result.repairError, 'LLM offline');
  assert.equal(result.attempts.length, 1);
  assert.equal(result.attempts[0].repair.error, 'LLM offline');
  assert.equal(result.finalReport, failReport);
  assert.equal(result.diagnosis.firstFailure.stage, 'flash');
  assert.equal(repairCalls, 1);
  assert.deepEqual(eventTypes(events), ['attempt-start', 'attempt-end', 'repair-start', 'stop']);
  assert.deepEqual(events[3], {
    type: 'stop',
    reason: 'repair-error',
    attempt: 1,
    error: 'LLM offline',
  });

  // 非 Error 抛出也能记录
  const thrownString = await runPipelineWithRepair({
    runPipeline: async () => makeReport({ stages: { flash: { ok: false, error: 'flash failed: timeout' } } }),
    repair: async () => {
      throw 'string failure';
    },
    maxAttempts: 2,
  });
  assert.equal(thrownString.stoppedReason, 'repair-error');
  assert.equal(thrownString.repairError, 'string failure');
});

test('runPipelineWithRepair: report 标记 cancelled 时停止 cancelled 且不调用 repair', async () => {
  const cancelledReport = {
    ok: false,
    cancelled: true,
    dryRun: false,
    mode: 'stm32-swd',
    stages: {
      inspect: { ok: true, status: 'passed' },
      build: { ok: false, status: 'cancelled', reason: 'aborted' },
      artifact: { hexPath: '', exists: false, bytes: 0, sha256: '' },
      flash: { ok: false, cancelled: true, error: 'aborted' },
      verify: { ok: false, status: 'cancelled', cancelled: true, error: 'aborted' },
      simulate: { ok: false, status: 'cancelled', cancelled: true, error: 'aborted' },
    },
    reportMarkdown: '',
  };
  const events = [];
  let pipelineCalls = 0;
  let repairCalls = 0;

  const result = await runPipelineWithRepair({
    runPipeline: async () => {
      pipelineCalls += 1;
      return cancelledReport;
    },
    repair: async () => {
      repairCalls += 1;
      return { changed: true, message: 'should not run' };
    },
    maxAttempts: 3,
    onEvent: (e) => events.push(e),
  });

  assert.equal(result.ok, false);
  assert.equal(result.stoppedReason, 'cancelled');
  assert.equal(result.attempts.length, 1);
  assert.equal(result.finalReport, cancelledReport);
  assert.equal(result.diagnosis.ok, false);
  assert.deepEqual(result.diagnosis.failedStages, []);
  assert.equal(pipelineCalls, 1);
  assert.equal(repairCalls, 0);
  assert.deepEqual(eventTypes(events), ['attempt-start', 'attempt-end', 'stop']);
  assert.equal(events[1].cancelled, true);
  assert.equal(events[1].ok, false);
  assert.deepEqual(events[2], { type: 'stop', reason: 'cancelled', attempt: 1 });
});

test('runPipelineWithRepair: 已 aborted 的 signal 立即停止 cancelled，不跑流水线', async () => {
  const controller = new AbortController();
  controller.abort();
  const events = [];
  let pipelineCalls = 0;
  let repairCalls = 0;

  const result = await runPipelineWithRepair({
    runPipeline: async () => {
      pipelineCalls += 1;
      return makeReport({ ok: true });
    },
    repair: async () => {
      repairCalls += 1;
      return { changed: true };
    },
    maxAttempts: 3,
    signal: controller.signal,
    onEvent: (e) => events.push(e),
  });

  assert.equal(result.ok, false);
  assert.equal(result.stoppedReason, 'cancelled');
  assert.equal(result.attempts.length, 0);
  assert.equal(result.finalReport, null);
  assert.equal(result.diagnosis, null);
  assert.equal(pipelineCalls, 0);
  assert.equal(repairCalls, 0);
  assert.deepEqual(events, [{ type: 'stop', reason: 'cancelled', attempt: 0 }]);
});

test('runPipelineWithRepair: 运行期间 signal 被 abort 时按 cancelled 停止', async () => {
  const controller = new AbortController();
  const events = [];
  let repairCalls = 0;

  const result = await runPipelineWithRepair({
    runPipeline: async () => {
      controller.abort();
      return makeReport({ stages: { build: buildFail('aborted mid build') } });
    },
    repair: async () => {
      repairCalls += 1;
      return { changed: true };
    },
    maxAttempts: 3,
    signal: controller.signal,
    onEvent: (e) => events.push(e),
  });

  assert.equal(result.ok, false);
  assert.equal(result.stoppedReason, 'cancelled');
  assert.equal(result.attempts.length, 1);
  assert.equal(repairCalls, 0);
  assert.deepEqual(eventTypes(events), ['attempt-start', 'attempt-end', 'stop']);
  assert.deepEqual(events[2], { type: 'stop', reason: 'cancelled', attempt: 1 });
});

test('runPipelineWithRepair: onEvent 监听器抛错不影响循环', async () => {
  let pipelineCalls = 0;
  const result = await runPipelineWithRepair({
    runPipeline: async () => {
      pipelineCalls += 1;
      return pipelineCalls === 1
        ? makeReport({ stages: { build: buildFail('build broken') } })
        : makeReport({ ok: true });
    },
    repair: async () => ({ changed: true, message: 'fixed' }),
    maxAttempts: 3,
    onEvent: () => {
      throw new Error('listener exploded');
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.stoppedReason, 'passed');
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0].repair.message, 'fixed');
});

test('runPipelineWithRepair: repair 返回 undefined 视为有进展，字符串返回值记为 message', async () => {
  let pipelineCalls = 0;
  const result = await runPipelineWithRepair({
    runPipeline: async () => {
      pipelineCalls += 1;
      if (pipelineCalls === 1) return makeReport({ stages: { build: buildFail('broken 1') } });
      if (pipelineCalls === 2) return makeReport({ stages: { build: buildFail('broken 2') } });
      return makeReport({ ok: true });
    },
    repair: async ({ attempt }) => (attempt === 1 ? undefined : 'manual patch applied'),
    maxAttempts: 4,
  });

  assert.equal(result.ok, true);
  assert.equal(result.stoppedReason, 'passed');
  assert.equal(result.attempts.length, 3);
  assert.deepEqual(result.attempts[0].repair, { changed: true, message: '' });
  assert.deepEqual(result.attempts[1].repair, { changed: true, message: 'manual patch applied' });
});

test('runPipelineWithRepair: repair 的 history 含历次尝试摘要，previousRepair 逐轮传递', async () => {
  const reports = [
    makeReport({ stages: { build: buildFail('stage one failure') } }),
    makeReport({ stages: { verify: { ok: false, status: 'failed', error: 'mismatch' } } }),
    makeReport({ ok: true }),
  ];
  const pipelineCalls = [];
  const repairCalls = [];

  const result = await runPipelineWithRepair({
    runPipeline: async (ctx) => {
      pipelineCalls.push(ctx);
      return reports[ctx.attempt - 1];
    },
    repair: async (ctx) => {
      repairCalls.push(ctx);
      return { changed: true, message: `fix ${ctx.attempt}` };
    },
    maxAttempts: 3,
  });

  assert.equal(result.ok, true);
  assert.equal(result.stoppedReason, 'passed');
  assert.equal(result.attempts.length, 3);
  assert.equal(repairCalls.length, 2);

  assert.deepEqual(repairCalls[0].history, [
    { attempt: 1, ok: false, signature: result.attempts[0].diagnosis.signature },
  ]);
  assert.deepEqual(repairCalls[1].history, [
    { attempt: 1, ok: false, signature: result.attempts[0].diagnosis.signature },
    { attempt: 2, ok: false, signature: result.attempts[1].diagnosis.signature },
  ]);

  assert.equal(pipelineCalls[1].previousDiagnosis.firstFailure.stage, 'build');
  assert.deepEqual(pipelineCalls[1].previousRepair, { changed: true, message: 'fix 1' });
  assert.equal(pipelineCalls[2].previousDiagnosis.firstFailure.stage, 'verify');
  assert.deepEqual(pipelineCalls[2].previousRepair, { changed: true, message: 'fix 2' });
});
