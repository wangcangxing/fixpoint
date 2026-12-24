/**
 * Clean-room C51 Lexer and Recursive-Descent Parser.
 *
 * Produces a plain JSON-serializable AST covering practical 8051 C51 programs:
 * - C51 extensions: `sfr`, `sbit` (incl. `P1^0` and `0x90`), `bit`,
 *   memory qualifiers (`code`, `data`, `idata`, `xdata`, `pdata`, `bdata`),
 *   `interrupt N`, `using N`, `reentrant`.
 * - Types: `void`, `char`, `short`, `int`, `long`, `signed`, `unsigned`, `bit`,
 *   `const`, `volatile`, `static`, `extern`, `struct`, `typedef`, pointers, 1D arrays.
 * - Declarations: globals/locals (with scalar or brace initializers), function prototypes & defs.
 * - Statements: compound, if/else, while, do/while, for, switch/case/default,
 *   return, break, continue, empty, expression.
 * - Expressions: full C precedence from comma to primary, incl. casts and `sizeof`.
 *
 * Zero external dependencies.
 *
 * @module fp51/c51-parser
 */

const KEYWORDS = new Set([
  'void', 'char', 'short', 'int', 'long', 'signed', 'unsigned',
  'bit', 'sfr', 'sbit',
  'code', 'data', 'idata', 'xdata', 'pdata', 'bdata',
  'const', 'volatile', 'static', 'extern', 'typedef',
  'struct',
  'interrupt', 'using', 'reentrant',
  'if', 'else', 'while', 'do', 'for', 'switch', 'case', 'default',
  'return', 'break', 'continue', 'sizeof',
])

const MEMORY_QUALIFIERS = new Set(['code', 'data', 'idata', 'xdata', 'pdata', 'bdata'])
const STORAGE_CLASSES = new Set(['static', 'extern', 'typedef'])
const BASE_TYPES = new Set(['void', 'char', 'short', 'int', 'long', 'bit'])
const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>='])

const THREE_CHAR_OPS = new Set(['<<=', '>>='])
const TWO_CHAR_OPS = new Set([
  '++', '--', '->', '<<', '>>', '<=', '>=', '==', '!=', '&&', '||',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
])
const ONE_CHAR_PUNCT = new Set([
  '(', ')', '{', '}', '[', ']', ';', ',', '.', ':', '?',
  '+', '-', '*', '/', '%', '&', '|', '^', '~', '!', '<', '>', '=',
])

