/**
 * 8051 SFR / `sbit` Register Parser & Quick Lookup (`keil-ai-loop`).
 * Pure Node ESM, zero external dependencies.
 */

export const CORE_8051_HEADER = `
sfr P0   = 0x80;
sfr SP   = 0x81;
sfr DPL  = 0x82;
sfr DPH  = 0x83;
sfr PCON = 0x87;
sfr TCON = 0x88;
sfr TMOD = 0x89;
sfr TL0  = 0x8A;
sfr TL1  = 0x8B;
sfr TH0  = 0x8C;
sfr TH1  = 0x8D;
sfr P1   = 0x90;
sfr SCON = 0x98;
sfr SBUF = 0x99;
sfr P2   = 0xA0;
sfr IE   = 0xA8;
sfr P3   = 0xB0;
sfr IP   = 0xB8;
sfr PSW  = 0xD0;
sfr ACC  = 0xE0;
sfr B    = 0xF0;
sbit EA  = IE^7;
sbit ES  = IE^4;
sbit ET1 = IE^3;
sbit EX1 = IE^2;
sbit ET0 = IE^1;
sbit EX0 = IE^0;
sbit RI  = SCON^0;
sbit TI  = SCON^1;
sbit TR1 = TCON^6;
sbit TR0 = TCON^4;
`;

function normalizeHex(raw) {
  const num = parseInt(raw, 16);
  if (!Number.isFinite(num)) return '';
  return `0x${num.toString(16).toUpperCase().padStart(2, '0')}`;
}

/**
 * Parse Keil C51 header text for `sfr NAME = 0xADDR;` and `sbit BIT = BASE^N;` declarations.
 */
export function parseSfrHeader(headerText) {
  const text = String(headerText ?? '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\r\n]*/g, '');

  const entries = [];
  const sfrByName = new Map();

  const sfrRe = /\bsfr\s+([A-Za-z_]\w*)\s*=\s*(0x[0-9A-Fa-f]+)\s*;/g;
  let m;
  while ((m = sfrRe.exec(text)) !== null) {
    const name = m[1];
    const address = normalizeHex(m[2]);
    const entry = {
      kind: 'sfr',
      name,
      address,
      value: parseInt(address, 16),
      bit: null,
      base: null,
    };
    entries.push(entry);
    sfrByName.set(name.toUpperCase(), entry);
  }

  const sbitRe = /\bsbit\s+([A-Za-z_]\w*)\s*=\s*([A-Za-z_]\w*|0x[0-9A-Fa-f]+)\s*\^\s*(\d+)\s*;/g;
  while ((m = sbitRe.exec(text)) !== null) {
    const name = m[1];
    const baseRaw = m[2];
    const bit = Number(m[3]);
    let address = '';
    if (/^0x/i.test(baseRaw)) {
      const baseAddr = parseInt(baseRaw, 16);
      address = Number.isFinite(baseAddr) ? normalizeHex((baseAddr + bit).toString(16)) : '';
    } else {
      const parent = sfrByName.get(baseRaw.toUpperCase());
      if (parent && Number.isFinite(parent.value)) {
        address = normalizeHex((parent.value + bit).toString(16));
      }
    }
    entries.push({
      kind: 'sbit',
      name,
      address,
      value: address ? parseInt(address, 16) : null,
      bit,
      base: baseRaw,
    });
  }

  return entries;
}

/**
 * Match SFR / sbit entries by register name (case-insensitive substring) or hex address.
 */
export function lookupSfr(entries, query = '') {
  const list = Array.isArray(entries) ? entries : [];
  const q = String(query ?? '').trim();
  if (!q) return list;

  const qUpper = q.toUpperCase();
  const isHexQuery = /^(?:0X)?[0-9A-F]{1,2}$/.test(qUpper);
  const normAddr = isHexQuery ? normalizeHex(qUpper.replace(/^0X/, '')) : '';

  return list.filter((e) => {
    if (e.name.toUpperCase().includes(qUpper)) return true;
    if (normAddr && e.address === normAddr) return true;
    if (e.base && e.base.toUpperCase().includes(qUpper)) return true;
    return false;
  });
}
