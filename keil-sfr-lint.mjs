/**
 * C51 SFR / Pin-Conflict & Interrupt Static Linter (`keil-ai-loop`).
 * Pure Node ESM, zero external dependencies.
 */

function stripCommentsPreserveLines(src) {
  return String(src ?? '')
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\r\n]/g, ' '))
    .replace(/\/\/[^\r\n]*/g, (m) => ' '.repeat(m.length));
}

function lineOf(text, index) {
  if (index <= 0) return 1;
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * Lint 8051 / Keil C51 source code for common hardware & memory pitfalls.
 */
export function lintC51Source(sourceText, filePath = '') {
  const clean = stripCommentsPreserveLines(sourceText);
  const diagnostics = [];

  // 1. P3.0 / P3.1 or whole-port P3= alongside UART SFRs (SCON/TI/RI/SBUF)
  const uartMatch = /\b(SCON|TI|RI|SBUF)\b/.exec(clean);
  if (uartMatch) {
    const p3Re = /\bP3\s*\^\s*[01]\b|\bP3_[01]\b|\bP3\s*=(?!=)/g;
    let m;
    while ((m = p3Re.exec(clean)) !== null) {
      diagnostics.push({
        rule: 'uart-p3-conflict',
        severity: 'warning',
        line: lineOf(clean, m.index),
        message: `UART (${uartMatch[1]}) shares P3.0/P3.1 (RXD/TXD); '${m[0].trim()}' may conflict with UART/ISP`,
      });
    }
  }

  // 2. EA = 1 without any `interrupt <n>` ISR definition in the file
  const hasIsr = /\binterrupt\s+\d+\b/.test(clean);
  if (!hasIsr) {
    const eaRe = /\bEA\s*=\s*1\b/g;
    let m;
    while ((m = eaRe.exec(clean)) !== null) {
      diagnostics.push({
        rule: 'ea-without-isr',
        severity: 'warning',
        line: lineOf(clean, m.index),
        message: 'EA = 1 enables global interrupts, but no `interrupt <n>` ISR is defined in this file',
      });
    }
  }

  // 3. `using <n>` with invalid register bank (> 3)
  const usingRe = /\busing\s+(\d+)\b/g;
  let um;
  while ((um = usingRe.exec(clean)) !== null) {
    const bank = Number(um[1]);
    if (bank > 3) {
      diagnostics.push({
        rule: 'invalid-register-bank',
        severity: 'error',
        line: lineOf(clean, um.index),
        message: `Invalid 8051 register bank 'using ${bank}' (valid banks are 0..3)`,
      });
    }
  }

  // 4. Large array (> 64 elements) missing `code` (or xdata/idata/pdata) specifier, wasting 128B DATA RAM
  const arrRe = /(?:^|[;\r\n{}])\s*([^;{}\r\n=]+?)\[\s*(\d*)\s*\]\s*=\s*\{([^}]*)\}\s*;/g;
  let am;
  while ((am = arrRe.exec(clean)) !== null) {
    const decl = am[1];
    const declaredLen = am[2] ? Number(am[2]) : 0;
    const body = am[3].trim();
    const elemCount = body ? body.split(',').filter((x) => x.trim() !== '').length : 0;
    const effectiveLen = Math.max(declaredLen, elemCount);
    if (effectiveLen > 64 && !/\b(code|xdata|idata|pdata)\b/.test(decl)) {
      diagnostics.push({
        rule: 'large-array-in-data-ram',
        severity: 'warning',
        line: lineOf(clean, am.index),
        message: `Array of ${effectiveLen} elements lacks 'code' (or 'xdata') specifier and will consume 128B DATA RAM`,
      });
    }
  }

  const errors = diagnostics.filter((d) => d.severity === 'error').length;
  const warnings = diagnostics.filter((d) => d.severity === 'warning').length;

  return {
    ok: errors === 0,
    filePath: String(filePath ?? ''),
    errors,
    warnings,
    diagnostics,
  };
}
