/**
 * Serial capture window for headless pipelines (zero third-party dependencies).
 *
 * Opens a port through an existing `keil-serial-monitor.mjs` monitor, collects
 * RX/TX log lines for a bounded time window, and closes ONLY the connection it
 * opened itself. An already-connected monitor on the same port is reused and
 * left untouched; a monitor connected to a different port is reported as busy.
 *
 * The monitor contract is captured by `createSerialMonitor()` in
 * `keil-serial-monitor.mjs`: `{ open({port, baudRate}), send, close, subscribe,
 * getSnapshot }`, where `getSnapshot()` returns
 * `{ connected, port, baudRate, lines: [{ ts, source, text }], lastError }`.
 * `getSnapshot().lines` is a shallow copy (entry objects are stable), and the
 * monitor keeps a bounded ring of lines.
 *
 * @module keil-serial-capture
 */

const DEFAULT_BAUD_RATE = 115200
const MIN_BAUD_RATE = 300
const MAX_BAUD_RATE = 921600
const DEFAULT_DURATION_MS = 1500
const MAX_DURATION_MS = 60000
const DEFAULT_POLL_MS = 100
const MIN_POLL_MS = 10
const MAX_POLL_MS = 2000
const DEFAULT_MAX_LINES = 200
const MIN_CAPTURE_LINES = 1
const MAX_CAPTURE_LINES = 2000
const DEFAULT_SUMMARY_LIMIT = 20

function errorMessage(err) {
  if (err && typeof err === 'object' && 'message' in err) return String(err.message || 'unknown error')
  const text = err === undefined || err === null ? '' : String(err)
  return text || 'unknown error'
}

