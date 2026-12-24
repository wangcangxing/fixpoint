/**
 * Clean-room built-in MCS-51 / 8052 / STC89C52 C51 headers.
 *
 * All SFR and sbit addresses follow the public Intel MCS-51, 8052, and
 * STC89C52 datasheet register maps, matching `fp51/isa.mjs`.
 *
 * Zero external dependencies.
 *
 * @module fp51/headers
 */

const CORE_8051_BODY = `/* Core MCS-51 Special Function Registers */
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

/* PSW (0xD0) */
sbit CY  = PSW^7;
sbit AC  = PSW^6;
sbit F0  = PSW^5;
sbit RS1 = PSW^4;
sbit RS0 = PSW^3;
sbit OV  = PSW^2;
sbit F1  = PSW^1;
sbit P   = PSW^0;

/* TCON (0x88) */
sbit TF1 = TCON^7;
sbit TR1 = TCON^6;
sbit TF0 = TCON^5;
sbit TR0 = TCON^4;
sbit IE1 = TCON^3;
sbit IT1 = TCON^2;
sbit IE0 = TCON^1;
sbit IT0 = TCON^0;

/* IE (0xA8) */
sbit EA  = IE^7;
sbit ES  = IE^4;
sbit ET1 = IE^3;
sbit EX1 = IE^2;
sbit ET0 = IE^1;
sbit EX0 = IE^0;

/* IP (0xB8) */
sbit PS  = IP^4;
sbit PT1 = IP^3;
sbit PX1 = IP^2;
sbit PT0 = IP^1;
sbit PX0 = IP^0;

/* P3 (0xB0) */
sbit RD   = P3^7;
sbit WR   = P3^6;
sbit T1   = P3^5;
sbit T0   = P3^4;
sbit INT1 = P3^3;
sbit INT0 = P3^2;
sbit TXD  = P3^1;
sbit RXD  = P3^0;

/* SCON (0x98) */
sbit SM0 = SCON^7;
sbit SM1 = SCON^6;
sbit SM2 = SCON^5;
sbit REN = SCON^4;
sbit TB8 = SCON^3;
sbit RB8 = SCON^2;
sbit TI  = SCON^1;
sbit RI  = SCON^0;`

const REG52_EXT_BODY = `/* MCS-52 Timer 2 SFRs and bits */
sfr T2CON  = 0xC8;
sfr RCAP2L = 0xCA;
sfr RCAP2H = 0xCB;
sfr TL2    = 0xCC;
sfr TH2    = 0xCD;

/* IE / IP Timer 2 bits */
sbit ET2 = IE^5;
sbit PT2 = IP^5;

/* P1 Timer 2 alternate functions */
sbit T2EX = P1^1;
sbit T2   = P1^0;

/* T2CON (0xC8) */
sbit TF2    = T2CON^7;
sbit EXF2   = T2CON^6;
sbit RCLK   = T2CON^5;
sbit TCLK   = T2CON^4;
sbit EXEN2  = T2CON^3;
sbit TR2    = T2CON^2;
sbit C_T2   = T2CON^1;
sbit CP_RL2 = T2CON^0;`

const STC89C52_EXT_BODY = `/* STC89C52RC extended SFRs */
sfr AUXR      = 0x8E;
sfr AUXR1     = 0xA2;
sfr SADDR     = 0xA9;
sfr IPH       = 0xB7;
sfr SADEN     = 0xB9;
sfr XICON     = 0xC0;
sfr T2MOD     = 0xC9;
sfr WDT_CONTR = 0xE1;
sfr ISP_DATA  = 0xE2;
sfr ISP_ADDRH = 0xE3;
sfr ISP_ADDRL = 0xE4;
sfr ISP_CMD   = 0xE5;
sfr ISP_TRIG  = 0xE6;
sfr ISP_CONTR = 0xE7;
sfr P4        = 0xE8;

/* XICON (0xC0) */
sbit PX3 = XICON^7;
sbit EX3 = XICON^6;
sbit IE3 = XICON^5;
sbit IT3 = XICON^4;
sbit PX2 = XICON^3;
sbit EX2 = XICON^2;
sbit IE2 = XICON^1;
sbit IT2 = XICON^0;`

const REG51_H = `#ifndef __REG51_H__
#define __REG51_H__

${CORE_8051_BODY}

#endif
`

const REG52_H = `#ifndef __REG52_H__
#define __REG52_H__

${CORE_8051_BODY}

${REG52_EXT_BODY}

#endif
`

const H_8051 = `#ifndef __8051_H__
#define __8051_H__

${CORE_8051_BODY}

#endif
`

const STC89C52_H = `#ifndef __STC89C52_H__
#define __STC89C52_H__

${CORE_8051_BODY}

${REG52_EXT_BODY}

${STC89C52_EXT_BODY}

#endif
`

const INTRINS_H = `#ifndef __INTRINS_H__
#define __INTRINS_H__

extern void          _nop_     (void);
extern bit           _testbit_ (bit);
extern unsigned char _cror_    (unsigned char, unsigned char);
extern unsigned int  _iror_    (unsigned int,  unsigned char);
extern unsigned long _lror_    (unsigned long, unsigned char);
extern unsigned char _crol_    (unsigned char, unsigned char);
extern unsigned int  _irol_    (unsigned int,  unsigned char);
extern unsigned long _lrol_    (unsigned long, unsigned char);

#endif
`

/**
 * Built-in clean-room C51 header map keyed by canonical lowercase filename.
 * @type {Readonly<Record<string, string>>}
 */
export const BUILTIN_HEADERS = Object.freeze({
  'reg51.h': REG51_H,
  'reg52.h': REG52_H,
  '8051.h': H_8051,
  'stc89c52.h': STC89C52_H,
  'intrins.h': INTRINS_H,
})

/**
 * Normalize a header name by trimming whitespace and optional `<...>` / `"..."` delimiters.
 * @param {string} name
 * @returns {string}
 */
function normalizeHeaderName(name) {
  let s = String(name ?? '').trim()
  if ((s.startsWith('<') && s.endsWith('>')) || (s.startsWith('"') && s.endsWith('"'))) {
    s = s.slice(1, -1).trim()
  }
  return s.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
}

/**
 * Look up a built-in C51 header case-insensitively (accepts e.g. `reg51.h`, `<REG51.H>`, `"Intrins.h"`).
 * Optionally accepts a custom plain object or `Map` registry as the second argument.
 *
 * @param {string} name
 * @param {Record<string, string> | Map<string, string>} [registry]
 * @returns {string | null}
 */
export function getBuiltinHeader(name, registry = BUILTIN_HEADERS) {
  const key = normalizeHeaderName(name)
  if (!key || !registry) return null
  if (registry instanceof Map) {
    for (const [k, v] of registry.entries()) {
      if (normalizeHeaderName(k) === key && typeof v === 'string') return v
    }
    return null
  }
  if (Object.prototype.hasOwnProperty.call(registry, key) && typeof registry[key] === 'string') {
    return registry[key]
  }
  for (const k of Object.keys(registry)) {
    if (normalizeHeaderName(k) === key && typeof registry[k] === 'string') {
      return registry[k]
    }
  }
  return null
}
