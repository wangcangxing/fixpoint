/** Bounded, cancellable one-shot DSH agent process adapter. */
import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

/**
 * @param {{script: string, prompt: string, cwd: string, timeoutMs?: number,
 *          signal?: AbortSignal, maxOutputBytes?: number,
 *          spawnImpl?: Function}} options
 * @returns {Promise<{ok:boolean,text:string,stderr:string,exitCode:number|null,
 *                    timedOut:boolean,cancelled:boolean,outputLimited:boolean,
 *                    command:string}>}
 */
export function runAgent({
  script,
  prompt,
  cwd,
  timeoutMs = 300000,
  signal,
  maxOutputBytes = 2 * 1024 * 1024,
  spawnImpl = spawn,
}) {
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '--profile', 'headless', prompt]
  const command = `powershell -File ${script} --profile headless <prompt>`
  return new Promise((resolve) => {
    let child
    try {
      child = spawnImpl('powershell.exe', args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ ok: false, text: `无法启动 agent: ${error.message}`, stderr: '', exitCode: null, timedOut: false, cancelled: false, outputLimited: false, command })
      return
    }

    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')
    let stdout = ''
    let stderr = ''
    let bytes = 0
    let settled = false
    let timedOut = false
    let cancelled = false
    let outputLimited = false

    const terminate = () => {
      if (!child.pid) return child.kill?.()
      // PowerShell may have launched the actual agent. Kill its tree so Stop
      // cannot leave an orphan continuing to edit files or consume tokens.
      const killer = spawnImpl('taskkill.exe', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' })
      killer.once?.('error', () => child.kill?.())
    }
    const finish = (exitCode) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      const tail = (text) => text.length > 4000 ? text.slice(-4000) : text
      resolve({
        ok: exitCode === 0 && !timedOut && !cancelled && !outputLimited,
        text: tail(stdout.trim() || (timedOut ? '（agent 超时被终止）' : cancelled ? '（agent 已停止）' : outputLimited ? '（agent 输出超过上限，已终止）' : '')),
        stderr: tail(stderr.trim()),
        exitCode,
        timedOut,
        cancelled,
        outputLimited,
        command,
      })
    }
    const onAbort = () => {
      cancelled = true
      terminate()
    }
    const timer = setTimeout(() => {
      timedOut = true
      terminate()
    }, Math.max(1, Number(timeoutMs) || 300000))

    const collect = (chunk, stream) => {
      if (settled || outputLimited) return
      bytes += chunk.length
      if (bytes > maxOutputBytes) {
        outputLimited = true
        terminate()
        return
      }
      if (stream === 'stdout') stdout += stdoutDecoder.write(chunk)
      else stderr += stderrDecoder.write(chunk)
    }
    child.stdout?.on('data', (chunk) => collect(chunk, 'stdout'))
    child.stderr?.on('data', (chunk) => collect(chunk, 'stderr'))
    child.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ ok: false, text: `无法启动 agent: ${error.message}`, stderr: '', exitCode: null, timedOut, cancelled, outputLimited, command })
    })
    child.once('close', (exitCode) => {
      stdout += stdoutDecoder.end()
      stderr += stderrDecoder.end()
      finish(exitCode)
    })
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })
}
