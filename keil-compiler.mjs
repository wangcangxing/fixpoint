/**
 * Compiler Adapter Layer (`keil-ai-loop`).
 *
 * Abstracts Keil C51 (`keil-core.mjs`), open-source SDCC (`keil-sdcc.mjs`), and
 * the built-in clean-room Fixpoint C51 (`keil-fp51.mjs`) behind a unified adapter
 * registry while preserving 100% compatibility with `buildProject` and
 * `inspectToolchain`.
 *
 * @module keil-compiler
 */
import { buildProject, inspectToolchain, resolveUv4 } from './keil-core.mjs'
import { buildWithSdcc, discoverSdcc } from './keil-sdcc.mjs'
import { buildWithFp51, discoverFp51 } from './keil-fp51.mjs'

export const COMPILER_ADAPTERS = {
  keil: {
    id: 'keil',
    name: 'Keil C51 (uVision)',
    async inspect(run, config = {}, signal) {
      const info = await inspectToolchain(run, config?.uv4Path || undefined, signal)
      return {
        ...info,
        available: info.status === 'ok',
      }
    },
    async build(run, options = {}) {
      return buildProject(run, options)
    },
  },
  sdcc: {
    id: 'sdcc',
    name: 'SDCC (mcs51)',
    async inspect(run, config = {}, signal) {
      const info = await discoverSdcc(run, config?.sdccPath || undefined, signal)
      return {
        ...info,
        available: info.status === 'ok',
      }
    },
    async build(run, options = {}) {
      return buildWithSdcc(run, options)
    },
  },
  fp51: {
    id: 'fp51',
    name: 'Fixpoint C51 (built-in)',
    async inspect(run, config = {}, signal) {
      const info = await discoverFp51(run, config, signal)
      return {
        ...info,
        available: info.status === 'ok',
      }
    },
    async build(run, options = {}) {
      return buildWithFp51(run, options)
    },
  },
}

/**
 * Look up a concrete compiler adapter by id (`'keil'` | `'sdcc'` | `'fp51'`).
 * Returns `null` when unknown.
 * @param {string} id
 */
export function getCompilerAdapter(id) {
  const key = String(id ?? 'keil').trim().toLowerCase() || 'keil'
  return Object.hasOwn(COMPILER_ADAPTERS, key) ? COMPILER_ADAPTERS[key] : null
}

/**
 * Inspect availability and version metadata for all registered compilers.
 * @param {Function} run
 * @param {{uv4Path?: string, sdccPath?: string}} [config]
 * @param {AbortSignal} [signal]
 * @returns {Promise<{keil: object, sdcc: object, fp51: object}>}
 */
export async function inspectAllCompilers(run, config = {}, signal) {
  const [keil, sdcc, fp51] = await Promise.all([
    COMPILER_ADAPTERS.keil.inspect(run, config, signal),
    COMPILER_ADAPTERS.sdcc.inspect(run, config, signal),
    COMPILER_ADAPTERS.fp51.inspect(run, config, signal),
  ])
  return { keil, sdcc, fp51 }
}

/**
 * Compile a project using the selected compiler backend (`'keil'`, `'sdcc'`, `'fp51'`, or `'auto'`).
 * `'keil'` delegates straight to `buildProject` without changing its output contract.
 * `'auto'` uses Keil C51 when available, then SDCC, and falls back to built-in `fp51`.
 *
 * @param {Function} run
 * @param {object} [options]
 */
export async function compileProject(run, options = {}) {
  const { compiler = 'keil', ...rest } = options ?? {}
  const requested = String(compiler ?? 'keil').trim().toLowerCase() || 'keil'

  if (requested === 'auto') {
    const uv4Info = await resolveUv4(run, rest.uv4Path, rest.signal).catch(() => ({ uv4: '' }))
    if (uv4Info?.uv4) {
      return COMPILER_ADAPTERS.keil.build(run, rest)
    }
    const sdccInfo = await discoverSdcc(run, rest.sdccPath, rest.signal).catch(() => ({ sdccPath: '' }))
    if (sdccInfo?.sdccPath) {
      return COMPILER_ADAPTERS.sdcc.build(run, rest)
    }
    return COMPILER_ADAPTERS.fp51.build(run, rest)
  }

  const adapter = getCompilerAdapter(requested)
  if (!adapter) {
    throw new Error(`Unsupported compiler adapter: ${compiler}`)
  }
  return adapter.build(run, rest)
}
