/**
 * Lightweight zero-native-dependency serial monitor for Fixpoint.
 *
 * Reuses `listSerialPorts` from `keil-flash.mjs` (pure WMI/PowerShell, zero
 * node-gyp) and streams serial I/O through a PowerShell/.NET `SerialPort`
 * child process, with injectable `spawnImpl` and `listPortsImpl` seams for
 * pure-Node mock unit tests.
 *
 * @module keil-serial-monitor
 */

import { spawn } from 'node:child_process'
import { makeNodeRunner } from './keil-core.mjs'
import { STCGAL_BAUDS, listSerialPorts } from './keil-flash.mjs'

export const NO_HARDWARE_MESSAGE =
  '未检测到串口设备（未连接硬件或驱动未就绪）；请连接开发板或 USB 转串口后点击刷新。'

const QUIT_MARKER = '__FIXPOINT_SERIAL_QUIT__'

function normalizePort(port) {
  const normalized = String(port ?? '').trim().toUpperCase()
  if (!/^COM\d+$/.test(normalized)) {
    throw new Error(`无效串口名称: ${String(port ?? '')}（应为 COM1..COM255 格式）`)
  }
  return normalized
}

function normalizeBaudRate(baudRate) {
  const baud = Number(baudRate)
  if (!Number.isInteger(baud) || (!STCGAL_BAUDS.includes(baud) && (baud < 300 || baud > 921600))) {
    throw new Error(`无效波特率: ${String(baudRate)}（支持 300..921600 整数）`)
  }
  return baud
}

function buildSerialPowerShellScript(port, baudRate) {
  return [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    `$sp = New-Object System.IO.Ports.SerialPort '${port}', ${baudRate}, ([System.IO.Ports.Parity]::None), 8, ([System.IO.Ports.StopBits]::One)`,
    '$sp.Encoding = [System.Text.Encoding]::UTF8',
    '$sp.ReadTimeout = 100',
    '$sp.WriteTimeout = 1000',
    '$sp.Open()',
    '$inStream = [Console]::OpenStandardInput()',
    '$buf = New-Object byte[] 1024',
    '$readTask = $inStream.ReadAsync($buf, 0, $buf.Length)',
    'try {',
    '  while ($sp.IsOpen) {',
    '    if ($sp.BytesToRead -gt 0) { [Console]::Write($sp.ReadExisting()) }',
    '    if ($readTask.IsCompleted) {',
    '      $n = $readTask.Result',
    '      if ($n -le 0) { break }',
    '      $txt = [System.Text.Encoding]::UTF8.GetString($buf, 0, $n)',
    `      if ($txt.Contains('${QUIT_MARKER}')) { break }`,
    '      $sp.Write($txt)',
    '      $readTask = $inStream.ReadAsync($buf, 0, $buf.Length)',
    '    }',
    '    Start-Sleep -Milliseconds 15',
    '  }',
    '} finally {',
    '  if ($sp.IsOpen) { $sp.Close() }',
    '  $sp.Dispose()',
    '}',
  ].join('; ')
}

/**
 * Inspect available serial ports and current monitor connection state.
 * Returns a friendly `no-hardware` status when no COM ports are detected.
 *
 * @param {object} [options]
 * @param {Function} [options.run]
 * @param {Function} [options.listPortsImpl]
 * @param {object} [options.session]
 */
export async function getSerialStatus({
  run = makeNodeRunner(),
  listPortsImpl = listSerialPorts,
  session,
} = {}) {
  const ports = await Promise.resolve(listPortsImpl(run)).catch(() => [])
  const safePorts = Array.isArray(ports) ? ports : []
  const snap = session?.getSnapshot?.() ?? {
    connected: false,
    port: '',
    baudRate: 115200,
  }
  const hasPorts = safePorts.length > 0
  return {
    ok: true,
    ports: safePorts,
    hasPorts,
    connected: Boolean(snap.connected),
    port: snap.port || '',
    baudRate: snap.baudRate || 115200,
    statusCode: hasPorts ? 'ready' : 'no-hardware',
    friendlyMessage: hasPorts ? `已检测到 ${safePorts.length} 个串口设备` : NO_HARDWARE_MESSAGE,
  }
}

/**
 * Create a serial monitor session backed by PowerShell/.NET `System.IO.Ports.SerialPort`.
 *
 * @param {object} [options]
 * @param {Function} [options.spawnImpl]
 * @param {number} [options.maxLines]
 */
