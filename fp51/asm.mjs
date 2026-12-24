/**
 * Clean-room 2-pass MCS-51 (8051) Assembler.
 *
 * Supports all 255 valid MCS-51 instructions, standard 8051/8052 SFR/bit names,
 * dotted bit syntax (e.g. `P1.0`, `ACC.7`), expressions (`HIGH`/`LOW`, `$`,
 * hex/bin/dec/char literals, bitwise/shift/arithmetic operators), directives
 * (`ORG`, `EQU`, `SET`, `DATA`, `IDATA`, `XDATA`, `BIT`, `CODE`, `DB`, `DW`,
 * `DS`, `END`, `USING`, `CSEG`, `DSEG`, `BSEG`, `XSEG`, `$NOMOD51`),
 * Intel HEX generation, listing output, and source line mapping.
 *
 * Zero external dependencies.
 *
 * @module fp51/asm
 */
import { encodeIntelHex } from './hex.mjs'
import { STANDARD_BITS, STANDARD_SFRS, sfrBitAddress } from './isa.mjs'

const DIRECTIVES = new Set([
  'ORG',
  'EQU',
  'SET',
  'DATA',
  'IDATA',
  'XDATA',
  'BIT',
  'CODE',
  'DB',
  'DW',
  'DS',
  'END',
  'USING',
  'CSEG',
  'DSEG',
  'BSEG',
  'XSEG',
])

const VALUE_DEF_DIRECTIVES = new Set(['EQU', 'SET', 'DATA', 'IDATA', 'XDATA', 'BIT', 'CODE'])
const REG_NAMES = new Map([
  ['R0', 0], ['R1', 1], ['R2', 2], ['R3', 3],
  ['R4', 4], ['R5', 5], ['R6', 6], ['R7', 7],
])

const hex2 = (n) => (n & 0xff).toString(16).toUpperCase().padStart(2, '0')
const hex4 = (n) => (n & 0xffff).toString(16).toUpperCase().padStart(4, '0')

/**
 * Strip `;` comment while respecting single- and double-quoted strings.
 * @param {string} line
 */
function stripComment(line) {
  let quote = ''
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote) {
      if (ch === '\\' && i + 1 < line.length) {
        i += 1
        continue
      }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === ';') {
      return line.slice(0, i)
    }
  }
  return line
}

/**
 * Split a string by top-level commas, respecting quotes and parentheses.
 * @param {string} text
 * @returns {string[]}
 */
function splitOperands(text) {
  const trimmed = text.trim()
  if (!trimmed) return []
  const parts = []
  let start = 0
  let depth = 0
  let quote = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (quote) {
      if (ch === '\\' && i + 1 < trimmed.length) {
        i += 1
        continue
      }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1)
    } else if (ch === ',' && depth === 0) {
      parts.push(trimmed.slice(start, i).trim())
      start = i + 1
    }
  }
  parts.push(trimmed.slice(start).trim())
  return parts
}

/**
 * Decode an escape sequence inside a string or character literal.
 * @param {string} ch
 */
function unescapeChar(ch) {
  switch (ch) {
    case 'n': return 0x0a
    case 'r': return 0x0d
    case 't': return 0x09
    case '0': return 0x00
    case '\\': return 0x5c
    case "'": return 0x27
    case '"': return 0x22
    default: return ch.charCodeAt(0) & 0xff
  }
}

/**
 * Tokenize an arithmetic/symbol expression string.
 * @param {string} expr
 */
function tokenizeExpr(expr) {
  const tokens = []
  let i = 0
  const n = expr.length
  while (i < n) {
    const ch = expr[i]
    if (ch === ' ' || ch === '\t') {
      i += 1
      continue
    }
    // Char literal 'A'
    if (ch === "'") {
      if (i + 1 >= n) throw new Error(`Unterminated character literal in expression: ${expr}`)
      let code
      if (expr[i + 1] === '\\' && i + 3 < n && expr[i + 3] === "'") {
        code = unescapeChar(expr[i + 2])
        i += 4
      } else if (i + 2 < n && expr[i + 2] === "'") {
        code = expr.charCodeAt(i + 1) & 0xff
        i += 3
      } else {
        throw new Error(`Invalid character literal in expression: ${expr}`)
      }
      tokens.push({ type: 'num', value: code })
      continue
    }
    // Two-character operators
    const two = expr.slice(i, i + 2)
    if (two === '<<' || two === '>>') {
      tokens.push({ type: 'op', value: two })
      i += 2
      continue
    }
    // Single-character punctuation/operators
    if ('+-*/%&|^~()'.includes(ch)) {
      tokens.push({ type: ch === '(' || ch === ')' ? ch : 'op', value: ch })
      i += 1
      continue
    }
    // Current PC symbol
    if (ch === '$') {
      tokens.push({ type: 'pc', value: '$' })
      i += 1
      continue
    }
    // Numbers: 0x..., 0b..., ...H, ...B, decimal
    if (/[0-9]/.test(ch)) {
      const rest = expr.slice(i)
      let m
      if ((m = rest.match(/^0[xX][0-9a-fA-F]+/))) {
        tokens.push({ type: 'num', value: parseInt(m[0].slice(2), 16) })
        i += m[0].length
        continue
      }
      if ((m = rest.match(/^0[bB][01]+(?![0-9a-fA-FhH])/))) {
        tokens.push({ type: 'num', value: parseInt(m[0].slice(2), 2) })
        i += m[0].length
        continue
      }
      if ((m = rest.match(/^[0-9][0-9a-fA-F]*[hH](?![0-9a-zA-Z_])/))) {
        tokens.push({ type: 'num', value: parseInt(m[0].slice(0, -1), 16) })
        i += m[0].length
        continue
      }
      if ((m = rest.match(/^[01]+[bB](?![0-9a-zA-Z_])/))) {
        tokens.push({ type: 'num', value: parseInt(m[0].slice(0, -1), 2) })
        i += m[0].length
        continue
      }
      if ((m = rest.match(/^[0-9]+(?![a-zA-Z_])/))) {
        tokens.push({ type: 'num', value: parseInt(m[0], 10) })
        i += m[0].length
        continue
      }
      throw new Error(`Invalid numeric literal near "${rest.slice(0, 12)}"`)
    }
    // Identifiers (including dotted bit names like P1.0 or ACC.7)
    if (/[a-zA-Z_]/.test(ch)) {
      let j = i + 1
      while (j < n && /[a-zA-Z0-9_.]/.test(expr[j])) j += 1
      tokens.push({ type: 'id', value: expr.slice(i, j) })
      i = j
      continue
    }
    throw new Error(`Unexpected character "${ch}" in expression "${expr}"`)
  }
  return tokens
}

