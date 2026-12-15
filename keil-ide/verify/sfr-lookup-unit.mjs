#!/usr/bin/env node
/** Unit tests for keil-sfr-lookup.mjs (sfr/sbit parsing, hex & name lookup). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CORE_8051_HEADER, lookupSfr, parseSfrHeader } from '../../keil-sfr-lookup.mjs';

test('parseSfrHeader: extracts sfr and sbit declarations with resolved bit addresses', () => {
  const entries = parseSfrHeader(`
    /* UART & Interrupts */
    sfr SCON = 0x98;
    sbit RI = SCON^0;
    sbit TI = SCON^1;
    sbit P1_2 = 0x90^2;
  `);
  assert.equal(entries.length, 4);
  assert.deepEqual(entries[0], {
    kind: 'sfr',
    name: 'SCON',
    address: '0x98',
    value: 0x98,
    bit: null,
    base: null,
  });
  assert.equal(entries[1].kind, 'sbit');
  assert.equal(entries[1].name, 'RI');
  assert.equal(entries[1].address, '0x98');
  assert.equal(entries[2].address, '0x99');
  assert.equal(entries[3].address, '0x92');
});

test('lookupSfr: matches by case-insensitive name and hex address', () => {
  const entries = parseSfrHeader(CORE_8051_HEADER);
  const byName = lookupSfr(entries, 'scon');
  assert.ok(byName.some((e) => e.name === 'SCON'));
  assert.ok(byName.some((e) => e.name === 'RI'));

  const byHex = lookupSfr(entries, '0x98');
  assert.ok(byHex.some((e) => e.name === 'SCON'));

  const byShortHex = lookupSfr(entries, 'e0');
  assert.ok(byShortHex.some((e) => e.name === 'ACC'));
});
