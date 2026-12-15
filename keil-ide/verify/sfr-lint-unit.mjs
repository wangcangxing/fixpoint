#!/usr/bin/env node
/** Unit tests for keil-sfr-lint.mjs (all 4 C51 rules + clean code pass). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { lintC51Source } from '../../keil-sfr-lint.mjs';

test('lintC51Source: clean 8051 code passes with zero diagnostics', () => {
  const clean = `
    #include <reg52.h>
    unsigned char code SEG_TABLE[80] = { ${Array(80).fill('0x3F').join(', ')} };
    void uart_isr(void) interrupt 4 using 1 {
      if (RI) RI = 0;
    }
    void main(void) {
      SCON = 0x50;
      EA = 1;
      P1 = SEG_TABLE[0];
    }
  `;
  const res = lintC51Source(clean, 'main.c');
  assert.equal(res.ok, true);
  assert.equal(res.errors, 0);
  assert.equal(res.warnings, 0);
  assert.deepEqual(res.diagnostics, []);
});

test('lintC51Source: detects UART/P3 conflict, EA=1 without ISR, invalid using bank, and large DATA array', () => {
  const buggy = `
    sbit LED = P3^1;
    unsigned char big_buf[] = { ${Array(65).fill('0').join(', ')} };
    void timer_isr(void) interrupt 1 using 5 {
      // invalid register bank 5
    }
    void main(void) {
      SCON = 0x50;
      P3 = 0xFF;
      EA = 1;
    }
  `;
  const res = lintC51Source(buggy, 'buggy.c');
  assert.equal(res.ok, false);
  assert.equal(res.errors, 1);
  assert.ok(res.warnings >= 3);
  const rules = new Set(res.diagnostics.map((d) => d.rule));
  assert.ok(rules.has('uart-p3-conflict'));
  assert.ok(rules.has('invalid-register-bank'));
  assert.ok(rules.has('large-array-in-data-ram'));

  const noIsrRes = lintC51Source('void main(void) { EA = 1; }', 'noisr.c');
  assert.ok(noIsrRes.diagnostics.some((d) => d.rule === 'ea-without-isr'));
});
