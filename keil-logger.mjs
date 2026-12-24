/**
 * Fixpoint zero-dependency runtime & error logger.
 *
 * Maintains a bounded in-memory ring buffer and appends structured JSONL entries
 * to disk (`~/.keil-ai/logs/fixpoint.log` or `FIXPOINT_LOG_FILE`), rotating to
 * `<filePath>.1` once size exceeds `maxBytes`. All filesystem errors are caught
 * and swallowed so logging can never crash the host process.
 *
 * @module keil-logger
 */
import { appendFileSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const VALID_LEVELS = new Set(['info', 'warn', 'error'])
const VALID_SOURCES = new Set(['main', 'server', 'engine', 'renderer'])
const MAX_MESSAGE_CHARS = 1000
const MAX_DETAIL_CHARS = 4000

/**
 * Default persistent log file location (`FIXPOINT_LOG_FILE` or `~/.keil-ai/logs/fixpoint.log`).
 * @returns {string}
 */
export function getDefaultLogPath() {
  const override = String(process.env.FIXPOINT_LOG_FILE ?? '').trim()
  return override || join(homedir(), '.keil-ai', 'logs', 'fixpoint.log')
}

function truncate(str, maxChars) {
  if (str.length <= maxChars) return str
  return `${str.slice(0, maxChars - 3)}...`
}

function formatDetail(value) {
  if (value === undefined || value === null || value === '') return ''
  let text
  if (value instanceof Error) {
    text = value.stack || value.message || String(value)
  } else if (typeof value === 'string') {
    text = value
  } else {
    try {
      text = JSON.stringify(value)
    } catch {
      text = String(value)
    }
  }
  return truncate(text, MAX_DETAIL_CHARS)
}

function normalizeLevel(raw) {
  const s = String(raw ?? 'info').trim().toLowerCase()
  if (s === 'warning') return 'warn'
  return VALID_LEVELS.has(s) ? s : 'info'
}

function normalizeSource(raw) {
  const s = String(raw ?? 'server').trim().toLowerCase()
  return VALID_SOURCES.has(s) ? s : 'server'
}

/**
 * Create a structured ring-buffer + rotating JSONL logger.
 *
 * @param {{ filePath?: string, maxEntries?: number, maxBytes?: number }} [options]
 */
export function createLogger(options = {}) {
  const filePath = String(options.filePath || getDefaultLogPath()).trim()
  const maxEntries = Math.max(1, Math.trunc(Number(options.maxEntries ?? 500) || 500))
  const maxBytes = Math.max(256, Math.trunc(Number(options.maxBytes ?? 1024 * 1024) || 1024 * 1024))

  /** @type {Array<{ id: number, ts: string, level: 'info'|'warn'|'error', source: 'main'|'server'|'engine'|'renderer', message: string, detail: string }>} */
  const entries = []
  let seq = 1
  let dirReady = false

  function persistLine(entry) {
    if (!filePath) return
    try {
      if (!dirReady) {
        mkdirSync(dirname(filePath), { recursive: true })
        dirReady = true
      }
      const line = `${JSON.stringify(entry)}\n`
      const lineBytes = Buffer.byteLength(line, 'utf8')
      let currentSize = 0
      try {
        currentSize = statSync(filePath).size
      } catch {
        currentSize = 0
      }
      if (currentSize > 0 && currentSize + lineBytes > maxBytes) {
        try {
          renameSync(filePath, `${filePath}.1`)
        } catch {
          // If rotation fails (e.g. locked file), continue appending best-effort.
        }
      }
      appendFileSync(filePath, line, 'utf8')
    } catch {
      // Never allow logging I/O failures to crash the runtime.
    }
  }

  function log(level, source, message, detail = '') {
    const entry = {
      id: seq++,
      ts: new Date().toISOString(),
      level: normalizeLevel(level),
      source: normalizeSource(source),
      message: truncate(String(message ?? '').trim() || '(empty)', MAX_MESSAGE_CHARS),
      detail: formatDetail(detail),
    }
    entries.push(entry)
    if (entries.length > maxEntries) {
      entries.splice(0, entries.length - maxEntries)
    }
    persistLine(entry)
    return entry
  }

  function list(filter = {}) {
    const wantLevel = filter.level && filter.level !== 'all' ? normalizeLevel(filter.level) : ''
    const wantSource = filter.source && filter.source !== 'all' ? normalizeSource(filter.source) : ''
    const rawLimit = Number(filter.limit ?? maxEntries)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(maxEntries, Math.trunc(rawLimit)) : maxEntries

    const filtered = []
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const item = entries[i]
      if (wantLevel && item.level !== wantLevel) continue
      if (wantSource && item.source !== wantSource) continue
      filtered.push(item)
      if (filtered.length >= limit) break
    }
    return filtered
  }

  function counts() {
    let warn = 0
    let error = 0
    for (const item of entries) {
      if (item.level === 'warn') warn += 1
      else if (item.level === 'error') error += 1
    }
    return { total: entries.length, warn, error }
  }

  function clear() {
    entries.length = 0
    if (filePath) {
      try {
        mkdirSync(dirname(filePath), { recursive: true })
        dirReady = true
        writeFileSync(filePath, '', 'utf8')
      } catch {
        // Ignore fs errors on clear.
      }
    }
    return counts()
  }

  return {
    log,
    info: (source, message, detail = '') => log('info', source, message, detail),
    warn: (source, message, detail = '') => log('warn', source, message, detail),
    error: (source, message, detail = '') => log('error', source, message, detail),
    list,
    counts,
    clear,
    getLogPath: () => filePath,
  }
}

let sharedLogger = null

/** Return the process-wide shared Fixpoint logger singleton. */
export function getSharedLogger() {
  if (!sharedLogger) sharedLogger = createLogger()
  return sharedLogger
}

/** Recreate and return the shared Fixpoint logger singleton (mainly for tests). */
export function resetSharedLogger(options = {}) {
  sharedLogger = createLogger(options)
  return sharedLogger
}
