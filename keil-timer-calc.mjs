/**
 * 8051 Timer0 & UART1 Baudrate Reload Calculator + C Code Generator (`keil-ai-loop`).
 * Pure Node ESM, zero external dependencies.
 */

const hex2 = (n) => `0x${(n & 0xff).toString(16).toUpperCase().padStart(2, '0')}`;

/**
 * Calculate 8051 12T Timer0 reload values (`mode`: 1 = 16-bit, 2 = 8-bit auto-reload).
 */
export function calcTimer0Reload({ foscMHz = 12, periodUs = 1000, mode = 1 } = {}) {
  const fosc = Number(foscMHz);
  const period = Number(periodUs);
  const m = Number(mode) === 2 ? 2 : 1;
  if (!Number.isFinite(fosc) || fosc <= 0) throw new Error('foscMHz must be > 0');
  if (!Number.isFinite(period) || period <= 0) throw new Error('periodUs must be > 0');

  const tickUs = 12 / fosc;
  const maxTicks = m === 2 ? 256 : 65536;
  const rawTicks = Math.round(period / tickUs);
  const ticks = Math.max(1, Math.min(maxTicks, rawTicks));
  const reload = maxTicks - ticks;

  const th = m === 2 ? reload & 0xff : (reload >> 8) & 0xff;
  const tl = m === 2 ? th : reload & 0xff;
  const thHex = hex2(th);
  const tlHex = hex2(tl);
  const actualUs = Number((ticks * tickUs).toFixed(4));
  const errorPct = Number((((actualUs - period) / period) * 100).toFixed(4));

  const cCode = [
    `void Timer0_Init(void) { // ${fosc}MHz, ${actualUs}us, Mode ${m}`,
    `  TMOD &= 0xF0;`,
    `  TMOD |= ${m === 2 ? '0x02' : '0x01'};`,
    `  TH0 = ${thHex};`,
    `  TL0 = ${tlHex};`,
    `  TF0 = 0;`,
    `  ET0 = 1;`,
    `  TR0 = 1;`,
    `}`,
  ].join('\n');

  return {
    foscMHz: fosc,
    mode: m,
    requestedUs: period,
    actualUs,
    errorPct,
    thHex,
    tlHex,
    reloadHex: m === 1 ? `0x${reload.toString(16).toUpperCase().padStart(4, '0')}` : thHex,
    outOfRange: rawTicks > maxTicks || rawTicks < 1,
    cCode,
  };
}

/**
 * Calculate 8051 UART1 (Timer1 Mode 2, 8-bit auto-reload, 12T) TH1 reload.
 */
export function calcUart1Reload({ foscMHz = 11.0592, baud = 9600, smod = 0 } = {}) {
  const fosc = Number(foscMHz);
  const targetBaud = Number(baud);
  const s = smod ? 1 : 0;
  if (!Number.isFinite(fosc) || fosc <= 0) throw new Error('foscMHz must be > 0');
  if (!Number.isFinite(targetBaud) || targetBaud <= 0) throw new Error('baud must be > 0');

  const foscHz = fosc * 1_000_000;
  const mult = s ? 2 : 1;
  const divisor = Math.max(1, Math.min(256, Math.round((mult * foscHz) / (32 * 12 * targetBaud))));
  const th1 = 256 - divisor;
  const th1Hex = hex2(th1);
  const actualBaud = Number(((mult * foscHz) / (32 * 12 * divisor)).toFixed(2));
  const errorPct = Number((((actualBaud - targetBaud) / targetBaud) * 100).toFixed(4));

  const cCode = [
    `void UART_Init(void) { // ${fosc}MHz, ${targetBaud}bps (actual ${actualBaud}bps, err ${errorPct}%)`,
    `  PCON ${s ? '|= 0x80' : '&= 0x7F'};`,
    `  SCON = 0x50;`,
    `  TMOD &= 0x0F;`,
    `  TMOD |= 0x20;`,
    `  TH1 = ${th1Hex};`,
    `  TL1 = ${th1Hex};`,
    `  TR1 = 1;`,
    `}`,
  ].join('\n');

  return {
    foscMHz: fosc,
    requestedBaud: targetBaud,
    actualBaud,
    errorPct,
    smod: s,
    th1Hex,
    cCode,
  };
}