export function createSerialMonitor({ spawnImpl = spawn, maxLines = 500 } = {}) {
  const lineLimit = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : 500
  let child = null
  let connected = false
  let port = ''
  let baudRate = 115200
  let lastError = ''
  let stdoutTail = ''
  let stderrTail = ''
  let lines = []
  const listeners = new Set()

  const emit = (event) => {
    for (const listener of listeners) {
      try {
        listener(event)
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  const pushLine = (text, source = 'rx') => {
    const entry = { ts: Date.now(), source, text }
    lines.push(entry)
    if (lines.length > lineLimit) {
      lines = lines.slice(lines.length - lineLimit)
    }
    emit({ type: 'line', line: entry })
  }

  const getSnapshot = () => ({
    connected,
    port,
    baudRate,
    lines: lines.slice(),
    lastError,
  })

  const open = async ({ port: targetPort, baudRate: targetBaud = 115200 } = {}) => {
    if (connected || child) {
      throw new Error(`串口 ${port || targetPort} 已处于打开状态，请先关闭`)
    }
    const normalizedPort = normalizePort(targetPort)
    const normalizedBaud = normalizeBaudRate(targetBaud)
    const script = buildSerialPowerShellScript(normalizedPort, normalizedBaud)

    const proc = spawnImpl(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    )

    child = proc
    connected = true
    port = normalizedPort
    baudRate = normalizedBaud
    lastError = ''
    stdoutTail = ''
    stderrTail = ''

    emit({ type: 'status', status: 'open', port: normalizedPort, baudRate: normalizedBaud })

    proc.stdout?.on('data', (chunk) => {
      const text = stdoutTail + chunk.toString('utf8')
      const parts = text.split(/\r?\n/)
      stdoutTail = parts.pop() ?? ''
      for (const line of parts) {
        pushLine(line, 'rx')
      }
    })

    proc.stderr?.on('data', (chunk) => {
      const text = stderrTail + chunk.toString('utf8')
      const parts = text.split(/\r?\n/)
      stderrTail = parts.pop() ?? ''
      for (const line of parts) {
        const trimmed = line.trim()
        if (!trimmed) continue
        lastError = trimmed
        emit({ type: 'error', error: trimmed })
      }
    })

    proc.on('error', (err) => {
      if (child !== proc) return
      lastError = err.message
      connected = false
      child = null
      emit({ type: 'error', error: err.message })
      emit({ type: 'status', status: 'closed', port: normalizedPort, baudRate: normalizedBaud })
    })

    proc.on('close', (exitCode) => {
      if (child !== proc) return
      if (stdoutTail) {
        pushLine(stdoutTail, 'rx')
        stdoutTail = ''
      }
      if (stderrTail.trim()) {
        lastError = stderrTail.trim()
        emit({ type: 'error', error: lastError })
        stderrTail = ''
      }
      connected = false
      child = null
      emit({ type: 'status', status: 'closed', exitCode, port: normalizedPort, baudRate: normalizedBaud })
    })

    return getSnapshot()
  }

  const send = ({ text, appendNewline = true } = {}) => {
    if (!connected || !child || !child.stdin) {
      throw new Error('串口未连接')
    }
    if (text === undefined || text === null) {
      throw new Error('发送内容不能为空')
    }
    const payload = appendNewline ? `${String(text)}\n` : String(text)
    child.stdin.write(payload, 'utf8')
    return { ok: true, bytes: Buffer.byteLength(payload, 'utf8') }
  }

  const close = async () => {
    const runningChild = child
    const wasConnected = connected || Boolean(runningChild)
    const closedPort = port
    const closedBaud = baudRate

    child = null
    connected = false
    port = ''
    baudRate = 115200
    stdoutTail = ''
    stderrTail = ''

    if (runningChild) {
      try {
        runningChild.stdin?.write(`${QUIT_MARKER}\n`, 'utf8')
      } catch {
        // ignore stdin errors during teardown
      }
      try {
        runningChild.stdin?.end()
      } catch {
        // ignore
      }
      if (runningChild.pid) {
        try {
          const killer = spawnImpl(
            'taskkill.exe',
            ['/F', '/T', '/PID', String(runningChild.pid)],
            { windowsHide: true, stdio: 'ignore' },
          )
          killer.on('error', () => {
            try {
              runningChild.kill?.()
            } catch {
              // ignore
            }
          })
        } catch {
          try {
            runningChild.kill?.()
          } catch {
            // ignore
          }
        }
      } else {
        try {
          runningChild.kill?.()
        } catch {
          // ignore
        }
      }
    }

    if (wasConnected) {
      emit({ type: 'status', status: 'closed', port: closedPort, baudRate: closedBaud })
    }
    return getSnapshot()
  }

  const subscribe = (listener) => {
    if (typeof listener !== 'function') {
      throw new Error('listener must be a function')
    }
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  return {
    open,
    send,
    close,
    subscribe,
    getSnapshot,
  }
}