const isIdentStart = (ch) =>
  (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_'
const isIdentPart = (ch) =>
  isIdentStart(ch) || (ch >= '0' && ch <= '9')

/**
 * Decode C escape sequence starting at index `i` (immediately after `\`).
 * @param {string} src
 * @param {number} i
 * @returns {{ char: string, code: number, nextIndex: number }}
 */
function readEscape(src, i) {
  const ch = src[i]
  if (ch === undefined) return { char: '', code: 0, nextIndex: i }
  switch (ch) {
    case 'n': return { char: '\n', code: 10, nextIndex: i + 1 }
    case 'r': return { char: '\r', code: 13, nextIndex: i + 1 }
    case 't': return { char: '\t', code: 9, nextIndex: i + 1 }
    case 'a': return { char: '\x07', code: 7, nextIndex: i + 1 }
    case 'b': return { char: '\b', code: 8, nextIndex: i + 1 }
    case 'f': return { char: '\f', code: 12, nextIndex: i + 1 }
    case 'v': return { char: '\v', code: 11, nextIndex: i + 1 }
    case '\\': return { char: '\\', code: 92, nextIndex: i + 1 }
    case "'": return { char: "'", code: 39, nextIndex: i + 1 }
    case '"': return { char: '"', code: 34, nextIndex: i + 1 }
    case '?': return { char: '?', code: 63, nextIndex: i + 1 }
    case 'x':
    case 'X': {
      const m = /^([0-9a-fA-F]+)/.exec(src.slice(i + 1))
      const code = m ? parseInt(m[1], 16) : 0
      return { char: String.fromCharCode(code & 0xff), code, nextIndex: i + 1 + (m ? m[1].length : 0) }
    }
    default: {
      if (ch >= '0' && ch <= '7') {
        const m = /^([0-7]{1,3})/.exec(src.slice(i))
        const code = m ? parseInt(m[1], 8) : 0
        return { char: String.fromCharCode(code & 0xff), code, nextIndex: i + (m ? m[1].length : 0) }
      }
      return { char: ch, code: ch.codePointAt(0) ?? 0, nextIndex: i + 1 }
    }
  }
}

/**
 * Resolve a preprocessed 1-based line number through an optional preprocessor `lineMap`.
 * @param {string} defaultFile
 * @param {Array<{ file: string, line: number }> | null} lineMap
 * @param {number} ppLine
 * @param {number} column
 */
function resolveLoc(defaultFile, lineMap, ppLine, column) {
  if (Array.isArray(lineMap) && ppLine >= 1 && ppLine <= lineMap.length) {
    const mapped = lineMap[ppLine - 1]
    if (mapped && typeof mapped.line === 'number') {
      return { file: mapped.file || defaultFile, line: mapped.line, column }
    }
  }
  return { file: defaultFile, line: ppLine, column }
}

/**
 * Lex preprocessed C51 source into tokens.
 * @param {string} source
 * @param {{ file?: string, lineMap?: Array<{ file: string, line: number }> | null }} [options]
 * @returns {{ tokens: Array<object>, diagnostics: Array<object> }}
 */
export function tokenizeC51(source, options = {}) {
  const defaultFile = options.file || '<input>'
  const lineMap = options.lineMap ?? null
  const src = String(source ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const tokens = []
  const diagnostics = []

  let i = 0
  let line = 1
  let col = 1
  const n = src.length

  const makeLoc = (l, c) => resolveLoc(defaultFile, lineMap, l, c)
  const err = (l, c, message) => {
    const loc = makeLoc(l, c)
    diagnostics.push({ severity: 'error', file: loc.file, line: loc.line, column: loc.column, message })
  }

  while (i < n) {
    const ch = src[i]
    if (ch === '\n') {
      i += 1
      line += 1
      col = 1
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
      i += 1
      col += 1
      continue
    }

    // Also tolerate stray comments if caller invokes parseC51 without preprocessC51
    if (ch === '/' && src[i + 1] === '/') {
      i += 2
      col += 2
      while (i < n && src[i] !== '\n') {
        i += 1
        col += 1
      }
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      const startL = line
      const startC = col
      i += 2
      col += 2
      let closed = false
      while (i < n) {
        if (src[i] === '*' && src[i + 1] === '/') {
          i += 2
          col += 2
          closed = true
          break
        }
        if (src[i] === '\n') {
          i += 1
          line += 1
          col = 1
        } else {
          i += 1
          col += 1
        }
      }
      if (!closed) err(startL, startC, 'Unterminated block comment')
      continue
    }

    const startLine = line
    const startCol = col

    // Identifiers and keywords
    if (isIdentStart(ch)) {
      let j = i + 1
      while (j < n && isIdentPart(src[j])) j += 1
      const text = src.slice(i, j)
      tokens.push({
        kind: KEYWORDS.has(text) ? 'kw' : 'id',
        value: text,
        loc: makeLoc(startLine, startCol),
      })
      col += j - i
      i = j
      continue
    }

    // Integer literals (dec, hex, octal, binary, optional U/L suffixes)
    if (ch >= '0' && ch <= '9') {
      let j = i
      let base = 10
      let digits = ''
      if (ch === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X')) {
        base = 16
        j = i + 2
        while (j < n && /[0-9a-fA-F]/.test(src[j])) j += 1
        digits = src.slice(i + 2, j)
        if (!digits) err(startLine, startCol, `Invalid hexadecimal literal '${src.slice(i, j)}'`)
      } else if (ch === '0' && (src[i + 1] === 'b' || src[i + 1] === 'B')) {
        base = 2
        j = i + 2
        while (j < n && (src[j] === '0' || src[j] === '1')) j += 1
        digits = src.slice(i + 2, j)
        if (!digits) err(startLine, startCol, `Invalid binary literal '${src.slice(i, j)}'`)
      } else if (ch === '0' && src[i + 1] >= '0' && src[i + 1] <= '7') {
        base = 8
        j = i + 1
        while (j < n && src[j] >= '0' && src[j] <= '7') j += 1
        digits = src.slice(i + 1, j)
      } else {
        while (j < n && src[j] >= '0' && src[j] <= '9') j += 1
        digits = src.slice(i, j)
      }
      let suffix = ''
      while (j < n && /[uUlL]/.test(src[j])) {
        suffix += src[j]
        j += 1
      }
      if (j < n && isIdentPart(src[j])) {
        while (j < n && isIdentPart(src[j])) j += 1
        err(startLine, startCol, `Invalid integer literal '${src.slice(i, j)}'`)
      }
      const raw = src.slice(i, j)
      const value = digits ? parseInt(digits, base) : 0
      tokens.push({
        kind: 'int',
        value: Number.isFinite(value) ? value : 0,
        raw,
        base,
        unsigned: /[uU]/.test(suffix),
        long: /[lL]/.test(suffix),
        loc: makeLoc(startLine, startCol),
      })
      col += j - i
      i = j
      continue
    }

    // Character literal
    if (ch === "'") {
      let j = i + 1
      let code = 0
      let closed = false
      if (j < n && src[j] === '\\') {
        const esc = readEscape(src, j + 1)
        code = esc.code
        j = esc.nextIndex
      } else if (j < n && src[j] !== "'" && src[j] !== '\n') {
        code = src.codePointAt(j) ?? 0
        j += 1
      }
      while (j < n && src[j] !== "'" && src[j] !== '\n') {
        // Multi-char literal: keep scanning to closing quote (last char wins in simple int value)
        if (src[j] === '\\') {
          const esc = readEscape(src, j + 1)
          code = esc.code
          j = esc.nextIndex
        } else {
          code = src.codePointAt(j) ?? 0
          j += 1
        }
      }
      if (src[j] === "'") {
        closed = true
        j += 1
      }
      if (!closed) err(startLine, startCol, 'Unterminated character literal')
      tokens.push({
        kind: 'char',
        value: code,
        raw: src.slice(i, j),
        loc: makeLoc(startLine, startCol),
      })
      col += j - i
      i = j
      continue
    }

    // String literal
    if (ch === '"') {
      let j = i + 1
      let val = ''
      let closed = false
      while (j < n && src[j] !== '\n') {
        if (src[j] === '"') {
          closed = true
          j += 1
          break
        }
        if (src[j] === '\\') {
          const esc = readEscape(src, j + 1)
          val += esc.char
          j = esc.nextIndex
          continue
        }
        val += src[j]
        j += 1
      }
      if (!closed) err(startLine, startCol, 'Unterminated string literal')
      tokens.push({
        kind: 'str',
        value: val,
        raw: src.slice(i, j),
        loc: makeLoc(startLine, startCol),
      })
      col += j - i
      i = j
      continue
    }

    // Punctuators / operators
    const three = src.slice(i, i + 3)
    if (THREE_CHAR_OPS.has(three)) {
      tokens.push({ kind: 'punct', value: three, loc: makeLoc(startLine, startCol) })
      i += 3
      col += 3
      continue
    }
    const two = src.slice(i, i + 2)
    if (TWO_CHAR_OPS.has(two)) {
      tokens.push({ kind: 'punct', value: two, loc: makeLoc(startLine, startCol) })
      i += 2
      col += 2
      continue
    }
    if (ONE_CHAR_PUNCT.has(ch)) {
      tokens.push({ kind: 'punct', value: ch, loc: makeLoc(startLine, startCol) })
      i += 1
      col += 1
      continue
    }

    err(startLine, startCol, `Unexpected character '${ch}'`)
    i += 1
    col += 1
  }

  tokens.push({ kind: 'eof', value: '', loc: makeLoc(line, col) })
  return { tokens, diagnostics }
}

function cloneType(t) {
  if (!t || typeof t !== 'object') return t
  if (t.kind === 'primitive') return { ...t }
  if (t.kind === 'pointer') return { ...t, to: cloneType(t.to) }
  if (t.kind === 'array') return { ...t, elementType: cloneType(t.elementType) }
  if (t.kind === 'struct') {
    return {
      ...t,
      members: Array.isArray(t.members)
        ? t.members.map((m) => ({ ...m, memberType: cloneType(m.memberType) }))
        : null,
    }
  }
  return { ...t }
}

/**
 * Evaluate a tiny constant expression for `sfr` / `sbit` addresses or `interrupt` / `using` numbers.
 * @param {object} node
 * @param {Map<string, number>} sfrMap
 * @returns {number | null}
 */
function evalConstInt(node, sfrMap) {
  if (!node) return null
  if (node.type === 'IntLiteral' || node.type === 'CharLiteral') return node.value
  if (node.type === 'Identifier') return sfrMap.has(node.name) ? sfrMap.get(node.name) : null
  if (node.type === 'UnaryExpr' && node.prefix) {
    const v = evalConstInt(node.argument, sfrMap)
    if (v === null) return null
    if (node.operator === '+') return v
    if (node.operator === '-') return -v
    if (node.operator === '~') return ~v
    if (node.operator === '!') return v ? 0 : 1
  }
  if (node.type === 'BinaryExpr') {
    const l = evalConstInt(node.left, sfrMap)
    const r = evalConstInt(node.right, sfrMap)
    if (l === null || r === null) return null
    switch (node.operator) {
      case '+': return l + r
      case '-': return l - r
      case '*': return l * r
      case '/': return r !== 0 ? Math.trunc(l / r) : null
      case '%': return r !== 0 ? l % r : null
      case '<<': return l << r
      case '>>': return l >> r
      case '&': return l & r
      case '|': return l | r
      case '^': return l ^ r
      default: return null
    }
  }
  return null
}

/**
 * Parse preprocessed C51 source into a clean JSON-serializable AST.
 *
 * @param {string} preprocessedSource
 * @param {{ file?: string, lineMap?: Array<{ file: string, line: number }> | null }} [options]
 * @returns {{
 *   ok: boolean,
 *   ast: { type: 'Program', body: Array<object> },
 *   diagnostics: Array<{ severity: 'error' | 'warning', file: string, line: number, column: number, message: string }>,
 * }}
 */
export function parseC51(preprocessedSource, options = {}) {
  const { tokens, diagnostics } = tokenizeC51(preprocessedSource, options)
  let pos = 0

  /** @type {Map<string, object>} */
  const typedefs = new Map()
  /** @type {Map<string, number>} */
  const sfrAddresses = new Map()

  const peek = (offset = 0) => tokens[Math.min(pos + offset, tokens.length - 1)]
  const isEof = () => peek().kind === 'eof'
  const advance = () => {
    const tok = peek()
    if (pos < tokens.length - 1) pos += 1
    return tok
  }
  const checkKw = (kw, offset = 0) => {
    const t = peek(offset)
    return t.kind === 'kw' && t.value === kw
  }
  const checkPunct = (p, offset = 0) => {
    const t = peek(offset)
    return t.kind === 'punct' && t.value === p
  }
  const matchPunct = (p) => {
    if (checkPunct(p)) return advance()
    return null
  }
  const matchKw = (kw) => {
    if (checkKw(kw)) return advance()
    return null
  }

  const pushError = (tok, message) => {
    const loc = (tok ?? peek()).loc
    diagnostics.push({ severity: 'error', file: loc.file, line: loc.line, column: loc.column, message })
  }

  const expectPunct = (p, msg) => {
    const t = matchPunct(p)
    if (t) return t
    pushError(peek(), msg || `Expected '${p}', got '${peek().value || 'EOF'}'`)
    return null
  }

  const expectIdent = (msg) => {
    const t = peek()
    if (t.kind === 'id') return advance()
    pushError(t, msg || `Expected identifier, got '${t.value || 'EOF'}'`)
    return null
  }

  const syncToSemiOrBrace = () => {
    while (!isEof()) {
      if (checkPunct(';')) {
        advance()
        return
      }
      if (checkPunct('}')) return
      advance()
    }
  }

  const isTypeSpecToken = (tok) => {
    if (!tok) return false
    if (tok.kind === 'kw') {
      return (
        BASE_TYPES.has(tok.value) ||
        MEMORY_QUALIFIERS.has(tok.value) ||
        STORAGE_CLASSES.has(tok.value) ||
        tok.value === 'signed' ||
        tok.value === 'unsigned' ||
        tok.value === 'const' ||
        tok.value === 'volatile' ||
        tok.value === 'struct'
      )
    }
    return tok.kind === 'id' && typedefs.has(tok.value)
  }

  /**
   * Parse declaration specifiers into `{ baseType, storage, memory, isConst, isVolatile, structDecl }`.
   * Returns `null` if no type specifier starts at the current token.
   */
  const parseDeclSpecifiers = (allowStorage = true) => {
    if (!isTypeSpecToken(peek())) return null
    let storage = null
    let memory = null
    let isConst = false
    let isVolatile = false
    let isSigned = false
    let isUnsigned = false
    let baseName = null
    let structType = null
    let structDecl = null
    let typedefType = null
    const startLoc = peek().loc

    while (!isEof()) {
      const t = peek()
      if (t.kind === 'kw') {
        if (allowStorage && STORAGE_CLASSES.has(t.value)) {
          storage = t.value
          advance()
          continue
        }
        if (MEMORY_QUALIFIERS.has(t.value)) {
          memory = t.value
          advance()
          continue
        }
        if (t.value === 'const') {
          isConst = true
          advance()
          continue
        }
        if (t.value === 'volatile') {
          isVolatile = true
          advance()
          continue
        }
        if (t.value === 'signed') {
          isSigned = true
          advance()
          continue
        }
        if (t.value === 'unsigned') {
          isUnsigned = true
          advance()
          continue
        }
        if (BASE_TYPES.has(t.value)) {
          // Allow combinations like `long int`, `short int`
          if (baseName === 'long' && t.value === 'int') {
            advance()
            continue
          }
          if (baseName === 'short' && t.value === 'int') {
            advance()
            continue
          }
          if (baseName === 'int' && (t.value === 'long' || t.value === 'short')) {
            baseName = t.value
            advance()
            continue
          }
          baseName = t.value
          advance()
          continue
        }
        if (t.value === 'struct') {
          const parsed = parseStructSpecifier()
          structType = parsed.structType
          structDecl = parsed.structDecl
          continue
        }
      }
      if (t.kind === 'id' && !baseName && !structType && !typedefType && typedefs.has(t.value)) {
        typedefType = cloneType(typedefs.get(t.value))
        advance()
        continue
      }
      break
    }

    let baseType
    if (structType) {
      baseType = {
        ...structType,
        isConst: structType.isConst || isConst,
        isVolatile: structType.isVolatile || isVolatile,
        memory: memory ?? structType.memory ?? null,
        storage: storage ?? null,
      }
    } else if (typedefType) {
      baseType = {
        ...typedefType,
        isConst: Boolean(typedefType.isConst) || isConst,
        isVolatile: Boolean(typedefType.isVolatile) || isVolatile,
        memory: memory ?? typedefType.memory ?? null,
        storage: storage ?? null,
      }
    } else {
      if (!baseName) {
        if (isSigned || isUnsigned) {
          baseName = 'int'
        } else {
          pushError(peek(), 'Missing type specifier in declaration')
          baseName = 'int'
        }
      }
      baseType = {
        kind: 'primitive',
        name: baseName,
        unsigned: isUnsigned,
        signed: isSigned,
        isConst,
        isVolatile,
        memory,
        storage,
      }
    }

    return { baseType, storage, memory, isConst, isVolatile, structDecl, loc: startLoc }
  }

  const parseStructSpecifier = () => {
    const kwTok = advance() // 'struct'
    let name = null
    if (peek().kind === 'id') {
      name = advance().value
    }
    let members = null
    let structDecl = null
    if (matchPunct('{')) {
      members = []
      while (!isEof() && !checkPunct('}')) {
        const before = pos
        const spec = parseDeclSpecifiers(false)
        if (!spec) {
          pushError(peek(), `Expected member declaration in struct${name ? ` '${name}'` : ''}`)
          syncToSemiOrBrace()
          if (pos === before) advance()
          continue
        }
        while (true) {
          const decl = parseDeclarator(spec.baseType, { requireName: true })
          if (decl.name) {
            members.push({
              name: decl.name,
              memberType: decl.type,
              loc: decl.loc,
            })
          }
          if (!matchPunct(',')) break
        }
        expectPunct(';', "Expected ';' after struct member declaration")
      }
      expectPunct('}', "Expected '}' to close struct definition")
      if (name) {
        structDecl = { type: 'StructDecl', name, members, loc: kwTok.loc }
      }
    } else if (!name) {
      pushError(peek(), "Expected struct tag or '{' after 'struct'")
    }

    const structType = {
      kind: 'struct',
      name,
      // Named struct references keep `members: null` when emitted alongside StructDecl
      members: name ? null : members,
      isConst: false,
      isVolatile: false,
      memory: null,
      storage: null,
    }
    return { structType, structDecl }
  }

  /**
   * Parse pointer stars, optional identifier, and optional trailing `[len]` array dimension.
   * Also detects function declarator `(...)` when `allowFunc` is true.
   */
  const parseDeclarator = (baseType, { requireName = false, allowUnnamed = false, allowFunc = false } = {}) => {
    let type = cloneType(baseType)
    while (matchPunct('*')) {
      let isConst = false
      let isVolatile = false
      let memory = null
      while (!isEof()) {
        if (matchKw('const')) isConst = true
        else if (matchKw('volatile')) isVolatile = true
        else if (peek().kind === 'kw' && MEMORY_QUALIFIERS.has(peek().value)) memory = advance().value
        else break
      }
      type = { kind: 'pointer', to: type, isConst, isVolatile, memory, storage: baseType.storage ?? null }
    }

    let name = null
    let loc = peek().loc
    if (peek().kind === 'id') {
      const idTok = advance()
      name = idTok.value
      loc = idTok.loc
    } else if (requireName && !allowUnnamed) {
      pushError(peek(), `Expected identifier in declaration, got '${peek().value || 'EOF'}'`)
    }

    if (allowFunc && checkPunct('(')) {
      const params = parseParamList()
      return { name, type, isFunc: true, params, loc }
    }

    if (matchPunct('[')) {
      let length = null
      if (!checkPunct(']')) {
        length = parseAssignExpr()
      }
      expectPunct(']', "Expected ']' after array size")
      type = {
        kind: 'array',
        elementType: type,
        length,
        isConst: false,
        isVolatile: false,
        memory: type.memory ?? null,
        storage: baseType.storage ?? null,
      }
    }

    return { name, type, isFunc: false, params: null, loc }
  }

  const parseTypeName = () => {
    const spec = parseDeclSpecifiers(false)
    if (!spec) return null
    const decl = parseDeclarator(spec.baseType, { allowUnnamed: true })
    return decl.type
  }

  const parseParamList = () => {
    expectPunct('(', "Expected '(' for parameter list")
    const params = []
    if (matchPunct(')')) return params

    // Handle C `(void)` empty parameter list
    if (checkKw('void') && checkPunct(')', 1)) {
      advance()
      advance()
      return params
    }

    while (!isEof() && !checkPunct(')')) {
      const before = pos
      const spec = parseDeclSpecifiers(false)
      if (!spec) {
        pushError(peek(), `Expected parameter type, got '${peek().value || 'EOF'}'`)
        while (!isEof() && !checkPunct(',') && !checkPunct(')')) advance()
        if (!matchPunct(',') && pos === before) break
        continue
      }
      const decl = parseDeclarator(spec.baseType, { allowUnnamed: true })
      params.push({ name: decl.name, paramType: decl.type, loc: decl.loc })
      if (!matchPunct(',')) break
    }
    expectPunct(')', "Expected ')' to close parameter list")
    return params
  }

  const parseFuncAttrs = () => {
    let interrupt = null
    let using = null
    let reentrant = false
    while (!isEof()) {
      if (matchKw('interrupt')) {
        const expr = parseUnary()
        const val = evalConstInt(expr, sfrAddresses)
        if (val === null) {
          pushError(expr?.loc ? { loc: expr.loc } : peek(), 'Expected constant interrupt number')
        } else {
          interrupt = val
        }
        continue
      }
      if (matchKw('using')) {
        const expr = parseUnary()
        const val = evalConstInt(expr, sfrAddresses)
        if (val === null) {
          pushError(expr?.loc ? { loc: expr.loc } : peek(), 'Expected constant register bank number after using')
        } else {
          using = val
        }
        continue
      }
      if (matchKw('reentrant')) {
        reentrant = true
        continue
      }
      break
    }
    return { interrupt, using, reentrant }
  }

  // ------------------------------------------------------------------ Declarations

  const parseSfrDecl = () => {
    const kwTok = advance() // 'sfr'
    const nameTok = expectIdent("Expected SFR name after 'sfr'")
    expectPunct('=', "Expected '=' in sfr declaration")
    const expr = parseAssignExpr()
    expectPunct(';', "Expected ';' after sfr declaration")
    const address = evalConstInt(expr, sfrAddresses)
    if (nameTok && address !== null) {
      sfrAddresses.set(nameTok.value, address)
    }
    return {
      type: 'SfrDecl',
      name: nameTok ? nameTok.value : '',
      address,
      expr,
      loc: kwTok.loc,
    }
  }

  const parseSbitDecl = () => {
    const kwTok = advance() // 'sbit'
    const nameTok = expectIdent("Expected bit name after 'sbit'")
    expectPunct('=', "Expected '=' in sbit declaration")
    const expr = parseAssignExpr()
    expectPunct(';', "Expected ';' after sbit declaration")

    let base = null
    let bit = null
    let address = null
    if (expr && expr.type === 'BinaryExpr' && expr.operator === '^') {
      const bitVal = evalConstInt(expr.right, sfrAddresses)
      if (expr.left.type === 'Identifier') {
        base = expr.left.name
        const baseAddr = sfrAddresses.has(base) ? sfrAddresses.get(base) : null
        if (baseAddr !== null && bitVal !== null && bitVal >= 0 && bitVal <= 7 && baseAddr % 8 === 0) {
          bit = bitVal
          address = baseAddr + bitVal
        } else if (bitVal !== null) {
          bit = bitVal
        }
      } else {
        const baseAddr = evalConstInt(expr.left, sfrAddresses)
        if (baseAddr !== null) {
          base = baseAddr
          bit = bitVal
          if (bitVal !== null && bitVal >= 0 && bitVal <= 7 && baseAddr % 8 === 0) {
            address = baseAddr + bitVal
          }
        }
      }
    } else {
      const direct = evalConstInt(expr, sfrAddresses)
      if (direct !== null) address = direct
    }

    return {
      type: 'SbitDecl',
      name: nameTok ? nameTok.value : '',
      base,
      bit,
      address,
      expr,
      loc: kwTok.loc,
    }
  }

  /**
   * Parse a declaration (or function definition at top level).
   * Returns an array of AST nodes (handles `struct Foo { ... } a, b;` and `int a, b;`).
   */
  const parseDeclaration = ({ allowFuncDef = true } = {}) => {
    if (checkKw('sfr')) return [parseSfrDecl()]
    if (checkKw('sbit')) return [parseSbitDecl()]

    const nodes = []
    const spec = parseDeclSpecifiers(true)
    if (!spec) {
      pushError(peek(), `Expected declaration, got '${peek().value || 'EOF'}'`)
      syncToSemiOrBrace()
      return nodes
    }
    if (spec.structDecl) {
      nodes.push(spec.structDecl)
    }

    // Standalone `struct Foo { ... };` or `struct Foo;`
    if (matchPunct(';')) {
      return nodes
    }

    const first = parseDeclarator(spec.baseType, { requireName: true, allowFunc: true })
    if (first.isFunc) {
      const attrs = parseFuncAttrs()
      let body = null
      if (allowFuncDef && checkPunct('{')) {
        body = parseBlockStmt()
      } else {
        expectPunct(';', "Expected ';' or '{' after function header")
      }
      nodes.push({
        type: 'FunctionDecl',
        name: first.name || '',
        returnType: first.type,
        params: first.params || [],
        body,
        storage: spec.storage,
        interrupt: attrs.interrupt,
        using: attrs.using,
        reentrant: attrs.reentrant,
        loc: first.loc,
      })
      return nodes
    }

    const emitVarOrTypedef = (decl) => {
      if (spec.storage === 'typedef') {
        if (decl.name) {
          const aliased = cloneType(decl.type)
          aliased.storage = null
          typedefs.set(decl.name, aliased)
          nodes.push({
            type: 'TypedefDecl',
            name: decl.name,
            aliasedType: aliased,
            loc: decl.loc,
          })
        }
        return
      }
      let init = null
      if (matchPunct('=')) {
        init = checkPunct('{') ? parseInitList() : parseAssignExpr()
      }
      nodes.push({
        type: 'VarDecl',
        name: decl.name || '',
        varType: decl.type,
        init,
        storage: spec.storage,
        memory: decl.type.memory ?? null,
        loc: decl.loc,
      })
    }

    emitVarOrTypedef(first)
    while (matchPunct(',')) {
      const next = parseDeclarator(spec.baseType, { requireName: true })
      emitVarOrTypedef(next)
    }
    expectPunct(';', "Expected ';' after declaration")
    return nodes
  }

  // ------------------------------------------------------------------ Statements

  const parseBlockStmt = () => {
    const open = expectPunct('{', "Expected '{'")
    const body = []
    while (!isEof() && !checkPunct('}')) {
      const before = pos
      if (isTypeSpecToken(peek())) {
        body.push(...parseDeclaration({ allowFuncDef: false }))
      } else {
        const stmt = parseStmt()
        if (stmt) body.push(stmt)
      }
      if (pos === before) {
        pushError(peek(), `Unexpected token '${peek().value || 'EOF'}' inside block`)
        advance()
      }
    }
    expectPunct('}', "Expected '}'")
    return { type: 'BlockStmt', body, loc: open ? open.loc : peek().loc }
  }

  const parseStmt = () => {
    const tok = peek()
    if (checkPunct(';')) {
      advance()
      return { type: 'EmptyStmt', loc: tok.loc }
    }
    if (checkPunct('{')) {
      return parseBlockStmt()
    }
    if (matchKw('if')) {
      expectPunct('(', "Expected '(' after 'if'")
      const test = parseExpr()
      expectPunct(')', "Expected ')' after if condition")
      const consequent = parseStmt()
      const alternate = matchKw('else') ? parseStmt() : null
      return { type: 'IfStmt', test, consequent, alternate, loc: tok.loc }
    }
    if (matchKw('while')) {
      expectPunct('(', "Expected '(' after 'while'")
      const test = parseExpr()
      expectPunct(')', "Expected ')' after while condition")
      const body = parseStmt()
      return { type: 'WhileStmt', test, body, loc: tok.loc }
    }
    if (matchKw('do')) {
      const body = parseStmt()
      if (!matchKw('while')) pushError(peek(), "Expected 'while' after do statement body")
      expectPunct('(', "Expected '(' after 'while'")
      const test = parseExpr()
      expectPunct(')', "Expected ')' after do-while condition")
      expectPunct(';', "Expected ';' after do-while statement")
      return { type: 'DoWhileStmt', body, test, loc: tok.loc }
    }
    if (matchKw('for')) {
      expectPunct('(', "Expected '(' after 'for'")
      let init = null
      if (!checkPunct(';')) {
        if (isTypeSpecToken(peek())) {
          const decls = parseDeclaration({ allowFuncDef: false })
          init = decls.length === 1 ? decls[0] : { type: 'BlockStmt', body: decls, loc: tok.loc }
        } else {
          init = parseExpr()
          expectPunct(';', "Expected ';' after for initializer")
        }
      } else {
        advance()
      }
      let test = null
      if (!checkPunct(';')) {
        test = parseExpr()
      }
      expectPunct(';', "Expected ';' after for condition")
      let update = null
      if (!checkPunct(')')) {
        update = parseExpr()
      }
      expectPunct(')', "Expected ')' after for header")
      const body = parseStmt()
      return { type: 'ForStmt', init, test, update, body, loc: tok.loc }
    }
    if (matchKw('switch')) {
      expectPunct('(', "Expected '(' after 'switch'")
      const discriminant = parseExpr()
      expectPunct(')', "Expected ')' after switch expression")
      expectPunct('{', "Expected '{' for switch body")
      const cases = []
      while (!isEof() && !checkPunct('}')) {
        if (matchKw('case')) {
          const caseLoc = tokens[pos - 1].loc
          const test = parseCondExpr()
          expectPunct(':', "Expected ':' after case label")
          const consequent = []
          while (!isEof() && !checkPunct('}') && !checkKw('case') && !checkKw('default')) {
            const before = pos
            const s = isTypeSpecToken(peek()) ? parseDeclaration({ allowFuncDef: false }) : [parseStmt()]
            consequent.push(...s.filter(Boolean))
            if (pos === before) {
              advance()
              break
            }
          }
          cases.push({ type: 'SwitchCase', test, consequent, loc: caseLoc })
        } else if (matchKw('default')) {
          const defLoc = tokens[pos - 1].loc
          expectPunct(':', "Expected ':' after 'default'")
          const consequent = []
          while (!isEof() && !checkPunct('}') && !checkKw('case') && !checkKw('default')) {
            const before = pos
            const s = isTypeSpecToken(peek()) ? parseDeclaration({ allowFuncDef: false }) : [parseStmt()]
            consequent.push(...s.filter(Boolean))
            if (pos === before) {
              advance()
              break
            }
          }
          cases.push({ type: 'SwitchCase', test: null, consequent, loc: defLoc })
        } else {
          pushError(peek(), `Expected 'case', 'default', or '}' inside switch, got '${peek().value || 'EOF'}'`)
          advance()
        }
      }
      expectPunct('}', "Expected '}' to close switch statement")
      return { type: 'SwitchStmt', discriminant, cases, loc: tok.loc }
    }
    if (matchKw('return')) {
      let argument = null
      if (!checkPunct(';')) argument = parseExpr()
      expectPunct(';', "Expected ';' after return statement")
      return { type: 'ReturnStmt', argument, loc: tok.loc }
    }
    if (matchKw('break')) {
      expectPunct(';', "Expected ';' after 'break'")
      return { type: 'BreakStmt', loc: tok.loc }
    }
    if (matchKw('continue')) {
      expectPunct(';', "Expected ';' after 'continue'")
      return { type: 'ContinueStmt', loc: tok.loc }
    }

    const expr = parseExpr()
    expectPunct(';', "Expected ';' after expression")
    return { type: 'ExprStmt', expression: expr, loc: tok.loc }
  }

  // ------------------------------------------------------------------ Expressions

  const parseInitList = () => {
    const open = expectPunct('{', "Expected '{'")
    const elements = []
    while (!isEof() && !checkPunct('}')) {
      elements.push(checkPunct('{') ? parseInitList() : parseAssignExpr())
      if (!matchPunct(',')) break
    }
    expectPunct('}', "Expected '}' to close initializer list")
    return { type: 'InitList', elements, loc: open ? open.loc : peek().loc }
  }

  const parseExpr = () => {
    const first = parseAssignExpr()
    if (!checkPunct(',')) return first
    const expressions = [first]
    while (matchPunct(',')) {
      expressions.push(parseAssignExpr())
    }
    return { type: 'SequenceExpr', expressions, loc: first.loc }
  }

  const parseAssignExpr = () => {
    const left = parseCondExpr()
    const t = peek()
    if (t.kind === 'punct' && ASSIGN_OPS.has(t.value)) {
      const op = advance().value
      const right = parseAssignExpr()
      return { type: 'AssignExpr', operator: op, left, right, loc: left.loc }
    }
    return left
  }

  const parseCondExpr = () => {
    const test = parseLogOr()
    if (matchPunct('?')) {
      const consequent = parseExpr()
      expectPunct(':', "Expected ':' in ternary expression")
      const alternate = parseCondExpr()
      return { type: 'ConditionalExpr', test, consequent, alternate, loc: test.loc }
    }
    return test
  }

  const makeLeftBinParser = (nextFn, ops) => {
    const opSet = new Set(ops)
    return () => {
      let left = nextFn()
      while (peek().kind === 'punct' && opSet.has(peek().value)) {
        const operator = advance().value
        const right = nextFn()
        left = { type: 'BinaryExpr', operator, left, right, loc: left.loc }
      }
      return left
    }
  }

  const parsePrimary = () => {
    const t = peek()
    if (t.kind === 'int') {
      advance()
      return {
        type: 'IntLiteral',
        value: t.value,
        raw: t.raw,
        base: t.base,
        unsigned: t.unsigned,
        long: t.long,
        loc: t.loc,
      }
    }
    if (t.kind === 'char') {
      advance()
      return { type: 'CharLiteral', value: t.value, raw: t.raw, loc: t.loc }
    }
    if (t.kind === 'str') {
      advance()
      let value = t.value
      let raw = t.raw
      while (peek().kind === 'str') {
        const next = advance()
        value += next.value
        raw += next.raw
      }
      return { type: 'StringLiteral', value, raw, loc: t.loc }
    }
    if (t.kind === 'id') {
      advance()
      return { type: 'Identifier', name: t.value, loc: t.loc }
    }
    if (matchPunct('(')) {
      const expr = parseExpr()
      expectPunct(')', "Expected ')'")
      return expr
    }
    pushError(t, `Expected expression, got '${t.value || 'EOF'}'`)
    if (!isEof() && !checkPunct(';') && !checkPunct('}') && !checkPunct(')')) {
      advance()
    }
    return { type: 'Identifier', name: '', loc: t.loc }
  }

  const parsePostfix = () => {
    let expr = parsePrimary()
    while (!isEof()) {
      if (matchPunct('(')) {
        const args = []
        if (!checkPunct(')')) {
          while (true) {
            args.push(parseAssignExpr())
            if (!matchPunct(',')) break
          }
        }
        expectPunct(')', "Expected ')' after call arguments")
        expr = { type: 'CallExpr', callee: expr, args, loc: expr.loc }
      } else if (matchPunct('[')) {
        const index = parseExpr()
        expectPunct(']', "Expected ']' after array index")
        expr = { type: 'IndexExpr', object: expr, index, loc: expr.loc }
      } else if (matchPunct('.')) {
        const prop = expectIdent("Expected member name after '.'")
        expr = {
          type: 'MemberExpr',
          object: expr,
          property: prop ? prop.value : '',
          computed: false,
          arrow: false,
          loc: expr.loc,
        }
      } else if (matchPunct('->')) {
        const prop = expectIdent("Expected member name after '->'")
        expr = {
          type: 'MemberExpr',
          object: expr,
          property: prop ? prop.value : '',
          computed: false,
          arrow: true,
          loc: expr.loc,
        }
      } else if (checkPunct('++') || checkPunct('--')) {
        const op = advance().value
        expr = { type: 'UnaryExpr', operator: op, argument: expr, prefix: false, loc: expr.loc }
      } else {
        break
      }
    }
    return expr
  }

  const parseUnary = () => {
    const t = peek()
    if (checkKw('sizeof')) {
      advance()
      if (checkPunct('(') && isTypeSpecToken(peek(1))) {
        advance()
        const targetType = parseTypeName()
        expectPunct(')', "Expected ')' after sizeof type")
        return { type: 'SizeofTypeExpr', targetType, loc: t.loc }
      }
      const argument = parseUnary()
      return { type: 'UnaryExpr', operator: 'sizeof', argument, prefix: true, loc: t.loc }
    }
    if (checkPunct('(') && isTypeSpecToken(peek(1))) {
      const savedPos = pos
      const savedDiagLen = diagnostics.length
      advance()
      const targetType = parseTypeName()
      if (targetType && matchPunct(')')) {
        const argument = parseUnary()
        return { type: 'CastExpr', targetType, argument, loc: t.loc }
      }
      // Rollback if speculative cast parse failed
      pos = savedPos
      diagnostics.length = savedDiagLen
    }
    if (
      t.kind === 'punct' &&
      ['++', '--', '+', '-', '!', '~', '*', '&'].includes(t.value)
    ) {
      const op = advance().value
      const argument = parseUnary()
      return { type: 'UnaryExpr', operator: op, argument, prefix: true, loc: t.loc }
    }
    return parsePostfix()
  }

  const parseMul = makeLeftBinParser(parseUnary, ['*', '/', '%'])
  const parseAdd = makeLeftBinParser(parseMul, ['+', '-'])
  const parseShift = makeLeftBinParser(parseAdd, ['<<', '>>'])
  const parseRel = makeLeftBinParser(parseShift, ['<', '<=', '>', '>='])
  const parseEq = makeLeftBinParser(parseRel, ['==', '!='])
  const parseBitAnd = makeLeftBinParser(parseEq, ['&'])
  const parseBitXor = makeLeftBinParser(parseBitAnd, ['^'])
  const parseBitOr = makeLeftBinParser(parseBitXor, ['|'])
  const parseLogAnd = makeLeftBinParser(parseBitOr, ['&&'])
  const parseLogOr = makeLeftBinParser(parseLogAnd, ['||'])

  // ------------------------------------------------------------------ Program

  const body = []
  while (!isEof()) {
    const before = pos
    if (checkPunct(';')) {
      advance()
      continue
    }
    body.push(...parseDeclaration({ allowFuncDef: true }))
    if (pos === before) {
      pushError(peek(), `Unexpected top-level token '${peek().value || 'EOF'}'`)
      advance()
    }
  }

  return {
    ok: diagnostics.every((d) => d.severity !== 'error'),
    ast: { type: 'Program', body },
    diagnostics,
  }
}
