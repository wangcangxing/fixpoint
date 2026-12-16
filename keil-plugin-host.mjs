/**
 * Minimal plugin host for Fixpoint (inspired by DeepSeek Harness / Cordis).
 *
 * A plugin is a plain ESM module (or object) with Cordis-like named exports:
 *
 *   export const name = 'keil-sfr-lint'
 *   export const description = '...'
 *   export const inject = ['tools']          // required services
 *   export const Config = { maxDiagnostics: { type: 'integer', default: 50, ... } }
 *   export function apply(ctx, config) {
 *     ctx.tools.register({ name: 'keil_lint_c51', description, parameters, execute })
 *   }
 *
 * Everything is zero-dependency ESM. The host owns:
 *   - config resolution/validation from `settings.plugins.config[pluginName]`
 *   - service injection (`inject` checked against provided services)
 *   - a single tool registry (single type strings only, no JSON-Schema union arrays —
 *     learned from @deepseek-ai/dsh-tools, which rejects `type: ['string','null']`)
 *   - disabling plugins, error capture and transactional rollback of failed applies.
 *
 * Deliberately does NOT try to be Cordis: no async applies, no reactivity graph,
 * no scoped contexts. Built-in and user plugins share this one small contract.
 */
import { basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'

export const PLUGIN_API_VERSION = 1

const PLUGIN_NAME_RE = /^[a-z][a-z0-9-]*$/
const TOOL_NAME_RE = /^[a-z][a-z0-9_]*$/
const PRIMITIVE_TYPES = new Set(['string', 'number', 'integer', 'boolean'])
const ALL_TYPES = new Set([...PRIMITIVE_TYPES, 'array', 'object'])

export class PluginHostError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message)
    this.name = 'PluginHostError'
    this.code = code
    this.statusCode = statusCode
  }
}

const isPlainObject = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** Deep clone for JSON-style values (keeps defaults from being shared). */
function cloneValue(value) {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value))
}

function describePath(path) {
  return path || '(root)'
}

/**
 * Validate/normalize one value against a single-type schema descriptor.
 * @returns {{ ok: boolean, value?: any, error?: string }}
 */
