/**
 * Clean-room C51 compiler driver (`fp51`).
 *
 * Pipeline: preprocess (`c51-preproc.mjs`) -> parse (`c51-parser.mjs`)
 *           -> codegen (`c51-codegen.mjs`) -> assemble (`asm.mjs`).
 *
 * Zero external dependencies.
 *
 * @module fp51/c51
 */
import { assemble } from './asm.mjs'
import { generateC51Asm } from './c51-codegen.mjs'
import { parseC51 } from './c51-parser.mjs'
import { preprocessC51 } from './c51-preproc.mjs'

const EMPTY_RESULT = (diagnostics, asm = '') => ({
  ok: false,
  diagnostics,
  asm,
  hex: '',
  bytes: new Uint8Array(0),
  segments: [],
  symbols: {},
  lineMap: [],
  listing: '',
  stats: null,
})

function hasError(diagnostics) {
  return Array.isArray(diagnostics) && diagnostics.some((d) => String(d?.severity ?? '').toLowerCase() !== 'warning')
}

function mergeProgramAsts(asts) {
  const body = []
  const seenSfr = new Set()
  const seenSbit = new Set()
  const seenStruct = new Set()
  const seenTypedef = new Set()
  const seenProto = new Set()
  const definedFns = new Set()

  for (const ast of asts) {
    for (const decl of ast?.body || []) {
      if (decl?.type === 'FunctionDecl' && decl.body) definedFns.add(decl.name)
    }
  }

  for (const ast of asts) {
    for (const decl of ast?.body || []) {
      if (!decl) continue
      if (decl.type === 'SfrDecl') {
        if (seenSfr.has(decl.name)) continue
        seenSfr.add(decl.name)
      } else if (decl.type === 'SbitDecl') {
        if (seenSbit.has(decl.name)) continue
        seenSbit.add(decl.name)
      } else if (decl.type === 'StructDecl') {
        if (seenStruct.has(decl.name)) continue
        seenStruct.add(decl.name)
      } else if (decl.type === 'TypedefDecl') {
        if (seenTypedef.has(decl.name)) continue
        seenTypedef.add(decl.name)
      } else if (decl.type === 'FunctionDecl' && !decl.body) {
        if (definedFns.has(decl.name) || seenProto.has(decl.name)) continue
        seenProto.add(decl.name)
      }
      body.push(decl)
    }
  }

  return { type: 'Program', body }
}

/**
 * Compile C51 source code (or multiple translation units via `options.units`)
 * directly into MCS-51 assembly, binary segments, and Intel HEX.
 *
 * @param {string} source
 * @param {{ file?: string, includeDirs?: string[], builtinHeaders?: object|Map, defines?: object|Map, recordBytes?: number, units?: Array<{ file: string, source: string }> }} [options]
 * @returns {{ ok: boolean, diagnostics: object[], asm: string, hex: string, bytes: Uint8Array, segments: object[], symbols: Record<string, number>, lineMap: object[], listing: string, stats: object|null }}
 */
export function compileC51(source, options = {}) {
  const file = String(options.file ?? 'input.c')
  const diagnostics = []
  const units = Array.isArray(options.units) && options.units.length > 0
    ? options.units
    : [{ file, source: String(source ?? '') }]

  const asts = []
  for (const unit of units) {
    const pre = preprocessC51(unit.source, {
      file: unit.file,
      includeDirs: options.includeDirs,
      builtinHeaders: options.builtinHeaders,
      defines: options.defines,
    })
    diagnostics.push(...(pre.diagnostics || []))
    if (!pre.ok || hasError(pre.diagnostics)) {
      return EMPTY_RESULT(diagnostics)
    }

    const parsed = parseC51(pre.source, {
      file: unit.file,
      lineMap: pre.lineMap,
    })
    diagnostics.push(...(parsed.diagnostics || []))
    if (!parsed.ok || hasError(parsed.diagnostics)) {
      return EMPTY_RESULT(diagnostics)
    }
    asts.push(parsed.ast)
  }

  const combinedAst = asts.length === 1 ? asts[0] : mergeProgramAsts(asts)
  const cg = generateC51Asm(combinedAst, { file: units[0].file })
  diagnostics.push(...(cg.diagnostics || []))
  if (!cg.ok || hasError(cg.diagnostics)) {
    return EMPTY_RESULT(diagnostics, cg.asm)
  }

  const assembled = assemble(cg.asm, {
    file: file.replace(/\.c$/i, '.asm'),
    recordBytes: options.recordBytes,
  })
  diagnostics.push(...(assembled.diagnostics || []))

  return {
    ok: assembled.ok && !hasError(diagnostics),
    diagnostics,
    asm: cg.asm,
    hex: assembled.hex,
    bytes: assembled.bytes,
    segments: assembled.segments,
    symbols: assembled.symbols,
    lineMap: assembled.lineMap,
    listing: assembled.listing,
    stats: cg.stats,
  }
}
