#!/usr/bin/env node
/** Unit tests for keil-size-budget.mjs (size delta & budget comparator). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkMemoryBudget, diffMemoryMaps } from '../../keil-size-budget.mjs';

test('diffMemoryMaps: computes byte & percentage deltas for flat and parseM51MemoryMap objects', () => {
  const prev = { code: 1000, data: 20, idata: 16, xdata: 0 };
  const curr = {
    spaces: {
      CODE: { usedBytes: 1250 },
      DATA: { usedBytes: 18 },
      IDATA: { usedBytes: 16 },
      XDATA: { usedBytes: 64 },
    },
  };
  const diff = diffMemoryMaps(prev, curr);
  assert.equal(diff.deltas.code.deltaBytes, 250);
  assert.equal(diff.deltas.code.deltaPct, 25);
  assert.equal(diff.deltas.data.deltaBytes, -2);
  assert.equal(diff.deltas.idata.deltaBytes, 0);
  assert.equal(diff.deltas.xdata.deltaBytes, 64);
});

test('checkMemoryBudget: passes within budget and flags violations when exceeded', () => {
  const curr = { code: 4096, data: 110, idata: 200, xdata: 512 };
  const pass = checkMemoryBudget(curr, { code: 8192, data: 128, idata: 256, xdata: 1024 });
  assert.equal(pass.ok, true);
  assert.deepEqual(pass.violations, []);

  const fail = checkMemoryBudget(curr, { code: 4000, data: 100 });
  assert.equal(fail.ok, false);
  assert.equal(fail.violations.length, 2);
  assert.equal(fail.violations[0].region, 'code');
  assert.equal(fail.violations[0].overByBytes, 96);
  assert.equal(fail.violations[1].region, 'data');
  assert.equal(fail.violations[1].overByBytes, 10);
});