export function validateSchemaValue(schema, raw, path = '', { applyDefault = true } = {}) {
  if (!isPlainObject(schema)) return { ok: false, error: `${describePath(path)}: schema must be an object` }
  if (Array.isArray(schema.type)) {
    return {
      ok: false,
      error: `${describePath(path)}: type arrays are not supported (use one string type and an empty string / sentinel for nullable values)`,
    }
  }
  if (typeof schema.type !== 'string' || !ALL_TYPES.has(schema.type)) {
    return { ok: false, error: `${describePath(path)}: unsupported type ${JSON.stringify(schema.type)}` }
  }

  let value = raw
  if (value === undefined) {
    if (applyDefault && schema.default !== undefined) {
      value = cloneValue(schema.default)
    } else {
      return { ok: false, error: `${describePath(path)}: value is required` }
    }
  }

  const { type } = schema
  if (type === 'string') {
    if (typeof value !== 'string') return { ok: false, error: `${describePath(path)}: expected string` }
    if (Array.isArray(schema.enum) && schema.enum.length && !schema.enum.includes(value)) {
      return { ok: false, error: `${describePath(path)}: expected one of ${schema.enum.join(', ')}` }
    }
    if (schema.maxLength != null && value.length > schema.maxLength) {
      return { ok: false, error: `${describePath(path)}: string exceeds maxLength ${schema.maxLength}` }
    }
    if (schema.minLength != null && value.length < schema.minLength) {
      return { ok: false, error: `${describePath(path)}: string shorter than minLength ${schema.minLength}` }
    }
    return { ok: true, value }
  }
  if (type === 'number' || type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { ok: false, error: `${describePath(path)}: expected ${type}` }
    }
    if (type === 'integer' && !Number.isInteger(value)) {
      return { ok: false, error: `${describePath(path)}: expected integer` }
    }
    if (schema.min != null && value < schema.min) {
      return { ok: false, error: `${describePath(path)}: must be >= ${schema.min}` }
    }
    if (schema.max != null && value > schema.max) {
      return { ok: false, error: `${describePath(path)}: must be <= ${schema.max}` }
    }
    return { ok: true, value }
  }
  if (type === 'boolean') {
    if (typeof value !== 'boolean') return { ok: false, error: `${describePath(path)}: expected boolean` }
    return { ok: true, value }
  }
  if (type === 'array') {
    if (!Array.isArray(value)) return { ok: false, error: `${describePath(path)}: expected array` }
    if (!schema.items) return { ok: true, value: cloneValue(value) }
    const out = []
    for (let index = 0; index < value.length; index += 1) {
      const item = validateSchemaValue(schema.items, value[index], `${path}[${index}]`, { applyDefault: false })
      if (!item.ok) return item
      out.push(item.value)
    }
    return { ok: true, value: out }
  }
  // object
  if (!isPlainObject(value)) return { ok: false, error: `${describePath(path)}: expected object` }
  const properties = isPlainObject(schema.properties) ? schema.properties : {}
  const required = Array.isArray(schema.required) ? schema.required : []
  const out = {}
  const inputKeys = Object.keys(value)
  for (const key of inputKeys) {
    if (!(key in properties) && schema.additionalProperties !== true) {
      return { ok: false, error: `${describePath(path)}: unknown field "${key}"` }
    }
  }
  for (const key of required) {
    if (!(key in value) && properties[key]?.default === undefined) {
      return { ok: false, error: `${describePath(path ? `${path}.${key}` : key)}: value is required` }
    }
  }
  for (const [key, propertySchema] of Object.entries(properties)) {
    const childPath = path ? `${path}.${key}` : key
    if (!(key in value) && propertySchema?.default === undefined) continue
    const result = validateSchemaValue(propertySchema, value[key], childPath)
    if (!result.ok) return result
    out[key] = result.value
  }
  for (const key of inputKeys) {
    if (!(key in properties) && schema.additionalProperties === true) out[key] = cloneValue(value[key])
  }
  return { ok: true, value: out }
}

/** Validate tool arguments against a tool `parameters` object schema. */
export function validateToolArguments(parameters, rawArgs = {}) {
  const schema = parameters ?? { type: 'object', properties: {} }
  if (!isPlainObject(schema) || schema.type !== 'object') {
    return { ok: false, error: 'parameters must be an object schema with type "object"' }
  }
  const result = validateSchemaValue(schema, rawArgs, 'args')
  return result.ok ? result : { ok: false, error: result.error }
}

/** Resolve a plugin's declared Config descriptor against a raw config object. */
export function resolvePluginConfig(schema, raw = {}) {
  if (!isPlainObject(schema)) return { ok: false, value: {}, errors: ['Config must be an object'] }
  if (!isPlainObject(raw)) return { ok: false, value: {}, errors: ['plugin config must be an object'] }
  const errors = []
  const value = {}
  for (const key of Object.keys(raw)) {
    if (!(key in schema)) errors.push(`unknown config key "${key}"`)
  }
  for (const [key, field] of Object.entries(schema)) {
    if (!isPlainObject(field)) {
      errors.push(`config "${key}": descriptor must be an object`)
      continue
    }
    if (field.description != null && typeof field.description !== 'string') {
      errors.push(`config "${key}": description must be a string`)
    }
    const result = validateSchemaValue(field, raw[key], key)
    if (!result.ok) errors.push(result.error)
    else value[key] = result.value
  }
  return { ok: errors.length === 0, value, errors }
}

/** Public, JSON-safe metadata for one config field (config-catalog style). */
function describeConfigField(name, field) {
  const meta = {
    name,
    type: field?.type === 'integer' ? 'integer' : field?.type ?? 'unknown',
    required: field?.default === undefined,
  }
  for (const key of ['default', 'description', 'min', 'max', 'minLength', 'maxLength', 'enum']) {
    if (field?.[key] !== undefined) meta[key] = cloneValue(field[key])
  }
  return meta
}

