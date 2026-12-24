/**
 * Clean-room C51 -> MCS-51 assembly code generator (`fp51`).
 *
 * Compiles the JSON-serializable AST produced by `fp51/c51-parser.mjs` into
 * clean MCS-51 assembly text compatible with `fp51/asm.mjs`.
 *
 * Calling & register convention:
 * - Static parameter/local slots (standard 8051 non-reentrant model)
 * - Return value: `bit` -> `C`, 8-bit -> `R7`, 16-bit -> `R6:R7`, generic ptr -> `R5:R6:R7`
 * - Binary RHS in `R6:R7`, LHS popped into `R4:R5` (via `A`, bank-independent)
 * - Generic pointer tag (`R5`): `0` = DATA/IDATA, `1` = XDATA, `2` = CODE
 *
 * Zero external dependencies.
 *
 * @module fp51/c51-codegen
 */
import { STANDARD_SFRS, sfrBitAddress } from './isa.mjs'

const hex2 = (n) => (n & 0xff).toString(16).toUpperCase().padStart(2, '0')
const hex4 = (n) => (n & 0xffff).toString(16).toUpperCase().padStart(4, '0')
const fmtHex2 = (n) => `0x${hex2(n)}`
const fmtHex4 = (n) => `0x${hex4(n)}`

const sanitizeLabel = (name) => String(name ?? 'sym').replace(/[^a-zA-Z0-9_]/g, '_')

const TAG_IDATA = 0
const TAG_XDATA = 1
const TAG_CODE = 2

const PTR_SPACE_BY_MEM = {
  data: 'data',
  bdata: 'data',
  idata: 'idata',
  pdata: 'xdata',
  xdata: 'xdata',
  code: 'code',
}

function spaceToTag(space) {
  if (space === 'xdata' || space === 'pdata') return TAG_XDATA
  if (space === 'code') return TAG_CODE
  return TAG_IDATA
}

function isUnsignedPrimitive(t) {
  if (!t || t.kind !== 'primitive') return true
  if (t.name === 'bit') return true
  if (t.unsigned) return true
  if (t.signed) return false
  // Keil C51 convention: plain `char` is unsigned; `short`/`int`/`long` are signed.
  return t.name === 'char'
}

function isPtrType(t) {
  return Boolean(t && t.kind === 'pointer')
}

function isArrayType(t) {
  return Boolean(t && t.kind === 'array')
}

function isStructType(t) {
  return Boolean(t && t.kind === 'struct')
}

function isBitType(t) {
  return Boolean(t && t.kind === 'primitive' && t.name === 'bit')
}

function isVoidType(t) {
  return Boolean(t && t.kind === 'primitive' && t.name === 'void')
}

function isGenericPtrType(t) {
  return Boolean(t && t.kind === 'pointer' && !t.to?.memory)
}

function isSpecificPtrType(t) {
  return Boolean(t && t.kind === 'pointer' && t.to?.memory)
}

function makePrimType(name, unsigned = false) {
  return {
    kind: 'primitive',
    name,
    unsigned: name === 'char' ? unsigned !== false : Boolean(unsigned),
    signed: name === 'char' ? unsigned === false : !unsigned,
    isConst: false,
    isVolatile: false,
    memory: null,
    storage: null,
  }
}

function makePtrType(to, memory = null) {
  return {
    kind: 'pointer',
    to,
    isConst: false,
    isVolatile: false,
    memory,
    storage: null,
  }
}

const TYPE_VOID = makePrimType('void', false)
const TYPE_BIT = makePrimType('bit', true)
const TYPE_UCHAR = makePrimType('char', true)
const TYPE_UINT = makePrimType('int', true)
const TYPE_SINT = makePrimType('int', false)

/**
 * Generate MCS-51 assembly text from a parsed C51 AST.
 *
 * @param {object} ast - `{ type: 'Program', body: Decl[] }`
 * @param {{ file?: string }} [options]
 * @returns {{ ok: boolean, asm: string, diagnostics: object[], stats: object }}
 */