/**
 * Evaluate an assembler expression.
 * @param {string} expr
 * @param {object} ctx
 * @param {number} ctx.pc
 * @param {Map<string, number>} ctx.symbols
 * @param {Map<string, number>} ctx.bits
 * @param {boolean} ctx.allowUndefined  True during pass 1 for forward references.
 * @param {boolean} [ctx.isBitContext]
 * @returns {{ value: number, resolved: boolean }}
 */
function evalExpr(expr, ctx) {
  const tokens = tokenizeExpr(expr)
  if (tokens.length === 0) {
    throw new Error('Empty expression')
  }
  let pos = 0
  let allResolved = true

  const peek = () => tokens[pos] ?? null
  const consume = () => tokens[pos++]

  function resolveSymbol(rawName) {
    const upper = rawName.toUpperCase()
    if (ctx.isBitContext) {
      if (ctx.bits.has(upper)) return ctx.bits.get(upper)
      if (upper.includes('.')) {
        const dot = upper.lastIndexOf('.')
        const baseName = upper.slice(0, dot)
        const bitStr = upper.slice(dot + 1)
        const bitIdx = Number(bitStr)
        if (/^[0-7]$/.test(bitStr) && ctx.symbols.has(baseName)) {
          const baseAddr = ctx.symbols.get(baseName)
          const bitAddr = sfrBitAddress(baseAddr, bitIdx)
          if (bitAddr !== null) return bitAddr
          throw new Error(`Symbol "${baseName}" (0x${hex2(baseAddr)}) is not bit-addressable`)
        }
      }
    }
    if (ctx.bits.has(upper) && ctx.isBitContext) return ctx.bits.get(upper)
    if (ctx.symbols.has(upper)) return ctx.symbols.get(upper)
    if (ctx.bits.has(upper)) return ctx.bits.get(upper)
    if (upper.includes('.')) {
      const dot = upper.lastIndexOf('.')
      const baseName = upper.slice(0, dot)
      const bitStr = upper.slice(dot + 1)
      const bitIdx = Number(bitStr)
      if (/^[0-7]$/.test(bitStr) && ctx.symbols.has(baseName)) {
        const baseAddr = ctx.symbols.get(baseName)
        const bitAddr = sfrBitAddress(baseAddr, bitIdx)
        if (bitAddr !== null) return bitAddr
        throw new Error(`Symbol "${baseName}" (0x${hex2(baseAddr)}) is not bit-addressable`)
      }
    }
    if (ctx.allowUndefined) {
      allResolved = false
      return 0
    }
    throw new Error(`Undefined symbol: ${rawName}`)
  }

  function parseOr() {
    let left = parseXor()
    while (peek()?.type === 'op' && peek().value === '|') {
      consume()
      left |= parseXor()
    }
    return left
  }

  function parseXor() {
    let left = parseAnd()
    while (peek()?.type === 'op' && peek().value === '^') {
      consume()
      left ^= parseAnd()
    }
    return left
  }

  function parseAnd() {
    let left = parseShift()
    while (peek()?.type === 'op' && peek().value === '&') {
      consume()
      left &= parseShift()
    }
    return left
  }

  function parseShift() {
    let left = parseAdd()
    while (peek()?.type === 'op' && (peek().value === '<<' || peek().value === '>>')) {
      const op = consume().value
      const right = parseAdd()
      left = op === '<<' ? (left << right) : (left >> right)
    }
    return left
  }

  function parseAdd() {
    let left = parseMul()
    while (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value
      const right = parseMul()
      left = op === '+' ? (left + right) : (left - right)
    }
    return left
  }

  function parseMul() {
    let left = parseUnary()
    while (peek()?.type === 'op' && (peek().value === '*' || peek().value === '/' || peek().value === '%')) {
      const op = consume().value
      const right = parseUnary()
      if (op === '*') left *= right
      else if (op === '/') {
        if (right === 0) {
          if (ctx.allowUndefined && !allResolved) left = 0
          else throw new Error('Division by zero in expression')
        } else {
          left = Math.trunc(left / right)
        }
      } else {
        if (right === 0) {
          if (ctx.allowUndefined && !allResolved) left = 0
          else throw new Error('Modulo by zero in expression')
        } else {
          left %= right
        }
      }
    }
    return left
  }

  function parseUnary() {
    const tok = peek()
    if (!tok) throw new Error(`Unexpected end of expression "${expr}"`)
    if (tok.type === 'op' && tok.value === '+') {
      consume()
      return +parseUnary()
    }
    if (tok.type === 'op' && tok.value === '-') {
      consume()
      return -parseUnary()
    }
    if (tok.type === 'op' && tok.value === '~') {
      consume()
      return ~parseUnary()
    }
    return parsePrimary()
  }

  function parsePrimary() {
    const tok = consume()
    if (!tok) throw new Error(`Unexpected end of expression "${expr}"`)
    if (tok.type === 'num') return tok.value
    if (tok.type === 'pc') return ctx.pc
    if (tok.type === '(') {
      const val = parseOr()
      if (consume()?.type !== ')') throw new Error(`Missing ')' in expression "${expr}"`)
      return val
    }
    if (tok.type === 'id') {
      const upper = tok.value.toUpperCase()
      if (upper === 'HIGH' || upper === 'LOW') {
        const val = parseUnary()
        return upper === 'HIGH' ? ((val >> 8) & 0xff) : (val & 0xff)
      }
      if (upper === 'NOT') {
        return ~parseUnary()
      }
      return resolveSymbol(tok.value)
    }
    throw new Error(`Unexpected token "${tok.value}" in expression "${expr}"`)
  }

  const value = parseOr()
  if (pos < tokens.length) {
    throw new Error(`Unexpected trailing token "${tokens[pos].value}" in expression "${expr}"`)
  }
  return { value, resolved: allResolved }
}