function validateToolDefinition(def) {
  if (!isPlainObject(def)) throw new PluginHostError('TOOL_INVALID', 'tool definition must be an object')
  const { name, description, execute, parameters } = def
  if (typeof name !== 'string' || !TOOL_NAME_RE.test(name) || name.length > 64) {
    throw new PluginHostError('TOOL_INVALID', `invalid tool name: ${JSON.stringify(name)}`)
  }
  if (typeof description !== 'string' || !description.trim()) {
    throw new PluginHostError('TOOL_INVALID', `tool "${name}": description is required`)
  }
  if (typeof execute !== 'function') {
    throw new PluginHostError('TOOL_INVALID', `tool "${name}": execute must be a function`)
  }
  let schema = parameters
  if (schema === undefined) schema = { type: 'object', properties: {} }
  if (!isPlainObject(schema) || schema.type !== 'object') {
    throw new PluginHostError('TOOL_INVALID', `tool "${name}": parameters must have type "object"`)
  }
  const properties = schema.properties
  if (properties !== undefined && !isPlainObject(properties)) {
    throw new PluginHostError('TOOL_INVALID', `tool "${name}": parameters.properties must be an object`)
  }
  for (const [key, property] of Object.entries(properties ?? {})) {
    if (!isPlainObject(property)) {
      throw new PluginHostError('TOOL_INVALID', `tool "${name}": parameter "${key}" must be a schema object`)
    }
    if (Array.isArray(property.type)) {
      throw new PluginHostError(
        'TOOL_INVALID',
        `tool "${name}": parameter "${key}" uses a type array, which is not supported`,
      )
    }
    if (typeof property.type !== 'string' || !ALL_TYPES.has(property.type)) {
      throw new PluginHostError('TOOL_INVALID', `tool "${name}": parameter "${key}" has unsupported type`)
    }
    if (property.default !== undefined) {
      const probe = validateSchemaValue(property, property.default, key)
      if (!probe.ok) throw new PluginHostError('TOOL_INVALID', `tool "${name}": parameter "${key}" default invalid: ${probe.error}`)
    }
  }
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required) || schema.required.some((key) => typeof key !== 'string')) {
      throw new PluginHostError('TOOL_INVALID', `tool "${name}": parameters.required must be a string array`)
    }
    for (const key of schema.required) {
      if (!(key in (properties ?? {}))) {
        throw new PluginHostError('TOOL_INVALID', `tool "${name}": required parameter "${key}" is not declared`)
      }
    }
  }
  return {
    name,
    description: description.trim(),
    parameters: cloneValue(schema),
    execute,
  }
}

/**
 * Create a plugin host.
 *
 * @param {object} options
 * @param {Array} [options.plugins] ESM plugin modules, plain plugin objects, or
 *   `{ module, source, origin }` entries. Invalid entries are reported, not thrown.
 * @param {object} [options.config] Map of plugin name → raw config object.
 * @param {string[]} [options.disabled] Plugin names to keep loaded but not applied.
 * @param {Record<string, any>} [options.services] Extra services for `inject`.
 * @param {Array<{file: string, error: string}>} [options.loadFailures] External load errors.
 * @param {(level: string, message: string) => void} [options.onLog]
 */
