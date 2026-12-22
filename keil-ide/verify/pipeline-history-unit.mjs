#!/usr/bin/env node
/** Unit tests for keil-pipeline-history.mjs (atomic run archive, list, prune, compare). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  MAX_REPORT_MARKDOWN_BYTES,
  comparePipelineRuns,
  createPipelineHistory,
  defaultPipelineHistoryDir,
  deleteRun,
  getRun,
  listRuns,
  pruneRuns,
  saveRun,
} from '../../keil-pipeline-history.mjs';

const ID_PATTERN = /^\d{8}-\d{6}-\d{3}-[0-9a-f]{4}$/;

function makeReport(overrides = {}) {
  return {
    ok: true,
    dryRun: false,
    mode: 'stm32-swd',
    stages: {
      inspect: { ok: true, project: 'demo/led.uvproj', device: 'STM32F103C8', sourceCount: 3 },
      build: { ok: true, status: 'passed', exitCode: 0, error: '' },
      artifact: { hexPath: 'D:/tmp/app.hex', exists: true, bytes: 1234, sha256: 'ABCDEF0123' },
      flash: { ok: true, dryRun: false, root: 'D:/flasher', preview: null, error: '' },
      verify: {
        ok: true,
        status: 'passed',
        mode: 'stm32-swd',
        matchedBytes: 1234,
        mismatchedBytes: 0,
        missingBytes: 0,
        firstMismatch: null,
        symbolLocations: [{ symbol: 'main', address: '0x08000100' }],
      },
      simulate: {
        ok: true,
        status: 'passed',
        project: 'demo/sim.pdsprj',
        seconds: 3,
        mcu: 'U1',
        log: { count: 2, lines: ['boot', 'done'] },
        netlist: { path: 'D:/tmp/net.sdf', parts: 11, nets: 41, bytes: 2733, issues: [] },
        warnings: [],
      },
    },
    reportMarkdown: '# Pipeline Report\n\nAll good.\n',
    ...overrides,
  };
}

async function tempDir(t) {
  const root = await mkdtemp(join(tmpdir(), 'keil-hist-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function sequenceClock(startMs, stepMs = 1000) {
  let value = startMs;
  return () => {
    const current = value;
    value += stepMs;
    return current;
  };
}

test('saveRun -> getRun round-trip: auto-creates dir, atomic file, summary fields and meta', async (t) => {
  const root = await tempDir(t);
  const dir = join(root, 'nested', 'pipeline-runs');
  const fixed = Date.UTC(2026, 11, 22, 8, 9, 10, 123);
  const hist = createPipelineHistory({ dir, now: () => fixed, randomSuffix: () => 'AB12' });
  const report = makeReport();

  const saved = await hist.saveRun(report, { project: 'demo/led.uvproj', port: 'COM3', tags: ['nightly'] });
  assert.equal(saved.id, '20261222-080910-123-ab12');
  assert.match(saved.id, ID_PATTERN);
  assert.equal(saved.savedAt, new Date(fixed).toISOString());
  assert.equal(saved.summary.ok, true);
  assert.equal(saved.summary.cancelled, false);
  assert.equal(saved.summary.dryRun, false);
  assert.equal(saved.summary.mode, 'stm32-swd');
  assert.equal(saved.summary.project, 'demo/led.uvproj');
  assert.equal(saved.summary.hexPath, 'D:/tmp/app.hex');
  assert.equal(saved.summary.hexSha256, 'ABCDEF0123');
  assert.equal(saved.summary.artifactBytes, 1234);
  assert.equal(saved.summary.port, 'COM3');
  assert.deepEqual(saved.summary.tags, ['nightly']);
  assert.deepEqual(saved.summary.stages.inspect, { ok: true, status: '', reason: '', error: '' });
  assert.equal(saved.summary.stages.build.ok, true);
  assert.equal(saved.summary.stages.build.status, 'passed');
  assert.equal(saved.summary.stages.build.exitCode, 0);
  assert.equal(saved.summary.stages.artifact.exists, true);
  assert.equal(saved.summary.stages.artifact.bytes, 1234);
  assert.equal(saved.summary.stages.verify.matchedBytes, 1234);
  assert.equal(saved.summary.stages.verify.mismatchedBytes, 0);
  assert.equal(saved.summary.stages.simulate.logCount, 2);
  assert.equal(saved.summary.stages.simulate.netlistParts, 11);
  assert.equal(saved.summary.stages.simulate.netlistNets, 41);
  assert.equal(saved.summary.stages.simulate.netlistIssues, 0);

  const files = await readdir(dir);
  assert.deepEqual(files, [`${saved.id}.json`]);

  const record = await hist.getRun(saved.id);
  assert.equal(record.schema, 1);
  assert.equal(record.id, saved.id);
  assert.equal(record.savedAt, saved.savedAt);
  assert.deepEqual(record.summary, saved.summary);
  assert.deepEqual(record.report, report);
  assert.deepEqual(record.report.stages.verify.symbolLocations, [{ symbol: 'main', address: '0x08000100' }]);

  const raw = JSON.parse(await readFile(join(dir, `${saved.id}.json`), 'utf8'));
  assert.equal(raw.schema, 1);
  assert.equal(raw.id, saved.id);
});

test('saveRun: meta cannot overwrite reserved summary fields; project falls back to inspect.project', async (t) => {
  const root = await tempDir(t);
  const fixed = Date.UTC(2026, 0, 2, 3, 4, 5, 6);
  const hist = createPipelineHistory({ dir: root, now: () => fixed, randomSuffix: () => 'f00d' });
  const saved = await hist.saveRun(makeReport(), {
    ok: false,
    cancelled: true,
    dryRun: true,
    mode: 'evil',
    hexSha256: 'EVIL',
    artifactBytes: 1,
    stages: { inspect: { ok: false } },
    id: 'hacked',
    savedAt: 'yesterday',
    schema: 99,
    report: null,
    summary: 'nope',
    port: 'COM7',
  });
  assert.equal(saved.summary.ok, true);
  assert.equal(saved.summary.cancelled, false);
  assert.equal(saved.summary.dryRun, false);
  assert.equal(saved.summary.mode, 'stm32-swd');
  assert.equal(saved.summary.hexSha256, 'ABCDEF0123');
  assert.equal(saved.summary.artifactBytes, 1234);
  assert.equal(saved.summary.stages.verify.ok, true);
  assert.equal(saved.summary.project, 'demo/led.uvproj');
  assert.equal(saved.summary.port, 'COM7');
  assert.equal(Object.hasOwn(saved.summary, 'id'), false);
  assert.equal(Object.hasOwn(saved.summary, 'schema'), false);
  assert.equal(Object.hasOwn(saved.summary, 'report'), false);
  assert.equal(saved.id, '20260102-030405-006-f00d');
  assert.equal(saved.savedAt, new Date(fixed).toISOString());
  assert.equal((await hist.getRun(saved.id)).id, saved.id);
});

test('saveRun: truncates oversized log/serial/reportMarkdown in stored copy without mutating input', async (t) => {
  const root = await tempDir(t);
  const dir = join(root, 'runs');
  const fixed = Date.UTC(2026, 5, 1, 12, 0, 0, 0);
  const hist = createPipelineHistory({ dir, now: () => fixed, randomSuffix: () => 'beef' });

  const logLines = Array.from({ length: 200 }, (_, i) => `sim line ${i}`);
  const serialLines = Array.from({ length: 300 }, (_, i) => `serial line ${i}`);
  const bigMarkdown = `${'# Report\n'}${'A'.repeat(120 * 1024)}`;
  assert.equal(bigMarkdown.length, 9 + 120 * 1024);

  const report = makeReport({
    stages: {
      ...makeReport().stages,
      serial: { lines: serialLines },
      simulate: {
        ...makeReport().stages.simulate,
        log: { lines: logLines },
      },
    },
    reportMarkdown: bigMarkdown,
  });
  const before = structuredClone(report);

  await hist.saveRun(report);

  // Input untouched.
  assert.deepEqual(report, before);
  assert.equal(report.stages.simulate.log.lines.length, 200);
  assert.equal(report.stages.serial.lines.length, 300);
  assert.equal(report.reportMarkdown, bigMarkdown);
  assert.equal(Object.hasOwn(report.stages.simulate.log, 'truncated'), false);

  const record = await hist.getRun('20260601-120000-000-beef');
  const storedLog = record.report.stages.simulate.log;
  assert.equal(storedLog.lines.length, 100);
  assert.deepEqual(storedLog.lines, logLines.slice(0, 100));
  assert.equal(storedLog.count, 200);
  assert.equal(storedLog.truncated, true);
  assert.equal(storedLog.omittedLines, 100);
  assert.equal(record.summary.stages.simulate.logCount, 200);

  const storedSerial = record.report.stages.serial.lines;
  assert.equal(storedSerial.length, 200);
  assert.deepEqual(storedSerial, serialLines.slice(0, 200));
  assert.equal(record.report.stages.serial.truncated, true);
  assert.equal(record.report.stages.serial.omittedLines, 100);

  assert.deepEqual(record.report.stages.verify.symbolLocations, report.stages.verify.symbolLocations);

  const storedMarkdown = record.report.reportMarkdown;
  assert.ok(storedMarkdown.length < bigMarkdown.length);
  assert.ok(storedMarkdown.startsWith('# Report\nAAAA'));
  assert.match(storedMarkdown, /truncated/);
  assert.ok(storedMarkdown.length - 200 < MAX_REPORT_MARKDOWN_BYTES + 4);

  // Multibyte markdown is cut on a character boundary and marked too.
  const histNext = createPipelineHistory({ dir, now: () => fixed + 1000, randomSuffix: () => 'beef' });
  const chinese = await histNext.saveRun(makeReport({ reportMarkdown: '中'.repeat(30000) }), {
    project: '中文项目',
  });
  const chineseRecord = await hist.getRun(chinese.id);
  assert.equal(chineseRecord.report.reportMarkdown.includes('\uFFFD'), false);
  assert.match(chineseRecord.report.reportMarkdown, /truncated/);
  assert.ok(chineseRecord.report.reportMarkdown.length < 30000);

  const files = await readdir(dir);
  assert.equal(files.length, 2);
  assert.equal(files.some((name) => !name.endsWith('.json')), false);
});

test('listRuns: sorts by savedAt desc, clamps limit, excludes full report, tolerates missing dir', async (t) => {
  const root = await tempDir(t);
  const dir = join(root, 'runs');
  let tick = Date.UTC(2026, 3, 10, 0, 0, 0, 0);
  const suffixes = ['0001', '0002', '0003', '0004'];
  let suffixIndex = 0;
  const hist = createPipelineHistory({
    dir,
    now: () => tick,
    randomSuffix: () => suffixes[suffixIndex++],
  });

  // Insert out of chronological order; listing must sort by savedAt.
  tick = Date.UTC(2026, 3, 10, 0, 0, 2, 0);
  const second = await hist.saveRun(makeReport({ mode: 'mode-2' }));
  tick = Date.UTC(2026, 3, 10, 0, 0, 1, 0);
  const first = await hist.saveRun(makeReport({ mode: 'mode-1' }));
  tick = Date.UTC(2026, 3, 10, 0, 0, 3, 0);
  const third = await hist.saveRun(makeReport({ mode: 'mode-3' }), { tags: ['x'] });

  const all = await hist.listRuns();
  assert.deepEqual(all.map((entry) => entry.id), [third.id, second.id, first.id]);
  for (const entry of all) {
    assert.equal(typeof entry.id, 'string');
    assert.equal(typeof entry.savedAt, 'string');
    assert.equal(typeof entry.summary, 'object');
    assert.equal(Object.hasOwn(entry, 'report'), false);
    assert.equal(Object.hasOwn(entry.summary, 'report'), false);
  }
  assert.equal(all[0].mode, 'mode-3');
  assert.equal(all[0].summary.mode, 'mode-3');
  assert.deepEqual(all[0].tags, ['x']);
  assert.equal(all[0].summary.ok, true);

  assert.deepEqual((await hist.listRuns({ limit: 2 })).map((e) => e.id), [third.id, second.id]);
  assert.deepEqual((await hist.listRuns({ limit: 1 })).map((e) => e.id), [third.id]);
  assert.deepEqual((await hist.listRuns({ limit: 0 })).map((e) => e.id), [third.id]);
  assert.deepEqual((await hist.listRuns({ limit: -5 })).map((e) => e.id), [third.id]);
  assert.equal((await hist.listRuns({ limit: 999 })).length, 3);
  assert.equal((await hist.listRuns({ limit: 'nope' })).length, 3);
  assert.equal((await hist.listRuns({ limit: 1.9 })).length, 1);

  const emptyDir = createPipelineHistory({ dir: join(root, 'does-not-exist') });
  assert.deepEqual(await emptyDir.listRuns(), []);
});

test('getRun / deleteRun: rejects path traversal and malformed ids', async (t) => {
  const root = await tempDir(t);
  const dir = join(root, 'runs');
  const fixed = Date.UTC(2026, 6, 7, 8, 9, 10, 11);
  const hist = createPipelineHistory({ dir, now: () => fixed, randomSuffix: () => 'cafe' });
  const saved = await hist.saveRun(makeReport());

  // Place a file outside the history dir that traversal would have reached.
  await writeFile(join(root, 'secret.json'), JSON.stringify({ schema: 1 }), 'utf8');
  for (const bad of ['../secret', '../x', 'a/b', 'a\\b', '', '..', '.', 'a..b', 'has space', 'x'.repeat(129)]) {
    assert.equal(await hist.getRun(bad), null, `getRun(${JSON.stringify(bad)})`);
    assert.equal(await hist.deleteRun(bad), false, `deleteRun(${JSON.stringify(bad)})`);
  }
  assert.equal(await hist.getRun(undefined), null);
  assert.equal(await hist.getRun(null), null);
  assert.equal(await hist.getRun('does-not-exist'), null);

  assert.equal(await hist.deleteRun(saved.id), true);
  assert.equal(await hist.getRun(saved.id), null);
  assert.equal(await hist.deleteRun(saved.id), false);
  assert.deepEqual(await hist.listRuns(), []);
});

test('pruneRuns: deletes oldest runs beyond max and reports counts', async (t) => {
  const root = await tempDir(t);
  const dir = join(root, 'runs');
  const clock = sequenceClock(Date.UTC(2026, 2, 1, 10, 0, 0, 0), 1000);
  let suffix = 0;
  const hist = createPipelineHistory({
    dir,
    now: clock,
    randomSuffix: () => (suffix++).toString(16).padStart(4, '0'),
  });

  const ids = [];
  for (let i = 0; i < 5; i += 1) {
    ids.push((await hist.saveRun(makeReport())).id);
  }

  const pruned = await hist.pruneRuns(2);
  assert.deepEqual(pruned, { removed: 3, kept: 2 });
  assert.deepEqual((await hist.listRuns()).map((e) => e.id).sort(), ids.slice(3).sort());
  for (const oldId of ids.slice(0, 3)) assert.equal(await hist.getRun(oldId), null);

  const noop = await hist.pruneRuns(10);
  assert.deepEqual(noop, { removed: 0, kept: 2 });
  assert.equal((await hist.listRuns()).length, 2);

  const all = await hist.pruneRuns(0);
  assert.deepEqual(all, { removed: 2, kept: 0 });
  assert.deepEqual(await hist.listRuns(), []);

  const empty = createPipelineHistory({ dir: join(root, 'none') });
  assert.deepEqual(await empty.pruneRuns(5), { removed: 0, kept: 0 });
});

test('corrupt or foreign files are skipped by list/get and ignored by prune', async (t) => {
  const root = await tempDir(t);
  const dir = join(root, 'runs');
  const fixed = Date.UTC(2026, 8, 9, 10, 11, 12, 13);
  const hist = createPipelineHistory({ dir, now: () => fixed, randomSuffix: () => 'abcd' });
  const saved = await hist.saveRun(makeReport());

  await writeFile(join(dir, 'broken.json'), '{"schema": 1, "id": ', 'utf8');
  await writeFile(join(dir, 'array.json'), '[]', 'utf8');
  await writeFile(join(dir, 'wrong-id.json'), JSON.stringify({
    schema: 1,
    id: 'someone-else',
    savedAt: new Date().toISOString(),
    summary: { ok: true },
    report: {},
  }), 'utf8');
  await writeFile(join(dir, 'no-summary.json'), JSON.stringify({
    schema: 1,
    id: 'no-summary',
    savedAt: new Date().toISOString(),
    report: {},
  }), 'utf8');
  await writeFile(join(dir, 'bad-schema.json'), JSON.stringify({
    schema: 2,
    id: 'bad-schema',
    savedAt: new Date().toISOString(),
    summary: {},
    report: {},
  }), 'utf8');
  await writeFile(join(dir, '.hidden.json'), '{}', 'utf8');
  await writeFile(join(dir, 'notes.txt'), 'hello', 'utf8');

  const list = await hist.listRuns({ limit: 50 });
  assert.deepEqual(list.map((e) => e.id), [saved.id]);
  assert.equal(await hist.getRun('broken'), null);
  assert.equal(await hist.getRun('wrong-id'), null);

  assert.deepEqual(await hist.pruneRuns(5), { removed: 0, kept: 1 });
  assert.deepEqual(await hist.pruneRuns(1), { removed: 0, kept: 1 });
});

test('comparePipelineRuns: reports dotted-field changes and stays quiet for identical runs', async (t) => {
  const root = await tempDir(t);
  const dir = join(root, 'runs');
  const clock = sequenceClock(Date.UTC(2026, 10, 1, 0, 0, 0, 0), 1000);
  let suffix = 0;
  const hist = createPipelineHistory({
    dir,
    now: clock,
    randomSuffix: () => (suffix++).toString(16).padStart(4, '0'),
  });

  const goodReport = makeReport();
  const badReport = makeReport({
    ok: false,
    mode: 'esp',
    stages: {
      ...makeReport().stages,
      artifact: { hexPath: 'D:/tmp/other.hex', exists: true, bytes: 2048, sha256: 'FFFF' },
      verify: {
        ok: false,
        status: 'failed',
        mode: 'esp',
        matchedBytes: 2000,
        mismatchedBytes: 48,
        missingBytes: 0,
        firstMismatch: { address: '0x08000010', expected: 1, actual: 2 },
        symbolLocations: [],
      },
      simulate: {
        ...makeReport().stages.simulate,
        ok: false,
        status: 'failed',
        log: { count: 5, lines: ['a'] },
        netlist: { path: 'D:/tmp/net2.sdf', parts: 12, nets: 43, bytes: 2800, issues: ['floating pin'] },
      },
    },
  });

  const good = await hist.saveRun(goodReport, { project: 'demo/led.uvproj' });
  const bad = await hist.saveRun(badReport, { project: 'demo/led.uvproj' });
  const goodRecord = await hist.getRun(good.id);
  const badRecord = await hist.getRun(bad.id);

  const same = comparePipelineRuns(goodRecord, goodRecord);
  assert.deepEqual(same, { ok: true, changes: [] });
  assert.deepEqual(comparePipelineRuns(good.summary, good.summary), { ok: true, changes: [] });
  assert.deepEqual(comparePipelineRuns(goodRecord, good.summary), { ok: true, changes: [] });
  assert.deepEqual(comparePipelineRuns({}, {}), { ok: true, changes: [] });

  const diff = comparePipelineRuns(good, bad);
  assert.equal(diff.ok, false);
  const byField = new Map(diff.changes.map((change) => [change.field, change]));
  const expected = {
    ok: [true, false],
    mode: ['stm32-swd', 'esp'],
    hexPath: ['D:/tmp/app.hex', 'D:/tmp/other.hex'],
    hexSha256: ['ABCDEF0123', 'FFFF'],
    artifactBytes: [1234, 2048],
    'stages.artifact.bytes': undefined,
    'stages.verify.ok': [true, false],
    'stages.verify.status': ['passed', 'failed'],
    'stages.verify.matchedBytes': [1234, 2000],
    'stages.verify.mismatchedBytes': [0, 48],
    'stages.simulate.ok': [true, false],
    'stages.simulate.status': ['passed', 'failed'],
    'stages.simulate.logCount': [2, 5],
    'stages.simulate.netlistParts': [11, 12],
    'stages.simulate.netlistNets': [41, 43],
    'stages.simulate.netlistIssues': [0, 1],
  };
  for (const [field, pair] of Object.entries(expected)) {
    if (pair === undefined) {
      assert.equal(byField.has(field), false, `${field} should not be compared`);
      continue;
    }
    assert.ok(byField.has(field), `missing change for ${field}`);
    assert.deepEqual({ before: byField.get(field).before, after: byField.get(field).after }, {
      before: pair[0],
      after: pair[1],
    });
  }
  // Fields that did not change between the two runs must not be reported.
  assert.equal(byField.has('dryRun'), false);
  assert.equal(byField.has('cancelled'), false);
  assert.equal(byField.has('project'), false);
  assert.equal(byField.has('stages.build.ok'), false);
  assert.equal(diff.changes.length, Object.values(expected).filter((v) => v !== undefined).length);
  for (const change of diff.changes) assert.deepEqual(Object.keys(change).sort(), ['after', 'before', 'field']);
});

test('defaultPipelineHistoryDir and top-level helpers honour KEIL_PIPELINE_RUNS_DIR', async (t) => {
  const root = await tempDir(t);
  const custom = join(root, 'custom-runs');
  const previous = process.env.KEIL_PIPELINE_RUNS_DIR;
  try {
    process.env.KEIL_PIPELINE_RUNS_DIR = custom;
    assert.equal(defaultPipelineHistoryDir(), resolve(custom));

    const report = makeReport();
    const saved = await saveRun(report, { project: 'top-level' });
    assert.match(saved.id, /^\d{8}-\d{6}-\d{3}-[0-9a-f]{4}$/);
    assert.equal(saved.summary.project, 'top-level');
    const listed = await listRuns();
    assert.deepEqual(listed.map((entry) => entry.id), [saved.id]);
    const record = await getRun(saved.id);
    assert.equal(record.id, saved.id);
    assert.equal(record.summary.ok, true);

    delete process.env.KEIL_PIPELINE_RUNS_DIR;
    assert.equal(defaultPipelineHistoryDir(), join(homedir(), '.keil-ai', 'pipeline-runs'));

    process.env.KEIL_PIPELINE_RUNS_DIR = '   ';
    assert.equal(defaultPipelineHistoryDir(), join(homedir(), '.keil-ai', 'pipeline-runs'));

    process.env.KEIL_PIPELINE_RUNS_DIR = custom;
    assert.equal(await deleteRun(saved.id), true);
    assert.equal(await getRun(saved.id), null);
  } finally {
    if (previous === undefined) delete process.env.KEIL_PIPELINE_RUNS_DIR;
    else process.env.KEIL_PIPELINE_RUNS_DIR = previous;
  }
});

test('saveRun: rejects non-object reports and surfaces write failures', async (t) => {
  const root = await tempDir(t);
  const dir = join(root, 'runs');
  const hist = createPipelineHistory({ dir, now: () => 1700000000000, randomSuffix: () => 'a1b2' });

  for (const bad of [null, undefined, [], 'report', 42, true]) {
    await assert.rejects(() => hist.saveRun(bad), TypeError);
  }
  assert.equal((await readdir(root)).includes('runs'), false);

  // A file where the history directory should be makes mkdir fail; save must reject.
  await writeFile(join(root, 'blocked'), 'not a directory', 'utf8');
  const blocked = createPipelineHistory({ dir: join(root, 'blocked') });
  await assert.rejects(() => blocked.saveRun(makeReport()));

  assert.throws(() => createPipelineHistory({ dir: '   ' }), TypeError);
});
