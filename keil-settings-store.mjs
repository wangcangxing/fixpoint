/**
 * Serialized, atomic JSON settings persistence.
 *
 * Reads always see the latest complete file. Updates are queued per store and
 * merge into a fresh read inside the queue, so simultaneous UI patches cannot
 * lose one another. A missing file is initialized from defaults; a corrupt file
 * is preserved for recovery and defaults are used in memory until an explicit
 * save replaces it.
 *
 * @module keil-settings-store
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function merge(current, patch) {
  const next = { ...current }
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === undefined) continue
    next[key] = isPlainObject(value) && isPlainObject(next[key]) ? merge(next[key], value) : value
  }
  return next
}

export function createSettingsStore({ file, defaults = {} }) {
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
      if (error?.code === 'ENOENT') return { settings: structuredClone(defaults), missing: true, corrupt: false }
      throw error
    }
    try {
      const parsed = JSON.parse(text)
      if (!isPlainObject(parsed)) return { settings: structuredClone(defaults), missing: false, corrupt: true }
      return { settings: merge(structuredClone(defaults), parsed), missing: false, corrupt: false }
    } catch {
      return { settings: structuredClone(defaults), missing: false, corrupt: true }
    }
  }

  async function write(settings) {
    const directory = dirname(file)
    const temporary = join(directory, `.${basename(file)}.${process.pid}.${randomUUID()}.tmp`)
    await mkdir(directory, { recursive: true })
    try {
      await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
      await rename(temporary, file)
    } finally {
      await rm(temporary, { force: true }).catch(() => {})
    }
  }

  async function load() {
    return enqueue(async () => {
      const state = await read()
      if (state.missing) {
        await write(state.settings)
        state.missing = false
      }
      return state
    })
  }

  function update(patcher) {
    return enqueue(async () => {
      const state = await read()
      const draft = isPlainObject(patcher) ? patcher : await patcher(state.settings)
      const next = merge(state.settings, isPlainObject(draft) ? draft : {})
      await write(next)
      return next
    })
  }

  return { load, update }
}