export function createPluginHost({
  plugins = [],
  config = {},
  disabled = [],
  services = {},
  loadFailures = [],
  onLog = null,
} = {}) {
  const pluginCatalogs = []
  const tools = new Map() // name -> { name, description, parameters, execute, plugin }
  const disposers = []
  let disposed = false
  const disabledSet = new Set(Array.isArray(disabled) ? disabled : [])

  const log = (level, message) => {
    try {
      if (typeof onLog === 'function') onLog(level, message)
    } catch { /* logging must never break plugin loading */ }
  }

  const toolsService = {
    register(def) {
      if (disposed) throw new PluginHostError('HOST_DISPOSED', 'plugin host is disposed')
      const tool = validateToolDefinition(def)
      if (tools.has(tool.name)) {
        throw new PluginHostError('TOOL_DUPLICATE', `tool "${tool.name}" is already registered`)
      }
      tools.set(tool.name, tool)
      return () => {
        if (tools.get(tool.name) === tool) tools.delete(tool.name)
      }
    },
  }
  const providedServices = { tools: toolsService, ...services }

  function recordFailure(entry) {
    pluginCatalogs.push({
      name: entry.name || basename(entry.file || 'unknown'),
      description: entry.description || '',
      source: entry.source || 'external',
      origin: entry.origin || entry.file || '',
      inject: [],
      status: 'load-error',
      error: entry.error || 'failed to load plugin',
      config: {},
      configSchema: [],
      tools: [],
    })
  }

  for (const entry of loadFailures ?? []) recordFailure({ ...entry, status: 'load-error' })

  for (const entry of plugins) {
    const wrapped = entry && typeof entry === 'object' && !entry.apply && entry.module
    const module = wrapped ? entry.module : entry
    const source = wrapped ? (entry.source || 'external') : 'builtin'
    const origin = wrapped ? (entry.origin || '') : 'builtin'
    const pluginName = module && typeof module.name === 'string' ? module.name : ''

    const baseRecord = {
      name: pluginName || '(unnamed)',
      description: typeof module?.description === 'string' ? module.description : '',
      source,
      origin,
      inject: Array.isArray(module?.inject) ? module.inject.map((item) => String(item)) : [],
      status: 'error',
      error: '',
      config: {},
      configSchema: [],
      tools: [],
    }

    try {
      if (!module || typeof module.apply !== 'function') {
        throw new PluginHostError('PLUGIN_INVALID', 'plugin must export apply(ctx, config)')
      }
      if (!PLUGIN_NAME_RE.test(pluginName) || pluginName.length > 64) {
        throw new PluginHostError('PLUGIN_INVALID', `invalid plugin name: ${JSON.stringify(pluginName)}`)
      }
      if (module.inject !== undefined && !Array.isArray(module.inject)) {
        throw new PluginHostError('PLUGIN_INVALID', 'inject must be an array of service names')
      }
      if (module.Config !== undefined && !isPlainObject(module.Config)) {
        throw new PluginHostError('PLUGIN_INVALID', 'Config must be an object of field descriptors')
      }
      const schema = module.Config ?? {}
      baseRecord.configSchema = Object.entries(schema).map(([key, field]) => describeConfigField(key, field))
      const rawConfig = isPlainObject(config) ? (config[pluginName] ?? {}) : {}
      const resolved = resolvePluginConfig(schema, rawConfig)
      if (!resolved.ok) {
        baseRecord.config = resolved.value
        throw new PluginHostError('PLUGIN_CONFIG', resolved.errors.join('; '))
      }
      baseRecord.config = resolved.value

      if (disabledSet.has(pluginName)) {
        baseRecord.status = 'disabled'
        baseRecord.error = ''
        pluginCatalogs.push(baseRecord)
        log('info', `plugin ${pluginName}: disabled`)
        continue
      }

      const missing = baseRecord.inject.filter((key) => !(key in providedServices))
      if (missing.length) {
        throw new PluginHostError('PLUGIN_INJECT', `missing service(s): ${missing.join(', ')}`)
      }

      const pluginTools = []
      const pluginDisposers = []
      const ctx = {
        name: pluginName,
        tools: {
          register(def) {
            const tool = validateToolDefinition(def)
            const stored = { ...tool, plugin: pluginName }
            if (tools.has(stored.name)) {
              throw new PluginHostError('TOOL_DUPLICATE', `tool "${stored.name}" is already registered`)
            }
            tools.set(stored.name, stored)
            pluginTools.push(stored.name)
            return () => {
              if (tools.get(stored.name) === stored) {
                tools.delete(stored.name)
                const at = pluginTools.indexOf(stored.name)
                if (at >= 0) pluginTools.splice(at, 1)
              }
            }
          },
        },
        effect(fn) {
          if (typeof fn === 'function') pluginDisposers.push(fn)
        },
      }
      for (const [key, value] of Object.entries(providedServices)) {
        if (key === 'tools' || key in ctx) continue
        Object.defineProperty(ctx, key, { value, enumerable: true, configurable: true })
      }

      try {
        const outcome = module.apply(ctx, resolved.value)
        if (outcome && typeof outcome.then === 'function') {
          throw new PluginHostError('PLUGIN_INVALID', 'apply must be synchronous (async apply is not supported)')
        }
      } catch (error) {
        // Roll back anything a failed apply already registered.
        for (const toolName of [...pluginTools]) tools.delete(toolName)
        for (const dispose of pluginDisposers.reverse()) {
          try { dispose() } catch { /* best-effort cleanup */ }
        }
        throw error
      }

      baseRecord.status = 'active'
      baseRecord.tools = pluginTools
      disposers.push(() => {
        for (const toolName of [...pluginTools]) {
          const stored = tools.get(toolName)
          if (stored?.plugin === pluginName) tools.delete(toolName)
        }
        for (const dispose of pluginDisposers.reverse()) {
          try { dispose() } catch { /* best-effort cleanup */ }
        }
      })
      pluginCatalogs.push(baseRecord)
      log('info', `plugin ${pluginName}: active (${pluginTools.length} tool(s))`)
    } catch (error) {
      baseRecord.status = 'error'
      baseRecord.error = error instanceof Error ? error.message : String(error)
      baseRecord.tools = []
      pluginCatalogs.push(baseRecord)
      log('warn', `plugin ${baseRecord.name}: ${baseRecord.error}`)
    }
  }

  function listPlugins() {
    return pluginCatalogs.map((entry) => cloneValue(entry))
  }

  function listTools({ plugin = '' } = {}) {
    const out = []
    for (const tool of tools.values()) {
      if (plugin && tool.plugin !== plugin) continue
      out.push(cloneValue({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        plugin: tool.plugin,
      }))
    }
    return out
  }

  async function callTool(name, args = {}) {
    if (disposed) throw new PluginHostError('HOST_DISPOSED', 'plugin host is disposed', 503)
    const tool = tools.get(String(name ?? '').trim())
    if (!tool) throw new PluginHostError('TOOL_NOT_FOUND', `unknown tool: ${name}`, 404)
    const checked = validateToolArguments(tool.parameters, args ?? {})
    if (!checked.ok) throw new PluginHostError('TOOL_ARGS', checked.error, 400)
    return await tool.execute(checked.value)
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const disposePlugin of disposers.reverse()) {
      try { disposePlugin() } catch { /* ignore */ }
    }
    tools.clear()
  }

  return {
    apiVersion: PLUGIN_API_VERSION,
    listPlugins,
    listTools,
    callTool,
    dispose,
    get toolCount() { return tools.size },
  }
}

