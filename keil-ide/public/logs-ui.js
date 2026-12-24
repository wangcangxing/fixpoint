/* Fixpoint Runtime & Error Logs bottom-panel controller.
 *
 * Plain browser JS, zero dependencies, zero innerHTML/outerHTML/eval.
 * Hooks global window error / unhandledrejection events and reports them to
 * POST /api/logs/client with a bounded queue and re-entrancy guard.
 */
'use strict'

;(() => {
  const MAX_QUEUE = 32
  const POLL_MS = 2500

  const state = {
    deps: {
      t: (s) => String(s ?? ''),
    },
    activeTab: 'problems',
    logs: [],
    counts: { total: 0, warn: 0, error: 0 },
    logPath: '',
    pollTimer: null,
    loggingInFlight: false,
    initialized: false,
    hooksBound: false,
  }

  const pendingLogs = []
  const $ = (id) => document.getElementById(id)
  const tr = (key, vars) => state.deps.t(key, vars)
  const isLogUrl = (url) => /^\/api\/logs(?:[/?]|$)/.test(String(url ?? ''))

  function updateBadge() {
    const badge = $('log-err-badge')
    if (!badge) return
    const n = Number(state.counts?.error ?? 0)
    badge.textContent = String(n)
    badge.classList.toggle('hidden', n <= 0)
  }

  function renderLogs() {
    updateBadge()
    const pathEl = $('log-file-path')
    if (pathEl) pathEl.textContent = state.logPath || ''
    const host = $('log-list')
    if (!host) return
    const entries = Array.isArray(state.logs) ? state.logs : []
    if (entries.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'log-empty'
      empty.textContent = tr('暂无日志')
      host.replaceChildren(empty)
      return
    }
    const nodes = entries.map((e) => {
      const lvl = e.level === 'error' || e.level === 'warn' ? e.level : 'info'
      const row = document.createElement('div')
      row.className = `log-row ${lvl}`
      const head = document.createElement('div')
      head.className = 'log-row-head'
      const ts = document.createElement('span')
      ts.className = 'log-ts'
      ts.textContent = String(e.ts || '').replace(/^.*T/, '').replace(/\..*$/, '')
      const src = document.createElement('span')
      src.className = 'log-src'
      src.textContent = String(e.source || 'app')
      const msg = document.createElement('span')
      msg.className = 'log-msg'
      msg.textContent = String(e.message || '')
      head.append(ts, src, msg)
      row.append(head)
      if (e.detail) {
        const det = document.createElement('details')
        const sum = document.createElement('summary')
        sum.textContent = 'detail'
        const pre = document.createElement('pre')
        pre.className = 'log-detail'
        pre.textContent = String(e.detail)
        det.append(sum, pre)
        row.append(det)
      }
      return row
    })
    host.replaceChildren(...nodes)
  }

  async function refreshLogs() {
    if (typeof fetch !== 'function') return null
    const filter = String($('log-filter')?.value || 'all')
    const qs = filter === 'warn' || filter === 'error'
      ? `?level=${encodeURIComponent(filter)}&limit=200`
      : '?limit=200'
    try {
      const res = await fetch(`/api/logs${qs}`)
      const data = await res.json().catch(() => null)
      if (data?.ok) {
        state.logs = Array.isArray(data.entries) ? data.entries : []
        if (data.counts) state.counts = data.counts
        if (data.logPath) state.logPath = String(data.logPath)
        renderLogs()
      }
      return data
    } catch {
      return null
    }
  }

  async function clearLogs() {
    if (typeof fetch !== 'function') return null
    try {
      const res = await fetch('/api/logs/clear', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      const data = await res.json().catch(() => null)
      if (data?.ok) {
        state.logs = []
        state.counts = data.counts || { total: 0, warn: 0, error: 0 }
        renderLogs()
      }
      return data
    } catch {
      return null
    }
  }

  async function copyLogs() {
    const text = (state.logs || [])
      .map((e) => `[${e.ts || ''}] [${e.level || 'info'}] [${e.source || ''}] ${e.message || ''}${e.detail ? `\n${e.detail}` : ''}`)
      .join('\n')
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      }
      const pathEl = $('log-file-path')
      if (pathEl && text) {
        const prev = state.logPath
        pathEl.textContent = tr('已复制日志')
        setTimeout(() => { if ($('log-file-path')) $('log-file-path').textContent = prev || '' }, 1200)
      }
    } catch {
      // Clipboard unavailable in headless environments
    }
    return text
  }

  async function reportClientLog(level, message, detail = '') {
    if (typeof fetch !== 'function') return null
    const msg = String(message ?? '').trim().slice(0, 500)
    if (!msg) return null
    const payload = {
      level: level === 'warn' || level === 'error' ? level : 'info',
      source: 'renderer',
      message: msg,
      detail: detail ? String(detail).slice(0, 4000) : '',
    }
    if (state.loggingInFlight) {
      if (pendingLogs.length < MAX_QUEUE) pendingLogs.push(payload)
      return null
    }
    state.loggingInFlight = true
    let lastJson = null
    try {
      pendingLogs.push(payload)
      while (pendingLogs.length > 0) {
        const next = pendingLogs.shift()
        const res = await fetch('/api/logs/client', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(next),
        })
        const json = await res.json().catch(() => null)
        lastJson = json
        if (json?.counts) {
          state.counts = json.counts
          updateBadge()
        }
      }
      if (state.activeTab === 'logs') refreshLogs()
      return lastJson
    } catch {
      pendingLogs.length = 0
      return null
    } finally {
      state.loggingInFlight = false
    }
  }

  function setTab(tab) {
    const isLogs = tab === 'logs'
    state.activeTab = isLogs ? 'logs' : 'problems'
    $('tab-problems')?.classList.toggle('active', !isLogs)
    $('tab-logs')?.classList.toggle('active', isLogs)
    $('problems')?.classList.toggle('hidden', isLogs)
    $('pane-logs')?.classList.toggle('hidden', !isLogs)
    $('pane-problems')?.classList.toggle('showing-logs', isLogs)
    if (isLogs) {
      refreshLogs()
      if (!state.pollTimer && typeof setInterval === 'function') {
        state.pollTimer = setInterval(() => {
          if (state.activeTab === 'logs') refreshLogs()
        }, POLL_MS)
      }
    } else if (state.pollTimer && typeof clearInterval === 'function') {
      clearInterval(state.pollTimer)
      state.pollTimer = null
    }
  }

  function bindErrorHooks() {
    if (state.hooksBound) return
    const target = typeof window !== 'undefined' && typeof window.addEventListener === 'function'
      ? window
      : (typeof globalThis.addEventListener === 'function' ? globalThis : null)
    if (!target) return
    state.hooksBound = true
    target.addEventListener('error', (event) => {
      const msg = event?.message || event?.error?.message || 'Renderer error'
      const loc = event?.filename ? `${event.filename}:${event.lineno ?? 0}:${event.colno ?? 0}` : ''
      const stack = event?.error?.stack || ''
      reportClientLog('error', msg, [loc, stack].filter(Boolean).join('\n'))
    })
    target.addEventListener('unhandledrejection', (event) => {
      const reason = event?.reason
      const msg = reason?.message || String(reason ?? 'Unhandled promise rejection')
      const stack = reason?.stack || ''
      reportClientLog('error', `Unhandled rejection: ${msg}`, stack)
    })
  }

  function bindControls() {
    if ($('tab-problems')) $('tab-problems').onclick = () => setTab('problems')
    if ($('tab-logs')) $('tab-logs').onclick = () => setTab('logs')
    if ($('log-filter')) {
      $('log-filter').onchange = () => refreshLogs()
      $('log-filter').addEventListener?.('change', () => refreshLogs())
    }
    if ($('btn-log-refresh')) $('btn-log-refresh').onclick = () => refreshLogs()
    if ($('btn-log-copy')) $('btn-log-copy').onclick = () => copyLogs()
    if ($('btn-log-clear')) $('btn-log-clear').onclick = () => clearLogs()
  }

  function init(deps = {}) {
    state.deps = { ...state.deps, ...deps }
    if (!state.initialized) {
      state.initialized = true
      bindControls()
      bindErrorHooks()
      refreshLogs()
    }
  }

  globalThis.FixpointLogs = {
    init,
    setTab,
    refreshLogs,
    clearLogs,
    copyLogs,
    reportClientLog,
    isLogUrl,
    _getState: () => state,
  }
})()
