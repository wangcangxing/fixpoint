/* Fixpoint Virtual 8051 Development Board UI controller.
 *
 * Plain browser JS (zero dependencies, zero untrusted innerHTML).
 * Connects to /api/vboard/* routes served by keil-ide/routes/vboard-routes.mjs.
 */
'use strict'

;(() => {
  const hex2 = (n) => `0x${(Number(n ?? 0) & 0xff).toString(16).toUpperCase().padStart(2, '0')}`
  const hex4 = (n) => `0x${(Number(n ?? 0) & 0xffff).toString(16).toUpperCase().padStart(4, '0')}`

  const WAVE_COLORS = ['#4c8dff', '#55c57a', '#f0c674', '#ff6b6b']
  const WAVE_LABELS = ['P0', 'P1', 'P2', 'P3']

  const state = {
    deps: {
      api: async (url) => {
        const res = await fetch(url)
        return res.json()
      },
      post: async (url, body) => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        })
        return res.json()
      },
      t: (s, vars) => String(s ?? '').replace(/\{(\w+)\}/g, (_, k) => (vars && k in vars ? String(vars[k]) : `{${k}}`)),
      getCurrentSource: () => ({ source: '', file: 'main.c', path: '' }),
    },
    snapshot: null,
    lcdAmber: false,
    busy: false,
    initialized: false,
  }

  const $ = (id) => document.getElementById(id)
  const tr = (key, vars) => state.deps.t(key, vars)

  function setDiag(text, isError = true) {
    const el = $('vboard-diagnostics')
    if (!el) return
    if (!text) {
      el.textContent = ''
      el.classList.add('hidden')
      return
    }
    el.textContent = String(text)
    el.classList.remove('hidden')
    el.style.borderColor = isError ? 'var(--border-err)' : 'var(--border-ok)'
    el.style.color = isError ? 'var(--err)' : 'var(--ok)'
  }

  function formatDiagnostics(diags) {
    if (!Array.isArray(diags) || diags.length === 0) return ''
    return diags
      .map((d) => {
        const loc = d.file ? `${d.file}:${d.line ?? 0}` : `line ${d.line ?? 0}`
        const sev = d.severity || 'error'
        return `${loc} [${sev}] ${d.message || ''}`
      })
      .join('\n')
  }

  function inferLanguage(fileName) {
    return /\.(asm|a51)$/i.test(String(fileName || '')) ? 'asm' : 'c51'
  }

  function maxCyclesValue() {
    const raw = Number($('vboard-max-cycles')?.value ?? 50000)
    if (!Number.isFinite(raw)) return 50000
    return Math.max(100, Math.min(2_000_000, Math.trunc(raw)))
  }

  function setBadge(text, variant = 'dim') {
    const badge = $('vboard-status-badge')
    if (!badge) return
    badge.textContent = text
    badge.className = `chip ${variant}`
  }

  function renderLeds(leds, p1Value) {
    const hexEl = $('vboard-led-hex')
    if (hexEl) hexEl.textContent = `P1=${hex2(p1Value)}`
    const host = $('vboard-leds')
    if (!host) return
    const list = Array.isArray(leds) && leds.length === 8
      ? leds
      : Array.from({ length: 8 }, (_, index) => ({
          index,
          pin: `P1.${index}`,
          level: ((p1Value ?? 0xff) >> index) & 1,
          on: (((p1Value ?? 0xff) >> index) & 1) === 0,
        }))

    const nodes = list.map((led) => {
      const wrap = document.createElement('div')
      wrap.className = `vboard-led${led.on ? ' on' : ''}`
      const bulb = document.createElement('span')
      bulb.className = 'vboard-led-bulb'
      bulb.setAttribute('aria-hidden', 'true')
      const label = document.createElement('span')
      label.textContent = led.pin || `P1.${led.index}`
      wrap.title = `${label.textContent} = ${led.level ?? (led.on ? 0 : 1)} (${led.on ? 'ON' : 'OFF'})`
      wrap.append(bulb, label)
      return wrap
    })
    host.replaceChildren(...nodes)
  }

  function renderSeg7(seg7, cpu) {
    const meta = $('vboard-seg7-meta')
    if (meta) {
      meta.textContent = `P0=${hex2(cpu?.p0 ?? 0)} P2=${hex2(cpu?.p2 ?? 0)}`
    }
    const host = $('vboard-seg7')
    if (!host) return
    const digits = Array.isArray(seg7?.digits) && seg7.digits.length === 4
      ? seg7.digits
      : Array.from({ length: 4 }, (_, index) => ({ index, active: false, raw: 0, char: ' ', dp: false }))
    const nodes = digits.map((d) => {
      const card = document.createElement('div')
      card.className = `vboard-digit${d.active ? ' lit' : ''}`
      const face = document.createElement('div')
      face.className = 'vboard-digit-face'
      const ch = d.char && String(d.char).trim() ? String(d.char) : (d.active ? '·' : '8')
      face.textContent = `${ch}${d.dp ? '.' : ''}`
      const sub = document.createElement('div')
      sub.className = 'vboard-digit-sub'
      sub.textContent = `D${d.index} ${hex2(d.raw ?? 0)}`
      card.append(face, sub)
      return card
    })
    host.replaceChildren(...nodes)
  }

  function renderKeys(keys) {
    const host = $('vboard-keys')
    if (!host) return
    const list = Array.isArray(keys) && keys.length === 4
      ? keys
      : Array.from({ length: 4 }, (_, index) => ({
          index,
          label: `K${index}`,
          port: 3,
          bit: 2 + index,
          pressed: false,
          level: 1,
        }))
    const nodes = list.map((k) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `vboard-key${k.pressed ? ' pressed' : ''}`
      btn.dataset.keyIndex = String(k.index)
      const main = document.createElement('b')
      main.textContent = k.label || `K${k.index}`
      const sub = document.createElement('span')
      sub.textContent = `P${k.port ?? 3}.${k.bit ?? 2 + k.index} · ${k.pressed ? 'LOW' : 'HIGH'}`
      btn.append(main, sub)
      btn.onclick = () => toggleKey(k.index, !k.pressed)
      return btn
    })
    host.replaceChildren(...nodes)
  }

  function renderLcd(lcd) {
    const el = $('vboard-lcd-screen')
    if (!el) return
    const rawLines = Array.isArray(lcd?.lines) ? lcd.lines : ['', '']
    const padLine = (s) => String(s ?? '').slice(0, 16).padEnd(16, ' ')
    el.textContent = `${padLine(rawLines[0])}\n${padLine(rawLines[1])}`
    el.classList.toggle('amber', state.lcdAmber)
  }

  function renderRegs(cpu) {
    const psw = Number(cpu?.psw ?? 0) & 0xff
    const flagsEl = $('vboard-psw-flags')
    if (flagsEl) {
      const cy = (psw >> 7) & 1
      const ac = (psw >> 6) & 1
      const ov = (psw >> 2) & 1
      const p = psw & 1
      flagsEl.textContent = `CY=${cy} AC=${ac} OV=${ov} P=${p}`
    }
    const host = $('vboard-regs')
    if (!host) return
    const regs = Array.isArray(cpu?.regs) ? cpu.regs : [0, 0, 0, 0, 0, 0, 0, 0]
    const pairs = [
      ['PC', hex4(cpu?.pc ?? 0)],
      ['SP', hex2(cpu?.sp ?? 0x07)],
      ['A', hex2(cpu?.a ?? 0)],
      ['B', hex2(cpu?.b ?? 0)],
      ['DPTR', hex4(cpu?.dptr ?? 0)],
      ['PSW', hex2(psw)],
      ['P0', hex2(cpu?.p0 ?? 0xff)],
      ['P1', hex2(cpu?.p1 ?? 0xff)],
      ['P2', hex2(cpu?.p2 ?? 0xff)],
      ['P3', hex2(cpu?.p3 ?? 0xff)],
      ['TMOD', hex2(cpu?.tmod ?? 0)],
      ['SCON', hex2(cpu?.scon ?? 0)],
      ...Array.from({ length: 8 }, (_, i) => [`R${i}`, hex2(regs[i] ?? 0)]),
    ]
    const nodes = pairs.map(([name, val]) => {
      const cell = document.createElement('div')
      cell.className = 'vboard-reg'
      const k = document.createElement('span')
      k.className = 'vboard-reg-name'
      k.textContent = name
      const v = document.createElement('span')
      v.className = 'vboard-reg-val'
      v.textContent = val
      cell.append(k, v)
      return cell
    })
    host.replaceChildren(...nodes)
  }

  function renderUart(uart) {
    const el = $('vboard-uart-log')
    if (!el) return
    const tx = String(uart?.txText ?? '')
    const rx = String(uart?.rxText ?? '')
    if (!tx && !rx) {
      el.textContent = ''
      return
    }
    el.textContent = rx ? `${tx}${tx ? '\n' : ''}[RX] ${rx}` : tx
    if (typeof el.scrollHeight === 'number') el.scrollTop = el.scrollHeight
  }

  function renderWaveform(waveform, totalCycles) {
    const events = Array.isArray(waveform) ? waveform : []
    const countEl = $('vboard-wave-count')
    if (countEl) countEl.textContent = `${events.length} events`

    const canvas = $('vboard-waveform')
    if (!canvas || typeof canvas.getContext !== 'function') return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const w = Number(canvas.width) || 520
    const h = Number(canvas.height) || 120
    ctx.clearRect(0, 0, w, h)

    const padLeft = 28
    const padRight = 8
    const plotW = Math.max(10, w - padLeft - padRight)
    const laneH = h / 4

    ctx.font = '10px ui-monospace, Consolas, monospace'
    ctx.textBaseline = 'middle'

    // Draw lane backgrounds and labels
    for (let p = 0; p < 4; p += 1) {
      const yTop = p * laneH
      ctx.strokeStyle = 'rgba(255,255,255,0.08)'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(padLeft, yTop + laneH - 2)
      ctx.lineTo(w - padRight, yTop + laneH - 2)
      ctx.stroke()

      ctx.fillStyle = WAVE_COLORS[p]
      ctx.fillText(WAVE_LABELS[p], 6, yTop + laneH / 2)
    }

    if (events.length === 0) {
      ctx.fillStyle = 'rgba(154,160,170,0.75)'
      ctx.fillText('No port transitions yet', padLeft + 10, h / 2)
      return
    }

    const lastEvtCycle = Number(events[events.length - 1]?.cycle ?? 0)
    const maxCycle = Math.max(1, Number(totalCycles ?? 0), lastEvtCycle)

    for (let p = 0; p < 4; p += 1) {
      const pts = events.filter((e) => e.port === p)
      const yBase = p * laneH + laneH - 6
      const ySpan = laneH - 12
      ctx.strokeStyle = WAVE_COLORS[p]
      ctx.lineWidth = 1.6
      ctx.beginPath()

      let prevVal = 0xff
      let x = padLeft
      let y = yBase - (prevVal / 255) * ySpan
      ctx.moveTo(x, y)

      for (const evt of pts) {
        const cx = padLeft + Math.min(1, Math.max(0, Number(evt.cycle ?? 0) / maxCycle)) * plotW
        const val = Number(evt.value ?? 0) & 0xff
        const cy = yBase - (val / 255) * ySpan
        ctx.lineTo(cx, y)
        ctx.lineTo(cx, cy)
        x = cx
        y = cy
        prevVal = val
      }
      ctx.lineTo(padLeft + plotW, y)
      ctx.stroke()
    }
  }

  function renderSnapshot(snapshot) {
    state.snapshot = snapshot || null
    const snap = state.snapshot
    const cpu = snap?.cpu || {}

    if (snap?.loaded) {
      setBadge(tr('状态: 已加载'), 'ok')
    } else {
      setBadge(tr('状态: 未加载'), 'dim')
    }

    const cyclesEl = $('vboard-cycles-label')
    if (cyclesEl) cyclesEl.textContent = `${Number(cpu.cycles ?? 0)} cycles`
    const fileEl = $('vboard-file-label')
    if (fileEl && snap?.meta?.file) fileEl.textContent = String(snap.meta.file)
    const reasonEl = $('vboard-run-reason')
    if (reasonEl) reasonEl.textContent = snap?.runReason ? String(snap.runReason) : ''

    renderLcd(snap?.lcd1602)
    renderLeds(snap?.leds, cpu.p1 ?? 0xff)
    renderSeg7(snap?.seg7, cpu)
    renderKeys(snap?.keys)
    renderRegs(cpu)
    renderUart(snap?.uart)
    renderWaveform(snap?.waveform, cpu.cycles ?? 0)
  }

  async function runAction(fn) {
    if (state.busy) return null
    state.busy = true
    try {
      return await fn()
    } catch (err) {
      setDiag(tr('请求失败: {error}', { error: err?.message || String(err) }), true)
      return null
    } finally {
      state.busy = false
    }
  }

  async function refresh() {
    return runAction(async () => {
      const data = await state.deps.api('/api/vboard/state')
      if (!data?.ok) {
        setDiag(data?.error || tr('未检测到 /api/vboard 后端接口'), true)
        return data
      }
      setDiag('')
      renderSnapshot(data.snapshot)
      return data
    })
  }

  async function compileAndRun() {
    return runAction(async () => {
      const cur = state.deps.getCurrentSource() || {}
      const source = String(cur.source ?? '')
      const file = String(cur.file || 'main.c')
      if (!source.trim()) {
        setDiag(tr('当前编辑器没有可编译的代码'), true)
        return null
      }
      const fileEl = $('vboard-file-label')
      if (fileEl) fileEl.textContent = file
      setBadge(tr('编译中…'), 'dim')
      setDiag('')

      const maxCycles = maxCyclesValue()
      const data = await state.deps.post('/api/vboard/compile-run', {
        source,
        language: inferLanguage(file),
        file,
        maxCycles,
        maxSteps: maxCycles,
      })
      if (data?.snapshot) renderSnapshot(data.snapshot)
      if (!data?.ok) {
        setBadge(tr('状态: 编译失败'), 'err')
        setDiag(formatDiagnostics(data?.diagnostics) || data?.error || tr('请求失败: {error}', { error: 'compile failed' }), true)
        return data
      }
      setDiag('')
      return data
    })
  }

  async function runCpu() {
    return runAction(async () => {
      setBadge(tr('运行中…'), 'dim')
      const maxCycles = maxCyclesValue()
      const data = await state.deps.post('/api/vboard/run', { maxCycles, maxSteps: maxCycles })
      if (data?.snapshot) renderSnapshot(data.snapshot)
      if (!data?.ok) setDiag(data?.error || 'run failed', true)
      else setDiag('')
      return data
    })
  }

  async function stepCpu() {
    return runAction(async () => {
      const data = await state.deps.post('/api/vboard/step', { count: 1 })
      if (data?.snapshot) renderSnapshot(data.snapshot)
      if (!data?.ok) setDiag(data?.error || 'step failed', true)
      else setDiag('')
      return data
    })
  }

  async function resetCpu() {
    return runAction(async () => {
      const data = await state.deps.post('/api/vboard/reset', {})
      if (data?.snapshot) renderSnapshot(data.snapshot)
      if (!data?.ok) setDiag(data?.error || 'reset failed', true)
      else setDiag(tr('已复位'), false)
      return data
    })
  }

  async function toggleKey(index, pressed) {
    return runAction(async () => {
      const data = await state.deps.post('/api/vboard/key', { index: Number(index), pressed: Boolean(pressed) })
      if (data?.snapshot) renderSnapshot(data.snapshot)
      if (!data?.ok) setDiag(data?.error || 'key failed', true)
      return data
    })
  }

  async function sendUart() {
    const input = $('vboard-uart-input')
    const raw = String(input?.value ?? '')
    const appendNl = Boolean($('vboard-uart-nl')?.checked)
    const payload = appendNl ? `${raw}\r\n` : raw
    if (!payload) return null
    return runAction(async () => {
      const data = await state.deps.post('/api/vboard/uart', { data: payload })
      if (data?.snapshot) renderSnapshot(data.snapshot)
      if (!data?.ok) {
        setDiag(data?.error || 'uart send failed', true)
      } else if (input) {
        input.value = ''
      }
      return data
    })
  }

  async function clearUart() {
    return runAction(async () => {
      const data = await state.deps.post('/api/vboard/uart', { clear: true })
      if (data?.snapshot) renderSnapshot(data.snapshot)
      if (!data?.ok) setDiag(data?.error || 'uart clear failed', true)
      return data
    })
  }

  function toggleLcdTheme() {
    state.lcdAmber = !state.lcdAmber
    const btn = $('btn-vboard-lcd-theme')
    if (btn) btn.textContent = tr(state.lcdAmber ? '翠绿背光' : '琥珀背光')
    renderLcd(state.snapshot?.lcd1602)
  }

  function bindControls() {
    if ($('btn-vboard-refresh')) $('btn-vboard-refresh').onclick = refresh
    if ($('btn-vboard-compile-run')) $('btn-vboard-compile-run').onclick = compileAndRun
    if ($('btn-vboard-run')) $('btn-vboard-run').onclick = runCpu
    if ($('btn-vboard-step')) $('btn-vboard-step').onclick = stepCpu
    if ($('btn-vboard-reset')) $('btn-vboard-reset').onclick = resetCpu
    if ($('btn-vboard-lcd-theme')) $('btn-vboard-lcd-theme').onclick = toggleLcdTheme
    if ($('btn-vboard-uart-send')) $('btn-vboard-uart-send').onclick = sendUart
    if ($('btn-vboard-uart-clear')) $('btn-vboard-uart-clear').onclick = clearUart
    if ($('vboard-uart-input')) {
      $('vboard-uart-input').onkeydown = (event) => {
        if (event.key === 'Enter') sendUart()
      }
    }
  }

  function open() {
    const modal = $('vboard-modal')
    if (!modal) return
    modal.classList.remove('hidden')
    const cur = state.deps.getCurrentSource?.()
    if (cur?.file && $('vboard-file-label')) $('vboard-file-label').textContent = cur.file
    refresh()
  }

  function close() {
    $('vboard-modal')?.classList.add('hidden')
  }

  function init(deps = {}) {
    state.deps = { ...state.deps, ...deps }
    if (!state.initialized) {
      state.initialized = true
      bindControls()
      renderSnapshot(state.snapshot)
    }
  }

  globalThis.FixpointVboard = {
    init,
    open,
    close,
    refresh,
    compileAndRun,
    runCpu,
    stepCpu,
    resetCpu,
    toggleKey,
    sendUart,
    clearUart,
    renderSnapshot,
    toggleLcdTheme,
  }
})()