/**
 * Load external plugin files (opt-in; never called by default).
 * Each `.mjs` file directly inside one of `dirs` is imported and expected to
 * default-export a plugin object or export Cordis-style named exports.
 */
export async function loadExternalPlugins({ dirs = [] } = {}) {
  const entries = []
  const failures = []
  for (const rawDir of Array.isArray(dirs) ? dirs : []) {
    const dir = String(rawDir ?? '').trim()
    if (!dir) continue
    let names = []
    try {
      names = (await readdir(dir, { withFileTypes: true }))
        .filter((item) => item.isFile() && item.name.endsWith('.mjs') && !item.name.startsWith('.'))
        .map((item) => item.name)
        .sort()
    } catch {
      continue // missing/forbidden plugin dir is not an error
    }
    for (const name of names) {
      const file = `${dir.replace(/[\\/]+$/, '')}/${name}`
      try {
        if (!existsSync(file)) continue
        const module = await import(`${pathToFileURL(file).href}?v=${Date.now()}`)
        const plugin = typeof module.apply === 'function' ? module : (module.default ?? module)
        if (!plugin || typeof plugin.apply !== 'function') {
          throw new Error('plugin must export apply(ctx, config)')
        }
        entries.push({ module: plugin, source: 'external', origin: file })
      } catch (error) {
        failures.push({ file, error: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  return { entries, failures }
}