function clampInt(value, { min, max, fallback }) {
  if (value === null || value === undefined || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

/**
 * Validate and canonicalise a serial port name.
 * Accepts `COM1`..`COM255` (case-insensitive, surrounding whitespace ignored)
 * and returns the canonical `COMx` form, or `null` when invalid.
 *
 * @param {unknown} port
 * @returns {string|null}
 */
export function normalizeSerialPort(port) {
  const normalized = String(port ?? '').trim().toUpperCase()
  const match = /^COM([1-9]\d{0,2})$/.exec(normalized)
  if (!match) return null
  const index = Number(match[1])
  return index >= 1 && index <= 255 ? `COM${index}` : null
}

function normalizeBaudRate(baudRate) {
  // Invalid baud rates fall back to 115200 instead of failing the whole
  // capture: the capture window is a best-effort diagnostic step and there is
  // no dedicated BAUD error code in the capture contract.
  const n = Number(baudRate)
  if (baudRate === null || baudRate === undefined || baudRate === '') return DEFAULT_BAUD_RATE
  if (!Number.isInteger(n) || n < MIN_BAUD_RATE || n > MAX_BAUD_RATE) return DEFAULT_BAUD_RATE
  return n
}

/**
 * Normalise capture options with safe bounds:
 *  - `port`: canonical `COMx` or `null` when invalid
 *  - `baudRate`: integer 300..921600, fallback 115200
 *  - `durationMs`: clamped to 0..60000 (default 1500)
 *  - `pollMs`: clamped to 10..2000 (default 100)
 *  - `maxLines`: clamped to 1..2000 (default 200)
 *  - `openIfClosed`: defaults to true
 *
 * @param {object} [options]
 */
export function normalizeSerialCaptureOptions(options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  return {
    port: normalizeSerialPort(opts.port),
    baudRate: normalizeBaudRate(opts.baudRate),
    durationMs: clampInt(opts.durationMs, {
      min: 0,
      max: MAX_DURATION_MS,
      fallback: DEFAULT_DURATION_MS,
    }),
    maxLines: clampInt(opts.maxLines, {
      min: MIN_CAPTURE_LINES,
      max: MAX_CAPTURE_LINES,
      fallback: DEFAULT_MAX_LINES,
    }),
    pollMs: clampInt(opts.pollMs, {
      min: MIN_POLL_MS,
      max: MAX_POLL_MS,
      fallback: DEFAULT_POLL_MS,
    }),
    openIfClosed: opts.openIfClosed !== false,
  }
}

function isUsableMonitor(monitor) {
  return (
    Boolean(monitor) &&
    typeof monitor === 'object' &&
    typeof monitor.open === 'function' &&
    typeof monitor.close === 'function' &&
    typeof monitor.getSnapshot === 'function'
  )
}

function failureResult(code, error, meta = {}) {
  return {
    ok: false,
    code,
    error,
    opened: Boolean(meta.opened),
    port: meta.port ?? '',
    baudRate: meta.baudRate ?? DEFAULT_BAUD_RATE,
    durationMs: meta.durationMs ?? 0,
    count: 0,
    totalLines: 0,
    lines: [],
    startedAt: meta.startedAt ?? 0,
    endedAt: meta.endedAt ?? 0,
  }
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    let timer = null
    const finish = () => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }
    const onAbort = () => finish()
    timer = setTimeout(finish, ms)
    if (typeof signal?.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

/**
 * Capture a bounded serial log window.
 *
 * Behaviour:
 * - Monitor already connected to the same port (case-insensitive): reuse it,
 *   `opened: false`, and never close it.
 * - Monitor connected to another port: `PORT_BUSY`, original connection untouched.
 * - Monitor closed: `openIfClosed === false` → `NOT_OPEN`; otherwise
 *   `monitor.open({ port, baudRate })`; failure → `OPEN_FAILED`. When opened by
 *   this call, `monitor.close()` runs in `finally` on success, error and abort.
 * - Only lines that are new since acquisition started are collected:
 *   the entry objects present in the pre-open snapshot are remembered as a
 *   baseline (identity set) and skipped, so lines emitted before opening in the
 *   same millisecond cannot leak in even when their `ts >= startedAt`; the
 *   `ts >= startedAt` filter is applied on top of that. Lines are deduped by
 *   `(ts, source, text, index)` where `index` is the occurrence ordinal of
 *   identical content within a snapshot, which keeps the key stable across
 *   repeated full-array re-scans (and ring-buffer trimming of old lines).
 * - Polling stops at `startedAt + durationMs` or when `signal.aborted`.
 * - `lines` keeps the most recent `maxLines` entries; `totalLines` is the total
 *   number collected and `count === lines.length`.
 * - If `getSnapshot()` throws during polling the tick is treated as "no new
 *   lines" so the window still ends and cleans up.
 *
 * Result: `{ ok, code?, error?, opened, port, baudRate, durationMs, count,
 * totalLines, lines, startedAt, endedAt }`. Early failures (before polling)
 * report `startedAt: 0, endedAt: 0`.
 *
 * @param {object} options
 * @param {object} options.monitor serial monitor (open/close/getSnapshot)
 * @param {string} options.port e.g. 'COM3'
 * @param {number} [options.baudRate=115200]
 * @param {number} [options.durationMs=1500]
 * @param {number} [options.maxLines=200]
 * @param {number} [options.pollMs=100]
 * @param {boolean} [options.openIfClosed=true]
 * @param {AbortSignal} [options.signal]
 */
export async function captureSerialWindow(options = {}) {
  const opts = normalizeSerialCaptureOptions(options)
  const { port, baudRate, durationMs, maxLines, pollMs, openIfClosed } = opts
  const rawSignal = options?.signal
  const signal = rawSignal && typeof rawSignal === 'object' ? rawSignal : null
  const meta = { port: port ?? '', baudRate, durationMs }

  const monitor = options?.monitor
  if (!isUsableMonitor(monitor)) {
    return failureResult('NO_MONITOR', '缺少可用的串口监视器（需要 open/close/getSnapshot 方法）', meta)
  }
  if (!port) {
    return failureResult(
      'INVALID_PORT',
      `无效串口名称: ${String(options?.port ?? '')}（应为 COM1..COM255）`,
      { baudRate, durationMs },
    )
  }
  if (signal?.aborted) {
    return failureResult('ABORTED', 'aborted', { ...meta, endedAt: Date.now() })
  }

  let snapshot
  try {
    snapshot = monitor.getSnapshot()
  } catch (err) {
    return failureResult('NO_MONITOR', `读取串口状态失败: ${errorMessage(err)}`, meta)
  }
  if (!snapshot || typeof snapshot !== 'object') {
    snapshot = { connected: false, port: '', baudRate, lines: [] }
  }

  const wasConnected = Boolean(snapshot.connected)
  let reuseConnection = false
  if (wasConnected) {
    const activePort =
      normalizeSerialPort(snapshot.port) ?? String(snapshot.port ?? '').trim().toUpperCase()
    if (activePort !== port) {
      return failureResult(
        'PORT_BUSY',
        `串口 ${activePort || '(未知)'} 已处于连接状态，无法在 ${port} 上采集`,
        meta,
      )
    }
    reuseConnection = true
  } else if (!openIfClosed) {
    return failureResult('NOT_OPEN', `串口 ${port} 尚未打开，且 openIfClosed=false`, meta)
  }

  // Baseline recorded before opening: every line already present in the
  // monitor (real monitors keep lines across sessions until trimmed) is
  // remembered by object identity so it can never be mistaken for new output.
  const baselineEntries = new Set()
  for (const entry of Array.isArray(snapshot.lines) ? snapshot.lines : []) {
    if (entry && typeof entry === 'object') baselineEntries.add(entry)
  }

  let opened = false
  if (!reuseConnection) {
    try {
      await monitor.open({ port, baudRate })
    } catch (err) {
      return failureResult('OPEN_FAILED', `打开串口 ${port} 失败: ${errorMessage(err)}`, meta)
    }
    opened = true
  }

  const startedAt = Date.now()
  const deadline = startedAt + durationMs
  const collected = []
  const collectedKeys = new Set()
  let aborted = false
  let captureError = null
  let endedAt = 0

  const collectOnce = () => {
    let snap
    try {
      snap = monitor.getSnapshot()
    } catch {
      return
    }
    const list = Array.isArray(snap?.lines) ? snap.lines : []
    // Occurrence ordinal per (ts, source, text) within this snapshot.
    const occurrences = new Map()
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue
      const ts = Number(entry.ts)
      if (!Number.isFinite(ts)) continue
      const source = typeof entry.source === 'string' && entry.source ? entry.source : 'rx'
      const text = entry.text === undefined || entry.text === null ? '' : String(entry.text)
      const contentKey = `${ts}\u0000${source}\u0000${text}`
      const index = occurrences.get(contentKey) ?? 0
      occurrences.set(contentKey, index + 1)
      if (baselineEntries.has(entry)) continue
      if (ts < startedAt) continue
      const key = `${contentKey}\u0000${index}`
      if (collectedKeys.has(key)) continue
      collectedKeys.add(key)
      collected.push({ ts, source, text })
    }
  }

  try {
    while (true) {
      collectOnce()
      if (signal?.aborted) {
        aborted = true
        break
      }
      const now = Date.now()
      if (now >= deadline) break
      await sleep(Math.min(pollMs, deadline - now), signal)
      if (signal?.aborted) {
        aborted = true
        break
      }
    }
    if (!aborted) collectOnce()
  } catch (err) {
    captureError = err
  } finally {
    endedAt = Date.now()
    if (opened) {
      try {
        await monitor.close()
      } catch {
        // Teardown failures must not mask the capture result.
      }
    }
  }

  const totalLines = collected.length
  const lines = totalLines > maxLines ? collected.slice(totalLines - maxLines) : collected.slice()
  const result = {
    ok: true,
    opened,
    port,
    baudRate,
    durationMs,
    count: lines.length,
    totalLines,
    lines,
    startedAt,
    endedAt,
  }
  if (captureError) {
    return {
      ...result,
      ok: false,
      code: 'CAPTURE_FAILED',
      error: `串口采集失败: ${errorMessage(captureError)}`,
    }
  }
  if (aborted) {
    return { ...result, ok: false, code: 'ABORTED', error: 'aborted' }
  }
  return result
}

/**
 * Pure summary for serial log lines. Keeps the most recent `limit` entries
 * (clamped to 1..2000, default 20) and reports whether older lines were dropped.
 *
 * @param {Array<{ts:number, source?:string, text:string}>} lines
 * @param {{limit?: number}} [options]
 * @returns {{count:number, shown:number, truncated:boolean, lines:Array<{ts:number, source:string, text:string}>}}
 */
export function summarizeSerialLines(lines, { limit = DEFAULT_SUMMARY_LIMIT } = {}) {
  const safeLimit = clampInt(limit, {
    min: MIN_CAPTURE_LINES,
    max: MAX_CAPTURE_LINES,
    fallback: DEFAULT_SUMMARY_LIMIT,
  })
  const normalized = []
  for (const entry of Array.isArray(lines) ? lines : []) {
    if (!entry || typeof entry !== 'object') continue
    const ts = Number(entry.ts)
    normalized.push({
      ts: Number.isFinite(ts) ? ts : 0,
      source: typeof entry.source === 'string' && entry.source ? entry.source : 'rx',
      text: entry.text === undefined || entry.text === null ? '' : String(entry.text),
    })
  }
  const count = normalized.length
  const shown = Math.min(safeLimit, count)
  const picked = shown > 0 ? normalized.slice(count - shown) : []
  return { count, shown, truncated: count > shown, lines: picked }
}