/**
 * Check whether `part` is a single quoted string literal (and not an
 * expression like `'A' + 'B'` that merely starts and ends with quotes).
 * @param {string} part
 */
function isSingleQuotedString(part) {
  if (part.length < 2) return false
  const q = part[0]
  if ((q !== "'" && q !== '"') || part[part.length - 1] !== q) return false
  for (let i = 1; i < part.length - 1; i += 1) {
    if (part[i] === '\\') {
      if (i + 1 >= part.length - 1) return false
      i += 1
      continue
    }
    if (part[i] === q) {
      if (part[i + 1] === q && i + 1 < part.length - 1) {
        i += 1
        continue
      }
      return false
    }
  }
  return true
}

/**
 * Parse DB arguments (allowing quoted strings mixed with byte expressions).
 * @param {string} rawArgs
 * @param {object} ctx
 * @returns {number[]}
 */
function parseDbBytes(rawArgs, ctx) {
  const parts = splitOperands(rawArgs)
  const out = []
  for (const part of parts) {
    if (isSingleQuotedString(part)) {
      const q = part[0]
      let inner = part.slice(1, -1)
      let i = 0
      while (i < inner.length) {
        if (inner[i] === '\\' && i + 1 < inner.length) {
          out.push(unescapeChar(inner[i + 1]))
          i += 2
        } else if (inner[i] === q && inner[i + 1] === q) {
          out.push(q.charCodeAt(0) & 0xff)
          i += 2
        } else {
          out.push(inner.charCodeAt(i) & 0xff)
          i += 1
        }
      }
    } else {
      const { value } = evalExpr(part, ctx)
      out.push(value & 0xff)
    }
  }
  return out
}

/**
 * Classify a single instruction operand token.
 * @param {string} raw
 */
function classifyOperand(raw) {
  const trimmed = raw.trim()
  const upper = trimmed.toUpperCase()
  if (upper === 'A') return { kind: 'A', raw: trimmed }
  if (upper === 'AB') return { kind: 'AB', raw: trimmed }
  if (upper === 'C') return { kind: 'C', raw: trimmed }
  if (upper === 'DPTR') return { kind: 'DPTR', raw: trimmed }
  if (upper === '@DPTR') return { kind: '@DPTR', raw: trimmed }
  if (upper === '@A+DPTR') return { kind: '@A+DPTR', raw: trimmed }
  if (upper === '@A+PC') return { kind: '@A+PC', raw: trimmed }
  if (upper === '@R0') return { kind: '@R0', raw: trimmed, reg: 0 }
  if (upper === '@R1') return { kind: '@R1', raw: trimmed, reg: 1 }
  if (REG_NAMES.has(upper)) return { kind: 'Rn', raw: trimmed, reg: REG_NAMES.get(upper) }
  if (trimmed.startsWith('#')) return { kind: 'imm', expr: trimmed.slice(1).trim(), raw: trimmed }
  if (trimmed.startsWith('/')) return { kind: '/bit', expr: trimmed.slice(1).trim(), raw: trimmed }
  return { kind: 'expr', expr: trimmed, raw: trimmed }
}

/**
 * Validate signed 8-bit relative branch offset.
 */
function encodeRel(target, nextPc, allowUndefined, resolved) {
  if (allowUndefined || !resolved) return 0
  const offset = target - nextPc
  if (offset < -128 || offset > 127) {
    throw new Error(`Relative jump target 0x${hex4(target)} out of range (offset ${offset}, must be -128..127)`)
  }
  return offset & 0xff
}

/**
 * Validate 8-bit direct or bit address.
 */
