/**
 * Isolated, atomic `.credentials.json` storage and migration helpers so plaintext
 * API keys stay out of `settings.json` while in-memory callers (`effectiveAi`,
 * `redactSettings`) continue to receive the full shape.
 *
 * @module keil-credentials
 */
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasSecret(value) {
  return typeof value === 'string' && value.trim() !== ''
}

export function defaultCredentialsPath(settingsPath) {
  return process.env.KEIL_IDE_CREDENTIALS || join(dirname(String(settingsPath)), '.credentials.json')
}

export function normalizeCredentials(raw) {
  const src = isPlainObject(raw) ? raw : {}
  const ai = isPlainObject(src.ai) ? src.ai : {}
  const rawModels = isPlainObject(src.models) ? src.models : {}
  const models = {}
  for (const [id, key] of Object.entries(rawModels)) {
    const cleanId = String(id ?? '').trim()
    if (!cleanId) continue
    if (typeof key === 'string' && key.trim() !== '') {
      models[cleanId] = key
    }
  }
  return {
    version: 1,
    ai: {
      apiKey: typeof ai.apiKey === 'string' ? ai.apiKey : '',
      inlineApiKey: typeof ai.inlineApiKey === 'string' ? ai.inlineApiKey : '',
    },
    models,
  }
}

/**
 * Create an atomic, serialized store for `.credentials.json` with `0o600` mode.
 * Unlike `createSettingsStore`, `load()` never writes a missing file on disk.
 */
export function createCredentialsStore({ file }) {
  let tail = Promise.resolve()

  function enqueue(operation) {
    const result = tail.then(operation, operation)
    tail = result.then(() => undefined, () => undefined)
    return result
  }

  async function read() {
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { credentials: normalizeCredentials({}), missing: true, corrupt: false }
      }
      throw error
    }
    try {
      const parsed = JSON.parse(text)
      if (!isPlainObject(parsed)) {
        return { credentials: normalizeCredentials({}), missing: false, corrupt: true }
      }
      return { credentials: normalizeCredentials(parsed), missing: false, corrupt: false }
    } catch {
      return { credentials: normalizeCredentials({}), missing: false, corrupt: true }
    }
  }

  async function write(credentials) {
    const normalized = normalizeCredentials(credentials)
    const directory = dirname(file)
    const temporary = join(directory, `.${basename(file)}.${process.pid}.${randomUUID()}.tmp`)
    await mkdir(directory, { recursive: true })
    try {
      await writeFile(temporary, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      await chmod(temporary, 0o600).catch(() => {})
      await rename(temporary, file)
      await chmod(file, 0o600).catch(() => {})
    } finally {
      await rm(temporary, { force: true }).catch(() => {})
    }
    return normalized
  }

  function load() {
    return enqueue(() => read())
  }

  function save(nextCredentials) {
    return enqueue(() => write(nextCredentials))
  }

  function update(patcher) {
    return enqueue(async () => {
      const state = await read()
      const draft = isPlainObject(patcher) ? patcher : await patcher(state.credentials)
      const next = normalizeCredentials(isPlainObject(draft) ? { ...state.credentials, ...draft } : state.credentials)
      return write(next)
    })
  }

  return { file, load, save, update }
}

/**
 * Inspect `settings` for any plaintext API keys in legacy locations
 * (`ai.apiKey`, `ai.inline.apiKey`, `models[*].apiKey`).
 */
export function extractLegacyCredentials(settings) {
  const src = isPlainObject(settings) ? settings : {}
  const cleanedSettings = structuredClone(src)
  const extracted = normalizeCredentials({})
  let hasLegacyKeys = false

  if (isPlainObject(src.ai)) {
    if (hasSecret(src.ai.apiKey)) {
      extracted.ai.apiKey = src.ai.apiKey
      hasLegacyKeys = true
    }
    if (isPlainObject(cleanedSettings.ai)) {
      cleanedSettings.ai.apiKey = ''
    }
    if (isPlainObject(src.ai.inline)) {
      if (hasSecret(src.ai.inline.apiKey)) {
        extracted.ai.inlineApiKey = src.ai.inline.apiKey
        hasLegacyKeys = true
      }
      if (isPlainObject(cleanedSettings.ai?.inline)) {
        cleanedSettings.ai.inline.apiKey = ''
      }
    }
  }

  if (Array.isArray(src.models)) {
    cleanedSettings.models = src.models.map((entry) => {
      if (!isPlainObject(entry)) return entry
      const id = String(entry.id ?? '').trim()
      if (id && hasSecret(entry.apiKey)) {
        extracted.models[id] = entry.apiKey
        hasLegacyKeys = true
      }
      const { apiKey: _dropped, ...withoutKey } = entry
      return withoutKey
    })
  }

  return { hasLegacyKeys, extracted, cleanedSettings }
}

/**
 * Return a copy of `settings` with in-memory credentials re-attached for
 * `effectiveAi` and `redactSettings`.
 */
