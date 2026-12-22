/**
 * Compiler Adapter Layer (`keil-ai-loop`).
 *
 * Abstracts Keil C51 (`keil-core.mjs`) and open-source SDCC (`keil-sdcc.mjs`)
 * behind a unified adapter registry while preserving 100% compatibility with
 * `buildProject` and `inspectToolchain`.
 *
 * @module keil-compiler
 */
import { buildProject, inspectToolchain, resolveUv4 } from './keil-core.mjs'
import { buildWithSdcc, discoverSdcc } from './keil-sdcc.mjs'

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
}

/**
 * Look up a concrete compiler adapter by id (`'keil'` | `'sdcc'`).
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
 * @returns {Promise<{keil: object, sdcc: object}>}
 */
export async function inspectAllCompilers(run, config = {}, signal) {
  const [keil, sdcc] = await Promise.all([
    COMPILER_ADAPTERS.keil.inspect(run, config, signal),
    COMPILER_ADAPTERS.sdcc.inspect(run, config, signal),
  ])
  return { keil, sdcc }
}

/**
 * Compile a project using the selected compiler backend (`'keil'`, `'sdcc'`, or `'auto'`).
 * `'keil'` delegates straight to `buildProject` without changing its output contract.
 * `'auto'` uses Keil C51 when available and falls back to SDCC otherwise.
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
    throw new Error('Neither Keil UV4.exe nor SDCC compiler was found')
  }

  const adapter = getCompilerAdapter(requested)
  if (!adapter) {
    throw new Error(`Unsupported compiler adapter: ${compiler}`)
  }
  return adapter.build(run, rest)
}