function encodeByteAddr(value, label, allowUndefined, resolved) {
  if (allowUndefined || !resolved) return value & 0xff
  if (value < 0 || value > 0xff) {
    throw new Error(`${label} address 0x${value.toString(16).toUpperCase()} out of range (0x00..0xFF)`)
  }
  return value & 0xff
}

/**
 * Encode one instruction into machine-code bytes.
 * @param {string} mnemonic
 * @param {Array<ReturnType<typeof classifyOperand>>} ops
 * @param {object} ctx
 * @returns {number[]}
 */
function encodeInstruction(mnemonic, ops, ctx) {
  const m = mnemonic.toUpperCase()
  const allowUndef = ctx.allowUndefined
  const ev = (expr, isBitContext = false) => evalExpr(expr, { ...ctx, isBitContext })
  const bad = () => {
    throw new Error(`Invalid operands for ${m}: ${ops.map((o) => o.raw).join(', ')}`)
  }

  switch (m) {
    case 'NOP':
      if (ops.length !== 0) bad()
      return [0x00]
    case 'RET':
      if (ops.length !== 0) bad()
      return [0x22]
    case 'RETI':
      if (ops.length !== 0) bad()
      return [0x32]

    case 'RR':
      if (ops.length !== 1 || ops[0].kind !== 'A') bad()
      return [0x03]
    case 'RRC':
      if (ops.length !== 1 || ops[0].kind !== 'A') bad()
      return [0x13]
    case 'RL':
      if (ops.length !== 1 || ops[0].kind !== 'A') bad()
      return [0x23]
    case 'RLC':
      if (ops.length !== 1 || ops[0].kind !== 'A') bad()
      return [0x33]
    case 'SWAP':
      if (ops.length !== 1 || ops[0].kind !== 'A') bad()
      return [0xc4]
    case 'DA':
      if (ops.length !== 1 || ops[0].kind !== 'A') bad()
      return [0xd4]
    case 'DIV':
      if (ops.length !== 1 || ops[0].kind !== 'AB') bad()
      return [0x84]
    case 'MUL':
      if (ops.length !== 1 || ops[0].kind !== 'AB') bad()
      return [0xa4]

    case 'AJMP':
    case 'ACALL': {
      if (ops.length !== 1 || ops[0].kind !== 'expr') bad()
      const { value, resolved } = ev(ops[0].expr)
      const nextPc = (ctx.pc + 2) & 0xffff
      if (!allowUndef && resolved && ((value & 0xf800) !== (nextPc & 0xf800))) {
        throw new Error(`${m} target 0x${hex4(value)} crosses 2 KiB page boundary from 0x${hex4(nextPc)}`)
      }
      const base = m === 'AJMP' ? 0x01 : 0x11
      const opcode = base | ((value & 0x0700) >> 3)
      return [opcode, value & 0xff]
    }

    case 'LJMP':
    case 'LCALL': {
      if (ops.length !== 1 || ops[0].kind !== 'expr') bad()
      const { value, resolved } = ev(ops[0].expr)
      if (!allowUndef && resolved && (value < 0 || value > 0xffff)) {
        throw new Error(`${m} target out of 16-bit range: ${value}`)
      }
      return [m === 'LJMP' ? 0x02 : 0x12, (value >> 8) & 0xff, value & 0xff]
    }

    case 'JMP':
      if (ops.length !== 1 || ops[0].kind !== '@A+DPTR') bad()
      return [0x73]

    case 'SJMP':
    case 'JC':
    case 'JNC':
    case 'JZ':
    case 'JNZ': {
      if (ops.length !== 1 || ops[0].kind !== 'expr') bad()
      const opcode = { SJMP: 0x80, JC: 0x40, JNC: 0x50, JZ: 0x60, JNZ: 0x70 }[m]
      const { value, resolved } = ev(ops[0].expr)
      return [opcode, encodeRel(value, ctx.pc + 2, allowUndef, resolved)]
    }

    case 'JB':
    case 'JNB':
    case 'JBC': {
      if (ops.length !== 2 || ops[0].kind !== 'expr' || ops[1].kind !== 'expr') bad()
      const opcode = { JBC: 0x10, JB: 0x20, JNB: 0x30 }[m]
      const b = ev(ops[0].expr, true)
      const rel = ev(ops[1].expr)
      return [
        opcode,
        encodeByteAddr(b.value, 'Bit', allowUndef, b.resolved),
        encodeRel(rel.value, ctx.pc + 3, allowUndef, rel.resolved),
      ]
    }

    case 'INC': {
      if (ops.length !== 1) bad()
      const o = ops[0]
      if (o.kind === 'A') return [0x04]
      if (o.kind === 'DPTR') return [0xa3]
      if (o.kind === '@R0') return [0x06]
      if (o.kind === '@R1') return [0x07]
      if (o.kind === 'Rn') return [0x08 + o.reg]
      if (o.kind === 'expr') {
        const d = ev(o.expr)
        return [0x05, encodeByteAddr(d.value, 'Direct', allowUndef, d.resolved)]
      }
      bad()
      break
    }

    case 'DEC': {
      if (ops.length !== 1) bad()
      const o = ops[0]
      if (o.kind === 'A') return [0x14]
      if (o.kind === '@R0') return [0x16]
      if (o.kind === '@R1') return [0x17]
      if (o.kind === 'Rn') return [0x18 + o.reg]
      if (o.kind === 'expr') {
        const d = ev(o.expr)
        return [0x15, encodeByteAddr(d.value, 'Direct', allowUndef, d.resolved)]
      }
      bad()
      break
    }

    case 'ADD':
    case 'ADDC':
    case 'SUBB': {
      if (ops.length !== 2 || ops[0].kind !== 'A') bad()
      const base = { ADD: 0x24, ADDC: 0x34, SUBB: 0x94 }[m]
      const src = ops[1]
      if (src.kind === 'imm') return [base, ev(src.expr).value & 0xff]
      if (src.kind === 'expr') {
        const d = ev(src.expr)
        return [base + 1, encodeByteAddr(d.value, 'Direct', allowUndef, d.resolved)]
      }
      if (src.kind === '@R0') return [base + 2]
      if (src.kind === '@R1') return [base + 3]
      if (src.kind === 'Rn') return [base + 4 + src.reg]
      bad()
      break
    }

    case 'ORL':
    case 'ANL':
    case 'XRL': {
      if (ops.length !== 2) bad()
      const [dst, src] = ops
      if (dst.kind === 'C' && (m === 'ORL' || m === 'ANL')) {
        if (src.kind === 'expr') {
          const b = ev(src.expr, true)
          return [m === 'ORL' ? 0x72 : 0x82, encodeByteAddr(b.value, 'Bit', allowUndef, b.resolved)]
        }
        if (src.kind === '/bit') {
          const b = ev(src.expr, true)
          return [m === 'ORL' ? 0xa0 : 0xb0, encodeByteAddr(b.value, 'Bit', allowUndef, b.resolved)]
        }
        bad()
      }
      const aBase = { ORL: 0x44, ANL: 0x54, XRL: 0x64 }[m]
      const dBase = { ORL: 0x42, ANL: 0x52, XRL: 0x62 }[m]
      if (dst.kind === 'A') {
        if (src.kind === 'imm') return [aBase, ev(src.expr).value & 0xff]
        if (src.kind === 'expr') {
          const d = ev(src.expr)
          return [aBase + 1, encodeByteAddr(d.value, 'Direct', allowUndef, d.resolved)]
        }
        if (src.kind === '@R0') return [aBase + 2]
        if (src.kind === '@R1') return [aBase + 3]
        if (src.kind === 'Rn') return [aBase + 4 + src.reg]
        bad()
      }
      if (dst.kind === 'expr') {
        const d = ev(dst.expr)
        const dAddr = encodeByteAddr(d.value, 'Direct', allowUndef, d.resolved)
        if (src.kind === 'A') return [dBase, dAddr]
        if (src.kind === 'imm') return [dBase + 1, dAddr, ev(src.expr).value & 0xff]
      }
      bad()
      break
    }

    case 'CLR':
    case 'CPL':
    case 'SETB': {
      if (ops.length !== 1) bad()
      const o = ops[0]
      if (o.kind === 'C') return [{ CLR: 0xc3, CPL: 0xb3, SETB: 0xd3 }[m]]
      if (o.kind === 'A' && m !== 'SETB') return [m === 'CLR' ? 0xe4 : 0xf4]
      if (o.kind === 'expr') {
        const b = ev(o.expr, true)
        return [{ CLR: 0xc2, CPL: 0xb2, SETB: 0xd2 }[m], encodeByteAddr(b.value, 'Bit', allowUndef, b.resolved)]
      }
      bad()
      break
    }

    case 'MOV': {
      if (ops.length !== 2) bad()
      const [dst, src] = ops
      if (dst.kind === 'A') {
        if (src.kind === 'imm') return [0x74, ev(src.expr).value & 0xff]
        if (src.kind === 'expr') {
          const d = ev(src.expr)
          return [0xe5, encodeByteAddr(d.value, 'Direct', allowUndef, d.resolved)]
        }
        if (src.kind === '@R0') return [0xe6]
        if (src.kind === '@R1') return [0xe7]
        if (src.kind === 'Rn') return [0xe8 + src.reg]
        bad()
      }
      if (dst.kind === 'Rn') {
        if (src.kind === 'A') return [0xf8 + dst.reg]
        if (src.kind === 'imm') return [0x78 + dst.reg, ev(src.expr).value & 0xff]
        if (src.kind === 'expr') {
          const d = ev(src.expr)
          return [0xa8 + dst.reg, encodeByteAddr(d.value, 'Direct', allowUndef, d.resolved)]
        }
        bad()
      }
      if (dst.kind === '@R0' || dst.kind === '@R1') {
        const idx = dst.reg
        if (src.kind === 'A') return [0xf6 + idx]
        if (src.kind === 'imm') return [0x76 + idx, ev(src.expr).value & 0xff]
        if (src.kind === 'expr') {
          const d = ev(src.expr)
          return [0xa6 + idx, encodeByteAddr(d.value, 'Direct', allowUndef, d.resolved)]
        }
        bad()
      }
      if (dst.kind === 'DPTR' && src.kind === 'imm') {
        const v = ev(src.expr).value
        return [0x90, (v >> 8) & 0xff, v & 0xff]
      }
      if (dst.kind === 'C' && src.kind === 'expr') {
        const b = ev(src.expr, true)
        return [0xa2, encodeByteAddr(b.value, 'Bit', allowUndef, b.resolved)]
      }
      if (dst.kind === 'expr' && src.kind === 'C') {
        const b = ev(dst.expr, true)
        return [0x92, encodeByteAddr(b.value, 'Bit', allowUndef, b.resolved)]
      }
      if (dst.kind === 'expr') {
        const d = ev(dst.expr)
        const dAddr = encodeByteAddr(d.value, 'Direct', allowUndef, d.resolved)
        if (src.kind === 'A') return [0xf5, dAddr]
        if (src.kind === 'Rn') return [0x88 + src.reg, dAddr]
        if (src.kind === '@R0') return [0x86, dAddr]
        if (src.kind === '@R1') return [0x87, dAddr]
        if (src.kind === 'imm') return [0x75, dAddr, ev(src.expr).value & 0xff]
        if (src.kind === 'expr') {
          // Classic MCS-51 quirk: opcode 0x85 encodes [0x85, src_direct, dst_direct]
          const s = ev(src.expr)
          const sAddr = encodeByteAddr(s.value, 'Direct', allowUndef, s.resolved)
          return [0x85, sAddr, dAddr]
        }
      }
      bad()
      break
    }

    case 'MOVC': {
      if (ops.length !== 2 || ops[0].kind !== 'A') bad()
      if (ops[1].kind === '@A+PC') return [0x83]
      if (ops[1].kind === '@A+DPTR') return [0x93]
      bad()
      break
    }

    case 'MOVX': {
      if (ops.length !== 2) bad()
      const [dst, src] = ops
      if (dst.kind === 'A' && src.kind === '@DPTR') return [0xe0]
      if (dst.kind === 'A' && src.kind === '@R0') return [0xe2]
      if (dst.kind === 'A' && src.kind === '@R1') return [0xe3]
      if (dst.kind === '@DPTR' && src.kind === 'A') return [0xf0]
      if (dst.kind === '@R0' && src.kind === 'A') return [0xf2]
      if (dst.kind === '@R1' && src.kind === 'A') return [0xf3]
      bad()
      break
    }

    case 'PUSH':
    case 'POP': {
      if (ops.length !== 1 || ops[0].kind !== 'expr') bad()
      const d = ev(ops[0].expr)
      return [m === 'PUSH' ? 0xc0 : 0xd0, encodeByteAddr(d.value, 'Direct', allowUndef, d.resolved)]
    }

    case 'XCH': {
      if (ops.length !== 2 || ops[0].kind !== 'A') bad()
      const src = ops[1]
      if (src.kind === '@R0') return [0xc6]
      if (src.kind === '@R1') return [0xc7]
      if (src.kind === 'Rn') return [0xc8 + src.reg]
      if (src.kind === 'expr') {
        const d = ev(src.expr)
        return [0xc5, encodeByteAddr(d.value, 'Direct', allowUndef, d.resolved)]
      }
      bad()
      break
    }

    case 'XCHD': {
      if (ops.length !== 2 || ops[0].kind !== 'A') bad()
      if (ops[1].kind === '@R0') return [0xd6]
      if (ops[1].kind === '@R1') return [0xd7]
      bad()
      break
    }

    case 'CJNE': {
      if (ops.length !== 3 || ops[1].kind === undefined || ops[2].kind !== 'expr') bad()
      const [a, b, target] = ops
      const rel = ev(target.expr)
      const relByte = encodeRel(rel.value, ctx.pc + 3, allowUndef, rel.resolved)
      if (a.kind === 'A' && b.kind === 'imm') return [0xb4, ev(b.expr).value & 0xff, relByte]
      if (a.kind === 'A' && b.kind === 'expr') {
        const d = ev(b.expr)
        return [0xb5, encodeByteAddr(d.value, 'Direct', allowUndef, d.resolved), relByte]
      }
      if (a.kind === '@R0' && b.kind === 'imm') return [0xb6, ev(b.expr).value & 0xff, relByte]
      if (a.kind === '@R1' && b.kind === 'imm') return [0xb7, ev(b.expr).value & 0xff, relByte]
      if (a.kind === 'Rn' && b.kind === 'imm') return [0xb8 + a.reg, ev(b.expr).value & 0xff, relByte]
      bad()
      break
    }

    case 'DJNZ': {
      if (ops.length !== 2 || ops[1].kind !== 'expr') bad()
      const [dst, target] = ops
      const rel = ev(target.expr)
      if (dst.kind === 'Rn') {
        return [0xd8 + dst.reg, encodeRel(rel.value, ctx.pc + 2, allowUndef, rel.resolved)]
      }
      if (dst.kind === 'expr') {
        const d = ev(dst.expr)
        return [
          0xd5,
          encodeByteAddr(d.value, 'Direct', allowUndef, d.resolved),
          encodeRel(rel.value, ctx.pc + 3, allowUndef, rel.resolved),
        ]
      }
      bad()
      break
    }

    default:
      throw new Error(`Unknown mnemonic: ${m}`)
  }
  return []
}