export function attachCredentials(settings, credentials) {
  const creds = normalizeCredentials(credentials)
  const next = isPlainObject(settings) ? structuredClone(settings) : {}
  const ai = isPlainObject(next.ai) ? { ...next.ai } : {}
  const inline = isPlainObject(ai.inline) ? { ...ai.inline } : {}

  ai.apiKey = creds.ai.apiKey || ''
  inline.apiKey = creds.ai.inlineApiKey || ''
  ai.inline = inline
  next.ai = ai

  if (Array.isArray(next.models)) {
    next.models = next.models.map((entry) => {
      if (!isPlainObject(entry)) return entry
      const id = String(entry.id ?? '').trim()
      return {
        ...entry,
        apiKey: id && creds.models[id] ? creds.models[id] : '',
      }
    })
  }

  return next
}

/**
 * Load settings + credentials inside a shared serialization lock.
 * Only writes `.credentials.json` and rewrites `settings.json` when
 * `hasLegacyKeys === true`, preserving read-does-not-rewrite invariants.
 */
export async function migrateAndLoadCredentials({ settingsStore, credentialsStore, enqueue = (op) => op() }) {
  return enqueue(async () => {
    const settingsState = await settingsStore.load()
    const credsState = await credentialsStore.load()
    const { hasLegacyKeys, extracted, cleanedSettings } = extractLegacyCredentials(settingsState.settings)

    let activeSettings = cleanedSettings
    let activeCredentials = credsState.credentials

    if (hasLegacyKeys) {
      const mergedModels = { ...extracted.models, ...activeCredentials.models }
      const merged = normalizeCredentials({
        version: 1,
        ai: {
          apiKey: activeCredentials.ai.apiKey || extracted.ai.apiKey,
          inlineApiKey: activeCredentials.ai.inlineApiKey || extracted.ai.inlineApiKey,
        },
        models: mergedModels,
      })
      activeCredentials = await credentialsStore.save(merged)
      activeSettings = await settingsStore.update(() => cleanedSettings)
    }

    return {
      settings: attachCredentials(activeSettings, activeCredentials),
      credentials: activeCredentials,
      migrated: hasLegacyKeys,
      missing: settingsState.missing,
      corrupt: settingsState.corrupt,
    }
  })
}

/**
 * Route credential updates/clears/deletions to `.credentials.json`, strip raw
 * keys before writing `settings.json`, and return in-memory settings with
 * current credentials re-attached.
 */
export async function saveCredentialsPatch({ patch, settingsStore, credentialsStore, enqueue = (op) => op() }) {
  return enqueue(async () => {
    const credsState = await credentialsStore.load()
    const nextCreds = normalizeCredentials(credsState.credentials)
    let credsDirty = false

    let rawPatch = patch
    if (typeof patch === 'function') {
      const currentSettings = (await settingsStore.load()).settings
      rawPatch = await patch(attachCredentials(currentSettings, nextCreds))
    }

    const cleanPatch = isPlainObject(rawPatch) ? structuredClone(rawPatch) : {}
    let clearKeys = false

    if (isPlainObject(cleanPatch.ai)) {
      if (cleanPatch.ai.clearApiKey === true) {
        clearKeys = true
        if (nextCreds.ai.apiKey || nextCreds.ai.inlineApiKey || Object.keys(nextCreds.models).length > 0) {
          credsDirty = true
        }
        nextCreds.ai.apiKey = ''
        nextCreds.ai.inlineApiKey = ''
        nextCreds.models = {}
        delete cleanPatch.ai.clearApiKey
        cleanPatch.ai.apiKey = ''
        cleanPatch.ai.inline = isPlainObject(cleanPatch.ai.inline)
          ? { ...cleanPatch.ai.inline, apiKey: '' }
          : { apiKey: '' }
      } else {
        if (typeof cleanPatch.ai.apiKey === 'string') {
          if (hasSecret(cleanPatch.ai.apiKey) && cleanPatch.ai.apiKey !== nextCreds.ai.apiKey) {
            nextCreds.ai.apiKey = cleanPatch.ai.apiKey
            credsDirty = true
          }
          cleanPatch.ai.apiKey = ''
        }
        if (isPlainObject(cleanPatch.ai.inline) && typeof cleanPatch.ai.inline.apiKey === 'string') {
          if (hasSecret(cleanPatch.ai.inline.apiKey) && cleanPatch.ai.inline.apiKey !== nextCreds.ai.inlineApiKey) {
            nextCreds.ai.inlineApiKey = cleanPatch.ai.inline.apiKey
            credsDirty = true
          }
          cleanPatch.ai.inline.apiKey = ''
        }
      }
    }

    if (Array.isArray(cleanPatch.models)) {
      const keptIds = new Set()
      cleanPatch.models = cleanPatch.models.map((entry) => {
        if (!isPlainObject(entry)) return entry
        const id = String(entry.id ?? '').trim()
        if (id) keptIds.add(id)
        if (!clearKeys && id && hasSecret(entry.apiKey) && entry.apiKey !== nextCreds.models[id]) {
          nextCreds.models[id] = entry.apiKey
          credsDirty = true
        }
        const { apiKey: _dropped, ...withoutKey } = entry
        return withoutKey
      })

      for (const existingId of Object.keys(nextCreds.models)) {
        if (!keptIds.has(existingId)) {
          delete nextCreds.models[existingId]
          credsDirty = true
        }
      }
    }

    if (credsDirty) {
      await credentialsStore.save(nextCreds)
    }

    const savedSettings = await settingsStore.update(cleanPatch)
    return attachCredentials(savedSettings, nextCreds)
  })
}
