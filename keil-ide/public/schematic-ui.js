/* Fixpoint Classic Proteus-Style Schematic Editor & Live 8051 Circuit Simulator UI.
 *
 * Plain browser JS (zero dependencies, zero untrusted innerHTML).
 * Connects to /api/schematic/* routes served by keil-ide/routes/schematic-routes.mjs.
 */
'use strict'

;(() => {
  const GRID = 20
  const MAX_HISTORY = 64
  const MIN_ZOOM = 0.35
  const MAX_ZOOM = 2.6

  const hex2 = (n) => `0x${(Number(n ?? 0) & 0xff).toString(16).toUpperCase().padStart(2, '0')}`
  const snap = (v) => Math.round(v / GRID) * GRID
  const cloneJson = (obj) => JSON.parse(JSON.stringify(obj))

  // Minimal fallback part metadata used only before /api/schematic/state responds
  const FALLBACK_PART_ORDER = [
    'AT89C51', 'VCC', 'GND', 'LED', 'RESISTOR', 'BUTTON',
    'SWITCH', 'SEG7', 'LCD1602', 'BUZZER', 'PROBE', 'UART_TERM', 'JUNCTION',
  ]
  const EDIT_HINT_KEY = '点击元件放置，引脚/导线连线，空白处加折点，Backspace退点，右键/Esc取消'

  const SEG_LAYOUT = {
    a: [0.22, 0.14, 0.78, 0.14],
    b: [0.78, 0.16, 0.78, 0.48],
    c: [0.78, 0.52, 0.78, 0.84],
    d: [0.22, 0.86, 0.78, 0.86],
    e: [0.22, 0.52, 0.22, 0.84],
    f: [0.22, 0.16, 0.22, 0.48],
    g: [0.22, 0.50, 0.78, 0.50],
  }

  const state = {
    deps: {
      api: async (url) => (await fetch(url)).json(),
      post: async (url, body) => (await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      })).json(),
      t: (s, vars) => String(s ?? '').replace(/\{(\w+)\}/g, (_, k) => (vars && k in vars ? String(vars[k]) : `{${k}}`)),
      getCurrentSource: () => ({ source: '', file: 'main.c', path: '' }),
    },
    parts: {},
    presets: {},
    snapshot: null,
    circuit: null,
    mode: 'edit', // 'edit' | 'interact'
    placeType: null,
    wireFrom: null, // { kind: 'pin', comp, pin } | { kind: 'wire', wireId, x, y }
    wireWaypoints: [], // snapped user-clicked bend points while wiring
    selected: null, // { kind: 'comp' | 'wire', id }
    hoverWorld: { x: 0, y: 0 },
    hoverPin: null, // { comp, pin, x, y }
    dragging: null, // { compId, startX, startY, origX, origY, moved }
    panning: null, // { startClientX, startClientY, origPanX, origPanY }
    activeButtonId: null,
    spaceDown: false,
    zoom: 1,
    panX: 40,
    panY: 40,
    undoStack: [],
    redoStack: [],
    syncSeq: 0,
    busy: false,
    initialized: false,
  }

  const $ = (id) => document.getElementById(id)
  const tr = (key, vars) => state.deps.t(key, vars)

  function readCssVar(name, fallback) {
    try {
      if (typeof getComputedStyle === 'function' && typeof document !== 'undefined' && document.documentElement) {
        const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
        if (val) return val
      }
    } catch {
      // Ignore outside browser layout contexts
    }
    return fallback
  }

  function themeColors() {
    return {
      bg: readCssVar('--sch-bg', '#12151a'),
      grid: readCssVar('--sch-grid', 'rgba(148,163,184,0.14)'),
      compBg: readCssVar('--sch-comp-bg', '#1c222b'),
      compStroke: readCssVar('--sch-comp-stroke', '#cbd5e1'),
      compSel: readCssVar('--sch-comp-sel', '#4c8dff'),
      text: readCssVar('--sch-text', '#e2e8f0'),
      textDim: readCssVar('--sch-text-dim', '#94a3b8'),
      pin: readCssVar('--sch-pin', '#cbd5e1'),
      wire: {
        H: readCssVar('--sch-wire-h', '#ff5b52'),
        L: readCssVar('--sch-wire-l', '#3b82f6'),
        WH: readCssVar('--sch-wire-wh', '#f59e0b'),
        WL: readCssVar('--sch-wire-wl', '#22d3ee'),
        Z: readCssVar('--sch-wire-z', '#6b7280'),
        X: readCssVar('--sch-wire-x', '#c084fc'),
      },
      lcdBg: readCssVar('--vboard-lcd-bg', '#1d3519'),
      lcdFg: readCssVar('--vboard-lcd-fg', '#a9ff8e'),
      segBg: readCssVar('--vboard-seg-bg', '#111317'),
      segOff: readCssVar('--vboard-seg-off', '#3a1919'),
      segOn: readCssVar('--vboard-seg-on', '#ff5b52'),
      ok: readCssVar('--ok', '#55c57a'),
      warn: readCssVar('--warn', '#f0c674'),
      err: readCssVar('--err', '#ff6b6b'),
    }
  }

  /**
   * Compute orthogonal (Manhattan) polyline points between two grid coordinates.
   * @param {{ x: number, y: number }} p1
   * @param {{ x: number, y: number }} p2
   * @returns {Array<{ x: number, y: number }>}
   */
  function routeManhattan(p1, p2) {
    const a = { x: snap(p1.x), y: snap(p1.y) }
    const b = { x: snap(p2.x), y: snap(p2.y) }
    if (a.x === b.x || a.y === b.y) return [a, b]
    const midX = snap((a.x + b.x) / 2)
    return [a, { x: midX, y: a.y }, { x: midX, y: b.y }, b]
  }

  function simplifyPolyline(pts) {
    if (!Array.isArray(pts) || pts.length <= 2) return pts ? pts.map((p) => ({ x: p.x, y: p.y })) : []
    const dedup = []
    for (const p of pts) {
      const prev = dedup[dedup.length - 1]
      if (!prev || prev.x !== p.x || prev.y !== p.y) dedup.push({ x: p.x, y: p.y })
    }
    const out = []
    for (const p of dedup) {
      while (out.length >= 2) {
        const a = out[out.length - 2]
        const b = out[out.length - 1]
        if ((a.x === b.x && b.x === p.x) || (a.y === b.y && b.y === p.y)) out.pop()
        else break
      }
      out.push(p)
    }
    return out
  }

  function appendOrthogonalLeg(out, target) {
    const t = { x: snap(target.x), y: snap(target.y) }
    if (out.length === 0) {
      out.push(t)
      return
    }
    const prev = out[out.length - 1]
    if (prev.x === t.x && prev.y === t.y) return
    if (prev.x !== t.x && prev.y !== t.y) {
      const prevPrev = out.length >= 2 ? out[out.length - 2] : null
      if (prevPrev && prevPrev.y === prev.y) {
        // Incoming horizontal leg -> depart vertically (V-first then H) to preserve manual bends
        out.push({ x: prev.x, y: t.y })
      } else {
        out.push({ x: t.x, y: prev.y })
      }
    }
    out.push(t)
  }

  function buildWirePoints(startPt, waypoints, endPt) {
    const out = []
    appendOrthogonalLeg(out, startPt)
    for (const wp of waypoints || []) appendOrthogonalLeg(out, wp)
    appendOrthogonalLeg(out, endPt)
    return simplifyPolyline(out)
  }

  function updateManualWireEnd(wire, side, newPt) {
    const pts = Array.isArray(wire.points) ? wire.points.map((p) => ({ x: p.x, y: p.y })) : []
    const np = { x: snap(newPt.x), y: snap(newPt.y) }
    if (pts.length < 2) return routeManhattan(np, np)
    const seq = side === 'to' ? [...pts].reverse() : pts
    if (seq.length === 2) {
      const next = routeManhattan(np, seq[1])
      return side === 'to' ? next.reverse() : next
    }
    const oldStart = seq[0]
    const anchor = seq[1]
    const rest = seq.slice(2)
    let updated
    if (oldStart.y === anchor.y) {
      updated = simplifyPolyline([np, { x: anchor.x, y: np.y }, ...rest])
    } else if (oldStart.x === anchor.x) {
      updated = simplifyPolyline([np, { x: np.x, y: anchor.y }, ...rest])
    } else {
      updated = simplifyPolyline([...routeManhattan(np, anchor), ...rest])
    }
    return side === 'to' ? updated.reverse() : updated
  }

  function rerouteConnectedWires(compId) {
    for (const wire of state.circuit?.wires || []) {
      const movedFrom = wire.from?.comp === compId
      const movedTo = wire.to?.comp === compId
      if (!movedFrom && !movedTo) continue
      const a = resolveCompPin(wire.from.comp, wire.from.pin)
      const b = resolveCompPin(wire.to.comp, wire.to.pin)
      if (!a || !b) continue
      if (wire.manual && Array.isArray(wire.points) && wire.points.length >= 2) {
        if (movedFrom) wire.points = updateManualWireEnd(wire, 'from', a)
        if (movedTo) wire.points = updateManualWireEnd(wire, 'to', b)
      } else {
        wire.points = routeManhattan(a, b)
      }
    }
  }

  function splitPolylineAtPoint(pts, jx, jy) {
    const jPt = { x: snap(jx), y: snap(jy) }
    let splitIdx = 0
    let bestDist = Infinity
    for (let i = 0; i < pts.length - 1; i += 1) {
      const d = pointToSegDist(jPt.x, jPt.y, pts[i], pts[i + 1])
      if (d < bestDist) {
        bestDist = d
        splitIdx = i
      }
    }
    let left = simplifyPolyline([...pts.slice(0, splitIdx + 1), jPt])
    let right = simplifyPolyline([jPt, ...pts.slice(splitIdx + 1)])
    if (left.length < 2) left = [pts[0], jPt]
    if (right.length < 2) right = [jPt, pts[pts.length - 1]]
    return { leftPoints: left, rightPoints: right }
  }

  function wireStartPoint() {
    if (!state.wireFrom) return null
    if (state.wireFrom.kind === 'wire') return { x: state.wireFrom.x, y: state.wireFrom.y }
    return resolveCompPin(state.wireFrom.comp, state.wireFrom.pin)
  }

  function cancelWiring() {
    if (!state.wireFrom) return false
    state.wireFrom = null
    state.wireWaypoints = []
    setHint(tr(EDIT_HINT_KEY))
    return true
  }

  function getPinWorldPos(comp, partDef, pinDef) {
    const w = partDef.width
    const h = partDef.height
    const cx = w / 2
    const cy = h / 2
    const dx = pinDef.x - cx
    const dy = pinDef.y - cy
    const rot = ((Number(comp.rotation || 0) % 360) + 360) % 360
    let rdx = dx
    let rdy = dy
    if (rot === 90) { rdx = -dy; rdy = dx }
    else if (rot === 180) { rdx = -dx; rdy = -dy }
    else if (rot === 270) { rdx = dy; rdy = -dx }
    return { x: comp.x + cx + rdx, y: comp.y + cy + rdy }
  }

  function resolveCompPin(compId, pinName) {
    const comp = state.circuit?.components?.find((c) => c.id === compId)
    if (!comp) return null
    const partDef = state.parts[comp.type]
    if (!partDef) return null
    const pinDef = partDef.pins.find((p) => p.name === pinName)
    if (!pinDef) return null
    return { comp, partDef, pinDef, ...getPinWorldPos(comp, partDef, pinDef) }
  }

  function setDiag(text, isError = true) {
    const el = $('schematic-diagnostics')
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
      .map((d) => `${d.file ? `${d.file}:${d.line ?? 0}` : `line ${d.line ?? 0}`} [${d.severity || 'error'}] ${d.message || ''}`)
      .join('\n')
  }

  function setBadge(text, variant = 'dim') {
    const badge = $('schematic-status-badge')
    if (!badge) return
    badge.textContent = text
    badge.className = `chip ${variant}`
  }

  function setHint(text) {
    const el = $('schematic-hint')
    if (el) el.textContent = text
  }

  function maxCyclesValue() {
    const raw = Number($('schematic-max-cycles')?.value ?? 50000)
    if (!Number.isFinite(raw)) return 50000
    return Math.max(100, Math.min(2_000_000, Math.trunc(raw)))
  }

  function pushHistory() {
    if (!state.circuit) return
    state.undoStack.push(cloneJson(state.circuit))
    if (state.undoStack.length > MAX_HISTORY) state.undoStack.shift()
    state.redoStack = []
    updateHistoryButtons()
  }

  function updateHistoryButtons() {
    const u = $('btn-schematic-undo')
    const r = $('btn-schematic-redo')
    if (u) u.disabled = state.undoStack.length === 0
    if (r) r.disabled = state.redoStack.length === 0
  }

  function makeCompId(type) {
    const prefixMap = {
      AT89C51: 'U', VCC: 'VCC', GND: 'GND', LED: 'D', RESISTOR: 'R',
      BUTTON: 'K', SWITCH: 'SW', SEG7: 'DS', LCD1602: 'LCD', BUZZER: 'BZ',
      PROBE: 'PR', UART_TERM: 'TERM', JUNCTION: 'J',
    }
    const prefix = prefixMap[type] || 'C'
    const existing = new Set((state.circuit?.components || []).map((c) => c.id))
    for (let i = 1; i < 1000; i += 1) {
      const candidate = `${prefix}${i}`
      if (!existing.has(candidate)) return candidate
    }
    return `${prefix}_${Date.now()}`
  }

  function makeWireId() {
    const existing = new Set((state.circuit?.wires || []).map((w) => w.id))
    for (let i = 1; i < 10000; i += 1) {
      const candidate = `W${i}`
      if (!existing.has(candidate)) return candidate
    }
    return `W_${Date.now()}`
  }

  // ------------------------------------------------------------------ Canvas rendering

  function syncCanvasSize(canvas) {
    if (!canvas || typeof canvas.getBoundingClientRect !== 'function') return { width: Number(canvas?.width) || 900, height: Number(canvas?.height) || 520 }
    const rect = canvas.getBoundingClientRect()
    const cssW = Math.max(300, Math.round(rect.width || Number(canvas.width) || 900))
    const cssH = Math.max(240, Math.round(rect.height || Number(canvas.height) || 520))
    const dpr = Math.max(1, Number(globalThis.devicePixelRatio) || 1)
    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr)
      canvas.height = Math.round(cssH * dpr)
    }
    return { width: cssW, height: cssH, dpr }
  }

  function drawGrid(ctx, width, height, colors) {
    ctx.fillStyle = colors.bg
    ctx.fillRect(0, 0, width, height)

    const step = GRID * state.zoom
    if (step < 6) return
    const offX = ((state.panX % step) + step) % step
    const offY = ((state.panY % step) + step) % step
    ctx.fillStyle = colors.grid
    for (let x = offX; x < width; x += step) {
      for (let y = offY; y < height; y += step) {
        ctx.fillRect(x - 0.75, y - 0.75, 1.5, 1.5)
      }
    }
  }

  function drawPolyline(ctx, pts) {
    if (!pts || pts.length < 2) return
    ctx.beginPath()
    ctx.moveTo(pts[0].x, pts[0].y)
    for (let i = 1; i < pts.length; i += 1) {
      ctx.lineTo(pts[i].x, pts[i].y)
    }
    ctx.stroke()
  }

  function ledFillColor(colorName, colors) {
    switch (colorName) {
      case 'green': return colors.ok
      case 'amber': return colors.warn
      case 'blue': return colors.compSel
      default: return colors.err
    }
  }

  function drawSymbolBody(ctx, comp, partDef, compState, colors) {
    const w = partDef.width
    const h = partDef.height
    const stroke = state.selected?.kind === 'comp' && state.selected.id === comp.id
      ? colors.compSel
      : colors.compStroke
    ctx.strokeStyle = stroke
    ctx.lineWidth = state.selected?.kind === 'comp' && state.selected.id === comp.id ? 2.2 : 1.5
    ctx.fillStyle = colors.compBg

    if (comp.type === 'AT89C51') {
      ctx.fillRect(16, 16, w - 32, h - 32)
      ctx.strokeRect(16, 16, w - 32, h - 32)
      // DIP notch
      ctx.beginPath()
      ctx.arc(w / 2, 16, 14, 0, Math.PI, false)
      ctx.stroke()
      ctx.fillStyle = colors.text
      ctx.font = 'bold 14px ui-monospace, Consolas, monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(comp.props?.label || comp.id, w / 2, h / 2 - 14)
      ctx.font = 'bold 12px ui-monospace, Consolas, monospace'
      ctx.fillStyle = colors.textDim
      ctx.fillText('AT89C51', w / 2, h / 2 + 8)
      ctx.fillText('DIP-40', w / 2, h / 2 + 26)
      return
    }

    if (comp.type === 'VCC') {
      ctx.beginPath()
      ctx.moveTo(w / 2, h)
      ctx.lineTo(w / 2, 16)
      ctx.moveTo(8, 16)
      ctx.lineTo(w - 8, 16)
      ctx.stroke()
      ctx.fillStyle = colors.wire.H
      ctx.font = 'bold 11px ui-monospace, Consolas, monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'bottom'
      ctx.fillText(comp.props?.label || 'VCC', w / 2, 13)
      return
    }

    if (comp.type === 'GND') {
      ctx.beginPath()
      ctx.moveTo(w / 2, 0)
      ctx.lineTo(w / 2, 18)
      ctx.moveTo(8, 18)
      ctx.lineTo(w - 8, 18)
      ctx.moveTo(13, 25)
      ctx.lineTo(w - 13, 25)
      ctx.moveTo(17, 32)
      ctx.lineTo(w - 17, 32)
      ctx.stroke()
      return
    }

    if (comp.type === 'LED') {
      ctx.beginPath()
      ctx.moveTo(0, 20)
      ctx.lineTo(28, 20)
      ctx.moveTo(52, 20)
      ctx.lineTo(80, 20)
      ctx.stroke()

      const on = Boolean(compState?.on)
      const reversed = Boolean(compState?.reversed)
      const tint = ledFillColor(comp.props?.color, colors)
      ctx.beginPath()
      ctx.moveTo(28, 8)
      ctx.lineTo(28, 32)
      ctx.lineTo(52, 20)
      ctx.closePath()
      ctx.fillStyle = on ? tint : colors.compBg
      ctx.fill()
      ctx.stroke()
      // Cathode bar
      ctx.beginPath()
      ctx.moveTo(52, 8)
      ctx.lineTo(52, 32)
      ctx.stroke()
      // Light emission rays when lit
      if (on) {
        ctx.strokeStyle = tint
        ctx.beginPath()
        ctx.moveTo(36, 6); ctx.lineTo(44, -2)
        ctx.moveTo(45, 8); ctx.lineTo(53, 0)
        ctx.stroke()
      }
      if (reversed) {
        ctx.fillStyle = colors.warn
        ctx.font = 'bold 11px ui-monospace, Consolas, monospace'
        ctx.textAlign = 'center'
        ctx.fillText('REV!', w / 2, -6)
      }
      ctx.fillStyle = colors.textDim
      ctx.font = '10px ui-monospace, Consolas, monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'top'
      ctx.fillText(comp.props?.label || comp.id, w / 2, 34)
      return
    }

    if (comp.type === 'RESISTOR') {
      ctx.beginPath()
      ctx.moveTo(0, 20); ctx.lineTo(18, 20)
      ctx.lineTo(23, 12); ctx.lineTo(31, 28)
      ctx.lineTo(39, 12); ctx.lineTo(47, 28)
      ctx.lineTo(55, 12); ctx.lineTo(61, 20)
      ctx.lineTo(80, 20)
      ctx.stroke()
      const ohms = Number(comp.props?.ohms ?? 330)
      const val = ohms >= 1000 ? `${ohms / 1000}k` : `${ohms}`
      ctx.fillStyle = colors.textDim
      ctx.font = '10px ui-monospace, Consolas, monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'bottom'
      ctx.fillText(`${comp.props?.label || comp.id} ${val}`, w / 2, 10)
      return
    }

    if (comp.type === 'BUTTON' || comp.type === 'SWITCH') {
      const active = Boolean(compState?.active ?? comp.props?.active)
      ctx.beginPath()
      ctx.moveTo(0, 20); ctx.lineTo(24, 20)
      ctx.moveTo(56, 20); ctx.lineTo(80, 20)
      ctx.stroke()
      ctx.beginPath()
      if (comp.type === 'BUTTON') {
        const yBar = active ? 20 : 12
        ctx.moveTo(24, yBar); ctx.lineTo(56, yBar)
        ctx.moveTo(40, yBar); ctx.lineTo(40, yBar - 9)
        ctx.moveTo(32, yBar - 9); ctx.lineTo(48, yBar - 9)
      } else {
        ctx.moveTo(24, 20)
        ctx.lineTo(56, active ? 20 : 8)
      }
      ctx.strokeStyle = active ? colors.ok : stroke
      ctx.lineWidth = active ? 2.4 : 1.6
      ctx.stroke()
      ctx.fillStyle = active ? colors.ok : colors.textDim
      ctx.font = '10px ui-monospace, Consolas, monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'top'
      ctx.fillText(`${comp.props?.label || comp.id}${active ? ' ●' : ''}`, w / 2, 26)
      return
    }

    if (comp.type === 'SEG7') {
      ctx.fillRect(14, 10, w - 24, h - 20)
      ctx.strokeRect(14, 10, w - 24, h - 20)
      const segs = compState?.segments || {}
      ctx.fillStyle = colors.segBg
      ctx.fillRect(30, 28, 66, 134)
      ctx.lineWidth = 5
      ctx.lineCap = 'round'
      for (const [k, coords] of Object.entries(SEG_LAYOUT)) {
        const lit = Boolean(segs[k] ?? (compState?.lit && compState.mask & (1 << ['a', 'b', 'c', 'd', 'e', 'f', 'g'].indexOf(k))))
        ctx.strokeStyle = lit ? colors.segOn : colors.segOff
        ctx.beginPath()
        ctx.moveTo(30 + coords[0] * 66, 28 + coords[1] * 134)
        ctx.lineTo(30 + coords[2] * 66, 28 + coords[3] * 134)
        ctx.stroke()
      }
      ctx.fillStyle = compState?.dp ? colors.segOn : colors.segOff
      ctx.beginPath()
      ctx.arc(88, 150, 4, 0, Math.PI * 2)
      ctx.fill()
      ctx.lineCap = 'butt'
      ctx.fillStyle = colors.textDim
      ctx.font = '10px ui-monospace, Consolas, monospace'
      ctx.textAlign = 'center'
      ctx.fillText(comp.props?.label || comp.id, 62, 174)
      return
    }

    if (comp.type === 'LCD1602') {
      ctx.fillRect(16, 10, w - 26, h - 20)
      ctx.strokeRect(16, 10, w - 26, h - 20)
      ctx.fillStyle = colors.lcdBg
      ctx.fillRect(50, 48, w - 70, 96)
      ctx.strokeStyle = colors.compStroke
      ctx.strokeRect(50, 48, w - 70, 96)
      const lines = Array.isArray(compState?.lines) ? compState.lines : ['', '']
      const l0 = String(lines[0] ?? '').slice(0, 16).padEnd(16, ' ')
      const l1 = String(lines[1] ?? '').slice(0, 16).padEnd(16, ' ')
      ctx.fillStyle = colors.lcdFg
      ctx.font = 'bold 13px ui-monospace, Consolas, monospace'
      ctx.textAlign = 'left'
      ctx.textBaseline = 'middle'
      ctx.fillText(l0, 58, 82)
      ctx.fillText(l1, 58, 114)
      ctx.fillStyle = colors.textDim
      ctx.font = '10px ui-monospace, Consolas, monospace'
      ctx.textAlign = 'center'
      ctx.fillText(`${comp.props?.label || comp.id} · LCD1602`, w / 2 + 12, 176)
      return
    }

    if (comp.type === 'BUZZER') {
      ctx.beginPath()
      ctx.moveTo(0, 20); ctx.lineTo(24, 20)
      ctx.moveTo(56, 20); ctx.lineTo(80, 20)
      ctx.stroke()
      ctx.fillRect(24, 8, 32, 24)
      ctx.strokeRect(24, 8, 32, 24)
      ctx.fillStyle = compState?.on ? colors.warn : colors.textDim
      ctx.font = 'bold 10px ui-monospace, Consolas, monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(compState?.on ? 'BEEP' : 'BUZ', 40, 20)
      return
    }

    if (comp.type === 'PROBE') {
      const st = compState?.state || 'Z'
      const c = colors.wire[st] || colors.wire.Z
      ctx.fillStyle = c
      ctx.beginPath()
      ctx.arc(24, 20, 14, 0, Math.PI * 2)
      ctx.fill()
      ctx.stroke()
      ctx.fillStyle = colors.bg
      ctx.font = 'bold 11px ui-monospace, Consolas, monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(st, 24, 20)
      return
    }

    if (comp.type === 'UART_TERM') {
      ctx.fillRect(14, 8, w - 22, h - 16)
      ctx.strokeRect(14, 8, w - 22, h - 16)
      ctx.fillStyle = colors.textDim
      ctx.font = 'bold 10px ui-monospace, Consolas, monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'top'
      ctx.fillText(comp.props?.label || 'UART', w / 2 + 12, 13)
      const txt = String(compState?.txText || state.snapshot?.uart?.txText || '').slice(-10)
      ctx.fillStyle = colors.ok
      ctx.font = '11px ui-monospace, Consolas, monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(txt || 'READY', w / 2 + 12, h / 2 + 8)
      return
    }

    ctx.fillRect(8, 8, w - 16, h - 16)
    ctx.strokeRect(8, 8, w - 16, h - 16)
  }

  function drawComponent(ctx, comp, colors) {
    const partDef = state.parts[comp.type]
    if (!partDef) return
    const compState = state.snapshot?.compStates?.[comp.id]
    const pinStates = state.snapshot?.pinStates || {}

    if (comp.type === 'JUNCTION') {
      const wp = getPinWorldPos(comp, partDef, partDef.pins[0])
      const st = compState?.state || pinStates[`${comp.id}.J`] || 'Z'
      const dotColor = colors.wire[st] || colors.pin
      const isHovered = state.hoverPin?.comp === comp.id
      const isSel = state.selected?.kind === 'comp' && state.selected.id === comp.id
      const isWireOrigin = state.wireFrom?.kind === 'pin' && state.wireFrom.comp === comp.id
      ctx.beginPath()
      ctx.arc(wp.x, wp.y, isHovered || isWireOrigin ? 5.6 : 4.5, 0, Math.PI * 2)
      ctx.fillStyle = isWireOrigin ? colors.warn : dotColor
      ctx.fill()
      if (isHovered || isSel || isWireOrigin) {
        ctx.strokeStyle = isSel ? colors.compSel : colors.text
        ctx.lineWidth = 1.6
        ctx.beginPath()
        ctx.arc(wp.x, wp.y, 7.2, 0, Math.PI * 2)
        ctx.stroke()
      }
      return
    }

    ctx.save()
    const cx = partDef.width / 2
    const cy = partDef.height / 2
    ctx.translate(comp.x + cx, comp.y + cy)
    ctx.rotate(((Number(comp.rotation || 0) % 360) * Math.PI) / 180)
    ctx.translate(-cx, -cy)
    drawSymbolBody(ctx, comp, partDef, compState, colors)
    ctx.restore()

    // Draw pin stubs, dots, and labels in world space so text stays upright
    for (const pin of partDef.pins) {
      const wp = getPinWorldPos(comp, partDef, pin)
      const st = pinStates[`${comp.id}.${pin.name}`] || 'Z'
      const dotColor = colors.wire[st] || colors.pin
      const isHovered = state.hoverPin?.comp === comp.id && state.hoverPin?.pin === pin.name
      const isWireOrigin = state.wireFrom?.kind === 'pin' && state.wireFrom.comp === comp.id && state.wireFrom.pin === pin.name

      // Small pin stub toward body on wide parts
      if (comp.type === 'AT89C51' || comp.type === 'LCD1602' || comp.type === 'SEG7' || comp.type === 'UART_TERM') {
        ctx.fillStyle = colors.text
        ctx.font = '10px ui-monospace, Consolas, monospace'
        ctx.textBaseline = 'middle'
        if (pin.x === 0) {
          ctx.textAlign = 'left'
          ctx.fillText(pin.name, wp.x + 19, wp.y)
          ctx.fillStyle = colors.textDim
          ctx.textAlign = 'right'
          ctx.fillText(String(pin.number), wp.x + 14, wp.y - 5)
        } else if (pin.x === partDef.width) {
          ctx.textAlign = 'right'
          ctx.fillText(pin.name, wp.x - 19, wp.y)
          ctx.fillStyle = colors.textDim
          ctx.textAlign = 'left'
          ctx.fillText(String(pin.number), wp.x - 14, wp.y - 5)
        } else {
          ctx.textAlign = 'center'
          ctx.fillText(pin.name, wp.x, wp.y - 16)
        }
      }

      ctx.beginPath()
      ctx.arc(wp.x, wp.y, isHovered || isWireOrigin ? 5.5 : 3.2, 0, Math.PI * 2)
      ctx.fillStyle = isWireOrigin ? colors.warn : dotColor
      ctx.fill()
      if (isHovered || isWireOrigin) {
        ctx.strokeStyle = colors.text
        ctx.lineWidth = 1.4
        ctx.stroke()
      }
    }
  }

  function wirePolyline(wire) {
    if (Array.isArray(wire.points) && wire.points.length >= 2) return wire.points
    const a = resolveCompPin(wire.from?.comp, wire.from?.pin)
    const b = resolveCompPin(wire.to?.comp, wire.to?.pin)
    if (!a || !b) return []
    return routeManhattan({ x: a.x, y: a.y }, { x: b.x, y: b.y })
  }

  function drawCanvas() {
    const canvas = $('schematic-canvas')
    if (!canvas || typeof canvas.getContext !== 'function') return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const { width, height, dpr = 1 } = syncCanvasSize(canvas)
    ctx.save()
    ctx.setTransform?.(dpr, 0, 0, dpr, 0, 0)
    const colors = themeColors()
    drawGrid(ctx, width, height, colors)

    ctx.save()
    ctx.translate(state.panX, state.panY)
    ctx.scale(state.zoom, state.zoom)

    // Wires
    const wireStates = state.snapshot?.wireStates || {}
    for (const wire of state.circuit?.wires || []) {
      const pts = wirePolyline(wire)
      if (pts.length < 2) continue
      const st = wireStates[wire.id] || 'Z'
      const isSel = state.selected?.kind === 'wire' && state.selected.id === wire.id
      ctx.strokeStyle = isSel ? colors.compSel : (colors.wire[st] || colors.wire.Z)
      ctx.lineWidth = isSel ? 3.2 : 2.1
      drawPolyline(ctx, pts)
    }

    // Active rubber-band wire preview (start -> manual waypoints -> hover target)
    if (state.wireFrom) {
      const start = wireStartPoint()
      if (start) {
        const end = state.hoverPin ? { x: state.hoverPin.x, y: state.hoverPin.y } : state.hoverWorld
        const previewPts = buildWirePoints(start, state.wireWaypoints, end)
        ctx.save()
        ctx.setLineDash?.([5, 4])
        ctx.strokeStyle = colors.warn
        ctx.lineWidth = 1.8
        drawPolyline(ctx, previewPts)
        // Draw small markers on committed manual bend waypoints
        ctx.setLineDash?.([])
        ctx.fillStyle = colors.warn
        for (const wp of state.wireWaypoints) {
          ctx.beginPath()
          ctx.arc(wp.x, wp.y, 2.8, 0, Math.PI * 2)
          ctx.fill()
        }
        if (state.wireFrom.kind === 'wire') {
          ctx.beginPath()
          ctx.arc(start.x, start.y, 4.5, 0, Math.PI * 2)
          ctx.fill()
        }
        ctx.restore()
      }
    }

    // Components
    for (const comp of state.circuit?.components || []) {
      drawComponent(ctx, comp, colors)
    }

    // Placement ghost preview
    if (state.placeType && state.parts[state.placeType]) {
      const def = state.parts[state.placeType]
      const gx = snap(state.hoverWorld.x - def.width / 2)
      const gy = snap(state.hoverWorld.y - def.height / 2)
      ctx.save()
      ctx.setLineDash?.([4, 4])
      ctx.strokeStyle = colors.compSel
      ctx.lineWidth = 1.6
      ctx.strokeRect(gx, gy, def.width, def.height)
      ctx.restore()
    }

    ctx.restore()
    ctx.restore()
  }

  function fitView() {
    const comps = state.circuit?.components || []
    const canvas = $('schematic-canvas')
    if (comps.length === 0 || !canvas) {
      state.zoom = 1
      state.panX = 40
      state.panY = 40
      return
    }
    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity
    for (const c of comps) {
      const p = state.parts[c.type] || { width: 80, height: 40 }
      minX = Math.min(minX, c.x)
      minY = Math.min(minY, c.y)
      maxX = Math.max(maxX, c.x + p.width)
      maxY = Math.max(maxY, c.y + p.height)
    }
    const { width, height } = syncCanvasSize(canvas)
    const cw = Math.max(120, maxX - minX + 80)
    const ch = Math.max(120, maxY - minY + 80)
    state.zoom = Math.max(MIN_ZOOM, Math.min(1.15, Math.min(width / cw, height / ch)))
    state.panX = (width - (maxX + minX) * state.zoom) / 2
    state.panY = (height - (maxY + minY) * state.zoom) / 2
  }

  // ------------------------------------------------------------------ Side panels & DOM

  function renderPalette() {
    const host = $('schematic-palette')
    if (!host) return
    const keys = Object.keys(state.parts).length ? Object.keys(state.parts) : FALLBACK_PART_ORDER
    const buttons = keys.map((type) => {
      const def = state.parts[type]
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `schematic-part-btn${state.placeType === type ? ' active' : ''}`
      btn.dataset.partType = type
      btn.textContent = def?.label ? `${type}` : type
      btn.title = def ? `${def.category || ''} · ${def.pins?.length || 0} pins` : type
      btn.onclick = () => setPlaceType(state.placeType === type ? null : type)
      return btn
    })
    host.replaceChildren(...buttons)
  }

  function renderErc(ercList) {
    const list = Array.isArray(ercList) ? ercList : []
    const badge = $('btn-schematic-erc')
    if (badge) {
      const errCount = list.filter((e) => e.severity === 'error').length
      badge.textContent = `ERC: ${list.length}`
      badge.className = `chip schematic-erc-btn ${errCount > 0 ? 'err' : list.length > 0 ? 'warn' : 'ok'}`
    }
    const host = $('schematic-erc-list')
    if (!host) return
    if (list.length === 0) {
      const ok = document.createElement('div')
      ok.className = 'schematic-erc-item'
      ok.textContent = tr('无 ERC 问题')
      host.replaceChildren(ok)
      return
    }
    const items = list.map((issue) => {
      const row = document.createElement('div')
      row.className = `schematic-erc-item ${issue.severity === 'error' ? 'error' : 'warning'}`
      row.textContent = `[${issue.code}] ${issue.message || ''}`
      return row
    })
    host.replaceChildren(...items)
  }

  function renderInspector() {
    const el = $('schematic-inspector')
    if (!el) return
    if (!state.selected) {
      el.textContent = tr('未选中')
      return
    }
    if (state.selected.kind === 'comp') {
      const comp = state.circuit?.components?.find((c) => c.id === state.selected.id)
      if (!comp) {
        el.textContent = tr('未选中')
        return
      }
      const st = state.snapshot?.compStates?.[comp.id] || {}
      el.textContent = JSON.stringify({ id: comp.id, type: comp.type, x: comp.x, y: comp.y, rot: comp.rotation || 0, props: comp.props || {}, state: st }, null, 2)
      return
    }
    const wire = state.circuit?.wires?.find((w) => w.id === state.selected.id)
    if (!wire) {
      el.textContent = tr('未选中')
      return
    }
    el.textContent = JSON.stringify({ id: wire.id, from: wire.from, to: wire.to, state: state.snapshot?.wireStates?.[wire.id] || 'Z' }, null, 2)
  }

  function renderUart(uart) {
    const el = $('schematic-uart-log')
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

  function syncPresetOptions() {
    const sel = $('schematic-preset')
    if (!sel) return
    const names = Object.keys(state.presets)
    if (names.length && sel.options && sel.options.length !== names.length) {
      const opts = names.map((name) => {
        const o = document.createElement('option')
        o.value = name
        o.textContent = name
        return o
      })
      sel.replaceChildren(...opts)
    }
    if (state.circuit?.name && names.includes(state.circuit.name)) {
      sel.value = state.circuit.name
    }
  }

  function renderSnapshot(snapshot, { refit = false } = {}) {
    state.snapshot = snapshot || null
    if (snapshot?.circuit) {
      state.circuit = cloneJson(snapshot.circuit)
    }
    const cpu = snapshot?.cpu || {}
    setBadge(snapshot?.loaded ? tr('状态: 已加载') : tr('状态: 未加载'), snapshot?.loaded ? 'ok' : 'dim')
    if ($('schematic-cycles-label')) $('schematic-cycles-label').textContent = `${Number(cpu.cycles ?? 0)} cycles`
    if ($('schematic-file-label') && snapshot?.meta?.file) $('schematic-file-label').textContent = String(snapshot.meta.file)
    syncPresetOptions()
    renderErc(snapshot?.erc)
    renderInspector()
    renderUart(snapshot?.uart)
    if (refit) fitView()
    drawCanvas()
  }

  // ------------------------------------------------------------------ Hit testing

  function clientToWorld(clientX, clientY) {
    const canvas = $('schematic-canvas')
    const rect = canvas?.getBoundingClientRect?.() || { left: 0, top: 0 }
    return {
      x: (clientX - rect.left - state.panX) / state.zoom,
      y: (clientY - rect.top - state.panY) / state.zoom,
    }
  }

  function hitTestPin(wx, wy) {
    const tol = Math.max(8, 10 / state.zoom)
    for (const comp of [...(state.circuit?.components || [])].reverse()) {
      const partDef = state.parts[comp.type]
      if (!partDef) continue
      for (const pin of partDef.pins) {
        const wp = getPinWorldPos(comp, partDef, pin)
        if (Math.hypot(wp.x - wx, wp.y - wy) <= tol) {
          return { comp: comp.id, pin: pin.name, x: wp.x, y: wp.y }
        }
      }
    }
    return null
  }

  function hitTestComp(wx, wy) {
    for (const comp of [...(state.circuit?.components || [])].reverse()) {
      const partDef = state.parts[comp.type]
      if (!partDef) continue
      if (comp.type === 'JUNCTION') {
        if (Math.hypot(wx - comp.x, wy - comp.y) <= 10) return comp
        continue
      }
      const rot = ((Number(comp.rotation || 0) % 360) + 360) % 360
      const w = partDef.width
      const h = partDef.height
      const cx = comp.x + w / 2
      const cy = comp.y + h / 2
      const hw = (rot === 90 || rot === 270 ? h : w) / 2
      const hh = (rot === 90 || rot === 270 ? w : h) / 2
      if (wx >= cx - hw && wx <= cx + hw && wy >= cy - hh && wy <= cy + hh) {
        return comp
      }
    }
    return null
  }

  function pointToSegDist(px, py, a, b) {
    const dx = b.x - a.x
    const dy = b.y - a.y
    const lenSq = dx * dx + dy * dy
    if (lenSq === 0) return Math.hypot(px - a.x, py - a.y)
    const t = Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / lenSq))
    return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy))
  }

  function snapPointOnWire(wire, wx, wy) {
    const pts = wirePolyline(wire)
    let best = null
    for (let i = 0; i < pts.length - 1; i += 1) {
      const a = pts[i]
      const b = pts[i + 1]
      const dx = b.x - a.x
      const dy = b.y - a.y
      const lenSq = dx * dx + dy * dy
      const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((wx - a.x) * dx + (wy - a.y) * dy) / lenSq))
      const projX = a.x + t * dx
      const projY = a.y + t * dy
      const dist = Math.hypot(wx - projX, wy - projY)
      if (!best || dist < best.dist) {
        let sx = snap(projX)
        let sy = snap(projY)
        if (a.y === b.y) {
          sy = a.y
          sx = Math.max(Math.min(a.x, b.x), Math.min(Math.max(a.x, b.x), sx))
        } else if (a.x === b.x) {
          sx = a.x
          sy = Math.max(Math.min(a.y, b.y), Math.min(Math.max(a.y, b.y), sy))
        }
        best = { wire, x: sx, y: sy, dist }
      }
    }
    return best
  }

  function hitTestWireWithPoint(wx, wy) {
    const tol = Math.max(6, 8 / state.zoom)
    let best = null
    for (const wire of [...(state.circuit?.wires || [])].reverse()) {
      const cand = snapPointOnWire(wire, wx, wy)
      if (cand && cand.dist <= tol && (!best || cand.dist < best.dist)) {
        best = cand
      }
    }
    return best
  }

  function hitTestWire(wx, wy) {
    return hitTestWireWithPoint(wx, wy)?.wire ?? null
  }

  /**
   * Split `wireId` in-place on `state.circuit` at snapped `(jx, jy)` by inserting a `JUNCTION`.
   * Caller must invoke `pushHistory()` beforehand so split + branch share one undo entry.
   */
  function applyWireSplit(wireId, jx, jy) {
    const idx = state.circuit.wires.findIndex((w) => w.id === wireId)
    if (idx === -1) return null
    const wire = state.circuit.wires[idx]
    const pts = wirePolyline(wire)
    const sx = snap(jx)
    const sy = snap(jy)
    const { leftPoints, rightPoints } = splitPolylineAtPoint(pts, sx, sy)
    const jId = makeCompId('JUNCTION')
    state.circuit.components.push({
      id: jId,
      type: 'JUNCTION',
      x: sx,
      y: sy,
      rotation: 0,
      props: { label: jId },
    })
    const w1Id = makeWireId()
    const w1 = {
      id: w1Id,
      from: cloneJson(wire.from),
      to: { comp: jId, pin: 'J' },
      points: leftPoints,
      ...(wire.manual ? { manual: true } : {}),
    }
    state.circuit.wires.splice(idx, 1, w1)
    const w2Id = makeWireId()
    const w2 = {
      id: w2Id,
      from: { comp: jId, pin: 'J' },
      to: cloneJson(wire.to),
      points: rightPoints,
      ...(wire.manual ? { manual: true } : {}),
    }
    state.circuit.wires.splice(idx + 1, 0, w2)
    return jId
  }

  function commitWireToTarget(target) {
    const wf = state.wireFrom
    const startPt = wireStartPoint()
    if (!wf || !startPt) return false

    pushHistory()
    let fromRef
    if (wf.kind === 'wire') {
      const startJ = applyWireSplit(wf.wireId, wf.x, wf.y)
      if (!startJ) return false
      fromRef = { comp: startJ, pin: 'J' }
    } else {
      fromRef = { comp: wf.comp, pin: wf.pin }
    }

    let toRef
    let endPt
    if (target.kind === 'wire') {
      // Re-resolve wire if the start split replaced the same wireId
      let targetWireId = target.wireId
      if (!state.circuit.wires.some((w) => w.id === targetWireId)) {
        targetWireId = hitTestWireWithPoint(target.x, target.y)?.wire?.id
      }
      const endJ = targetWireId ? applyWireSplit(targetWireId, target.x, target.y) : null
      if (!endJ) return false
      toRef = { comp: endJ, pin: 'J' }
      endPt = { x: target.x, y: target.y }
    } else {
      toRef = { comp: target.comp, pin: target.pin }
      endPt = { x: target.x, y: target.y }
    }

    const isManual = state.wireWaypoints.length > 0
    const id = makeWireId()
    state.circuit.wires.push({
      id,
      from: fromRef,
      to: toRef,
      points: buildWirePoints(startPt, state.wireWaypoints, endPt),
      ...(isManual ? { manual: true } : {}),
    })
    state.selected = { kind: 'wire', id }
    state.wireFrom = null
    state.wireWaypoints = []
    setHint(tr(EDIT_HINT_KEY))
    renderInspector()
    drawCanvas()
    syncCircuitToServer()
    return true
  }

  // ------------------------------------------------------------------ Actions / API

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

  async function syncCircuitToServer() {
    if (!state.circuit) return null
    const seq = ++state.syncSeq
    const data = await state.deps.post('/api/schematic/circuit', { circuit: state.circuit })
    if (seq !== state.syncSeq) return data
    if (data?.snapshot) renderSnapshot(data.snapshot)
    if (!data?.ok) setDiag(data?.error || 'circuit update failed', true)
    return data
  }

  async function refresh({ refit = false } = {}) {
    return runAction(async () => {
      const data = await state.deps.api('/api/schematic/state')
      if (!data?.ok) {
        setDiag(data?.error || tr('未检测到 /api/schematic 后端接口'), true)
        return data
      }
      if (data.parts && typeof data.parts === 'object') state.parts = data.parts
      if (data.presets && typeof data.presets === 'object') state.presets = data.presets
      setDiag('')
      renderPalette()
      renderSnapshot(data.snapshot, { refit: refit || !state.snapshot })
      updateHistoryButtons()
      return data
    })
  }

  async function loadPreset(name) {
    if (!name) return null
    return runAction(async () => {
      state.syncSeq += 1
      pushHistory()
      const data = await state.deps.post('/api/schematic/circuit', { preset: String(name) })
      if (!data?.ok) {
        setDiag(data?.error || 'preset load failed', true)
        return data
      }
      state.selected = null
      cancelWiring()
      setDiag('')
      renderSnapshot(data.snapshot, { refit: true })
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
      if ($('schematic-file-label')) $('schematic-file-label').textContent = file
      setBadge(tr('编译中…'), 'dim')
      setDiag('')
      const maxCycles = maxCyclesValue()
      const data = await state.deps.post('/api/schematic/compile-run', {
        source,
        language: /\.(asm|a51)$/i.test(file) ? 'asm' : 'c51',
        file,
        maxCycles,
        maxSteps: maxCycles,
      })
      if (data?.snapshot) renderSnapshot(data.snapshot)
      if (!data?.ok) {
        setBadge(tr('状态: 编译失败'), 'err')
        setDiag(formatDiagnostics(data?.diagnostics) || data?.error || 'compile failed', true)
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
      const data = await state.deps.post('/api/schematic/run', { maxCycles, maxSteps: maxCycles })
      if (data?.snapshot) renderSnapshot(data.snapshot)
      if (!data?.ok) setDiag(data?.error || 'run failed', true)
      else setDiag('')
      return data
    })
  }

  async function stepCpu() {
    return runAction(async () => {
      const data = await state.deps.post('/api/schematic/step', { count: 1 })
      if (data?.snapshot) renderSnapshot(data.snapshot)
      if (!data?.ok) setDiag(data?.error || 'step failed', true)
      else setDiag('')
      return data
    })
  }

  async function resetCpu() {
    return runAction(async () => {
      const data = await state.deps.post('/api/schematic/reset', {})
      if (data?.snapshot) renderSnapshot(data.snapshot)
      if (!data?.ok) setDiag(data?.error || 'reset failed', true)
      else setDiag(tr('已复位'), false)
      return data
    })
  }

  async function interact(compId, active) {
    return runAction(async () => {
      const data = await state.deps.post('/api/schematic/interact', { id: compId, active: Boolean(active) })
      if (data?.snapshot) renderSnapshot(data.snapshot)
      if (!data?.ok) setDiag(data?.error || 'interact failed', true)
      return data
    })
  }

  async function sendUart() {
    const input = $('schematic-uart-input')
    const raw = String(input?.value ?? '')
    if (!raw) return null
    return runAction(async () => {
      const data = await state.deps.post('/api/schematic/uart', { data: raw })
      if (data?.snapshot) renderSnapshot(data.snapshot)
      if (!data?.ok) setDiag(data?.error || 'uart send failed', true)
      else if (input) input.value = ''
      return data
    })
  }

  async function clearUart() {
    return runAction(async () => {
      const data = await state.deps.post('/api/schematic/uart', { clear: true })
      if (data?.snapshot) renderSnapshot(data.snapshot)
      if (!data?.ok) setDiag(data?.error || 'uart clear failed', true)
      return data
    })
  }

  async function saveCircuit() {
    const filePath = String($('schematic-file-path')?.value ?? '').trim()
    if (!filePath) {
      setDiag(tr('请先输入 .fpcir.json 文件路径'), true)
      return null
    }
    return runAction(async () => {
      const data = await state.deps.post('/api/schematic/save', { path: filePath, circuit: state.circuit })
      if (!data?.ok) {
        setDiag(data?.error || 'save failed', true)
        return data
      }
      if (data.snapshot) renderSnapshot(data.snapshot)
      setDiag(tr('已保存原理图: {path}', { path: data.path || filePath }), false)
      return data
    })
  }

  async function openCircuit() {
    const filePath = String($('schematic-file-path')?.value ?? '').trim()
    if (!filePath) {
      setDiag(tr('请先输入 .fpcir.json 文件路径'), true)
      return null
    }
    return runAction(async () => {
      state.syncSeq += 1
      pushHistory()
      const data = await state.deps.post('/api/schematic/open', { path: filePath })
      if (!data?.ok) {
        setDiag(data?.error || 'open failed', true)
        return data
      }
      state.selected = null
      cancelWiring()
      if (data.snapshot) renderSnapshot(data.snapshot, { refit: true })
      setDiag(tr('已打开原理图: {path}', { path: data.path || filePath }), false)
      return data
    })
  }

  // ------------------------------------------------------------------ Editing commands

  function setMode(mode) {
    state.mode = mode === 'interact' ? 'interact' : 'edit'
    if (state.mode === 'interact') {
      state.placeType = null
      cancelWiring()
      renderPalette()
    }
    $('btn-schematic-mode-edit')?.classList.toggle('active', state.mode === 'edit')
    $('btn-schematic-mode-interact')?.classList.toggle('active', state.mode === 'interact')
    setHint(state.mode === 'interact'
      ? 'Interact mode: click BUTTON / SWITCH to drive inputs'
      : tr(EDIT_HINT_KEY))
    drawCanvas()
  }

  function setPlaceType(type) {
    state.placeType = type && state.parts[type] ? type : null
    if (state.placeType) {
      cancelWiring()
      setMode('edit')
      setHint(`Place ${state.placeType} (Esc to cancel)`)
    }
    renderPalette()
    drawCanvas()
  }

  function rotateSelected() {
    if (state.selected?.kind !== 'comp' || !state.circuit) return false
    const comp = state.circuit.components.find((c) => c.id === state.selected.id)
    if (!comp) return false
    pushHistory()
    comp.rotation = ((Number(comp.rotation || 0) + 90) % 360 + 360) % 360
    rerouteConnectedWires(comp.id)
    renderInspector()
    drawCanvas()
    syncCircuitToServer()
    return true
  }

  function deleteSelected() {
    if (!state.selected || !state.circuit) return false
    pushHistory()
    if (state.selected.kind === 'comp') {
      const id = state.selected.id
      state.circuit.components = state.circuit.components.filter((c) => c.id !== id)
      state.circuit.wires = state.circuit.wires.filter((w) => w.from?.comp !== id && w.to?.comp !== id)
    } else if (state.selected.kind === 'wire') {
      const id = state.selected.id
      if (state.wireFrom?.kind === 'wire' && state.wireFrom.wireId === id) cancelWiring()
      state.circuit.wires = state.circuit.wires.filter((w) => w.id !== id)
    }
    state.selected = null
    renderInspector()
    drawCanvas()
    syncCircuitToServer()
    return true
  }

  function undo() {
    if (state.undoStack.length === 0) return false
    if (state.circuit) state.redoStack.push(cloneJson(state.circuit))
    state.circuit = state.undoStack.pop()
    state.selected = null
    cancelWiring()
    updateHistoryButtons()
    renderInspector()
    drawCanvas()
    syncCircuitToServer()
    return true
  }

  function redo() {
    if (state.redoStack.length === 0) return false
    if (state.circuit) state.undoStack.push(cloneJson(state.circuit))
    state.circuit = state.redoStack.pop()
    state.selected = null
    cancelWiring()
    updateHistoryButtons()
    renderInspector()
    drawCanvas()
    syncCircuitToServer()
    return true
  }

  function resetZoom() {
    fitView()
    drawCanvas()
  }

  function handleEscape() {
    if (cancelWiring()) {
      drawCanvas()
      return true
    }
    if (state.placeType) {
      state.placeType = null
      renderPalette()
      drawCanvas()
      return true
    }
    return false
  }

  // ------------------------------------------------------------------ Canvas event handlers

  function bindCanvasEvents(canvas) {
    if (!canvas || typeof canvas.addEventListener !== 'function') return

    canvas.addEventListener('pointerdown', (e) => {
      canvas.focus?.()
      if (e.button === 1 || (e.button === 0 && state.spaceDown)) {
        state.panning = {
          startClientX: e.clientX,
          startClientY: e.clientY,
          origPanX: state.panX,
          origPanY: state.panY,
        }
        return
      }
      if (e.button !== 0 || !state.circuit) return
      const w = clientToWorld(e.clientX, e.clientY)
      state.hoverWorld = w

      if (state.mode === 'interact') {
        const comp = hitTestComp(w.x, w.y)
        if (comp?.type === 'BUTTON') {
          state.activeButtonId = comp.id
          interact(comp.id, true)
        } else if (comp?.type === 'SWITCH') {
          const cur = Boolean(state.snapshot?.compStates?.[comp.id]?.active ?? comp.props?.active)
          interact(comp.id, !cur)
        }
        return
      }

      if (state.placeType && state.parts[state.placeType]) {
        const def = state.parts[state.placeType]
        pushHistory()
        const id = makeCompId(state.placeType)
        const px = state.placeType === 'JUNCTION' ? snap(w.x) : snap(w.x - def.width / 2)
        const py = state.placeType === 'JUNCTION' ? snap(w.y) : snap(w.y - def.height / 2)
        state.circuit.components.push({
          id,
          type: state.placeType,
          x: px,
          y: py,
          rotation: 0,
          props: { ...(def.defaultProps || {}), label: id },
        })
        state.selected = { kind: 'comp', id }
        renderInspector()
        drawCanvas()
        syncCircuitToServer()
        return
      }

      const pinHit = hitTestPin(w.x, w.y)
      if (pinHit) {
        if (!state.wireFrom) {
          state.wireFrom = { kind: 'pin', comp: pinHit.comp, pin: pinHit.pin }
          state.wireWaypoints = []
          setHint(`Wire from ${pinHit.comp}.${pinHit.pin} -> click empty canvas to bend, pin/wire to finish (Backspace/Esc)`)
        } else if (state.wireFrom.kind === 'pin' && state.wireFrom.comp === pinHit.comp && state.wireFrom.pin === pinHit.pin) {
          cancelWiring()
        } else {
          commitWireToTarget({ kind: 'pin', comp: pinHit.comp, pin: pinHit.pin, x: pinHit.x, y: pinHit.y })
          return
        }
        renderInspector()
        drawCanvas()
        return
      }

      // Wire hit: finish T-junction if already wiring, otherwise start pending T-junction wire
      const wireHit = hitTestWireWithPoint(w.x, w.y)
      if (wireHit) {
        if (state.wireFrom) {
          if (
            state.wireFrom.kind === 'wire' &&
            state.wireFrom.wireId === wireHit.wire.id &&
            state.wireFrom.x === wireHit.x &&
            state.wireFrom.y === wireHit.y
          ) {
            cancelWiring()
            drawCanvas()
            return
          }
          commitWireToTarget({ kind: 'wire', wireId: wireHit.wire.id, x: wireHit.x, y: wireHit.y })
          return
        }
        state.selected = { kind: 'wire', id: wireHit.wire.id }
        state.wireFrom = { kind: 'wire', wireId: wireHit.wire.id, x: wireHit.x, y: wireHit.y }
        state.wireWaypoints = []
        setHint(`Branch from ${wireHit.wire.id} (${wireHit.x},${wireHit.y}) -> click pin/wire to finish (Esc cancels)`)
        renderInspector()
        drawCanvas()
        return
      }

      // Empty canvas click during wiring appends a manual orthogonal bend waypoint
      if (state.wireFrom) {
        const wp = { x: snap(w.x), y: snap(w.y) }
        const last = state.wireWaypoints[state.wireWaypoints.length - 1]
        if (!last || last.x !== wp.x || last.y !== wp.y) {
          state.wireWaypoints.push(wp)
        }
        setHint(`Waypoint #${state.wireWaypoints.length} (${wp.x},${wp.y}) · Backspace undo · Right-click/Esc cancel`)
        drawCanvas()
        return
      }

      const comp = hitTestComp(w.x, w.y)
      if (comp) {
        state.selected = { kind: 'comp', id: comp.id }
        state.dragging = { compId: comp.id, startX: w.x, startY: w.y, origX: comp.x, origY: comp.y, moved: false }
        renderInspector()
        drawCanvas()
        return
      }

      state.selected = null
      renderInspector()
      drawCanvas()
    })

    canvas.addEventListener('contextmenu', (e) => {
      if (state.wireFrom || state.placeType) {
        e.preventDefault?.()
        cancelWiring()
        if (state.placeType) {
          state.placeType = null
          renderPalette()
        }
        drawCanvas()
      }
    })

    canvas.addEventListener('pointermove', (e) => {
      if (state.panning) {
        state.panX = state.panning.origPanX + (e.clientX - state.panning.startClientX)
        state.panY = state.panning.origPanY + (e.clientY - state.panning.startClientY)
        drawCanvas()
        return
      }
      const w = clientToWorld(e.clientX, e.clientY)
      state.hoverWorld = w
      state.hoverPin = hitTestPin(w.x, w.y)
      if (state.dragging && state.circuit) {
        const comp = state.circuit.components.find((c) => c.id === state.dragging.compId)
        if (comp) {
          const nx = snap(state.dragging.origX + (w.x - state.dragging.startX))
          const ny = snap(state.dragging.origY + (w.y - state.dragging.startY))
          if (nx !== comp.x || ny !== comp.y) {
            if (!state.dragging.moved) {
              pushHistory()
              state.dragging.moved = true
            }
            comp.x = nx
            comp.y = ny
            rerouteConnectedWires(comp.id)
            renderInspector()
          }
        }
      }
      drawCanvas()
    })

    const releasePointer = () => {
      if (state.panning) state.panning = null
      if (state.dragging) {
        const moved = state.dragging.moved
        state.dragging = null
        if (moved) syncCircuitToServer()
      }
      if (state.activeButtonId) {
        const id = state.activeButtonId
        state.activeButtonId = null
        interact(id, false)
      }
    }
    canvas.addEventListener('pointerup', releasePointer)
    canvas.addEventListener('pointerleave', releasePointer)

    canvas.addEventListener('wheel', (e) => {
      e.preventDefault()
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12
      const rect = canvas.getBoundingClientRect?.() || { left: 0, top: 0 }
      const mx = e.clientX - rect.left
      const my = e.clientY - rect.top
      const wx = (mx - state.panX) / state.zoom
      const wy = (my - state.panY) / state.zoom
      state.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, state.zoom * factor))
      state.panX = mx - wx * state.zoom
      state.panY = my - wy * state.zoom
      drawCanvas()
    }, { passive: false })

    canvas.addEventListener('keydown', (e) => {
      if (e.code === 'Space') state.spaceDown = true
      if (e.key === 'r' || e.key === 'R') {
        if (rotateSelected()) e.preventDefault?.()
      } else if (e.key === 'Backspace' && state.wireFrom) {
        e.preventDefault?.()
        if (state.wireWaypoints.length > 0) state.wireWaypoints.pop()
        else cancelWiring()
        drawCanvas()
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (deleteSelected()) e.preventDefault?.()
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        if (e.shiftKey ? redo() : undo()) e.preventDefault?.()
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        if (redo()) e.preventDefault?.()
      }
    })
    canvas.addEventListener('keyup', (e) => {
      if (e.code === 'Space') state.spaceDown = false
    })
  }

  function bindControls() {
    if ($('btn-schematic-refresh')) $('btn-schematic-refresh').onclick = () => refresh({ refit: false })
    if ($('btn-schematic-compile-run')) $('btn-schematic-compile-run').onclick = compileAndRun
    if ($('btn-schematic-run')) $('btn-schematic-run').onclick = runCpu
    if ($('btn-schematic-step')) $('btn-schematic-step').onclick = stepCpu
    if ($('btn-schematic-reset')) $('btn-schematic-reset').onclick = resetCpu
    if ($('btn-schematic-mode-edit')) $('btn-schematic-mode-edit').onclick = () => setMode('edit')
    if ($('btn-schematic-mode-interact')) $('btn-schematic-mode-interact').onclick = () => setMode('interact')
    if ($('btn-schematic-rotate')) $('btn-schematic-rotate').onclick = rotateSelected
    if ($('btn-schematic-delete')) $('btn-schematic-delete').onclick = deleteSelected
    if ($('btn-schematic-undo')) $('btn-schematic-undo').onclick = undo
    if ($('btn-schematic-redo')) $('btn-schematic-redo').onclick = redo
    if ($('btn-schematic-zoom-reset')) $('btn-schematic-zoom-reset').onclick = resetZoom
    if ($('btn-schematic-save')) $('btn-schematic-save').onclick = saveCircuit
    if ($('btn-schematic-open')) $('btn-schematic-open').onclick = openCircuit
    if ($('btn-schematic-erc')) $('btn-schematic-erc').onclick = () => $('schematic-erc-list')?.scrollIntoView?.({ block: 'nearest' })
    if ($('btn-schematic-uart-send')) $('btn-schematic-uart-send').onclick = sendUart
    if ($('btn-schematic-uart-clear')) $('btn-schematic-uart-clear').onclick = clearUart
    if ($('schematic-preset')) {
      $('schematic-preset').onchange = (e) => loadPreset(e?.target?.value ?? $('schematic-preset').value)
    }
    if ($('schematic-uart-input')) {
      $('schematic-uart-input').onkeydown = (e) => {
        if (e.key === 'Enter') sendUart()
      }
    }
    bindCanvasEvents($('schematic-canvas'))
  }

  function open() {
    const modal = $('schematic-modal')
    if (!modal) return
    modal.classList.remove('hidden')
    const cur = state.deps.getCurrentSource?.()
    if (cur?.file && $('schematic-file-label')) $('schematic-file-label').textContent = cur.file
    refresh({ refit: true })
  }

  function close() {
    $('schematic-modal')?.classList.add('hidden')
  }

  function init(deps = {}) {
    state.deps = { ...state.deps, ...deps }
    if (!state.initialized) {
      state.initialized = true
      bindControls()
      setHint(tr(EDIT_HINT_KEY))
      renderPalette()
      updateHistoryButtons()
      drawCanvas()
    }
  }

  globalThis.FixpointSchematic = {
    init,
    open,
    close,
    handleEscape,
    refresh,
    loadPreset,
    compileAndRun,
    runCpu,
    stepCpu,
    resetCpu,
    interact,
    sendUart,
    clearUart,
    saveCircuit,
    openCircuit,
    setMode,
    setPlaceType,
    rotateSelected,
    deleteSelected,
    undo,
    redo,
    resetZoom,
    renderSnapshot,
    routeManhattan,
    buildWirePoints,
    _getState: () => state,
  }
})()