/**
 * Parse one non-empty, comment-stripped source line into `{ label, op, argsText }`.
 * @param {string} cleanLine
 */
function parseStatement(cleanLine) {
  let rest = cleanLine.trim()
  if (!rest) return null
  if (rest.startsWith('$')) {
    return { label: null, op: rest.toUpperCase(), argsText: '', isControl: true }
  }

  let label = null
  const colonIdx = rest.indexOf(':')
  if (colonIdx > 0) {
    const candidate = rest.slice(0, colonIdx).trim()
    if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(candidate)) {
      label = candidate
      rest = rest.slice(colonIdx + 1).trim()
      if (!rest) return { label, op: null, argsText: '' }
    }
  }

  const parts = rest.match(/^(\S+)(?:\s+(.*))?$/)
  if (!parts) return { label, op: null, argsText: '' }

  const first = parts[1]
  const afterFirst = (parts[2] ?? '').trim()

  // Handle `SYMBOL EQU expr` (label without colon before definition directive)
  if (!label && afterFirst) {
    const secondMatch = afterFirst.match(/^(\S+)(?:\s+(.*))?$/)
    if (secondMatch && VALUE_DEF_DIRECTIVES.has(secondMatch[1].toUpperCase())) {
      return {
        label: first,
        op: secondMatch[1].toUpperCase(),
        argsText: (secondMatch[2] ?? '').trim(),
        isValueDef: true,
      }
    }
  }

  return { label, op: first.toUpperCase(), argsText: afterFirst }
}