export function generateC51Asm(ast, options = {}) {
  const defaultFile = String(options.file ?? 'input.c')
  const diagnostics = []
  const errorAt = (node, message) => {
    diagnostics.push({
      severity: 'error',
      file: node?.loc?.file ?? defaultFile,
      line: node?.loc?.line ?? null,
      column: node?.loc?.column ?? null,
      code: 'CGEN',
      message,
    })
  }
  const warnAt = (node, message) => {
    diagnostics.push({
      severity: 'warning',
      file: node?.loc?.file ?? defaultFile,
      line: node?.loc?.line ?? null,
      column: node?.loc?.column ?? null,
      code: 'WCGEN',
      message,
    })
  }

  // ---- Symbol tables & memory allocators ----
  /** @type {Map<string, number>} */
  const sfrs = new Map()
  /** @type {Map<string, number>} */
  const sbits = new Map()
  /** @type {Map<string, { name: string, members: Array<{ name: string, type: object, offset: number, size: number }>, size: number }>} */
  const structs = new Map()
  /** @type {Map<string, object>} */
  const typedefs = new Map()

  let nextBit = 0x00 // 0x00..0x7F (RAM 0x20..0x2F)
  let nextData = 0x30 // 0x30..0x7F
  let nextIdata = 0x80 // 0x80..0xFF (indirect @R0 only!)
  let nextXdata = 0x0000 // 0x0000..0xFFFF
  let usedBitSpace = false

  /** @type {Map<string, number>} */
  const usedAsmNames = new Map()
  const uniqueLabel = (prefix, rawName = '') => {
    const base = rawName ? `${prefix}_${sanitizeLabel(rawName)}` : prefix
    const upper = base.toUpperCase()
    const count = usedAsmNames.get(upper) ?? 0
    usedAsmNames.set(upper, count + 1)
    return count === 0 ? base : `${base}_${count}`
  }
  let labelSeq = 0
  const freshLabel = (hint = 'L') => `__${hint}_${labelSeq++}`

  /** @type {Set<string>} */
  const usedHelpers = new Set()

  // Code literals/tables emitted after functions
  /** @type {Array<{ label: string, bytes: number[], comment?: string }>} */
  const codeData = []
  /** @type {Map<string, string>} */
  const stringPool = new Map()
  const internString = (str) => {
    if (stringPool.has(str)) return stringPool.get(str)
    const label = uniqueLabel('__str')
    const bytes = []
    for (let i = 0; i < str.length; i += 1) bytes.push(str.charCodeAt(i) & 0xff)
    bytes.push(0)
    codeData.push({ label, bytes, comment: JSON.stringify(str) })
    stringPool.set(str, label)
    return label
  }

  // ---- Type utilities ----
  const resolveStruct = (t) => {
    if (!t || t.kind !== 'struct') return null
    if (t.members && Array.isArray(t.members)) {
      let offset = 0
      const members = []
      for (const m of t.members) {
        const size = typeSize(m.memberType, m)
        members.push({ name: m.name, type: m.memberType, offset, size })
        offset += size
      }
      return { name: t.name ?? '(anon)', members, size: offset }
    }
    if (t.name && structs.has(t.name)) return structs.get(t.name)
    return null
  }

  const evalConstExpr = (expr) => {
    if (!expr) return { ok: false, value: 0 }
    switch (expr.type) {
      case 'IntLiteral':
      case 'CharLiteral':
        return { ok: true, value: Number(expr.value) | 0 }
      case 'Identifier':
        if (sfrs.has(expr.name)) return { ok: true, value: sfrs.get(expr.name) }
        if (sbits.has(expr.name)) return { ok: true, value: sbits.get(expr.name) }
        return { ok: false, value: 0 }
      case 'SizeofTypeExpr':
        return { ok: true, value: typeSize(expr.targetType, expr) }
      case 'CastExpr': {
        const inner = evalConstExpr(expr.argument)
        if (!inner.ok) return inner
        const sz = typeSize(expr.targetType, expr)
        if (sz === 1) return { ok: true, value: isUnsignedPrimitive(expr.targetType) ? (inner.value & 0xff) : ((inner.value << 24) >> 24) }
        if (sz === 2) return { ok: true, value: isUnsignedPrimitive(expr.targetType) ? (inner.value & 0xffff) : ((inner.value << 16) >> 16) }
        return inner
      }
      case 'UnaryExpr': {
        if (expr.operator === 'sizeof') {
          const t = inferExprType(expr.argument)
          return { ok: true, value: typeSize(t, expr) }
        }
        const inner = evalConstExpr(expr.argument)
        if (!inner.ok) return inner
        switch (expr.operator) {
          case '+': return { ok: true, value: +inner.value }
          case '-': return { ok: true, value: -inner.value }
          case '~': return { ok: true, value: ~inner.value }
          case '!': return { ok: true, value: inner.value ? 0 : 1 }
          default: return { ok: false, value: 0 }
        }
      }
      case 'BinaryExpr': {
        const l = evalConstExpr(expr.left)
        const r = evalConstExpr(expr.right)
        if (!l.ok || !r.ok) return { ok: false, value: 0 }
        switch (expr.operator) {
          case '+': return { ok: true, value: l.value + r.value }
          case '-': return { ok: true, value: l.value - r.value }
          case '*': return { ok: true, value: Math.imul(l.value, r.value) }
          case '/': return r.value === 0 ? { ok: false, value: 0 } : { ok: true, value: Math.trunc(l.value / r.value) }
          case '%': return r.value === 0 ? { ok: false, value: 0 } : { ok: true, value: l.value % r.value }
          case '<<': return { ok: true, value: l.value << r.value }
          case '>>': return { ok: true, value: l.value >> r.value }
          case '&': return { ok: true, value: l.value & r.value }
          case '|': return { ok: true, value: l.value | r.value }
          case '^': return { ok: true, value: l.value ^ r.value }
          case '==': return { ok: true, value: l.value === r.value ? 1 : 0 }
          case '!=': return { ok: true, value: l.value !== r.value ? 1 : 0 }
          case '<': return { ok: true, value: l.value < r.value ? 1 : 0 }
          case '<=': return { ok: true, value: l.value <= r.value ? 1 : 0 }
          case '>': return { ok: true, value: l.value > r.value ? 1 : 0 }
          case '>=': return { ok: true, value: l.value >= r.value ? 1 : 0 }
          case '&&': return { ok: true, value: l.value && r.value ? 1 : 0 }
          case '||': return { ok: true, value: l.value || r.value ? 1 : 0 }
          default: return { ok: false, value: 0 }
        }
      }
      case 'ConditionalExpr': {
        const c = evalConstExpr(expr.test)
        if (!c.ok) return { ok: false, value: 0 }
        return evalConstExpr(c.value ? expr.consequent : expr.alternate)
      }
      default:
        return { ok: false, value: 0 }
    }
  }

  const typeSize = (t, locNode = null) => {
    if (!t) return 2
    if (t.kind === 'primitive') {
      switch (t.name) {
        case 'void': return 0
        case 'bit': return 1 // logical scalar byte size if materialized; allocated in BIT space
        case 'char': return 1
        case 'short':
        case 'int': return 2
        case 'long': return 2
        default: return 2
      }
    }
    if (t.kind === 'pointer') {
      return isGenericPtrType(t) ? 3 : 2
    }
    if (t.kind === 'array') {
      const elem = Math.max(1, typeSize(t.elementType, locNode))
      const len = t.length ? evalConstExpr(t.length) : { ok: false, value: 0 }
      if (!len.ok || len.value < 0) {
        if (locNode) errorAt(locNode, 'Array length must be a non-negative constant expression')
        return elem
      }
      return len.value * elem
    }
    if (t.kind === 'struct') {
      const info = resolveStruct(t)
      if (!info) {
        if (locNode) errorAt(locNode, `Unknown struct type '${t.name ?? ''}'`)
        return 0
      }
      return info.size
    }
    return 2
  }

  const allocVar = (name, varType, requestedMem, node, init = null) => {
    if (varType?.kind === 'primitive' && varType.name === 'long') {
      warnAt(node, `32-bit 'long' variable '${name}' is lowered to 16-bit in fp51 v1`)
    }
    let effectiveType = varType
    if (isArrayType(varType) && !varType.length && init?.type === 'InitList') {
      effectiveType = {
        ...varType,
        length: { type: 'IntLiteral', value: init.elements.length },
      }
    } else if (isArrayType(varType) && !varType.length && init?.type === 'StringLiteral') {
      effectiveType = {
        ...varType,
        length: { type: 'IntLiteral', value: init.value.length + 1 },
      }
    }

    if (isBitType(effectiveType)) {
      usedBitSpace = true
      if (nextBit > 0x7f) {
        errorAt(node, `BIT memory exhausted while allocating '${name}'`)
        return { name, type: effectiveType, space: 'bit', addr: 0x00, size: 1, label: null }
      }
      const addr = nextBit++
      return { name, type: effectiveType, space: 'bit', addr, size: 1, label: null }
    }

    const size = Math.max(1, typeSize(effectiveType, node))
    const rawMem = requestedMem || effectiveType?.memory || null
    let space = rawMem ? (PTR_SPACE_BY_MEM[rawMem] || 'data') : 'data'

    if (space === 'code') {
      const label = uniqueLabel('__const', name)
      const bytes = buildCodeInitBytes(effectiveType, init, size, node)
      codeData.push({ label, bytes, comment: `code ${name}` })
      return { name, type: effectiveType, space: 'code', addr: 0, size, label }
    }

    if (space === 'xdata') {
      if (nextXdata + size > 0x10000) {
        errorAt(node, `XDATA memory exhausted while allocating '${name}'`)
      }
      const addr = nextXdata
      nextXdata += size
      return { name, type: effectiveType, space: 'xdata', addr, size, label: null }
    }

    if (space === 'data' && nextData + size <= 0x80) {
      const addr = nextData
      nextData += size
      return { name, type: effectiveType, space: 'data', addr, size, label: null }
    }

    if (space === 'data') {
      // Spill transparently to upper IDATA if lower DATA (0x30..0x7F) is full
      space = 'idata'
    }

    if (nextIdata + size > 0x100) {
      errorAt(node, `IDATA memory exhausted while allocating '${name}'`)
    }
    const addr = nextIdata
    nextIdata += size
    return { name, type: effectiveType, space: 'idata', addr, size, label: null }
  }

  const buildCodeInitBytes = (varType, init, size, node) => {
    const out = new Array(size).fill(0)
    if (!init) return out
    if (init.type === 'StringLiteral' && isArrayType(varType)) {
      for (let i = 0; i < Math.min(size, init.value.length); i += 1) {
        out[i] = init.value.charCodeAt(i) & 0xff
      }
      return out
    }
    if (init.type === 'InitList' && isArrayType(varType)) {
      const elemSize = Math.max(1, typeSize(varType.elementType, node))
      for (let i = 0; i < init.elements.length; i += 1) {
        const sub = buildCodeInitBytes(varType.elementType, init.elements[i], elemSize, node)
        for (let j = 0; j < sub.length && i * elemSize + j < size; j += 1) {
          out[i * elemSize + j] = sub[j]
        }
      }
      return out
    }
    if (init.type === 'InitList' && isStructType(varType)) {
      const sInfo = resolveStruct(varType)
      if (sInfo) {
        for (let i = 0; i < Math.min(sInfo.members.length, init.elements.length); i += 1) {
          const m = sInfo.members[i]
          const sub = buildCodeInitBytes(m.type, init.elements[i], m.size, node)
          for (let j = 0; j < sub.length; j += 1) out[m.offset + j] = sub[j]
        }
      }
      return out
    }
    const c = evalConstExpr(init)
    if (c.ok) {
      if (size === 1) out[0] = c.value & 0xff
      else if (size >= 2) {
        out[0] = (c.value >> 8) & 0xff
        out[1] = c.value & 0xff
      }
    } else {
      errorAt(node, 'Non-constant initializer for code-space object')
    }
    return out
  }

  // ---- Pass 1: Collect top-level declarations ----
  const globals = new Map()
  const globalInits = []
  /** @type {Map<string, { name: string, label: string, decl: object, params: object[], returnType: object, isIsr: boolean, irq: number|null, usingBank: number|null }>} */
  const functions = new Map()
  const fnOrder = []
  /** @type {Map<number, { label: string, name: string }>} */
  const isrVectors = new Map()

  const body = Array.isArray(ast?.body) ? ast.body : []
  for (const decl of body) {
    if (!decl) continue
    if (decl.type === 'SfrDecl') {
      const addr = decl.address !== null && decl.address !== undefined
        ? Number(decl.address)
        : evalConstExpr(decl.expr).value
      if (!Number.isInteger(addr) || addr < 0x80 || addr > 0xff) {
        errorAt(decl, `Invalid SFR address for '${decl.name}'`)
      } else {
        sfrs.set(decl.name, addr)
      }
    } else if (decl.type === 'SbitDecl') {
      let addr = decl.address !== null && decl.address !== undefined ? Number(decl.address) : null
      if (addr === null || Number.isNaN(addr)) {
        if (typeof decl.base === 'string' && sfrs.has(decl.base) && Number.isInteger(decl.bit)) {
          addr = sfrBitAddress(sfrs.get(decl.base), decl.bit)
        } else if (typeof decl.base === 'number' && Number.isInteger(decl.bit)) {
          addr = sfrBitAddress(decl.base, decl.bit)
        } else if (decl.base && typeof decl.base === 'string' && decl.base in STANDARD_SFRS && Number.isInteger(decl.bit)) {
          addr = sfrBitAddress(STANDARD_SFRS[decl.base], decl.bit)
        } else {
          const ev = evalConstExpr(decl.expr)
          if (ev.ok) addr = ev.value
        }
      }
      if (!Number.isInteger(addr) || addr < 0 || addr > 0xff) {
        errorAt(decl, `Invalid sbit address for '${decl.name}'`)
      } else {
        sbits.set(decl.name, addr)
      }
    } else if (decl.type === 'StructDecl') {
      const info = resolveStruct({ kind: 'struct', name: decl.name, members: decl.members })
      if (info) structs.set(decl.name, info)
    } else if (decl.type === 'TypedefDecl') {
      typedefs.set(decl.name, decl.aliasedType)
    } else if (decl.type === 'VarDecl') {
      if (decl.storage === 'extern') continue
      if (globals.has(decl.name)) continue
      const sym = allocVar(decl.name, decl.varType, decl.memory, decl, decl.init)
      globals.set(decl.name, sym)
      if (decl.init && sym.space !== 'code') {
        globalInits.push({ sym, init: decl.init, node: decl })
      }
    } else if (decl.type === 'FunctionDecl') {
      const existing = functions.get(decl.name)
      const isIsr = decl.interrupt !== null && decl.interrupt !== undefined
      const irq = isIsr ? Number(decl.interrupt) : null
      const usingBank = decl.using !== null && decl.using !== undefined ? (Number(decl.using) & 3) : null

      if (!decl.body) {
        // Prototype
        if (!existing) {
          functions.set(decl.name, {
            name: decl.name,
            label: isIsr ? uniqueLabel(`__isr_${irq}`) : uniqueLabel('__fn', decl.name),
            decl: null,
            params: [],
            paramTypes: (decl.params || []).filter((p) => !isVoidType(p.paramType)).map((p) => p.paramType),
            returnType: decl.returnType || TYPE_VOID,
            isIsr,
            irq,
            usingBank,
          })
        }
        continue
      }

      const label = existing?.label ?? (isIsr ? uniqueLabel(`__isr_${irq}`) : uniqueLabel('__fn', decl.name))
      const params = []
      for (const p of decl.params || []) {
        if (isVoidType(p.paramType) && !p.name) continue
        const psym = allocVar(`${decl.name}.${p.name || params.length}`, p.paramType, p.paramType?.memory, p)
        psym.paramName = p.name || ''
        params.push(psym)
      }
      const fnInfo = {
        name: decl.name,
        label,
        decl,
        params,
        paramTypes: params.map((p) => p.type),
        returnType: decl.returnType || TYPE_VOID,
        isIsr,
        irq,
        usingBank,
      }
      functions.set(decl.name, fnInfo)
      fnOrder.push(fnInfo)
      if (isIsr) {
        isrVectors.set(irq, { label, name: decl.name })
      }
    }
  }

  // ---- Scoped symbol resolution during emission ----
  let scopes = [globals]
  const pushScope = () => { scopes.push(new Map()) }
  const popScope = () => { scopes.pop() }
  const lookupVar = (name) => {
    for (let i = scopes.length - 1; i >= 0; i -= 1) {
      if (scopes[i].has(name)) return scopes[i].get(name)
    }
    return null
  }
  const defineLocal = (name, varType, requestedMem, node, init = null) => {
    const sym = allocVar(`${currentFn?.name ?? 'loc'}.${name}`, varType, requestedMem, node, init)
    scopes[scopes.length - 1].set(name, sym)
    return sym
  }

  /**
   * Infer the static C type of an expression without emitting code.
   */
  const inferExprType = (expr) => {
    if (!expr) return TYPE_UINT
    switch (expr.type) {
      case 'IntLiteral':
        if (expr.unsigned) return TYPE_UINT
        if (expr.value < 0 || expr.value <= 0x7fff) return TYPE_SINT
        return TYPE_UINT
      case 'CharLiteral':
        return TYPE_UCHAR
      case 'StringLiteral':
        return makePtrType({ ...TYPE_UCHAR, memory: 'code', isConst: true })
      case 'Identifier': {
        if (sbits.has(expr.name)) return TYPE_BIT
        if (sfrs.has(expr.name)) return TYPE_UCHAR
        const v = lookupVar(expr.name)
        if (v) return v.type
        if (functions.has(expr.name)) return makePtrType(TYPE_VOID, 'code')
        return TYPE_UINT
      }
      case 'MemberExpr': {
        let baseType = inferExprType(expr.object)
        if (expr.arrow && isPtrType(baseType)) baseType = baseType.to
        const sInfo = resolveStruct(baseType)
        const field = sInfo?.members.find((m) => m.name === expr.property)
        return field ? field.type : TYPE_UINT
      }
      case 'IndexExpr': {
        const objType = inferExprType(expr.object)
        if (isArrayType(objType)) return objType.elementType
        if (isPtrType(objType)) return objType.to
        return TYPE_UCHAR
      }
      case 'UnaryExpr':
        if (expr.operator === '*') {
          const inner = inferExprType(expr.argument)
          if (isPtrType(inner)) return inner.to
          if (isArrayType(inner)) return inner.elementType
          return TYPE_UCHAR
        }
        if (expr.operator === '&') {
          const inner = inferExprType(expr.argument)
          const lv = tryClassifyLvalueSpace(expr.argument)
          const pointee = lv ? { ...inner, memory: lv } : inner
          return makePtrType(pointee)
        }
        if (expr.operator === '!') return TYPE_BIT
        if (expr.operator === 'sizeof') return TYPE_UINT
        return inferExprType(expr.argument)
      case 'SizeofTypeExpr':
        return TYPE_UINT
      case 'CastExpr':
        return expr.targetType || TYPE_UINT
      case 'CallExpr': {
        if (expr.callee?.type === 'Identifier') {
          const name = expr.callee.name
          if (name === '_nop_') return TYPE_VOID
          if (name === '_crol_' || name === '_cror_') return TYPE_UCHAR
          if (name === '_testbit_') return TYPE_BIT
          const fn = functions.get(name)
          if (fn) return fn.returnType
        }
        return TYPE_UINT
      }
      case 'BinaryExpr': {
        if (['==', '!=', '<', '<=', '>', '>=', '&&', '||'].includes(expr.operator)) {
          return TYPE_BIT
        }
        const lt = inferExprType(expr.left)
        const rt = inferExprType(expr.right)
        if (expr.operator === '+' || expr.operator === '-') {
          if (isPtrType(lt)) return lt
          if (isArrayType(lt)) return makePtrType(lt.elementType)
          if (isPtrType(rt) && expr.operator === '+') return rt
          if (isArrayType(rt) && expr.operator === '+') return makePtrType(rt.elementType)
        }
        const lsz = typeSize(lt)
        const rsz = typeSize(rt)
        if (lsz <= 1 && rsz <= 1 && !isPtrType(lt) && !isPtrType(rt)) {
          return (isUnsignedPrimitive(lt) && isUnsignedPrimitive(rt)) ? TYPE_UCHAR : TYPE_SINT
        }
        return (isUnsignedPrimitive(lt) || isUnsignedPrimitive(rt)) ? TYPE_UINT : TYPE_SINT
      }
      case 'ConditionalExpr':
        return inferExprType(expr.consequent)
      case 'AssignExpr':
        return inferExprType(expr.left)
      case 'SequenceExpr':
        return inferExprType(expr.expressions[expr.expressions.length - 1])
      default:
        return TYPE_UINT
    }
  }

  const tryClassifyLvalueSpace = (expr) => {
    if (!expr) return null
    if (expr.type === 'Identifier') {
      const v = lookupVar(expr.name)
      return v?.space ?? null
    }
    if (expr.type === 'MemberExpr') {
      if (expr.arrow) {
        const pt = inferExprType(expr.object)
        return pt?.to?.memory ? (PTR_SPACE_BY_MEM[pt.to.memory] || null) : null
      }
      return tryClassifyLvalueSpace(expr.object)
    }
    if (expr.type === 'IndexExpr') {
      const ot = inferExprType(expr.object)
      if (isArrayType(ot)) return tryClassifyLvalueSpace(expr.object)
      if (isPtrType(ot) && ot.to?.memory) return PTR_SPACE_BY_MEM[ot.to.memory] || null
    }
    return null
  }

  // ---- Code emission helpers ----
  const lines = []
  const emit = (text) => { lines.push(text) }
  const ins = (text, comment = '') => {
    emit(comment ? `    ${text.padEnd(24)} ; ${comment}` : `    ${text}`)
  }

  const emitLoadImm16 = (val) => {
    ins(`MOV R6, #${fmtHex2((val >> 8) & 0xff)}`)
    ins(`MOV R7, #${fmtHex2(val & 0xff)}`)
  }

  const emitLoadDirectByte = (addr, comment = '') => {
    ins(`MOV A, ${fmtHex2(addr)}`, comment)
    ins(`MOV R7, A`)
  }

  const emitStoreDirectByte = (addr, comment = '') => {
    ins(`MOV A, R7`, comment)
    ins(`MOV ${fmtHex2(addr)}, A`)
  }

  const emitLoadIdataByte = (addr, comment = '') => {
    ins(`MOV R0, #${fmtHex2(addr)}`, comment)
    ins(`MOV A, @R0`)
    ins(`MOV R7, A`)
  }

  const emitStoreIdataByte = (addr, comment = '') => {
    ins(`MOV R0, #${fmtHex2(addr)}`, comment)
    ins(`MOV A, R7`)
    ins(`MOV @R0, A`)
  }

  const emitLoadXdataByte = (addr, comment = '') => {
    ins(`MOV DPTR, #${fmtHex4(addr)}`, comment)
    ins(`MOVX A, @DPTR`)
    ins(`MOV R7, A`)
  }

  const emitStoreXdataByte = (addr, comment = '') => {
    ins(`MOV DPTR, #${fmtHex4(addr)}`, comment)
    ins(`MOV A, R7`)
    ins(`MOVX @DPTR, A`)
  }

  /**
   * Read `count` bytes (1, 2, or 3) from a fixed storage location `{ space, addr, label, offset }`.
   * Result placed in `R7` (1), `R6:R7` (2), or `R5:R6:R7` (3).
   */
  const isUnsignedCompare = (lt, rt) => {
    const ls = typeSize(lt)
    const rs = typeSize(rt)
    if (ls >= 2 && isUnsignedPrimitive(lt)) return true
    if (rs >= 2 && isUnsignedPrimitive(rt)) return true
    if (ls < 2 && rs < 2 && isUnsignedPrimitive(lt) && isUnsignedPrimitive(rt)) return true
    return false
  }

  const emitStoreToBit = (addr, srcType, comment = '') => {
    emitValueToBoolCarry(srcType)
    ins(`MOV ${fmtHex2(addr)}, C`, comment)
  }

  const emitLoadStatic = (space, addr, count, label = null, offset = 0, comment = '') => {
    const off = addr + offset
    if (space === 'bit') {
      ins(`CLR A`, comment)
      ins(`MOV C, ${fmtHex2(off)}`)
      ins(`RLC A`)
      ins(`MOV R7, A`)
      ins(`MOV R6, #0x00`)
      return
    }
    if (space === 'sfr') {
      ins(`MOV A, ${fmtHex2(off)}`, comment)
      ins(`MOV R7, A`)
      ins(`MOV R6, #0x00`)
      return
    }
    if (space === 'data') {
      if (count === 1) {
        emitLoadDirectByte(off, comment)
        ins(`MOV R6, #0x00`)
      } else if (count === 2) {
        ins(`MOV A, ${fmtHex2(off)}`, comment)
        ins(`MOV R6, A`)
        ins(`MOV A, ${fmtHex2(off + 1)}`)
        ins(`MOV R7, A`)
      } else {
        ins(`MOV A, ${fmtHex2(off)}`, comment)
        ins(`MOV R5, A`)
        ins(`MOV A, ${fmtHex2(off + 1)}`)
        ins(`MOV R6, A`)
        ins(`MOV A, ${fmtHex2(off + 2)}`)
        ins(`MOV R7, A`)
      }
      return
    }
    if (space === 'idata') {
      ins(`MOV R0, #${fmtHex2(off)}`, comment)
      if (count === 1) {
        ins(`MOV A, @R0`)
        ins(`MOV R7, A`)
        ins(`MOV R6, #0x00`)
      } else if (count === 2) {
        ins(`MOV A, @R0`)
        ins(`MOV R6, A`)
        ins(`INC R0`)
        ins(`MOV A, @R0`)
        ins(`MOV R7, A`)
      } else {
        ins(`MOV A, @R0`)
        ins(`MOV R5, A`)
        ins(`INC R0`)
        ins(`MOV A, @R0`)
        ins(`MOV R6, A`)
        ins(`INC R0`)
        ins(`MOV A, @R0`)
        ins(`MOV R7, A`)
      }
      return
    }
    if (space === 'xdata') {
      ins(`MOV DPTR, #${fmtHex4(off)}`, comment)
      if (count === 1) {
        ins(`MOVX A, @DPTR`)
        ins(`MOV R7, A`)
        ins(`MOV R6, #0x00`)
      } else if (count === 2) {
        ins(`MOVX A, @DPTR`)
        ins(`MOV R6, A`)
        ins(`INC DPTR`)
        ins(`MOVX A, @DPTR`)
        ins(`MOV R7, A`)
      } else {
        ins(`MOVX A, @DPTR`)
        ins(`MOV R5, A`)
        ins(`INC DPTR`)
        ins(`MOVX A, @DPTR`)
        ins(`MOV R6, A`)
        ins(`INC DPTR`)
        ins(`MOVX A, @DPTR`)
        ins(`MOV R7, A`)
      }
      return
    }
    if (space === 'code' && label) {
      ins(`MOV DPTR, #${label}`, comment)
      if (offset > 0) {
        ins(`MOV A, #${fmtHex2(offset & 0xff)}`)
        if (offset > 0xff) {
          ins(`ADD A, DPL`)
          ins(`MOV DPL, A`)
          ins(`MOV A, #${fmtHex2((offset >> 8) & 0xff)}`)
          ins(`ADDC A, DPH`)
          ins(`MOV DPH, A`)
        } else {
          if (count === 1) {
            ins(`MOVC A, @A+DPTR`)
            ins(`MOV R7, A`)
            ins(`MOV R6, #0x00`)
            return
          }
          ins(`ADD A, DPL`)
          ins(`MOV DPL, A`)
          ins(`CLR A`)
          ins(`ADDC A, DPH`)
          ins(`MOV DPH, A`)
        }
      }
      if (count === 1) {
        ins(`CLR A`)
        ins(`MOVC A, @A+DPTR`)
        ins(`MOV R7, A`)
        ins(`MOV R6, #0x00`)
      } else if (count === 2) {
        ins(`CLR A`)
        ins(`MOVC A, @A+DPTR`)
        ins(`MOV R6, A`)
        ins(`INC DPTR`)
        ins(`CLR A`)
        ins(`MOVC A, @A+DPTR`)
        ins(`MOV R7, A`)
      } else {
        ins(`CLR A`)
        ins(`MOVC A, @A+DPTR`)
        ins(`MOV R5, A`)
        ins(`INC DPTR`)
        ins(`CLR A`)
        ins(`MOVC A, @A+DPTR`)
        ins(`MOV R6, A`)
        ins(`INC DPTR`)
        ins(`CLR A`)
        ins(`MOVC A, @A+DPTR`)
        ins(`MOV R7, A`)
      }
    }
  }

  /**
   * Store `count` bytes (1, 2, or 3) from `R7` / `R6:R7` / `R5:R6:R7` to fixed storage.
   */
  const emitStoreStatic = (space, addr, count, offset = 0, comment = '') => {
    const off = addr + offset
    if (space === 'bit') {
      ins(`MOV A, R7`, comment)
      ins(`ADD A, #0xFF`) // CY=1 iff A != 0
      ins(`MOV ${fmtHex2(off)}, C`)
      return
    }
    if (space === 'sfr') {
      emitStoreDirectByte(off, comment)
      return
    }
    if (space === 'data') {
      if (count === 1) {
        emitStoreDirectByte(off, comment)
      } else if (count === 2) {
        ins(`MOV A, R6`, comment)
        ins(`MOV ${fmtHex2(off)}, A`)
        ins(`MOV A, R7`)
        ins(`MOV ${fmtHex2(off + 1)}, A`)
      } else {
        ins(`MOV A, R5`, comment)
        ins(`MOV ${fmtHex2(off)}, A`)
        ins(`MOV A, R6`)
        ins(`MOV ${fmtHex2(off + 1)}, A`)
        ins(`MOV A, R7`)
        ins(`MOV ${fmtHex2(off + 2)}, A`)
      }
      return
    }
    if (space === 'idata') {
      ins(`MOV R0, #${fmtHex2(off)}`, comment)
      if (count === 1) {
        ins(`MOV A, R7`)
        ins(`MOV @R0, A`)
      } else if (count === 2) {
        ins(`MOV A, R6`)
        ins(`MOV @R0, A`)
        ins(`INC R0`)
        ins(`MOV A, R7`)
        ins(`MOV @R0, A`)
      } else {
        ins(`MOV A, R5`)
        ins(`MOV @R0, A`)
        ins(`INC R0`)
        ins(`MOV A, R6`)
        ins(`MOV @R0, A`)
        ins(`INC R0`)
        ins(`MOV A, R7`)
        ins(`MOV @R0, A`)
      }
      return
    }
    if (space === 'xdata') {
      ins(`MOV DPTR, #${fmtHex4(off)}`, comment)
      if (count === 1) {
        ins(`MOV A, R7`)
        ins(`MOVX @DPTR, A`)
      } else if (count === 2) {
        ins(`MOV A, R6`)
        ins(`MOVX @DPTR, A`)
        ins(`INC DPTR`)
        ins(`MOV A, R7`)
        ins(`MOVX @DPTR, A`)
      } else {
        ins(`MOV A, R5`)
        ins(`MOVX @DPTR, A`)
        ins(`INC DPTR`)
        ins(`MOV A, R6`)
        ins(`MOVX @DPTR, A`)
        ins(`INC DPTR`)
        ins(`MOV A, R7`)
        ins(`MOVX @DPTR, A`)
      }
    }
  }

  /** Load 1 byte from generic pointer in `R5:R6:R7` into `R7` (`R6=0`). */
  const emitGenLoad8 = () => {
    usedHelpers.add('gload8')
    ins(`LCALL __rt_gload8`)
    ins(`MOV R6, #0x00`)
  }

  /** Load 2 bytes from generic pointer in `R5:R6:R7` into `R6:R7`. */
  const emitGenLoad16 = () => {
    usedHelpers.add('gload16')
    ins(`LCALL __rt_gload16`)
  }

  /** Load 3 bytes from generic pointer in `R5:R6:R7` into `R5:R6:R7`. */
  const emitGenLoad24 = () => {
    usedHelpers.add('gload24')
    ins(`LCALL __rt_gload24`)
  }

  /** Store 1 byte (`R3`) to generic pointer in `R5:R6:R7`. */
  const emitGenStore8 = () => {
    usedHelpers.add('gstore8')
    ins(`LCALL __rt_gstore8`)
  }

  /** Store 2 bytes (`R2:R3`) to generic pointer in `R5:R6:R7`. */
  const emitGenStore16 = () => {
    usedHelpers.add('gstore16')
    ins(`LCALL __rt_gstore16`)
  }

  /** Store 3 bytes (`R1:R2:R3`) to generic pointer in `R5:R6:R7`. */
  const emitGenStore24 = () => {
    usedHelpers.add('gstore24')
    ins(`LCALL __rt_gstore24`)
  }

  const emitPush16 = () => {
    ins(`MOV A, R6`)
    ins(`PUSH ACC`)
    ins(`MOV A, R7`)
    ins(`PUSH ACC`)
  }

  const emitPop16ToR4R5 = () => {
    ins(`POP ACC`)
    ins(`MOV R5, A`)
    ins(`POP ACC`)
    ins(`MOV R4, A`)
  }

  const emitPush24 = () => {
    ins(`MOV A, R5`)
    ins(`PUSH ACC`)
    ins(`MOV A, R6`)
    ins(`PUSH ACC`)
    ins(`MOV A, R7`)
    ins(`PUSH ACC`)
  }

  const emitPop24ToR3R4R5 = () => {
    ins(`POP ACC`)
    ins(`MOV R5, A`)
    ins(`POP ACC`)
    ins(`MOV R4, A`)
    ins(`POP ACC`)
    ins(`MOV R3, A`)
  }

  const emitAdd16Offset = (offset) => {
    if (!offset) return
    const lo = offset & 0xff
    const hi = (offset >> 8) & 0xff
    ins(`MOV A, R7`)
    ins(`ADD A, #${fmtHex2(lo)}`)
    ins(`MOV R7, A`)
    ins(`MOV A, R6`)
    ins(`ADDC A, #${fmtHex2(hi)}`)
    ins(`MOV R6, A`)
  }

  const emitSignExtendIfNeeded = (exprType) => {
    if (typeSize(exprType) === 1 && !isUnsignedPrimitive(exprType) && !isBitType(exprType)) {
      const nonNeg = freshLabel('sext')
      ins(`MOV A, R7`)
      ins(`MOV R6, #0x00`)
      ins(`JNB ACC.7, ${nonNeg}`)
      ins(`MOV R6, #0xFF`)
      emit(`${nonNeg}:`)
    }
  }

  const emitValueToBoolCarry = (exprType) => {
    if (isBitType(exprType)) {
      ins(`MOV A, R7`)
      ins(`ADD A, #0xFF`)
    } else if (typeSize(exprType) === 1) {
      ins(`MOV A, R7`)
      ins(`ADD A, #0xFF`)
    } else {
      ins(`MOV A, R6`)
      ins(`ORL A, R7`)
      ins(`ADD A, #0xFF`)
    }
  }

  /**
   * Resolve an lvalue expression into either:
   * - `{ kind: 'bit', addr }` (sbit or bit variable)
   * - `{ kind: 'static', space, addr, label, offset, type, size }`
   * - `{ kind: 'dynamic', type, size }` (code emitted to compute generic ptr in `R5:R6:R7`)
   */
  const resolveLvalue = (expr, emitCode = true) => {
    if (expr.type === 'Identifier') {
      if (sbits.has(expr.name)) {
        return { kind: 'bit', addr: sbits.get(expr.name), name: expr.name, type: TYPE_BIT, size: 1 }
      }
      if (sfrs.has(expr.name)) {
        return { kind: 'static', space: 'sfr', addr: sfrs.get(expr.name), label: null, offset: 0, name: expr.name, type: TYPE_UCHAR, size: 1 }
      }
      const v = lookupVar(expr.name)
      if (!v) {
        if (emitCode) errorAt(expr, `Undefined identifier '${expr.name}'`)
        return null
      }
      if (v.space === 'bit') {
        return { kind: 'bit', addr: v.addr, name: expr.name, type: v.type, size: 1 }
      }
      return { kind: 'static', space: v.space, addr: v.addr, label: v.label, offset: 0, name: expr.name, type: v.type, size: v.size }
    }

    if (expr.type === 'MemberExpr') {
      if (!expr.arrow) {
        const base = resolveLvalue(expr.object, emitCode)
        if (!base) return null
        const sInfo = resolveStruct(base.type)
        const field = sInfo?.members.find((m) => m.name === expr.property)
        if (!field) {
          if (emitCode) errorAt(expr, `Struct has no member '${expr.property}'`)
          return null
        }
        if (base.kind === 'static') {
          return {
            kind: 'static',
            space: base.space,
            addr: base.addr,
            label: base.label,
            offset: base.offset + field.offset,
            name: `${base.name ?? ''}.${field.name}`,
            type: field.type,
            size: field.size,
          }
        }
        if (base.kind === 'dynamic') {
          if (emitCode) emitAdd16Offset(field.offset)
          return { kind: 'dynamic', type: field.type, size: field.size }
        }
      } else {
        const ptrType = inferExprType(expr.object)
        if (!isPtrType(ptrType)) {
          if (emitCode) errorAt(expr, `Operator '->' requires a pointer`)
          return null
        }
        const sInfo = resolveStruct(ptrType.to)
        const field = sInfo?.members.find((m) => m.name === expr.property)
        if (!field) {
          if (emitCode) errorAt(expr, `Struct has no member '${expr.property}'`)
          return null
        }
        if (emitCode) {
          emitExprAsGenericPtr(expr.object)
          emitAdd16Offset(field.offset)
        }
        return { kind: 'dynamic', type: field.type, size: field.size }
      }
    }

    if (expr.type === 'IndexExpr') {
      const objType = inferExprType(expr.object)
      const elemType = isArrayType(objType) ? objType.elementType : isPtrType(objType) ? objType.to : TYPE_UCHAR
      const elemSize = Math.max(1, typeSize(elemType, expr))
      const constIdx = evalConstExpr(expr.index)

      if (isArrayType(objType) && constIdx.ok) {
        const base = resolveLvalue(expr.object, emitCode)
        if (base?.kind === 'static') {
          return {
            kind: 'static',
            space: base.space,
            addr: base.addr,
            label: base.label,
            offset: base.offset + constIdx.value * elemSize,
            type: elemType,
            size: elemSize,
          }
        }
        if (base?.kind === 'dynamic') {
          if (emitCode) emitAdd16Offset(constIdx.value * elemSize)
          return { kind: 'dynamic', type: elemType, size: elemSize }
        }
      }

      if (emitCode) {
        emitExprAsGenericPtr(expr.object)
        emitPush24()
        emitExpr(expr.index)
        if (elemSize !== 1) {
          emitPush16()
          emitLoadImm16(elemSize)
          emitPop16ToR4R5()
          usedHelpers.add('mul16')
          ins(`LCALL __rt_mul16`)
        }
        // R6:R7 = byte offset; pop base ptr into R3:R4:R5
        emitPop24ToR3R4R5()
        ins(`MOV A, R5`)
        ins(`ADD A, R7`)
        ins(`MOV R7, A`)
        ins(`MOV A, R4`)
        ins(`ADDC A, R6`)
        ins(`MOV R6, A`)
        ins(`MOV A, R3`)
        ins(`MOV R5, A`)
      }
      return { kind: 'dynamic', type: elemType, size: elemSize }
    }

    if (expr.type === 'UnaryExpr' && expr.operator === '*') {
      const innerType = inferExprType(expr.argument)
      const elemType = isPtrType(innerType) ? innerType.to : isArrayType(innerType) ? innerType.elementType : TYPE_UCHAR
      const elemSize = Math.max(1, typeSize(elemType, expr))
      if (emitCode) {
        emitExprAsGenericPtr(expr.argument)
      }
      return { kind: 'dynamic', type: elemType, size: elemSize }
    }

    if (emitCode) errorAt(expr, `Expression is not assignable`)
    return null
  }

  /**
   * Load the address of an expression as a 3-byte generic pointer in `R5:R6:R7`.
   */
  const emitExprAsGenericPtr = (expr) => {
    if (expr.type === 'StringLiteral') {
      const lbl = internString(expr.value)
      ins(`MOV R5, #${fmtHex2(TAG_CODE)}`, JSON.stringify(expr.value))
      ins(`MOV R6, #HIGH(${lbl})`)
      ins(`MOV R7, #LOW(${lbl})`)
      return
    }
    const t = inferExprType(expr)
    if (isArrayType(t)) {
      const lv = resolveLvalue(expr, true)
      if (lv?.kind === 'static') {
        if (lv.space === 'code' && lv.label) {
          ins(`MOV R5, #${fmtHex2(TAG_CODE)}`, `&${lv.name ?? ''}`)
          ins(`MOV R6, #HIGH(${lv.label})`)
          ins(`MOV R7, #LOW(${lv.label})`)
          emitAdd16Offset(lv.offset)
        } else {
          const eff = lv.addr + lv.offset
          ins(`MOV R5, #${fmtHex2(spaceToTag(lv.space))}`, `&${lv.name ?? ''}`)
          ins(`MOV R6, #${fmtHex2((eff >> 8) & 0xff)}`)
          ins(`MOV R7, #${fmtHex2(eff & 0xff)}`)
        }
      }
      return
    }
    if (isSpecificPtrType(t)) {
      emitExpr(expr)
      ins(`MOV R5, #${fmtHex2(spaceToTag(t.to.memory))}`)
      return
    }
    emitExpr(expr)
    if (!isGenericPtrType(t)) {
      // Integer cast or array fallback -> tag defaults to DATA/IDATA
      ins(`MOV R5, #${fmtHex2(TAG_IDATA)}`)
    }
  }

  const emitLoadFromLvalue = (lv, t) => {
    if (!lv) return
    if (lv.kind === 'bit') {
      emitLoadStatic('bit', lv.addr, 1, null, 0, lv.name)
      return
    }
    const size = isGenericPtrType(t) ? 3 : Math.min(3, Math.max(1, typeSize(t)))
    if (lv.kind === 'static') {
      emitLoadStatic(lv.space, lv.addr, size, lv.label, lv.offset, lv.name)
      if (isSpecificPtrType(t)) {
        // Keep R6:R7
      }
      return
    }
    if (size === 1) emitGenLoad8()
    else if (size === 2) emitGenLoad16()
    else emitGenLoad24()
  }

  const emitStoreToLvalue = (lv, t, srcType = TYPE_UINT) => {
    if (!lv) return
    if (lv.kind === 'bit') {
      emitStoreToBit(lv.addr, srcType, lv.name)
      return
    }
    const size = isGenericPtrType(t) ? 3 : Math.min(3, Math.max(1, typeSize(t)))
    if (lv.kind === 'static') {
      emitStoreStatic(lv.space, lv.addr, size, lv.offset, lv.name)
      return
    }
    errorAt(null, 'Internal error: dynamic store called without saved pointer')
  }

  /**
   * Clean dynamic lvalue assignment using exact stack layout.
   */
  const emitAssignDynamic = (left, rightExpr, op = '=') => {
    const leftType = inferExprType(left)
    const size = isGenericPtrType(leftType) ? 3 : Math.min(3, Math.max(1, typeSize(leftType)))
    const dynLv = resolveLvalue(left, true)
    if (!dynLv) return
    // R5:R6:R7 holds destination generic pointer
    emitPush24()

    if (op === '=') {
      if (isGenericPtrType(leftType)) emitExprAsGenericPtr(rightExpr)
      else emitExpr(rightExpr)
    } else {
      // Reload pointer from top of stack without popping
      ins(`MOV A, SP`)
      ins(`MOV R0, A`)
      ins(`MOV A, @R0`)
      ins(`MOV R7, A`)
      ins(`DEC R0`)
      ins(`MOV A, @R0`)
      ins(`MOV R6, A`)
      ins(`DEC R0`)
      ins(`MOV A, @R0`)
      ins(`MOV R5, A`)
      if (size === 1) emitGenLoad8()
      else if (size === 2) emitGenLoad16()
      else emitGenLoad24()
      emitSignExtendIfNeeded(leftType)
      const binOp = op.slice(0, -1)
      if (isGenericPtrType(leftType) && (binOp === '+' || binOp === '-')) {
        ins(`MOV A, R5`)
        ins(`PUSH ACC`)
        emitPush16()
        emitExpr(rightExpr)
        const scale = Math.max(1, typeSize(leftType.to))
        if (scale !== 1) {
          emitPush16()
          emitLoadImm16(scale)
          emitPop16ToR4R5()
          usedHelpers.add('mul16')
          ins(`LCALL __rt_mul16`)
        }
        emitPop16ToR4R5()
        emitBinaryOp16(binOp, true)
        ins(`POP ACC`)
        ins(`MOV R5, A`)
      } else {
        emitPush16()
        emitExpr(rightExpr)
        emitSignExtendIfNeeded(inferExprType(rightExpr))
        emitPop16ToR4R5()
        emitBinaryOp16(binOp, isUnsignedCompare(leftType, inferExprType(rightExpr)))
      }
    }

    // Move value into R1:R2:R3, then pop dest ptr into R5:R6:R7
    if (size === 1) {
      ins(`MOV A, R7`)
      ins(`MOV R3, A`)
    } else if (size === 2) {
      ins(`MOV A, R6`)
      ins(`MOV R2, A`)
      ins(`MOV A, R7`)
      ins(`MOV R3, A`)
    } else {
      ins(`MOV A, R5`)
      ins(`MOV R1, A`)
      ins(`MOV A, R6`)
      ins(`MOV R2, A`)
      ins(`MOV A, R7`)
      ins(`MOV R3, A`)
    }
    ins(`POP ACC`)
    ins(`MOV R7, A`)
    ins(`POP ACC`)
    ins(`MOV R6, A`)
    ins(`POP ACC`)
    ins(`MOV R5, A`)
    if (size === 1) emitGenStore8()
    else if (size === 2) emitGenStore16()
    else emitGenStore24()
    // Leave assigned value in R5:R6:R7
    if (size === 1) {
      ins(`MOV A, R3`)
      ins(`MOV R7, A`)
      ins(`MOV R6, #0x00`)
    } else if (size === 2) {
      ins(`MOV A, R2`)
      ins(`MOV R6, A`)
      ins(`MOV A, R3`)
      ins(`MOV R7, A`)
    } else {
      ins(`MOV A, R1`)
      ins(`MOV R5, A`)
      ins(`MOV A, R2`)
      ins(`MOV R6, A`)
      ins(`MOV A, R3`)
      ins(`MOV R7, A`)
    }
  }

  const emitAssign = (left, rightExpr, op = '=') => {
    const leftType = inferExprType(left)
    const size = isGenericPtrType(leftType) ? 3 : Math.min(3, Math.max(1, typeSize(leftType)))

    // Direct sbit constant/toggle fast path
    if (left.type === 'Identifier' && sbits.has(left.name) && op === '=') {
      const bitAddr = sbits.get(left.name)
      if (rightExpr.type === 'IntLiteral') {
        ins(rightExpr.value ? `SETB ${fmtHex2(bitAddr)}` : `CLR ${fmtHex2(bitAddr)}`, `${left.name} = ${rightExpr.value ? 1 : 0}`)
        ins(`MOV R6, #0x00`)
        ins(`MOV R7, #${rightExpr.value ? '0x01' : '0x00'}`)
        return
      }
      if (rightExpr.type === 'UnaryExpr' && (rightExpr.operator === '!' || rightExpr.operator === '~')
        && rightExpr.argument?.type === 'Identifier' && rightExpr.argument.name === left.name) {
        ins(`CPL ${fmtHex2(bitAddr)}`, `${left.name} = !${left.name}`)
        emitLoadStatic('bit', bitAddr, 1, null, 0, left.name)
        return
      }
    }

    const lv = resolveLvalue(left, false)
    if (lv && (lv.kind === 'static' || lv.kind === 'bit')) {
      if (op === '=') {
        if (rightExpr.type === 'IntLiteral' && lv.kind === 'static' && (lv.space === 'sfr' || lv.space === 'data')) {
          if (size === 1) {
            const v = rightExpr.value & 0xff
            ins(`MOV ${fmtHex2(lv.addr + lv.offset)}, #${fmtHex2(v)}`, `${lv.name ?? ''} = ${fmtHex2(v)}`)
            ins(`MOV R6, #0x00`)
            ins(`MOV R7, #${fmtHex2(v)}`)
            return
          }
          if (size === 2 && lv.space === 'data') {
            const v = rightExpr.value & 0xffff
            ins(`MOV ${fmtHex2(lv.addr + lv.offset)}, #${fmtHex2((v >> 8) & 0xff)}`, `${lv.name ?? ''} = ${v}`)
            ins(`MOV ${fmtHex2(lv.addr + lv.offset + 1)}, #${fmtHex2(v & 0xff)}`)
            emitLoadImm16(v)
            return
          }
        }
        if (isStructType(leftType)) {
          emitStructCopy(lv, rightExpr, leftType)
          return
        }
        if (isGenericPtrType(leftType)) emitExprAsGenericPtr(rightExpr)
        else emitExpr(rightExpr)
        emitStoreToLvalue(lv, leftType, inferExprType(rightExpr))
        return
      }

      const binOp = op.slice(0, -1)
      if (isGenericPtrType(leftType) && (binOp === '+' || binOp === '-')) {
        emitLoadFromLvalue(lv, leftType)
        ins(`MOV A, R5`)
        ins(`PUSH ACC`)
        emitPush16()
        emitExpr(rightExpr)
        const scale = Math.max(1, typeSize(leftType.to))
        if (scale !== 1) {
          emitPush16()
          emitLoadImm16(scale)
          emitPop16ToR4R5()
          usedHelpers.add('mul16')
          ins(`LCALL __rt_mul16`)
        }
        emitPop16ToR4R5()
        emitBinaryOp16(binOp, true)
        ins(`POP ACC`)
        ins(`MOV R5, A`)
      } else {
        emitLoadFromLvalue(lv, leftType)
        emitSignExtendIfNeeded(leftType)
        emitPush16()
        emitExpr(rightExpr)
        emitSignExtendIfNeeded(inferExprType(rightExpr))
        emitPop16ToR4R5()
        emitBinaryOp16(binOp, isUnsignedCompare(leftType, inferExprType(rightExpr)))
      }
      emitStoreToLvalue(lv, leftType, TYPE_UINT)
      return
    }

    emitAssignDynamic(left, rightExpr, op)
  }

  const emitStructCopy = (dstLv, srcExpr, structType) => {
    const info = resolveStruct(structType)
    if (!info) return
    const srcLv = resolveLvalue(srcExpr, false)
    if (srcLv?.kind === 'static') {
      for (let i = 0; i < info.size; i += 1) {
        emitLoadStatic(srcLv.space, srcLv.addr, 1, srcLv.label, srcLv.offset + i)
        emitStoreStatic(dstLv.space, dstLv.addr, 1, dstLv.offset + i)
      }
    } else {
      emitExprAsGenericPtr(srcExpr)
      for (let i = 0; i < info.size; i += 1) {
        emitPush24()
        if (i > 0) emitAdd16Offset(i)
        emitGenLoad8()
        emitStoreStatic(dstLv.space, dstLv.addr, 1, dstLv.offset + i)
        ins(`POP ACC`)
        ins(`MOV R7, A`)
        ins(`POP ACC`)
        ins(`MOV R6, A`)
        ins(`POP ACC`)
        ins(`MOV R5, A`)
      }
    }
  }

  /**
   * Perform binary op: `R4:R5 <op> R6:R7 -> R6:R7`.
   */
  const emitBinaryOp16 = (op, unsigned = true) => {
    switch (op) {
      case '+':
        ins(`MOV A, R5`)
        ins(`ADD A, R7`)
        ins(`MOV R7, A`)
        ins(`MOV A, R4`)
        ins(`ADDC A, R6`)
        ins(`MOV R6, A`)
        return
      case '-':
        ins(`CLR C`)
        ins(`MOV A, R5`)
        ins(`SUBB A, R7`)
        ins(`MOV R7, A`)
        ins(`MOV A, R4`)
        ins(`SUBB A, R6`)
        ins(`MOV R6, A`)
        return
      case '&':
        ins(`MOV A, R4`)
        ins(`ANL A, R6`)
        ins(`MOV R6, A`)
        ins(`MOV A, R5`)
        ins(`ANL A, R7`)
        ins(`MOV R7, A`)
        return
      case '|':
        ins(`MOV A, R4`)
        ins(`ORL A, R6`)
        ins(`MOV R6, A`)
        ins(`MOV A, R5`)
        ins(`ORL A, R7`)
        ins(`MOV R7, A`)
        return
      case '^':
        ins(`MOV A, R4`)
        ins(`XRL A, R6`)
        ins(`MOV R6, A`)
        ins(`MOV A, R5`)
        ins(`XRL A, R7`)
        ins(`MOV R7, A`)
        return
      case '*':
        usedHelpers.add('mul16')
        ins(`LCALL __rt_mul16`)
        return
      case '/':
        if (unsigned) {
          usedHelpers.add('udiv16')
          ins(`LCALL __rt_udiv16`)
        } else {
          usedHelpers.add('udiv16')
          usedHelpers.add('sdiv16')
          ins(`LCALL __rt_sdiv16`)
        }
        return
      case '%':
        if (unsigned) {
          usedHelpers.add('udiv16')
          ins(`LCALL __rt_udiv16`)
          ins(`MOV A, R4`)
          ins(`MOV R6, A`)
          ins(`MOV A, R5`)
          ins(`MOV R7, A`)
        } else {
          usedHelpers.add('udiv16')
          usedHelpers.add('smod16')
          ins(`LCALL __rt_smod16`)
        }
        return
      case '<<':
        usedHelpers.add('shl16')
        ins(`LCALL __rt_shl16`)
        return
      case '>>':
        if (unsigned) {
          usedHelpers.add('shr16u')
          ins(`LCALL __rt_shr16u`)
        } else {
          usedHelpers.add('shr16s')
          ins(`LCALL __rt_shr16s`)
        }
        return
      case '==': {
        const fail = freshLabel('eqf')
        const end = freshLabel('eqe')
        ins(`MOV A, R5`)
        ins(`XRL A, R7`)
        ins(`JNZ ${fail}`)
        ins(`MOV A, R4`)
        ins(`XRL A, R6`)
        ins(`JNZ ${fail}`)
        ins(`MOV R6, #0x00`)
        ins(`MOV R7, #0x01`)
        ins(`SJMP ${end}`)
        emit(`${fail}:`)
        ins(`MOV R6, #0x00`)
        ins(`MOV R7, #0x00`)
        emit(`${end}:`)
        return
      }
      case '!=': {
        const eq = freshLabel('neqf')
        const end = freshLabel('neqe')
        ins(`MOV A, R5`)
        ins(`XRL A, R7`)
        ins(`JNZ ${eq}`)
        ins(`MOV A, R4`)
        ins(`XRL A, R6`)
        ins(`JNZ ${eq}`)
        ins(`MOV R6, #0x00`)
        ins(`MOV R7, #0x00`)
        ins(`SJMP ${end}`)
        emit(`${eq}:`)
        ins(`MOV R6, #0x00`)
        ins(`MOV R7, #0x01`)
        emit(`${end}:`)
        return
      }
      case '<':
      case '<=':
      case '>':
      case '>=': {
        // Compute C = (left < right) or (right < left)
        const swap = op === '>' || op === '<='
        const invert = op === '>=' || op === '<='
        const lo1 = swap ? 'R7' : 'R5'
        const hi1 = swap ? 'R6' : 'R4'
        const lo2 = swap ? 'R5' : 'R7'
        const hi2 = swap ? 'R4' : 'R6'
        ins(`CLR C`)
        ins(`MOV A, ${lo1}`)
        ins(`SUBB A, ${lo2}`)
        ins(`MOV A, ${hi1}`)
        ins(`SUBB A, ${hi2}`)
        if (!unsigned) {
          const skipCpl = freshLabel('cmpov')
          ins(`MOV C, ACC.7`)
          ins(`JNB OV, ${skipCpl}`)
          ins(`CPL C`)
          emit(`${skipCpl}:`)
        }
        if (invert) ins(`CPL C`)
        ins(`CLR A`)
        ins(`RLC A`)
        ins(`MOV R7, A`)
        ins(`MOV R6, #0x00`)
        return
      }
      default:
        errorAt(null, `Unsupported binary operator: ${op}`)
    }
  }

  /**
   * Emit expression leaving value in `R7` (8-bit), `R6:R7` (16-bit), or `R5:R6:R7` (generic ptr).
   */
  const emitExpr = (expr) => {
    if (!expr) return
    switch (expr.type) {
      case 'IntLiteral': {
        emitLoadImm16(expr.value & 0xffff)
        return
      }
      case 'CharLiteral': {
        ins(`MOV R6, #0x00`)
        ins(`MOV R7, #${fmtHex2(expr.value & 0xff)}`)
        return
      }
      case 'StringLiteral': {
        emitExprAsGenericPtr(expr)
        return
      }
      case 'Identifier': {
        if (sbits.has(expr.name)) {
          emitLoadStatic('bit', sbits.get(expr.name), 1, null, 0, expr.name)
          return
        }
        if (sfrs.has(expr.name)) {
          emitLoadStatic('sfr', sfrs.get(expr.name), 1, null, 0, expr.name)
          return
        }
        const v = lookupVar(expr.name)
        if (!v) {
          errorAt(expr, `Undefined identifier '${expr.name}'`)
          return
        }
        if (isArrayType(v.type)) {
          emitExprAsGenericPtr(expr)
          return
        }
        if (v.space === 'bit') {
          emitLoadStatic('bit', v.addr, 1, null, 0, expr.name)
          return
        }
        const sz = isGenericPtrType(v.type) ? 3 : Math.min(3, Math.max(1, v.size))
        emitLoadStatic(v.space, v.addr, sz, v.label, 0, expr.name)
        return
      }
      case 'MemberExpr':
      case 'IndexExpr': {
        const t = inferExprType(expr)
        if (isArrayType(t)) {
          emitExprAsGenericPtr(expr)
          return
        }
        const lv = resolveLvalue(expr, true)
        emitLoadFromLvalue(lv, t)
        return
      }
      case 'SizeofTypeExpr': {
        emitLoadImm16(typeSize(expr.targetType, expr))
        return
      }
      case 'CastExpr': {
        if (isGenericPtrType(expr.targetType)) {
          emitExprAsGenericPtr(expr.argument)
          return
        }
        emitExpr(expr.argument)
        const sz = typeSize(expr.targetType, expr)
        if (isBitType(expr.targetType)) {
          emitValueToBoolCarry(inferExprType(expr.argument))
          ins(`CLR A`)
          ins(`RLC A`)
          ins(`MOV R7, A`)
          ins(`MOV R6, #0x00`)
        } else if (sz === 1) {
          if (isUnsignedPrimitive(expr.targetType)) {
            ins(`MOV R6, #0x00`)
          } else {
            emitSignExtendIfNeeded(expr.targetType)
          }
        }
        return
      }
      case 'UnaryExpr': {
        if (expr.operator === 'sizeof') {
          emitLoadImm16(typeSize(inferExprType(expr.argument), expr))
          return
        }
        if (expr.operator === '&') {
          const lv = resolveLvalue(expr.argument, true)
          if (lv?.kind === 'static') {
            if (lv.space === 'code' && lv.label) {
              ins(`MOV R5, #${fmtHex2(TAG_CODE)}`)
              ins(`MOV R6, #HIGH(${lv.label})`)
              ins(`MOV R7, #LOW(${lv.label})`)
              emitAdd16Offset(lv.offset)
            } else {
              const eff = lv.addr + lv.offset
              ins(`MOV R5, #${fmtHex2(spaceToTag(lv.space))}`)
              ins(`MOV R6, #${fmtHex2((eff >> 8) & 0xff)}`)
              ins(`MOV R7, #${fmtHex2(eff & 0xff)}`)
            }
          }
          // If dynamic, R5:R6:R7 already holds the pointer!
          return
        }
        if (expr.operator === '*') {
          const innerType = inferExprType(expr.argument)
          const elemType = isPtrType(innerType) ? innerType.to : isArrayType(innerType) ? innerType.elementType : TYPE_UCHAR
          emitExprAsGenericPtr(expr.argument)
          const sz = isGenericPtrType(elemType) ? 3 : Math.min(3, Math.max(1, typeSize(elemType, expr)))
          if (sz === 1) emitGenLoad8()
          else if (sz === 2) emitGenLoad16()
          else emitGenLoad24()
          return
        }
        if (expr.operator === '++' || expr.operator === '--') {
          const isInc = expr.operator === '++'
          const argType = inferExprType(expr.argument)
          const delta = isPtrType(argType) ? Math.max(1, typeSize(argType.to)) : 1
          const size = isGenericPtrType(argType) ? 3 : Math.min(3, Math.max(1, typeSize(argType)))
          const lv = resolveLvalue(expr.argument, false)

          if (lv && (lv.kind === 'static' || lv.kind === 'bit')) {
            emitLoadFromLvalue(lv, argType)
            if (isGenericPtrType(argType)) {
              // R5:R6:R7 holds pointer
              if (!expr.prefix) emitPush24()
              emitAdd16Offset(isInc ? delta : -delta)
              emitStoreToLvalue(lv, argType)
              if (!expr.prefix) {
                ins(`POP ACC`)
                ins(`MOV R7, A`)
                ins(`POP ACC`)
                ins(`MOV R6, A`)
                ins(`POP ACC`)
                ins(`MOV R5, A`)
              }
            } else {
              if (!expr.prefix) emitPush16()
              if (size === 1) {
                ins(isInc ? `INC R7` : `DEC R7`)
                ins(`MOV R6, #0x00`)
              } else {
                emitAdd16Offset(isInc ? delta : -delta)
              }
              emitStoreToLvalue(lv, argType)
              if (!expr.prefix) {
                ins(`POP ACC`)
                ins(`MOV R7, A`)
                ins(`POP ACC`)
                ins(`MOV R6, A`)
              }
            }
            return
          }

          // Dynamic ++/--
          const dynLv = resolveLvalue(expr.argument, true)
          if (!dynLv) return
          emitPush24() // save addr
          if (size === 1) emitGenLoad8()
          else if (size === 2) emitGenLoad16()
          else emitGenLoad24()
          if (!expr.prefix) {
            // Save old value
            if (size === 1) { ins(`MOV A, R7`); ins(`PUSH ACC`) }
            else if (size === 2) emitPush16()
            else emitPush24()
          }
          if (size === 1) { ins(isInc ? `INC R7` : `DEC R7`); ins(`MOV A, R7`); ins(`MOV R3, A`) }
          else if (size === 2) { emitAdd16Offset(isInc ? delta : -delta); ins(`MOV A, R6`); ins(`MOV R2, A`); ins(`MOV A, R7`); ins(`MOV R3, A`) }
          else { emitAdd16Offset(isInc ? delta : -delta); ins(`MOV A, R5`); ins(`MOV R1, A`); ins(`MOV A, R6`); ins(`MOV R2, A`); ins(`MOV A, R7`); ins(`MOV R3, A`) }
          const ptrStackDepth = !expr.prefix ? size : 0
          if (ptrStackDepth === 0) {
            ins(`POP ACC`); ins(`MOV R7, A`)
            ins(`POP ACC`); ins(`MOV R6, A`)
            ins(`POP ACC`); ins(`MOV R5, A`)
          } else {
            ins(`MOV A, SP`)
            ins(`CLR C`)
            ins(`SUBB A, #${fmtHex2(ptrStackDepth)}`)
            ins(`MOV R0, A`)
            ins(`MOV A, @R0`); ins(`MOV R7, A`)
            ins(`DEC R0`); ins(`MOV A, @R0`); ins(`MOV R6, A`)
            ins(`DEC R0`); ins(`MOV A, @R0`); ins(`MOV R5, A`)
          }
          if (size === 1) emitGenStore8()
          else if (size === 2) emitGenStore16()
          else emitGenStore24()
          if (!expr.prefix) {
            if (size === 1) { ins(`POP ACC`); ins(`MOV R7, A`); ins(`MOV R6, #0x00`) }
            else if (size === 2) { ins(`POP ACC`); ins(`MOV R7, A`); ins(`POP ACC`); ins(`MOV R6, A`) }
            else { ins(`POP ACC`); ins(`MOV R7, A`); ins(`POP ACC`); ins(`MOV R6, A`); ins(`POP ACC`); ins(`MOV R5, A`) }
            ins(`DEC SP`) // remove saved addr (3 bytes)
            ins(`DEC SP`)
            ins(`DEC SP`)
          } else {
            if (size === 1) { ins(`MOV A, R3`); ins(`MOV R7, A`); ins(`MOV R6, #0x00`) }
            else if (size === 2) { ins(`MOV A, R2`); ins(`MOV R6, A`); ins(`MOV A, R3`); ins(`MOV R7, A`) }
            else { ins(`MOV A, R1`); ins(`MOV R5, A`); ins(`MOV A, R2`); ins(`MOV R6, A`); ins(`MOV A, R3`); ins(`MOV R7, A`) }
          }
          return
        }
        emitExpr(expr.argument)
        switch (expr.operator) {
          case '+':
            return
          case '-':
            ins(`CLR C`)
            ins(`CLR A`)
            ins(`SUBB A, R7`)
            ins(`MOV R7, A`)
            ins(`CLR A`)
            ins(`SUBB A, R6`)
            ins(`MOV R6, A`)
            return
          case '~':
            ins(`MOV A, R7`)
            ins(`CPL A`)
            ins(`MOV R7, A`)
            ins(`MOV A, R6`)
            ins(`CPL A`)
            ins(`MOV R6, A`)
            return
          case '!': {
            const isZero = freshLabel('notz')
            const end = freshLabel('note')
            const at = inferExprType(expr.argument)
            if (typeSize(at) === 1 || isBitType(at)) {
              ins(`MOV A, R7`)
            } else {
              ins(`MOV A, R6`)
              ins(`ORL A, R7`)
            }
            ins(`JZ ${isZero}`)
            ins(`MOV R6, #0x00`)
            ins(`MOV R7, #0x00`)
            ins(`SJMP ${end}`)
            emit(`${isZero}:`)
            ins(`MOV R6, #0x00`)
            ins(`MOV R7, #0x01`)
            emit(`${end}:`)
            return
          }
          default:
            errorAt(expr, `Unsupported unary operator '${expr.operator}'`)
        }
        return
      }
      case 'BinaryExpr': {
        // Short-circuit && and ||
        if (expr.operator === '&&') {
          const falseLbl = freshLabel('andf')
          const endLbl = freshLabel('ande')
          emitBranchIfFalse(expr.left, falseLbl)
          emitBranchIfFalse(expr.right, falseLbl)
          ins(`MOV R6, #0x00`)
          ins(`MOV R7, #0x01`)
          ins(`SJMP ${endLbl}`)
          emit(`${falseLbl}:`)
          ins(`MOV R6, #0x00`)
          ins(`MOV R7, #0x00`)
          emit(`${endLbl}:`)
          return
        }
        if (expr.operator === '||') {
          const trueLbl = freshLabel('ort')
          const endLbl = freshLabel('ore')
          emitBranchIfTrue(expr.left, trueLbl)
          emitBranchIfTrue(expr.right, trueLbl)
          ins(`MOV R6, #0x00`)
          ins(`MOV R7, #0x00`)
          ins(`SJMP ${endLbl}`)
          emit(`${trueLbl}:`)
          ins(`MOV R6, #0x00`)
          ins(`MOV R7, #0x01`)
          emit(`${endLbl}:`)
          return
        }

        const lt = inferExprType(expr.left)
        const rt = inferExprType(expr.right)
        // Pointer arithmetic: ptr +/- int
        if ((isPtrType(lt) || isArrayType(lt)) && (expr.operator === '+' || expr.operator === '-')) {
          const elem = isArrayType(lt) ? lt.elementType : lt.to
          const scale = Math.max(1, typeSize(elem))
          emitExprAsGenericPtr(expr.left)
          ins(`MOV A, R5`)
          ins(`PUSH ACC`)
          emitPush16()
          emitExpr(expr.right)
          if (scale !== 1) {
            emitPush16()
            emitLoadImm16(scale)
            emitPop16ToR4R5()
            usedHelpers.add('mul16')
            ins(`LCALL __rt_mul16`)
          }
          emitPop16ToR4R5()
          emitBinaryOp16(expr.operator, true)
          ins(`POP ACC`)
          ins(`MOV R5, A`)
          return
        }

        emitExpr(expr.left)
        emitSignExtendIfNeeded(lt)
        emitPush16()
        emitExpr(expr.right)
        emitSignExtendIfNeeded(rt)
        emitPop16ToR4R5()
        const unsigned = isUnsignedCompare(lt, rt)
        emitBinaryOp16(expr.operator, unsigned)
        return
      }
      case 'ConditionalExpr': {
        const falseLbl = freshLabel('ternf')
        const endLbl = freshLabel('terne')
        emitBranchIfFalse(expr.test, falseLbl)
        emitExpr(expr.consequent)
        ins(`LJMP ${endLbl}`)
        emit(`${falseLbl}:`)
        emitExpr(expr.alternate)
        emit(`${endLbl}:`)
        return
      }
      case 'AssignExpr':
        emitAssign(expr.left, expr.right, expr.operator)
        return
      case 'SequenceExpr':
        for (const sub of expr.expressions || []) emitExpr(sub)
        return
      case 'CallExpr':
        emitCall(expr)
        return
      default:
        errorAt(expr, `Unsupported expression node '${expr.type}'`)
    }
  }

  const emitCall = (expr) => {
    if (expr.callee?.type !== 'Identifier') {
      errorAt(expr, 'Only direct function calls are supported in fp51 v1')
      return
    }
    const name = expr.callee.name
    const args = expr.args || []

    // Intrinsics from <intrins.h>
    if (name === '_nop_') {
      ins(`NOP`, '_nop_()')
      return
    }
    if (name === '_crol_' || name === '_cror_') {
      if (args.length >= 2) {
        emitExpr(args[0])
        emitPush16()
        emitExpr(args[1])
        emitPop16ToR4R5()
        const loop = freshLabel('rot')
        const done = freshLabel('rotd')
        ins(`MOV A, R7`)
        ins(`ANL A, #0x07`)
        ins(`JZ ${done}`)
        ins(`MOV R0, A`)
        ins(`MOV A, R5`)
        emit(`${loop}:`)
        ins(name === '_crol_' ? `RL A` : `RR A`)
        ins(`DJNZ R0, ${loop}`)
        ins(`MOV R7, A`)
        ins(`MOV R6, #0x00`)
        ins(`SJMP ${done}_e`)
        emit(`${done}:`)
        ins(`MOV A, R5`)
        ins(`MOV R7, A`)
        ins(`MOV R6, #0x00`)
        emit(`${done}_e:`)
      }
      return
    }
    if (name === '_testbit_') {
      if (args.length >= 1) {
        const lv = resolveLvalue(args[0], false)
        if (lv?.kind === 'bit') {
          const hit = freshLabel('tb1')
          const end = freshLabel('tbe')
          ins(`JBC ${fmtHex2(lv.addr)}, ${hit}`)
          ins(`MOV R6, #0x00`)
          ins(`MOV R7, #0x00`)
          ins(`SJMP ${end}`)
          emit(`${hit}:`)
          ins(`MOV R6, #0x00`)
          ins(`MOV R7, #0x01`)
          emit(`${end}:`)
          return
        }
      }
      errorAt(expr, '_testbit_ requires a bit/sbit operand')
      return
    }

    const fn = functions.get(name)
    if (!fn) {
      errorAt(expr, `Call to undefined function '${name}'`)
      return
    }

    if (args.length === 1 && fn.params.length >= 1) {
      const p = fn.params[0]
      if (isGenericPtrType(p.type)) emitExprAsGenericPtr(args[0])
      else {
        emitExpr(args[0])
        if (typeSize(p.type) > 1 && typeSize(inferExprType(args[0])) === 1) {
          emitSignExtendIfNeeded(inferExprType(args[0]))
        }
      }
      if (p.space === 'bit') {
        emitStoreToBit(p.addr, inferExprType(args[0]), `arg ${p.paramName || '0'}`)
      } else {
        emitStoreStatic(p.space, p.addr, isGenericPtrType(p.type) ? 3 : Math.min(3, Math.max(1, p.size)), 0, `arg ${p.paramName || '0'}`)
      }
    } else if (args.length > 1) {
      const savedSizes = []
      for (let i = 0; i < Math.min(args.length, fn.params.length); i += 1) {
        const p = fn.params[i]
        const psz = isGenericPtrType(p.type) ? 3 : (p.space === 'bit' ? 1 : Math.min(3, Math.max(1, p.size)))
        savedSizes.push(psz)
        if (isGenericPtrType(p.type)) emitExprAsGenericPtr(args[i])
        else if (p.space === 'bit') {
          emitExpr(args[i])
          emitValueToBoolCarry(inferExprType(args[i]))
          ins(`CLR A`)
          ins(`RLC A`)
          ins(`MOV R7, A`)
        } else {
          emitExpr(args[i])
          if (typeSize(p.type) > 1 && typeSize(inferExprType(args[i])) === 1) {
            emitSignExtendIfNeeded(inferExprType(args[i]))
          }
        }
        if (psz === 1) { ins(`MOV A, R7`); ins(`PUSH ACC`) }
        else if (psz === 2) emitPush16()
        else emitPush24()
      }
      for (let i = savedSizes.length - 1; i >= 0; i -= 1) {
        const p = fn.params[i]
        const psz = savedSizes[i]
        if (psz === 1) {
          ins(`POP ACC`)
          ins(`MOV R7, A`)
        } else if (psz === 2) {
          ins(`POP ACC`)
          ins(`MOV R7, A`)
          ins(`POP ACC`)
          ins(`MOV R6, A`)
        } else {
          ins(`POP ACC`)
          ins(`MOV R7, A`)
          ins(`POP ACC`)
          ins(`MOV R6, A`)
          ins(`POP ACC`)
          ins(`MOV R5, A`)
        }
        emitStoreStatic(p.space, p.addr, psz, 0, `arg ${p.paramName || i}`)
      }
    }

    ins(`LCALL ${fn.label}`, `${name}()`)
    if (isBitType(fn.returnType)) {
      ins(`CLR A`)
      ins(`RLC A`)
      ins(`MOV R7, A`)
      ins(`MOV R6, #0x00`)
    } else if (typeSize(fn.returnType) === 1 && !isVoidType(fn.returnType)) {
      ins(`MOV R6, #0x00`)
    }
  }

  const emitBranchIfFalse = (expr, target) => {
    // Fast path for `sbit` / `!sbit`
    if (expr.type === 'Identifier' && sbits.has(expr.name)) {
      const ok = freshLabel('jbok')
      ins(`JB ${fmtHex2(sbits.get(expr.name))}, ${ok}`, `if (${expr.name})`)
      ins(`LJMP ${target}`)
      emit(`${ok}:`)
      return
    }
    if (expr.type === 'UnaryExpr' && expr.operator === '!'
      && expr.argument?.type === 'Identifier' && sbits.has(expr.argument.name)) {
      const ok = freshLabel('jnbok')
      ins(`JNB ${fmtHex2(sbits.get(expr.argument.name))}, ${ok}`, `if (!${expr.argument.name})`)
      ins(`LJMP ${target}`)
      emit(`${ok}:`)
      return
    }
    emitExpr(expr)
    const t = inferExprType(expr)
    if (isBitType(t) || typeSize(t) === 1) {
      ins(`MOV A, R7`)
    } else {
      ins(`MOV A, R6`)
      ins(`ORL A, R7`)
    }
    const ok = freshLabel('nzok')
    ins(`JNZ ${ok}`)
    ins(`LJMP ${target}`)
    emit(`${ok}:`)
  }

  const emitBranchIfTrue = (expr, target) => {
    if (expr.type === 'Identifier' && sbits.has(expr.name)) {
      const skip = freshLabel('jnbsk')
      ins(`JNB ${fmtHex2(sbits.get(expr.name))}, ${skip}`)
      ins(`LJMP ${target}`)
      emit(`${skip}:`)
      return
    }
    emitExpr(expr)
    const t = inferExprType(expr)
    if (isBitType(t) || typeSize(t) === 1) {
      ins(`MOV A, R7`)
    } else {
      ins(`MOV A, R6`)
      ins(`ORL A, R7`)
    }
    const skip = freshLabel('zsk')
    ins(`JZ ${skip}`)
    ins(`LJMP ${target}`)
    emit(`${skip}:`)
  }

  const emitInitToSym = (sym, init, node) => {
    if (!init) return
    if (isArrayType(sym.type) && init.type === 'StringLiteral') {
      for (let i = 0; i < Math.min(sym.size, init.value.length + 1); i += 1) {
        const ch = i < init.value.length ? (init.value.charCodeAt(i) & 0xff) : 0
        ins(`MOV R7, #${fmtHex2(ch)}`)
        emitStoreStatic(sym.space, sym.addr, 1, i)
      }
      return
    }
    if (isArrayType(sym.type) && init.type === 'InitList') {
      const elemType = sym.type.elementType
      const elemSize = Math.max(1, typeSize(elemType, node))
      for (let i = 0; i < init.elements.length; i += 1) {
        const el = init.elements[i]
        const subSym = { ...sym, type: elemType, addr: sym.addr + i * elemSize, size: elemSize }
        emitInitToSym(subSym, el, node)
      }
      return
    }
    if (isStructType(sym.type) && init.type === 'InitList') {
      const sInfo = resolveStruct(sym.type)
      if (!sInfo) return
      for (let i = 0; i < Math.min(sInfo.members.length, init.elements.length); i += 1) {
        const m = sInfo.members[i]
        const subSym = { ...sym, type: m.type, addr: sym.addr + m.offset, size: m.size }
        emitInitToSym(subSym, init.elements[i], node)
      }
      return
    }
    if (isGenericPtrType(sym.type)) {
      emitExprAsGenericPtr(init)
      emitStoreStatic(sym.space, sym.addr, 3, 0, sym.name)
    } else if (isBitType(sym.type)) {
      const c = evalConstExpr(init)
      if (c.ok) {
        ins(c.value ? `SETB ${fmtHex2(sym.addr)}` : `CLR ${fmtHex2(sym.addr)}`, sym.name)
      } else {
        emitExpr(init)
        emitStoreToBit(sym.addr, inferExprType(init), sym.name)
      }
    } else {
      emitExpr(init)
      emitStoreStatic(sym.space, sym.addr, Math.min(3, Math.max(1, sym.size)), 0, sym.name)
    }
  }

  // ---- Statement emitter ----
  let currentFn = null
  let currentExitLabel = null
  /** @type {string[]} */
  const breakStack = []
  /** @type {string[]} */
  const continueStack = []

  const emitStmt = (stmt) => {
    if (!stmt) return
    switch (stmt.type) {
      case 'EmptyStmt':
        return
      case 'ExprStmt':
        emitExpr(stmt.expression)
        return
      case 'VarDecl': {
        const sym = defineLocal(stmt.name, stmt.varType, stmt.memory, stmt, stmt.init)
        if (stmt.init && sym.space !== 'code') {
          emitInitToSym(sym, stmt.init, stmt)
        }
        return
      }
      case 'BlockStmt':
        pushScope()
        for (const item of stmt.body || []) emitStmt(item)
        popScope()
        return
      case 'IfStmt': {
        const elseLbl = freshLabel('else')
        const endLbl = freshLabel('endif')
        emitBranchIfFalse(stmt.test, stmt.alternate ? elseLbl : endLbl)
        emitStmt(stmt.consequent)
        if (stmt.alternate) {
          ins(`LJMP ${endLbl}`)
          emit(`${elseLbl}:`)
          emitStmt(stmt.alternate)
        }
        emit(`${endLbl}:`)
        return
      }
      case 'WhileStmt': {
        const condLbl = freshLabel('whilec')
        const endLbl = freshLabel('whilee')
        breakStack.push(endLbl)
        continueStack.push(condLbl)
        emit(`${condLbl}:`)
        emitBranchIfFalse(stmt.test, endLbl)
        emitStmt(stmt.body)
        ins(`LJMP ${condLbl}`)
        emit(`${endLbl}:`)
        breakStack.pop()
        continueStack.pop()
        return
      }
      case 'DoWhileStmt': {
        const bodyLbl = freshLabel('dob')
        const condLbl = freshLabel('doc')
        const endLbl = freshLabel('doe')
        breakStack.push(endLbl)
        continueStack.push(condLbl)
        emit(`${bodyLbl}:`)
        emitStmt(stmt.body)
        emit(`${condLbl}:`)
        emitBranchIfTrue(stmt.test, bodyLbl)
        emit(`${endLbl}:`)
        breakStack.pop()
        continueStack.pop()
        return
      }
      case 'ForStmt': {
        const condLbl = freshLabel('forc')
        const updLbl = freshLabel('foru')
        const endLbl = freshLabel('fore')
        pushScope()
        if (stmt.init) {
          if (stmt.init.type === 'VarDecl' || stmt.init.type === 'BlockStmt') emitStmt(stmt.init)
          else emitExpr(stmt.init)
        }
        breakStack.push(endLbl)
        continueStack.push(updLbl)
        emit(`${condLbl}:`)
        if (stmt.test) emitBranchIfFalse(stmt.test, endLbl)
        emitStmt(stmt.body)
        emit(`${updLbl}:`)
        if (stmt.update) emitExpr(stmt.update)
        ins(`LJMP ${condLbl}`)
        emit(`${endLbl}:`)
        breakStack.pop()
        continueStack.pop()
        popScope()
        return
      }
      case 'SwitchStmt': {
        const endLbl = freshLabel('swend')
        const cases = stmt.cases || []
        const caseLabels = cases.map((_, i) => freshLabel(`sw${i}`))
        const defaultIdx = cases.findIndex((c) => c.test === null)

        emitExpr(stmt.discriminant)
        for (let i = 0; i < cases.length; i += 1) {
          if (cases[i].test === null) continue
          const ev = evalConstExpr(cases[i].test)
          if (!ev.ok) {
            errorAt(cases[i], 'switch case label must be an integer constant expression')
            continue
          }
          const val = ev.value & 0xffff
          const skip = freshLabel('swmiss')
          ins(`MOV A, R7`)
          ins(`XRL A, #${fmtHex2(val & 0xff)}`)
          ins(`JNZ ${skip}`)
          ins(`MOV A, R6`)
          ins(`XRL A, #${fmtHex2((val >> 8) & 0xff)}`)
          ins(`JNZ ${skip}`)
          ins(`LJMP ${caseLabels[i]}`)
          emit(`${skip}:`)
        }
        ins(`LJMP ${defaultIdx >= 0 ? caseLabels[defaultIdx] : endLbl}`)

        breakStack.push(endLbl)
        for (let i = 0; i < cases.length; i += 1) {
          emit(`${caseLabels[i]}:`)
          for (const sub of cases[i].consequent || []) emitStmt(sub)
        }
        breakStack.pop()
        emit(`${endLbl}:`)
        return
      }
      case 'BreakStmt':
        if (breakStack.length === 0) errorAt(stmt, "'break' outside loop or switch")
        else ins(`LJMP ${breakStack[breakStack.length - 1]}`)
        return
      case 'ContinueStmt':
        if (continueStack.length === 0) errorAt(stmt, "'continue' outside loop")
        else ins(`LJMP ${continueStack[continueStack.length - 1]}`)
        return
      case 'ReturnStmt':
        if (stmt.argument) {
          const rt = currentFn?.returnType || TYPE_VOID
          if (isGenericPtrType(rt)) emitExprAsGenericPtr(stmt.argument)
          else if (isBitType(rt)) {
            emitExpr(stmt.argument)
            emitValueToBoolCarry(inferExprType(stmt.argument))
          } else {
            emitExpr(stmt.argument)
          }
        }
        ins(`LJMP ${currentExitLabel}`)
        return
      default:
        errorAt(stmt, `Unsupported statement node '${stmt.type}'`)
    }
  }

  // ---- Emit all function bodies first (to discover all allocations, strings, helpers) ----
  const bodyLines = []
  const savedLines = lines
  const emitInto = (fn) => {
    const startLen = lines.length
    fn()
    return lines.splice(startLen)
  }

  const funcAsm = emitInto(() => {
    for (const fn of fnOrder) {
      currentFn = fn
      currentExitLabel = `${fn.label}_exit`
      emit('')
      emit(`; function ${fn.name}${fn.isIsr ? ` interrupt ${fn.irq}` : ''}`)
      emit(`${fn.label}:`)
      if (fn.isIsr) {
        ins(`PUSH ACC`)
        ins(`PUSH PSW`)
        ins(`PUSH B`)
        ins(`PUSH DPL`)
        ins(`PUSH DPH`)
        const targetBank = fn.usingBank !== null ? fn.usingBank : 0
        ins(`MOV PSW, #${fmtHex2(targetBank << 3)}`)
        if (fn.usingBank === null) {
          for (let r = 0; r < 8; r += 1) ins(`PUSH ${fmtHex2(r)}`)
        }
      }

      pushScope()
      for (const p of fn.params) {
        if (p.paramName) scopes[scopes.length - 1].set(p.paramName, p)
      }
      for (const item of fn.decl.body?.body || []) emitStmt(item)
      popScope()

      emit(`${currentExitLabel}:`)
      if (fn.isIsr) {
        if (fn.usingBank === null) {
          for (let r = 7; r >= 0; r -= 1) ins(`POP ${fmtHex2(r)}`)
        }
        ins(`POP DPH`)
        ins(`POP DPL`)
        ins(`POP B`)
        ins(`POP PSW`)
        ins(`POP ACC`)
        ins(`RETI`)
      } else {
        ins(`RET`)
      }
    }
    currentFn = null
  })
  void bodyLines
  void savedLines

  // Emit global init instructions AFTER functions so all temp/string/helper usages are known
  const globalInitAsm = emitInto(() => {
    for (const item of globalInits) {
      emitInitToSym(item.sym, item.init, item.node)
    }
  })

  // Compute final memory bounds
  const dataEnd = nextData
  const idataEnd = nextIdata
  const xdataEnd = nextXdata
  const spInit = Math.max(0x07, idataEnd > 0x80 ? idataEnd - 1 : dataEnd - 1)

  // ---- Assemble final output ----
  const out = []
  out.push(`; Generated by fp51 clean-room C51 compiler (${defaultFile})`)
  out.push(`; Static memory: DATA=0x30..${fmtHex2(Math.max(0x2f, dataEnd - 1))}, BIT=${nextBit}, IDATA=0x80..${fmtHex2(Math.max(0x7f, idataEnd - 1))}, XDATA=${xdataEnd}, SP=${fmtHex2(spInit)}`)
  out.push('')
  out.push(`    ORG 0x0000`)
  out.push(`    LJMP __fp51_start`)

  let maxVectorEnd = 0x0033
  const sortedIrqs = Array.from(isrVectors.keys()).sort((a, b) => a - b)
  for (const irq of sortedIrqs) {
    const vecAddr = 0x0003 + irq * 8
    const info = isrVectors.get(irq)
    out.push(`    ORG ${fmtHex4(vecAddr)}`)
    out.push(`    LJMP ${info.label} ; interrupt ${irq} (${info.name})`)
    if (vecAddr + 8 > maxVectorEnd) maxVectorEnd = vecAddr + 8
  }

  out.push('')
  out.push(`    ORG ${fmtHex4(maxVectorEnd)}`)
  out.push(`__fp51_start:`)
  out.push(`    MOV SP, #${fmtHex2(spInit)}`)

  // Zero-clear BIT area (0x20..0x2F) if bits allocated
  if (usedBitSpace) {
    const bitBytes = Math.ceil(nextBit / 8)
    out.push(`    MOV R0, #0x20`)
    out.push(`    MOV R7, #${fmtHex2(bitBytes)}`)
    out.push(`    CLR A`)
    out.push(`__clr_bit:`)
    out.push(`    MOV @R0, A`)
    out.push(`    INC R0`)
    out.push(`    DJNZ R7, __clr_bit`)
  }
  // Zero-clear DATA area (0x30..dataEnd-1)
  if (dataEnd > 0x30) {
    out.push(`    MOV R0, #0x30`)
    out.push(`    MOV R7, #${fmtHex2(dataEnd - 0x30)}`)
    out.push(`    CLR A`)
    out.push(`__clr_data:`)
    out.push(`    MOV @R0, A`)
    out.push(`    INC R0`)
    out.push(`    DJNZ R7, __clr_data`)
  }
  // Zero-clear IDATA area (0x80..idataEnd-1)
  if (idataEnd > 0x80) {
    out.push(`    MOV R0, #0x80`)
    out.push(`    MOV R7, #${fmtHex2(idataEnd - 0x80)}`)
    out.push(`    CLR A`)
    out.push(`__clr_idata:`)
    out.push(`    MOV @R0, A`)
    out.push(`    INC R0`)
    out.push(`    DJNZ R7, __clr_idata`)
  }
  // Zero-clear XDATA area (0x0000..xdataEnd-1)
  if (xdataEnd > 0) {
    out.push(`    MOV DPTR, #0x0000`)
    out.push(`    MOV R6, #${fmtHex2((xdataEnd >> 8) & 0xff)}`)
    out.push(`    MOV R7, #${fmtHex2(xdataEnd & 0xff)}`)
    out.push(`__clr_xdata:`)
    out.push(`    MOV A, R6`)
    out.push(`    ORL A, R7`)
    out.push(`    JZ __clr_xdata_done`)
    out.push(`    CLR A`)
    out.push(`    MOVX @DPTR, A`)
    out.push(`    INC DPTR`)
    out.push(`    DEC R7`)
    out.push(`    CJNE R7, #0xFF, __clr_xdata`)
    out.push(`    DEC R6`)
    out.push(`    SJMP __clr_xdata`)
    out.push(`__clr_xdata_done:`)
  }

  for (const line of globalInitAsm) out.push(line)

  const mainFn = functions.get('main')
  if (mainFn?.decl) {
    out.push(`    LCALL ${mainFn.label}`)
  } else {
    errorAt(null, 'Missing main() function definition')
  }
  out.push(`__fp51_halt:`)
  out.push(`    SJMP $`)

  for (const line of funcAsm) out.push(line)

  // ---- Runtime helper library (emitted only when referenced) ----
  const emitHelpers = () => {
    if (usedHelpers.has('mul16')) {
      out.push('', '__rt_mul16:')
      out.push('    MOV A, R5', '    MOV B, R7', '    MUL AB')
      out.push('    MOV R3, A', '    MOV R2, B')
      out.push('    MOV A, R4', '    MOV B, R7', '    MUL AB')
      out.push('    ADD A, R2', '    MOV R2, A')
      out.push('    MOV A, R5', '    MOV B, R6', '    MUL AB')
      out.push('    ADD A, R2', '    MOV R6, A')
      out.push('    MOV A, R3', '    MOV R7, A', '    RET')
    }
    if (usedHelpers.has('udiv16')) {
      out.push('', '__rt_udiv16:')
      out.push('    MOV A, R6', '    ORL A, R7', '    JZ __rt_udiv16_zero')
      out.push('    MOV R2, #0x00', '    MOV R3, #0x00', '    MOV R0, #16')
      out.push('__rt_udiv16_loop:')
      out.push('    CLR C')
      out.push('    MOV A, R5', '    RLC A', '    MOV R5, A')
      out.push('    MOV A, R4', '    RLC A', '    MOV R4, A')
      out.push('    MOV A, R3', '    RLC A', '    MOV R3, A')
      out.push('    MOV A, R2', '    RLC A', '    MOV R2, A')
      out.push('    CLR C')
      out.push('    MOV A, R3', '    SUBB A, R7', '    MOV R1, A')
      out.push('    MOV A, R2', '    SUBB A, R6')
      out.push('    JC __rt_udiv16_skip')
      out.push('    MOV R2, A', '    MOV A, R1', '    MOV R3, A')
      out.push('    INC R5')
      out.push('__rt_udiv16_skip:')
      out.push('    DJNZ R0, __rt_udiv16_loop')
      out.push('    MOV A, R4', '    MOV R6, A')
      out.push('    MOV A, R5', '    MOV R7, A')
      out.push('    MOV A, R2', '    MOV R4, A')
      out.push('    MOV A, R3', '    MOV R5, A')
      out.push('    RET')
      out.push('__rt_udiv16_zero:')
      out.push('    MOV R6, #0x00', '    MOV R7, #0x00', '    RET')
    }
    if (usedHelpers.has('sdiv16')) {
      out.push('', '__rt_sdiv16:')
      out.push('    MOV A, R4', '    XRL A, R6', '    PUSH ACC')
      out.push('    MOV A, R4', '    JNB ACC.7, __rt_sdiv_a_pos')
      out.push('    CLR C', '    CLR A', '    SUBB A, R5', '    MOV R5, A')
      out.push('    CLR A', '    SUBB A, R4', '    MOV R4, A')
      out.push('__rt_sdiv_a_pos:')
      out.push('    MOV A, R6', '    JNB ACC.7, __rt_sdiv_b_pos')
      out.push('    CLR C', '    CLR A', '    SUBB A, R7', '    MOV R7, A')
      out.push('    CLR A', '    SUBB A, R6', '    MOV R6, A')
      out.push('__rt_sdiv_b_pos:')
      out.push('    LCALL __rt_udiv16')
      out.push('    POP ACC', '    JNB ACC.7, __rt_sdiv_done')
      out.push('    CLR C', '    CLR A', '    SUBB A, R7', '    MOV R7, A')
      out.push('    CLR A', '    SUBB A, R6', '    MOV R6, A')
      out.push('__rt_sdiv_done:', '    RET')
    }
    if (usedHelpers.has('smod16')) {
      out.push('', '__rt_smod16:')
      out.push('    MOV A, R4', '    PUSH ACC')
      out.push('    JNB ACC.7, __rt_smod_a_pos')
      out.push('    CLR C', '    CLR A', '    SUBB A, R5', '    MOV R5, A')
      out.push('    CLR A', '    SUBB A, R4', '    MOV R4, A')
      out.push('__rt_smod_a_pos:')
      out.push('    MOV A, R6', '    JNB ACC.7, __rt_smod_b_pos')
      out.push('    CLR C', '    CLR A', '    SUBB A, R7', '    MOV R7, A')
      out.push('    CLR A', '    SUBB A, R6', '    MOV R6, A')
      out.push('__rt_smod_b_pos:')
      out.push('    LCALL __rt_udiv16')
      out.push('    MOV A, R4', '    MOV R6, A', '    MOV A, R5', '    MOV R7, A')
      out.push('    POP ACC', '    JNB ACC.7, __rt_smod_done')
      out.push('    CLR C', '    CLR A', '    SUBB A, R7', '    MOV R7, A')
      out.push('    CLR A', '    SUBB A, R6', '    MOV R6, A')
      out.push('__rt_smod_done:', '    RET')
    }
    if (usedHelpers.has('shl16')) {
      out.push('', '__rt_shl16:')
      out.push('    MOV A, R6', '    JNZ __rt_shl16_zero')
      out.push('    MOV A, R7', '    JZ __rt_shl16_done')
      out.push('    CJNE R7, #16, __rt_shl16_chk')
      out.push('    SJMP __rt_shl16_zero')
      out.push('__rt_shl16_chk:', '    JNC __rt_shl16_zero')
      out.push('    MOV R0, A')
      out.push('__rt_shl16_loop:')
      out.push('    CLR C', '    MOV A, R5', '    RLC A', '    MOV R5, A')
      out.push('    MOV A, R4', '    RLC A', '    MOV R4, A')
      out.push('    DJNZ R0, __rt_shl16_loop')
      out.push('__rt_shl16_done:')
      out.push('    MOV A, R4', '    MOV R6, A', '    MOV A, R5', '    MOV R7, A', '    RET')
      out.push('__rt_shl16_zero:')
      out.push('    MOV R6, #0x00', '    MOV R7, #0x00', '    RET')
    }
    if (usedHelpers.has('shr16u')) {
      out.push('', '__rt_shr16u:')
      out.push('    MOV A, R6', '    JNZ __rt_shr16u_zero')
      out.push('    MOV A, R7', '    JZ __rt_shr16u_done')
      out.push('    CJNE R7, #16, __rt_shr16u_chk')
      out.push('    SJMP __rt_shr16u_zero')
      out.push('__rt_shr16u_chk:', '    JNC __rt_shr16u_zero')
      out.push('    MOV R0, A')
      out.push('__rt_shr16u_loop:')
      out.push('    CLR C', '    MOV A, R4', '    RRC A', '    MOV R4, A')
      out.push('    MOV A, R5', '    RRC A', '    MOV R5, A')
      out.push('    DJNZ R0, __rt_shr16u_loop')
      out.push('__rt_shr16u_done:')
      out.push('    MOV A, R4', '    MOV R6, A', '    MOV A, R5', '    MOV R7, A', '    RET')
      out.push('__rt_shr16u_zero:')
      out.push('    MOV R6, #0x00', '    MOV R7, #0x00', '    RET')
    }
    if (usedHelpers.has('shr16s')) {
      out.push('', '__rt_shr16s:')
      out.push('    MOV A, R6', '    JNZ __rt_shr16s_full')
      out.push('    MOV A, R7', '    JZ __rt_shr16s_done')
      out.push('    CJNE R7, #16, __rt_shr16s_chk')
      out.push('    SJMP __rt_shr16s_full')
      out.push('__rt_shr16s_chk:', '    JNC __rt_shr16s_full')
      out.push('    MOV R0, A')
      out.push('__rt_shr16s_loop:')
      out.push('    MOV A, R4', '    MOV C, ACC.7', '    RRC A', '    MOV R4, A')
      out.push('    MOV A, R5', '    RRC A', '    MOV R5, A')
      out.push('    DJNZ R0, __rt_shr16s_loop')
      out.push('__rt_shr16s_done:')
      out.push('    MOV A, R4', '    MOV R6, A', '    MOV A, R5', '    MOV R7, A', '    RET')
      out.push('__rt_shr16s_full:')
      out.push('    MOV A, R4', '    MOV R6, #0x00', '    MOV R7, #0x00')
      out.push('    JNB ACC.7, __rt_shr16s_fret')
      out.push('    MOV R6, #0xFF', '    MOV R7, #0xFF')
      out.push('__rt_shr16s_fret:', '    RET')
    }
    if (usedHelpers.has('gload8')) {
      out.push('', '__rt_gload8:')
      out.push('    MOV A, R5', '    JZ __rt_gl8_i')
      out.push('    CJNE R5, #0x01, __rt_gl8_c')
      out.push('    MOV DPH, R6', '    MOV DPL, R7', '    MOVX A, @DPTR', '    MOV R7, A', '    RET')
      out.push('__rt_gl8_c:')
      out.push('    MOV DPH, R6', '    MOV DPL, R7', '    CLR A', '    MOVC A, @A+DPTR', '    MOV R7, A', '    RET')
      out.push('__rt_gl8_i:')
      out.push('    MOV A, R7', '    MOV R0, A', '    MOV A, @R0', '    MOV R7, A', '    RET')
    }
    if (usedHelpers.has('gload16')) {
      out.push('', '__rt_gload16:')
      out.push('    MOV A, R5', '    JZ __rt_gl16_i')
      out.push('    CJNE R5, #0x01, __rt_gl16_c')
      out.push('    MOV DPH, R6', '    MOV DPL, R7', '    MOVX A, @DPTR', '    MOV R6, A')
      out.push('    INC DPTR', '    MOVX A, @DPTR', '    MOV R7, A', '    RET')
      out.push('__rt_gl16_c:')
      out.push('    MOV DPH, R6', '    MOV DPL, R7', '    CLR A', '    MOVC A, @A+DPTR', '    MOV R6, A')
      out.push('    INC DPTR', '    CLR A', '    MOVC A, @A+DPTR', '    MOV R7, A', '    RET')
      out.push('__rt_gl16_i:')
      out.push('    MOV A, R7', '    MOV R0, A', '    MOV A, @R0', '    MOV R6, A')
      out.push('    INC R0', '    MOV A, @R0', '    MOV R7, A', '    RET')
    }
    if (usedHelpers.has('gload24')) {
      out.push('', '__rt_gload24:')
      out.push('    MOV A, R5', '    JZ __rt_gl24_i')
      out.push('    CJNE R5, #0x01, __rt_gl24_c')
      out.push('    MOV DPH, R6', '    MOV DPL, R7', '    MOVX A, @DPTR', '    MOV R5, A')
      out.push('    INC DPTR', '    MOVX A, @DPTR', '    MOV R6, A')
      out.push('    INC DPTR', '    MOVX A, @DPTR', '    MOV R7, A', '    RET')
      out.push('__rt_gl24_c:')
      out.push('    MOV DPH, R6', '    MOV DPL, R7', '    CLR A', '    MOVC A, @A+DPTR', '    MOV R5, A')
      out.push('    INC DPTR', '    CLR A', '    MOVC A, @A+DPTR', '    MOV R6, A')
      out.push('    INC DPTR', '    CLR A', '    MOVC A, @A+DPTR', '    MOV R7, A', '    RET')
      out.push('__rt_gl24_i:')
      out.push('    MOV A, R7', '    MOV R0, A', '    MOV A, @R0', '    MOV R5, A')
      out.push('    INC R0', '    MOV A, @R0', '    MOV R6, A')
      out.push('    INC R0', '    MOV A, @R0', '    MOV R7, A', '    RET')
    }
    if (usedHelpers.has('gstore8')) {
      out.push('', '__rt_gstore8:')
      out.push('    MOV A, R5', '    JZ __rt_gs8_i')
      out.push('    CJNE R5, #0x01, __rt_gs8_ret')
      out.push('    MOV DPH, R6', '    MOV DPL, R7', '    MOV A, R3', '    MOVX @DPTR, A', '    RET')
      out.push('__rt_gs8_i:')
      out.push('    MOV A, R7', '    MOV R0, A', '    MOV A, R3', '    MOV @R0, A')
      out.push('__rt_gs8_ret:', '    RET')
    }
    if (usedHelpers.has('gstore16')) {
      out.push('', '__rt_gstore16:')
      out.push('    MOV A, R5', '    JZ __rt_gs16_i')
      out.push('    CJNE R5, #0x01, __rt_gs16_ret')
      out.push('    MOV DPH, R6', '    MOV DPL, R7', '    MOV A, R2', '    MOVX @DPTR, A')
      out.push('    INC DPTR', '    MOV A, R3', '    MOVX @DPTR, A', '    RET')
      out.push('__rt_gs16_i:')
      out.push('    MOV A, R7', '    MOV R0, A', '    MOV A, R2', '    MOV @R0, A')
      out.push('    INC R0', '    MOV A, R3', '    MOV @R0, A')
      out.push('__rt_gs16_ret:', '    RET')
    }
    if (usedHelpers.has('gstore24')) {
      out.push('', '__rt_gstore24:')
      out.push('    MOV A, R5', '    JZ __rt_gs24_i')
      out.push('    CJNE R5, #0x01, __rt_gs24_ret')
      out.push('    MOV DPH, R6', '    MOV DPL, R7', '    MOV A, R1', '    MOVX @DPTR, A')
      out.push('    INC DPTR', '    MOV A, R2', '    MOVX @DPTR, A')
      out.push('    INC DPTR', '    MOV A, R3', '    MOVX @DPTR, A', '    RET')
      out.push('__rt_gs24_i:')
      out.push('    MOV A, R7', '    MOV R0, A', '    MOV A, R1', '    MOV @R0, A')
      out.push('    INC R0', '    MOV A, R2', '    MOV @R0, A')
      out.push('    INC R0', '    MOV A, R3', '    MOV @R0, A')
      out.push('__rt_gs24_ret:', '    RET')
    }
  }
  emitHelpers()

  // ---- CODE constants & string literals ----
  if (codeData.length > 0) {
    out.push('')
    out.push('; CODE constants and string literals')
    for (const item of codeData) {
      out.push(`${item.label}:${item.comment ? ` ; ${item.comment}` : ''}`)
      for (let i = 0; i < item.bytes.length; i += 16) {
        const chunk = item.bytes.slice(i, i + 16).map(fmtHex2).join(', ')
        out.push(`    DB ${chunk}`)
      }
    }
  }

  out.push('')
  out.push('    END')

  const ok = !diagnostics.some((d) => d.severity === 'error')
  return {
    ok,
    asm: `${out.join('\n')}\n`,
    diagnostics,
    stats: {
      dataBytes: Math.max(0, dataEnd - 0x30) + Math.ceil(nextBit / 8),
      bitCount: nextBit,
      idataBytes: Math.max(0, idataEnd - 0x80),
      xdataBytes: xdataEnd,
      spInit,
    },
  }
}
