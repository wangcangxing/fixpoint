#!/usr/bin/env node
/** Unit tests for keil-timer-calc.mjs (Timer0 12T & UART1 baudrate reload calculator). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { calcTimer0Reload, calcUart1Reload } from '../../keil-timer-calc.mjs';

test('calcUart1Reload: 11.0592MHz 9600bps yields 0xFD with 0% error', () => {
  const res = calcUart1Reload({ foscMHz: 11.0592, baud: 9600, smod: 0 });
  assert.equal(res.th1Hex, '0xFD');
  assert.equal(res.actualBaud, 9600);
  assert.equal(res.errorPct, 0);
  assert.match(res.cCode, /TH1 = 0xFD;/);
});

test('calcTimer0Reload: 12MHz 1ms Mode 1 yields 0xFC18 (TH0=0xFC, TL0=0x18)', () => {
  const res = calcTimer0Reload({ foscMHz: 12, periodUs: 1000, mode: 1 });
  assert.equal(res.thHex, '0xFC');
  assert.equal(res.tlHex, '0x18');
  assert.equal(res.reloadHex, '0xFC18');
  assert.equal(res.actualUs, 1000);
  assert.equal(res.errorPct, 0);
  assert.match(res.cCode, /TH0 = 0xFC;/);
  assert.match(res.cCode, /TL0 = 0x18;/);
});
