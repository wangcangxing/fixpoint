/**
 * Clean-room C51 Preprocessor.
 *
 * Supports:
 * - `//` and block comment stripping (preserving newlines and string/char literals)
 * - Backslash line continuations (keeping output line numbers aligned via lineMap)
 * - `#include <...>` and `#include "..."` via `includeDirs` and `builtinHeaders`
 * - Object-like and function-like `#define` (with nested expansion / recursion guard)
 * - `#undef`
 * - `#ifdef`, `#ifndef`, `#if`, `#elif`, `#else`, `#endif`
 *   (with `defined(...)` / `defined NAME` and BigInt integer expression evaluation)
 * - `#error`, `#warning`, `#pragma`
 *
 * Zero external dependencies (Node.js built-ins `node:fs` and `node:path` only).
 *
 * @module fp51/c51-preproc
 */
import fs from 'node:fs'
import path from 'node:path'
import { BUILTIN_HEADERS, getBuiltinHeader } from './headers.mjs'

const MAX_INCLUDE_DEPTH = 32
const MAX_MACRO_DEPTH = 32

const isIdentStart = (ch) =>
  (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_'
const isIdentPart = (ch) =>
  isIdentStart(ch) || (ch >= '0' && ch <= '9')
const isSpace = (ch) => ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v'

/**
 * Strip `//` and `/* *\/` comments while keeping exact `\n` count and leaving
 * string/character literals intact. Normalizes CRLF/CR to LF.
 * @param {string} raw
 * @returns {string}
 */
function stripComments(raw) {
  const src = String(raw ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  let out = ''
  let i = 0
  const n = src.length
  while (i < n) {
    const ch = src[i]
    const next = i + 1 < n ? src[i + 1] : ''
    if (ch === '"' || ch === "'") {
      const quote = ch
      out += ch
      i += 1
      while (i < n) {
        const c = src[i]
        out += c
        i += 1
        if (c === '\\' && i < n) {
          out += src[i]
          i += 1
          continue
        }
        if (c === quote) break
      }
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < n && src[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      let newlines = 0
      while (i < n) {
        if (src[i] === '*' && i + 1 < n && src[i + 1] === '/') {
          i += 2
          break
        }
        if (src[i] === '\n') newlines += 1
        i += 1
      }
      out += newlines > 0 ? ' ' + '\n'.repeat(newlines) : ' '
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/**
 * Parse physical lines into logical lines honoring trailing `\` continuations.
 * Each logical line records `{ text, line, extraLines }` where `extraLines` is
 * the number of continuation lines folded into it (emitted as blank lines to keep 1:1 numbering).
 * @param {string} src
 * @returns {Array<{ text: string, line: number, extraLines: number }>}
 */
function joinContinuations(src) {
  const physical = src.split('\n')
  const logical = []
  let i = 0
  while (i < physical.length) {
    const startLine = i + 1
    let text = physical[i]
    let extraLines = 0
    while (text.endsWith('\\') && i + 1 < physical.length) {
      text = text.slice(0, -1) + physical[i + 1]
      i += 1
      extraLines += 1
    }
    logical.push({ text, line: startLine, extraLines })
    i += 1
  }
  return logical
}

/**
 * Tokenize a macro body / expression line into minimal chunks for safe macro expansion.
 * Preserves whitespace, string/char literals, identifiers, numbers, and punctuators.
 * @param {string} text
 * @returns {Array<{ kind: 'id' | 'str' | 'num' | 'ws' | 'punct', text: string }>}
 */
function scanTextTokens(text) {
  const tokens = []
  let i = 0
  const n = text.length
  while (i < n) {
    const ch = text[i]
    if (isSpace(ch)) {
      let j = i + 1
      while (j < n && isSpace(text[j])) j += 1
      tokens.push({ kind: 'ws', text: text.slice(i, j) })
      i = j
      continue
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      let j = i + 1
      while (j < n) {
        if (text[j] === '\\' && j + 1 < n) {
          j += 2
          continue
        }
        if (text[j] === quote) {
          j += 1
          break
        }
        j += 1
      }
      tokens.push({ kind: 'str', text: text.slice(i, j) })
      i = j
      continue
    }
    if (isIdentStart(ch)) {
      let j = i + 1
      while (j < n && isIdentPart(text[j])) j += 1
      tokens.push({ kind: 'id', text: text.slice(i, j) })
      i = j
      continue
    }
    if (ch >= '0' && ch <= '9') {
      let j = i + 1
      while (j < n && (isIdentPart(text[j]) || text[j] === '.')) j += 1
      tokens.push({ kind: 'num', text: text.slice(i, j) })
      i = j
      continue
    }
    tokens.push({ kind: 'punct', text: ch })
    i += 1
  }
  return tokens
}

/**
 * Parse a character literal text (e.g. `'A'`, `'\n'`, `'\x41'`) into its byte/code value.
 * @param {string} raw
 * @returns {number}
 */
function decodeCharLiteral(raw) {
  const inner = raw.slice(1, raw.endsWith("'") ? -1 : raw.length)
  if (inner.length === 0) return 0
  if (inner[0] !== '\\') return inner.codePointAt(0) ?? 0
  const esc = inner[1]
  switch (esc) {
    case 'n': return 10
    case 'r': return 13
    case 't': return 9
    case '0': return 0
    case 'a': return 7
    case 'b': return 8
    case 'f': return 12
    case 'v': return 11
    case '\\': return 92
    case "'": return 39
    case '"': return 34
    case 'x':
    case 'X': {
      const m = /^([0-9a-fA-F]+)/.exec(inner.slice(2))
      return m ? parseInt(m[1], 16) : 0
    }
    default: {
      if (esc >= '0' && esc <= '7') {
        const m = /^([0-7]{1,3})/.exec(inner.slice(1))
        return m ? parseInt(m[1], 8) : 0
      }
      return esc ? esc.codePointAt(0) ?? 0 : 0
    }
  }
}

/**
 * Parse a C preprocessor integer literal into a BigInt.
 * @param {string} raw
 * @returns {bigint}
 */
function parsePpInt(raw) {
  const clean = raw.replace(/[uUlL]+$/g, '')
  if (/^0[xX][0-9a-fA-F]+$/.test(clean)) return BigInt(clean)
  if (/^0[bB][01]+$/.test(clean)) return BigInt(clean)
  if (/^0[0-7]+$/.test(clean)) return BigInt(`0o${clean.slice(1)}`)
  if (/^[0-9]+$/.test(clean)) return BigInt(clean)
  throw new Error(`Invalid integer constant in #if: ${raw}`)
}

/**
 * Expand macros in `text` using blue-paint hide-sets so self-referential and
 * mutually recursive macros terminate cleanly without stack overflow.
 * @param {string} text
 * @param {Map<string, { params: string[] | null, variadic: boolean, body: string }>} macros
 * @param {Set<string>} [hideSet]
 * @param {number} [depth]
 * @param {{ onError?: (msg: string) => void }} [hooks]
 * @returns {string}
 */
function expandMacros(text, macros, hideSet = new Set(), depth = 0, hooks = {}) {
  if (!text || macros.size === 0) return text
  if (depth >= MAX_MACRO_DEPTH) {
    hooks.onError?.(`Macro expansion nesting exceeded limit (${MAX_MACRO_DEPTH})`)
    return text
  }

  const rawTokens = scanTextTokens(text)
  const items = rawTokens.map((t) => ({ kind: t.kind, text: t.text, hide: hideSet }))
  const out = []
  let i = 0

  while (i < items.length) {
    const tok = items[i]
    if (tok.kind !== 'id') {
      out.push(tok.text)
      i += 1
      continue
    }
    const macro = macros.get(tok.text)
    if (!macro || tok.hide.has(tok.text)) {
      out.push(tok.text)
      i += 1
      continue
    }

    if (macro.params === null) {
      // Object-like macro
      const nextHide = new Set(tok.hide)
      nextHide.add(tok.text)
      const expanded = expandMacros(macro.body, macros, nextHide, depth + 1, hooks)
      const repTokens = scanTextTokens(expanded).map((t) => ({
        kind: t.kind,
        text: t.text,
        hide: nextHide,
      }))
      items.splice(i, 1, ...repTokens)
      continue
    }

    // Function-like macro: skip optional whitespace before '('
    let j = i + 1
    while (j < items.length && items[j].kind === 'ws') j += 1
    if (j >= items.length || items[j].text !== '(') {
      out.push(tok.text)
      i += 1
      continue
    }

    // Collect arguments respecting nested parentheses
    const args = []
    let cur = ''
    let parenDepth = 1
    let k = j + 1
    let closed = false
    while (k < items.length) {
      const t = items[k]
      if (t.text === '(') {
        parenDepth += 1
        cur += t.text
      } else if (t.text === ')') {
        parenDepth -= 1
        if (parenDepth === 0) {
          closed = true
          k += 1
          break
        }
        cur += t.text
      } else if (t.text === ',' && parenDepth === 1) {
        args.push(cur.trim())
        cur = ''
      } else {
        cur += t.text
      }
      k += 1
    }
    if (!closed) {
      hooks.onError?.(`Unterminated invocation of macro '${tok.text}'`)
      out.push(tok.text)
      i += 1
      continue
    }
    if (args.length > 0 || cur.trim().length > 0 || macro.params.length > 0) {
      args.push(cur.trim())
    }

    const expected = macro.params.length
    if (!macro.variadic && args.length !== expected) {
      if (!(expected === 0 && args.length === 1 && args[0] === '')) {
        hooks.onError?.(
          `Macro '${tok.text}' expects ${expected} argument(s), got ${args.length}`,
        )
      }
    } else if (macro.variadic && args.length < expected) {
      hooks.onError?.(
        `Macro '${tok.text}' expects at least ${expected} argument(s), got ${args.length}`,
      )
    }

    const expandedArgs = args.map((arg) => expandMacros(arg, macros, tok.hide, depth + 1, hooks))
    const paramMap = new Map()
    for (let p = 0; p < expected; p += 1) {
      paramMap.set(macro.params[p], expandedArgs[p] ?? '')
    }
    if (macro.variadic) {
      paramMap.set('__VA_ARGS__', expandedArgs.slice(expected).join(', '))
    }

    // Substitute parameters into macro body (strings untouched)
    const bodyTokens = scanTextTokens(macro.body)
    let substituted = ''
    for (const bt of bodyTokens) {
      if (bt.kind === 'id' && paramMap.has(bt.text)) {
        substituted += paramMap.get(bt.text)
      } else {
        substituted += bt.text
      }
    }

    const nextHide = new Set(tok.hide)
    nextHide.add(tok.text)
    const expanded = expandMacros(substituted, macros, nextHide, depth + 1, hooks)
    const repTokens = scanTextTokens(expanded).map((t) => ({
      kind: t.kind,
      text: t.text,
      hide: nextHide,
    }))
    items.splice(i, k - i, ...repTokens)
  }

  return out.join('')
}

/**
 * Evaluate a `#if` / `#elif` constant expression without using `eval`.
 * Resolves `defined(X)` and `defined X` before expanding macros.
 * @param {string} rawExpr
 * @param {Map<string, { params: string[] | null, variadic: boolean, body: string }>} macros
 * @param {(msg: string) => void} onError
 * @returns {boolean}
 */
function evalIfExpr(rawExpr, macros, onError) {
  // Replace defined(NAME) and defined NAME before expanding macros
  const withDefined = rawExpr
    .replace(/\bdefined\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/g, (_, name) =>
      macros.has(name) ? '1' : '0',
    )
    .replace(/\bdefined\s+([A-Za-z_][A-Za-z0-9_]*)\b/g, (_, name) =>
      macros.has(name) ? '1' : '0',
    )

  const expanded = expandMacros(withDefined, macros, new Set(), 0, { onError })

  // Lex expression into BigInt-friendly tokens
  const toks = []
  let i = 0
  const n = expanded.length
  while (i < n) {
    const ch = expanded[i]
    if (isSpace(ch)) {
      i += 1
      continue
    }
    if (ch === "'") {
      let j = i + 1
      while (j < n) {
        if (expanded[j] === '\\' && j + 1 < n) {
          j += 2
          continue
        }
        if (expanded[j] === "'") {
          j += 1
          break
        }
        j += 1
      }
      toks.push({ kind: 'num', value: BigInt(decodeCharLiteral(expanded.slice(i, j))) })
      i = j
      continue
    }
    if (ch >= '0' && ch <= '9') {
      let j = i + 1
      while (j < n && isIdentPart(expanded[j])) j += 1
      toks.push({ kind: 'num', value: parsePpInt(expanded.slice(i, j)) })
      i = j
      continue
    }
    if (isIdentStart(ch)) {
      let j = i + 1
      while (j < n && isIdentPart(expanded[j])) j += 1
      // Per C standard, undefined identifiers in #if evaluate to 0
      toks.push({ kind: 'num', value: 0n })
      i = j
      continue
    }
    const two = expanded.slice(i, i + 2)
    if (['<<', '>>', '<=', '>=', '==', '!=', '&&', '||'].includes(two)) {
      toks.push({ kind: 'op', text: two })
      i += 2
      continue
    }
    toks.push({ kind: 'op', text: ch })
    i += 1
  }

  let pos = 0
  const peek = () => (pos < toks.length ? toks[pos] : null)
  const consume = () => toks[pos++]
  const matchOp = (...ops) => {
    const t = peek()
    if (t && t.kind === 'op' && ops.includes(t.text)) {
      pos += 1
      return t.text
    }
    return null
  }

  const parseUnary = (skip = false) => {
    const op = matchOp('+', '-', '!', '~')
    if (!op) return parsePrimary(skip)
    const v = parseUnary(skip)
    if (skip) return 0n
    if (op === '+') return v
    if (op === '-') return -v
    if (op === '!') return v === 0n ? 1n : 0n
    return ~v
  }

  const parsePrimary = (skip = false) => {
    const t = peek()
    if (!t) throw new Error('Expected expression in #if directive')
    if (t.kind === 'num') {
      consume()
      return skip ? 0n : t.value
    }
    if (t.kind === 'op' && t.text === '(') {
      consume()
      const v = parseComma(skip)
      if (!matchOp(')')) throw new Error("Expected ')' in #if expression")
      return v
    }
    throw new Error(`Unexpected token '${t.text}' in #if expression`)
  }

  const parseMul = (skip = false) => {
    let left = parseUnary(skip)
    let op
    while ((op = matchOp('*', '/', '%'))) {
      const right = parseUnary(skip)
      if (skip) continue
      if (op === '*') left *= right
      else if (right === 0n) {
        throw new Error('Division by zero in #if expression')
      } else if (op === '/') left /= right
      else left %= right
    }
    return left
  }

  const parseAdd = (skip = false) => {
    let left = parseMul(skip)
    let op
    while ((op = matchOp('+', '-'))) {
      const right = parseMul(skip)
      if (!skip) left = op === '+' ? left + right : left - right
    }
    return left
  }

  const parseShift = (skip = false) => {
    let left = parseAdd(skip)
    let op
    while ((op = matchOp('<<', '>>'))) {
      const right = parseAdd(skip)
      if (!skip) left = op === '<<' ? left << right : left >> right
    }
    return left
  }

  const parseRel = (skip = false) => {
    let left = parseShift(skip)
    let op
    while ((op = matchOp('<', '<=', '>', '>='))) {
      const right = parseShift(skip)
      if (skip) continue
      if (op === '<') left = left < right ? 1n : 0n
      else if (op === '<=') left = left <= right ? 1n : 0n
      else if (op === '>') left = left > right ? 1n : 0n
      else left = left >= right ? 1n : 0n
    }
    return left
  }

  const parseEq = (skip = false) => {
    let left = parseRel(skip)
    let op
    while ((op = matchOp('==', '!='))) {
      const right = parseRel(skip)
      if (!skip) {
        left = op === '==' ? (left === right ? 1n : 0n) : (left !== right ? 1n : 0n)
      }
    }
    return left
  }

  const parseBitAnd = (skip = false) => {
    let left = parseEq(skip)
    while (matchOp('&')) {
      const right = parseEq(skip)
      if (!skip) left &= right
    }
    return left
  }

  const parseBitXor = (skip = false) => {
    let left = parseBitAnd(skip)
    while (matchOp('^')) {
      const right = parseBitAnd(skip)
      if (!skip) left ^= right
    }
    return left
  }

  const parseBitOr = (skip = false) => {
    let left = parseBitXor(skip)
    while (matchOp('|')) {
      const right = parseBitXor(skip)
      if (!skip) left |= right
    }
    return left
  }

  const parseLogAnd = (skip = false) => {
    let left = parseBitOr(skip)
    while (matchOp('&&')) {
      const right = parseBitOr(skip || left === 0n)
      if (!skip) left = left !== 0n && right !== 0n ? 1n : 0n
    }
    return left
  }

  const parseLogOr = (skip = false) => {
    let left = parseLogAnd(skip)
    while (matchOp('||')) {
      const right = parseLogAnd(skip || left !== 0n)
      if (!skip) left = left !== 0n || right !== 0n ? 1n : 0n
    }
    return left
  }

  const parseCond = (skip = false) => {
    const test = parseLogOr(skip)
    if (matchOp('?')) {
      const whenTrue = parseComma(skip || test === 0n)
      if (!matchOp(':')) throw new Error("Expected ':' in ternary #if expression")
      const whenFalse = parseCond(skip || test !== 0n)
      return skip ? 0n : test !== 0n ? whenTrue : whenFalse
    }
    return test
  }

  const parseComma = (skip = false) => {
    let v = parseCond(skip)
    while (matchOp(',')) v = parseCond(skip)
    return v
  }

  if (toks.length === 0) {
    throw new Error('Empty #if expression')
  }
  const result = parseComma()
  if (pos < toks.length) {
    throw new Error(`Unexpected trailing token '${toks[pos].text}' in #if expression`)
  }
  return result !== 0n
}

/**
 * Resolve an `#include` header from `includeDirs`, the current file's directory
 * (for quoted includes), and `builtinHeaders`.
 * @param {string} headerName
 * @param {boolean} isQuoted
 * @param {string} currentFile
 * @param {string[]} includeDirs
 * @param {Record<string, string> | Map<string, string>} builtinHeaders
 * @returns {{ file: string, content: string } | null}
 */
function resolveInclude(headerName, isQuoted, currentFile, includeDirs, builtinHeaders) {
  const dirs = []
  if (isQuoted && currentFile && !currentFile.startsWith('<')) {
    const dir = path.dirname(currentFile)
    if (dir) dirs.push(dir)
  }
  for (const d of includeDirs) {
    if (d) dirs.push(d)
  }

  for (const dir of dirs) {
    const candidate = path.resolve(dir, headerName)
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { file: candidate, content: fs.readFileSync(candidate, 'utf8') }
      }
    } catch {
      // Ignore unreadable directories and continue searching
    }
  }

  const builtin = getBuiltinHeader(headerName, builtinHeaders)
  if (builtin !== null) {
    return { file: `<${headerName.toLowerCase()}>`, content: builtin }
  }
  return null
}

/**
 * Parse the parameter list and body of a `#define` directive.
 * @param {string} rest
 * @returns {{ name: string, macro: { params: string[] | null, variadic: boolean, body: string } } | { error: string }}
 */
function parseDefineDirective(rest) {
  const m = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(rest)
  if (!m) return { error: 'Expected macro name after #define' }
  const name = m[1]
  const after = rest.slice(name.length)

  // Function-like macro requires '(' immediately after name (no whitespace)
  if (after.startsWith('(')) {
    const closeIdx = after.indexOf(')')
    if (closeIdx === -1) return { error: `Unterminated parameter list for macro '${name}'` }
    const rawParams = after.slice(1, closeIdx).trim()
    const body = after.slice(closeIdx + 1).trim()
    const params = []
    let variadic = false
    if (rawParams.length > 0) {
      const parts = rawParams.split(',').map((p) => p.trim())
      for (let i = 0; i < parts.length; i += 1) {
        const p = parts[i]
        if (p === '...') {
          if (i !== parts.length - 1) {
            return { error: `'...' must be the last parameter in macro '${name}'` }
          }
          variadic = true
        } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(p)) {
          params.push(p)
        } else {
          return { error: `Invalid parameter '${p}' in macro '${name}'` }
        }
      }
    }
    return { name, macro: { params, variadic, body } }
  }

  return { name, macro: { params: null, variadic: false, body: after.trim() } }
}

/**
 * Preprocess C51 source code.
 *
 * @param {string} source
 * @param {{
 *   file?: string,
 *   includeDirs?: string[],
 *   builtinHeaders?: Record<string, string> | Map<string, string>,
 *   defines?: Record<string, string | number | boolean | null | undefined> | Map<string, string | number | boolean | null | undefined>,
 * }} [options]
 * @returns {{
 *   ok: boolean,
 *   source: string,
 *   diagnostics: Array<{ severity: 'error' | 'warning', file: string, line: number, column: number, message: string }>,
 *   lineMap: Array<{ file: string, line: number }>,
 * }}
 */
export function preprocessC51(source, options = {}) {
  const rootFile = options.file || '<input>'
  const includeDirs = Array.isArray(options.includeDirs) ? options.includeDirs : []
  const builtinHeaders =
    options.builtinHeaders !== undefined ? options.builtinHeaders : BUILTIN_HEADERS

  /** @type {Map<string, { params: string[] | null, variadic: boolean, body: string }>} */
  const macros = new Map()
  if (options.defines instanceof Map) {
    for (const [k, v] of options.defines.entries()) {
      if (v === false || v === null || v === undefined) continue
      macros.set(k, { params: null, variadic: false, body: v === true ? '1' : String(v) })
    }
  } else if (options.defines && typeof options.defines === 'object') {
    for (const [k, v] of Object.entries(options.defines)) {
      if (v === false || v === null || v === undefined) continue
      macros.set(k, { params: null, variadic: false, body: v === true ? '1' : String(v) })
    }
  }

  /** @type {Array<{ severity: 'error' | 'warning', file: string, line: number, column: number, message: string }>} */
  const diagnostics = []
  /** @type {string[]} */
  const outLines = []
  /** @type {Array<{ file: string, line: number }>} */
  const lineMap = []

  const emitLine = (text, file, line) => {
    outLines.push(text)
    lineMap.push({ file, line })
  }

  const pushDiag = (severity, file, line, message, column = 1) => {
    diagnostics.push({ severity, file, line, column, message })
  }

  /**
   * Process one file/buffer recursively into `outLines` and `lineMap`.
   * @param {string} rawText
   * @param {string} file
   * @param {number} depth
   */
  const processFile = (rawText, file, depth) => {
    const stripped = stripComments(rawText)
    const logicalLines = joinContinuations(stripped)
    /** @type {Array<{ parentActive: boolean, taken: boolean, active: boolean, seenElse: boolean, line: number }>} */
    const condStack = []
    const isActive = () => condStack.length === 0 || condStack[condStack.length - 1].active

    for (const entry of logicalLines) {
      const { text, line, extraLines } = entry
      const emitBlankExtras = () => {
        for (let e = 1; e <= extraLines; e += 1) {
          emitLine('', file, line + e)
        }
      }

      const trimmed = text.trimStart()
      if (trimmed.startsWith('#')) {
        const afterHash = trimmed.slice(1).trimStart()
        if (!afterHash) {
          emitLine('', file, line)
          emitBlankExtras()
          continue
        }
        const dm = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+(.*))?$/.exec(afterHash)
        if (!dm) {
          if (isActive()) pushDiag('error', file, line, `Invalid preprocessor directive: ${trimmed}`)
          emitLine('', file, line)
          emitBlankExtras()
          continue
        }
        const dir = dm[1]
        const rest = (dm[2] ?? '').trim()

        // Conditional directives are handled even when inactive
        if (dir === 'ifdef' || dir === 'ifndef') {
          const parentActive = isActive()
          let cond = false
          if (parentActive) {
            const nameMatch = /^([A-Za-z_][A-Za-z0-9_]*)$/.exec(rest)
            if (!nameMatch) {
              pushDiag('error', file, line, `Expected identifier after #${dir}`)
            } else {
              cond = dir === 'ifdef' ? macros.has(nameMatch[1]) : !macros.has(nameMatch[1])
            }
          }
          condStack.push({ parentActive, taken: cond, active: parentActive && cond, seenElse: false, line })
          emitLine('', file, line)
          emitBlankExtras()
          continue
        }

        if (dir === 'if') {
          const parentActive = isActive()
          let cond = false
          if (parentActive) {
            try {
              cond = evalIfExpr(rest, macros, (msg) => pushDiag('error', file, line, msg))
            } catch (err) {
              pushDiag('error', file, line, err.message)
            }
          }
          condStack.push({ parentActive, taken: cond, active: parentActive && cond, seenElse: false, line })
          emitLine('', file, line)
          emitBlankExtras()
          continue
        }

        if (dir === 'elif') {
          if (condStack.length === 0) {
            pushDiag('error', file, line, '#elif without matching #if')
          } else {
            const top = condStack[condStack.length - 1]
            if (top.seenElse) {
              pushDiag('error', file, line, '#elif after #else')
              top.active = false
            } else if (!top.parentActive || top.taken) {
              top.active = false
            } else {
              try {
                const cond = evalIfExpr(rest, macros, (msg) => pushDiag('error', file, line, msg))
                top.active = cond
                top.taken = cond
              } catch (err) {
                pushDiag('error', file, line, err.message)
                top.active = false
              }
            }
          }
          emitLine('', file, line)
          emitBlankExtras()
          continue
        }

        if (dir === 'else') {
          if (condStack.length === 0) {
            pushDiag('error', file, line, '#else without matching #if')
          } else {
            const top = condStack[condStack.length - 1]
            if (top.seenElse) {
              pushDiag('error', file, line, 'Duplicate #else directive')
              top.active = false
            } else {
              top.seenElse = true
              top.active = top.parentActive && !top.taken
              top.taken = true
            }
          }
          emitLine('', file, line)
          emitBlankExtras()
          continue
        }

        if (dir === 'endif') {
          if (condStack.length === 0) {
            pushDiag('error', file, line, '#endif without matching #if')
          } else {
            condStack.pop()
          }
          emitLine('', file, line)
          emitBlankExtras()
          continue
        }

        // All remaining directives are skipped while inside a false branch
        if (!isActive()) {
          emitLine('', file, line)
          emitBlankExtras()
          continue
        }

        if (dir === 'define') {
          const parsed = parseDefineDirective(rest)
          if ('error' in parsed) {
            pushDiag('error', file, line, parsed.error)
          } else {
            macros.set(parsed.name, parsed.macro)
          }
          emitLine('', file, line)
          emitBlankExtras()
          continue
        }

        if (dir === 'undef') {
          const nameMatch = /^([A-Za-z_][A-Za-z0-9_]*)$/.exec(rest)
          if (!nameMatch) {
            pushDiag('error', file, line, 'Expected identifier after #undef')
          } else {
            macros.delete(nameMatch[1])
          }
          emitLine('', file, line)
          emitBlankExtras()
          continue
        }

        if (dir === 'include') {
          const expandedInc = expandMacros(rest, macros, new Set(), 0, {
            onError: (msg) => pushDiag('error', file, line, msg),
          }).trim()
          const incMatch = /^<([^>]+)>$/.exec(expandedInc) || /^"([^"]+)"$/.exec(expandedInc)
          if (!incMatch) {
            pushDiag('error', file, line, `Invalid #include directive: ${rest}`)
            emitLine('', file, line)
            emitBlankExtras()
            continue
          }
          if (depth >= MAX_INCLUDE_DEPTH) {
            pushDiag('error', file, line, `Include nesting exceeded limit (${MAX_INCLUDE_DEPTH})`)
            emitLine('', file, line)
            emitBlankExtras()
            continue
          }
          const isQuoted = expandedInc.startsWith('"')
          const resolved = resolveInclude(incMatch[1], isQuoted, file, includeDirs, builtinHeaders)
          if (!resolved) {
            pushDiag('error', file, line, `Header not found: ${expandedInc}`)
            emitLine('', file, line)
            emitBlankExtras()
            continue
          }
          processFile(resolved.content, resolved.file, depth + 1)
          emitBlankExtras()
          continue
        }

        if (dir === 'error') {
          pushDiag('error', file, line, rest || '#error directive')
          emitLine('', file, line)
          emitBlankExtras()
          continue
        }

        if (dir === 'warning') {
          pushDiag('warning', file, line, rest || '#warning directive')
          emitLine('', file, line)
          emitBlankExtras()
          continue
        }

        if (dir === 'pragma') {
          emitLine('', file, line)
          emitBlankExtras()
          continue
        }

        pushDiag('error', file, line, `Unknown preprocessor directive '#${dir}'`)
        emitLine('', file, line)
        emitBlankExtras()
        continue
      }

      if (!isActive()) {
        emitLine('', file, line)
        emitBlankExtras()
        continue
      }

      const expanded = expandMacros(text, macros, new Set(), 0, {
        onError: (msg) => pushDiag('error', file, line, msg),
      })
      emitLine(expanded, file, line)
      emitBlankExtras()
    }

    for (const unclosed of condStack) {
      pushDiag('error', file, unclosed.line, 'Unterminated conditional directive')
    }
  }

  processFile(String(source ?? ''), rootFile, 0)

  return {
    ok: diagnostics.every((d) => d.severity !== 'error'),
    source: outLines.join('\n'),
    diagnostics,
    lineMap,
  }
}
