/**
 * Small JSON-file chat history store. Only user/assistant text is retained;
 * credentials, settings, images, and all other message fields are discarded.
 *
 * `maxChars` counts JavaScript string code units in message content. Newest
 * messages win; if the newest message alone exceeds the budget, its trailing
 * `maxChars` characters are kept. All operations on one store are serialized:
 * atomic rename prevents partial JSON, and `append` performs its read/modify/
 * write inside the same queue so simultaneous chat turns cannot lose messages.
 *
 * @module keil-chat-history
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

function limitOrDefault(value, fallback) {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback
}

/** Create an isolated store for one caller-provided JSON file. */
export function createChatHistoryStore({ file, maxMessages = 100, maxChars = 200000 }) {
  const messageLimit = limitOrDefault(maxMessages, 100)
  const charLimit = limitOrDefault(maxChars, 200000)
  let tail = Promise.resolve()

  function enqueue(operation) {
    const result = tail.then(operation, operation)
    // A failed write must not wedge every later operation.
    tail = result.then(() => undefined, () => undefined)
    return result
  }

  function sanitize(messages) {
    if (!Array.isArray(messages) || messageLimit === 0) return []

    const valid = []
    for (const message of messages) {
      if (!message || typeof message !== 'object' || Array.isArray(message)) continue
      if (message.role !== 'user' && message.role !== 'assistant') continue
      if (typeof message.content !== 'string') continue
      valid.push({ role: message.role, content: message.content })
    }

    const kept = []
    let remainingChars = charLimit
    for (let index = valid.length - 1; index >= 0 && kept.length < messageLimit; index -= 1) {
      const message = valid[index]
      if (message.content.length <= remainingChars) {
        kept.unshift(message)
        remainingChars -= message.content.length
        continue
      }

      // Preserve the newest text when even the newest message is over budget.
      // Older messages are dropped rather than partially retained.
      if (kept.length === 0 && remainingChars > 0) {
        kept.unshift({ role: message.role, content: message.content.slice(-remainingChars) })
      }
      break
    }
    return kept
  }

  async function read() {
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }

    try {
      const messages = JSON.parse(text)
      return Array.isArray(messages) ? sanitize(messages) : []
    } catch {
      return []
    }
  }

  async function write(messages) {
    const sanitized = sanitize(messages)
    const directory = dirname(file)
    const temporary = join(directory, `.${basename(file)}.${process.pid}.${randomUUID()}.tmp`)
    await mkdir(directory, { recursive: true })
    try {
      await writeFile(temporary, `${JSON.stringify(sanitized, null, 2)}\n`, 'utf8')
      await rename(temporary, file)
    } finally {
      // After a successful rename this is a no-op; after a failure it removes
      // the incomplete temp file without hiding the original write error.
      await rm(temporary, { force: true }).catch(() => {})
    }
    return sanitized
  }

  return {
    async load() {
      // Observe every operation queued before this call.
      await tail
      return read()
    },

    save(messages) {
      return enqueue(() => write(messages))
    },

    append(messages) {
      const addition = sanitize(messages)
      return enqueue(async () => write([...(await read()), ...addition]))
    },

    clear() {
      return enqueue(() => rm(file, { force: true }))
    },
  }
}