/**
 * Assemble MCS-51 source text into machine code, Intel HEX, symbol table,
 * listing lines, and source line mapping.
 *
 * @param {string} source
 * @param {{ file?: string, recordBytes?: number }} [options]
 */
export function assemble(source, options = {}) {
  const file = String(options.file ?? 'input.asm')
  const rawLines = String(source ?? '').split(/\r?\n/)
  const diagnostics = []

  /** @type {Map<string, number>} */
  const symbols = new Map()
  /** @type {Map<string, number>} */
  const bits = new Map()
  let predefLoaded = false
  const loadStandardDefs = () => {
    if (predefLoaded) return
    predefLoaded = true
    for (const [k, v] of Object.entries(STANDARD_SFRS)) symbols.set(k.toUpperCase(), v)
    for (const [k, v] of Object.entries(STANDARD_BITS)) bits.set(k.toUpperCase(), v)
  }

  // Check for $NOMOD51 before preloading default SFR/bit symbols
  const hasNoMod51 = rawLines.some((l) => stripComment(l).trim().toUpperCase() === '$NOMOD51')
  if (!hasNoMod51) loadStandardDefs()

  const parsedLines = rawLines.map((raw, idx) => ({
    line: idx + 1,
    raw,
    stmt: parseStatement(stripComment(raw)),
  }))

  // Pass 1: collect symbols and calculate sizes/addresses
  let pc = 0
  let ended = false
  const lineAddrs = new Array(parsedLines.length).fill(0)
  /** @type {Set<string>} */
  const definedLabels = new Set()

  for (let i = 0; i < parsedLines.length; i += 1) {
    const { line, stmt } = parsedLines[i]
    if (!stmt || ended || stmt.isControl) continue
    lineAddrs[i] = pc

    try {
      if (stmt.isValueDef) {
        const name = stmt.label.toUpperCase()
        const isBit = stmt.op === 'BIT'
        const { value } = evalExpr(stmt.argsText, { pc, symbols, bits, allowUndefined: false, isBitContext: isBit })
        if (isBit) bits.set(name, value)
        else symbols.set(name, value)
        continue
      }

      if (stmt.label) {
        const name = stmt.label.toUpperCase()
        if (stmt.op && VALUE_DEF_DIRECTIVES.has(stmt.op)) {
          const isBit = stmt.op === 'BIT'
          const { value } = evalExpr(stmt.argsText, { pc, symbols, bits, allowUndefined: false, isBitContext: isBit })
          if (isBit) bits.set(name, value)
          else symbols.set(name, value)
          continue
        }
        if (definedLabels.has(name) || (symbols.has(name) && !(name in STANDARD_SFRS))) {
          diagnostics.push({ severity: 'error', file, line, message: `Duplicate label: ${stmt.label}` })
        } else {
          definedLabels.add(name)
          symbols.set(name, pc)
        }
      }

      if (!stmt.op) continue

      if (DIRECTIVES.has(stmt.op)) {
        switch (stmt.op) {
          case 'ORG': {
            const { value } = evalExpr(stmt.argsText, { pc, symbols, bits, allowUndefined: false })
            if (value < 0 || value > 0xffff) throw new Error(`ORG address out of range: ${value}`)
            pc = value
            lineAddrs[i] = pc
            break
          }
          case 'DB': {
            const bytes = parseDbBytes(stmt.argsText, { pc, symbols, bits, allowUndefined: true })
            pc += bytes.length
            break
          }
          case 'DW': {
            const parts = splitOperands(stmt.argsText)
            pc += parts.length * 2
            break
          }
          case 'DS': {
            const { value } = evalExpr(stmt.argsText, { pc, symbols, bits, allowUndefined: false })
            if (value < 0) throw new Error(`DS size must be non-negative: ${value}`)
            pc += value
            break
          }
          case 'END':
            ended = true
            break
          default:
            // USING / CSEG / DSEG / BSEG / XSEG accepted without advancing code PC
            break
        }
        continue
      }

      const ops = splitOperands(stmt.argsText).map(classifyOperand)
      const encoded = encodeInstruction(stmt.op, ops, { pc, symbols, bits, allowUndefined: true })
      pc = (pc + encoded.length) & 0xffff
    } catch (err) {
      diagnostics.push({ severity: 'error', file, line, message: err.message })
    }
  }

  // Pass 2: emit exact machine code, segments, listing, and lineMap
  /** @type {Array<{ addr: number, bytes: number[] }>} */
  const rawSegments = []
  let activeSeg = null
  const appendBytes = (addr, emitted) => {
    if (emitted.length === 0) return
    if (activeSeg && activeSeg.addr + activeSeg.bytes.length === addr) {
      activeSeg.bytes.push(...emitted)
    } else {
      activeSeg = { addr, bytes: [...emitted] }
      rawSegments.push(activeSeg)
    }
  }

  /** @type {Array<{ addr: number, length: number, file: string, line: number }>} */
  const lineMap = []
  const listing = []
  pc = 0
  ended = false

  for (let i = 0; i < parsedLines.length; i += 1) {
    const { line, raw, stmt } = parsedLines[i]
    if (!stmt || ended || stmt.isControl) {
      listing.push(`              ${String(line).padStart(4)}  ${raw}`)
      continue
    }

    if (stmt.isValueDef || (stmt.label && stmt.op && VALUE_DEF_DIRECTIVES.has(stmt.op))) {
      listing.push(`              ${String(line).padStart(4)}  ${raw}`)
      continue
    }

    if (!stmt.op) {
      listing.push(`${hex4(pc)}          ${String(line).padStart(4)}  ${raw}`)
      continue
    }

    try {
      if (DIRECTIVES.has(stmt.op)) {
        switch (stmt.op) {
          case 'ORG': {
            const { value } = evalExpr(stmt.argsText, { pc, symbols, bits, allowUndefined: false })
            pc = value & 0xffff
            activeSeg = null
            listing.push(`${hex4(pc)}          ${String(line).padStart(4)}  ${raw}`)
            break
          }
          case 'DB': {
            const emitted = parseDbBytes(stmt.argsText, { pc, symbols, bits, allowUndefined: false })
            appendBytes(pc, emitted)
            lineMap.push({ addr: pc, length: emitted.length, file, line })
            const preview = emitted.slice(0, 4).map(hex2).join(' ').padEnd(11)
            listing.push(`${hex4(pc)} ${preview} ${String(line).padStart(4)}  ${raw}`)
            pc = (pc + emitted.length) & 0xffff
            break
          }
          case 'DW': {
            const parts = splitOperands(stmt.argsText)
            const emitted = []
            for (const part of parts) {
              const { value } = evalExpr(part, { pc, symbols, bits, allowUndefined: false })
              emitted.push((value >> 8) & 0xff, value & 0xff)
            }
            appendBytes(pc, emitted)
            lineMap.push({ addr: pc, length: emitted.length, file, line })
            const preview = emitted.slice(0, 4).map(hex2).join(' ').padEnd(11)
            listing.push(`${hex4(pc)} ${preview} ${String(line).padStart(4)}  ${raw}`)
            pc = (pc + emitted.length) & 0xffff
            break
          }
          case 'DS': {
            const { value } = evalExpr(stmt.argsText, { pc, symbols, bits, allowUndefined: false })
            pc = (pc + value) & 0xffff
            activeSeg = null
            listing.push(`${hex4(pc)}          ${String(line).padStart(4)}  ${raw}`)
            break
          }
          case 'END':
            ended = true
            listing.push(`${hex4(pc)}          ${String(line).padStart(4)}  ${raw}`)
            break
          default:
            listing.push(`              ${String(line).padStart(4)}  ${raw}`)
            break
        }
        continue
      }

      const ops = splitOperands(stmt.argsText).map(classifyOperand)
      const emitted = encodeInstruction(stmt.op, ops, { pc, symbols, bits, allowUndefined: false })
      appendBytes(pc, emitted)
      lineMap.push({ addr: pc, length: emitted.length, file, line })
      const preview = emitted.map(hex2).join(' ').padEnd(11)
      listing.push(`${hex4(pc)} ${preview} ${String(line).padStart(4)}  ${raw}`)
      pc = (pc + emitted.length) & 0xffff
    } catch (err) {
      // Avoid double-reporting the exact same line error already recorded in pass 1
      if (!diagnostics.some((d) => d.line === line && d.message === err.message)) {
        diagnostics.push({ severity: 'error', file, line, message: err.message })
      }
      listing.push(`${hex4(pc)} ERR         ${String(line).padStart(4)}  ${raw}`)
    }
  }

  const ok = !diagnostics.some((d) => d.severity === 'error')
  const segments = rawSegments.map((s) => ({ addr: s.addr, bytes: Uint8Array.from(s.bytes) }))
  let maxAddr = -1
  for (const seg of segments) {
    const end = seg.addr + seg.bytes.length - 1
    if (end > maxAddr) maxAddr = end
  }
  const bytes = maxAddr >= 0 ? new Uint8Array(maxAddr + 1) : new Uint8Array(0)
  bytes.fill(0xff)
  for (const seg of segments) bytes.set(seg.bytes, seg.addr)

  const hex = ok ? encodeIntelHex(segments, { recordBytes: options.recordBytes ?? 16 }) : ''
  const userSymbols = {}
  for (const [k, v] of symbols.entries()) {
    if (!hasNoMod51 && k in STANDARD_SFRS && STANDARD_SFRS[k] === v) continue
    userSymbols[k] = v
  }
  for (const [k, v] of bits.entries()) {
    if (!hasNoMod51 && k in STANDARD_BITS && STANDARD_BITS[k] === v) continue
    userSymbols[k] = v
  }

  return {
    ok,
    diagnostics,
    bytes,
    segments,
    symbols: userSymbols,
    lineMap,
    listing: listing.join('\n'),
    hex,
  }
}
