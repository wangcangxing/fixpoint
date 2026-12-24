/* keil-ide v0.1 renderer.
 *
 * Deliberately plain JS + Monaco via the AMD loader: no bundler, no framework, so
 * the whole UI is one readable file that the Node host serves directly.
 *
 * Everything Keil-specific happens on the host (../keil-core.mjs); this file only
 * renders state and composes AI prompts.
 */
'use strict'

const state = {
  settings: { project: '', recent: [] },
  modelConfigs: [], // settings.models: the settings dialog's edit buffer
  activeModelId: '', // which of them the settings dialog is editing
  chatModels: [], // settings.models as the chat picker sees them (no edit buffer)
  chatModelId: '', // the model chat/completion actually run on
  chatImages: [], // pending inline images: { id, name, mime, width, height, dataUrl, bytes }
  info: null, // readProjectInfo() result: projectDir, device, declaredSources, hexPath…
  sources: null, // { declared, onDisk, orphans, headers }
  hex: null, // { exists, path, bytes, mtime, enabled }
  lastBuild: null, // last /api/build response
  current: null, // { name, path, text } — text is the disk-saved baseline of the active tab
  tabs: [], // open multi-tabs: { path, name, savedText, text, dirty, mtimeMs, conflict, viewState, cursor, scrollTop }
  activeTabPath: null, // active tab canonical path
  breakpoints: new Map(), // Map<normPath, Map<lineNumber, { path, line, tickMark, address, expression }>>
  debugPc: null, // { file, line, pcHex } | null
  debugConnected: false,
  debugDecorations: [],
  lastSearchResults: [],
  lastReply: '', // last AI text, used by the apply button
  symbols: null, // C51 symbol index from /api/symbols
  tree: null, // µVision-like project tree from /api/project
  readRoots: [], // directories a READ may reach (project + include roots)
  dirty: false, // the editor buffer differs from what is already on disk
  editor: null,
  monaco: null,
  chatAbort: null, // one streaming request at a time; Stop aborts it upstream
}

/** External-change tracking (another editor, or git, writing into the project). */
const syncState = { timer: 0, fileMtime: 0, sources: new Map(), busy: false, conflict: false, noticeUntil: 0 }
let buildPollTimer = 0
let buildPollGeneration = 0
let chatHistoryGeneration = 0

/* ---------- tiny helpers ---------- */

const $ = (id) => document.getElementById(id)
const t = (source, vars) => globalThis.FixpointI18n?.t(source, vars) ?? String(source ?? '')

/* ---------- auto-hide scrollbars: show while scrolling, fade shortly after stop ---------- */

const scrollRevealTimers = new WeakMap()
document.addEventListener('scroll', (event) => {
  const target = event.target
  if (!(target instanceof Element)) return
  target.classList.add('is-scrolling')
  const previous = scrollRevealTimers.get(target)
  if (previous) clearTimeout(previous)
  scrollRevealTimers.set(target, setTimeout(() => {
    target.classList.remove('is-scrolling')
    scrollRevealTimers.delete(target)
  }, 800))
}, { capture: true, passive: true })

/* ---------- button ripple: press feedback at the pointer (reduced-motion aware) ---------- */

const reducedMotionMedia = globalThis.matchMedia ? globalThis.matchMedia('(prefers-reduced-motion: reduce)') : null
document.addEventListener('pointerdown', (event) => {
  if (typeof event.button === 'number' && event.button !== 0) return
  if (reducedMotionMedia?.matches) return
  const target = event.target
  const button = target instanceof Element ? target.closest('button') : null
  if (!button || button.disabled) return
  const rect = button.getBoundingClientRect()
  if (!rect.width || !rect.height) return
  const size = Math.max(rect.width, rect.height) * 1.7
  const ripple = document.createElement('span')
  ripple.className = 'btn-ripple'
  ripple.style.width = `${size}px`
  ripple.style.height = `${size}px`
  ripple.style.left = `${event.clientX - rect.left - size / 2}px`
  ripple.style.top = `${event.clientY - rect.top - size / 2}px`
  button.appendChild(ripple)
  const remove = () => ripple.remove()
  ripple.addEventListener('animationend', remove, { once: true })
  setTimeout(remove, 650)
})

/** Fetch JSON with a friendly error. */
async function api(path, options) {
  const response = await fetch(path, options)
  const text = await response.text()
  if (!response.ok && !globalThis.FixpointLogs?.isLogUrl?.(path)) {
    const method = options?.method || 'GET'
    globalThis.FixpointLogs?.reportClientLog?.('error', `${method} ${path} HTTP ${response.status}`, text.slice(0, 500))
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(t('{path} 返回了非 JSON 内容: {text}', { path, text: text.slice(0, 200) }))
  }
}

/** POST a JSON body. */
function post(path, body) {
  return api(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
}

/** Absolute path of a project-relative file name. */
function absPath(name) {
  if (!state.info) return name
  const dir = state.info.projectDir.replace(/[\\/]+$/, '')
  return `${dir}\\${name}`
}

/** File name (basename) of an absolute path. */
function baseName(path) {
  return String(path).split(/[\\/]/).pop()
}

/** Human-friendly bytes. */
function formatBytes(bytes) {
  if (!bytes) return '0 B'
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`
}

/** Local time from an ISO string. */
function formatTime(iso) {
  if (!iso) return '—'
  const date = new Date(iso)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/* ---------- wording helpers: the UI deliberately avoids compiler jargon ---------- */

/**
 * What "written without a byte-order mark" means for the user, in their words.
 * The flag itself stays technical on the wire; only the sentence is plain.
 */
function encodingNote(form) {
  return form ? t('文件格式检查通过') : t('⚠ 文件开头有多余标记，编译器可能报一堆看不懂的错')
}

/** Where the previous version went (or why there is none). */
function backupNote(data) {
  if (data.backup) return `\n${t('旧版本已备份到: {path}', { path: data.backup })}`
  if (data.backupEnabled === false) return `\n${t('（这次没备份：备份开关是关的）')}`
  return ''
}

/** How the compiler was located, in plain words. */
function toolchainSourceNote(source) {
  const map = {
    registry: t('自动找到'),
    env: t('按环境变量找到'),
    settings: t('按设置找到'),
    fallback: t('按常见安装位置找到'),
  }
  return map[String(source ?? '').toLowerCase()] ?? (source ? t('来源: {source}', { source }) : t('来源未知'))
}

/** The multiline policy, in plain words. */
function multilineNote(mode) {
  if (mode === 'off') return t('只补一行')
  if (mode === 'on') return t('允许多行')
  return t('自动判断要不要多行')
}

/* ---------- interface language ---------- */

/** Re-render only app-owned dynamic labels; conversation/model/code text is untouched. */
function refreshLanguageSensitiveUi() {
  applyUiThemeDom(currentUiTheme())
  renderChips()
  renderTree()
  renderProblems()
  renderSymbolChip()
  renderInlineChip()
  renderFileChip()
  renderAiChip(state.ai)
  renderChatModelChip()
  if (typeof renderSkillHint === 'function') renderSkillHint()
  if (typeof loadSkills === 'function') loadSkills()
  if (typeof loadPresets === 'function') loadPresets()
  if (typeof refreshTokens === 'function') refreshTokens()
  if (!$('settings').classList.contains('hidden')) {
    refreshSkillsAdmin()
    refreshPresetsAdmin()
    refreshDiagnostics(state.settings)
  }
}

/** Apply immediately, then persist just the UI preference. Roll back on failure. */
async function setUiLanguage(next, { persist = true } = {}) {
  const previous = globalThis.FixpointI18n?.language ?? state.settings.ui?.language ?? 'zh'
  const applied = globalThis.FixpointI18n?.apply(next) ?? (next === 'en' ? 'en' : 'zh')
  state.settings.ui = { ...(state.settings.ui ?? {}), language: applied }
  $('ui-language').value = applied
  $('ui-language').title = ''
  refreshLanguageSensitiveUi()
  if (!persist) return applied
  try {
    const saved = await post('/api/settings', { ui: { language: applied } })
    state.settings.ui = { ...(state.settings.ui ?? {}), ...(saved.ui ?? {}) }
    return applied
  } catch (error) {
    const restored = globalThis.FixpointI18n?.apply(previous) ?? previous
    state.settings.ui = { ...(state.settings.ui ?? {}), language: restored }
    $('ui-language').value = restored
    $('ui-language').title = t('语言保存失败，已恢复原设置')
    refreshLanguageSensitiveUi()
    return restored
  }
}

/* ---------- interface theme ---------- */

function normalizeUiTheme(value) {
  return value === 'light' ? 'light' : 'dark'
}

function currentUiTheme() {
  return normalizeUiTheme(document.documentElement.dataset.theme || state.settings?.ui?.theme)
}

/** Monaco theme name for a UI theme (custom themes keep the editor transparent). */
function monacoThemeName(theme) {
  return normalizeUiTheme(theme) === 'light' ? 'fixpoint-light' : 'fixpoint-dark'
}

/** Register transparent-background Monaco themes once the editor bundle is ready. */
function defineFixpointMonacoThemes(monaco) {
  const transparent = '#00000000'
  const colors = {
    'editor.background': transparent,
    'editorGutter.background': transparent,
    // Overview ruler is a <canvas> painted with this color; leaving it unset made
    // Monaco paint a solid black bar down the editor's right edge.
    'editorOverviewRuler.background': transparent,
    'editorOverviewRuler.border': transparent,
  }
  monaco.editor.defineTheme('fixpoint-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [],
    colors: {
      ...colors,
      'minimap.background': '#21232899',
      // Sticky scroll is an overlay pinned over code. Its default background follows
      // editor.background (transparent here), which ghosts text; give it the opaque
      // composite of the dark glass pane so pinned scope lines cover cleanly.
      'editorStickyScroll.background': '#212328',
      'editorStickyScrollHover.background': '#2a2e36',
      'editorStickyScroll.border': '#ffffff14',
      'editorStickyScroll.shadow': '#00000028',
    },
  })
  monaco.editor.defineTheme('fixpoint-light', {
    base: 'vs',
    inherit: true,
    rules: [],
    colors: {
      ...colors,
      'minimap.background': '#fbfcfe99',
      'editorStickyScroll.background': '#fbfcfe',
      'editorStickyScrollHover.background': '#eef1f5',
      'editorStickyScroll.border': '#0f172a18',
      'editorStickyScroll.shadow': '#0f172a14',
    },
  })
}

/** Keep the root data attribute, the toggle button and Monaco on the same theme. */
function applyUiThemeDom(theme) {
  const applied = normalizeUiTheme(theme)
  document.documentElement.dataset.theme = applied
  const button = $('btn-theme-toggle')
  if (button) {
    button.textContent = applied === 'light' ? t('浅色') : t('深色')
    button.title = applied === 'light' ? t('切换到深色模式') : t('切换到浅色模式')
  }
  if (state.monaco?.editor?.setTheme) {
    try {
      state.monaco.editor.setTheme(monacoThemeName(applied))
    } catch { /* Monaco may be mid-teardown */ }
  }
  return applied
}

let bgDraftImage = ''

function normalizeBgLocal(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const mode = ['particles', 'grid', 'solid', 'image'].includes(src.mode) ? src.mode : 'particles'
  return {
    mode,
    image: typeof src.image === 'string' ? src.image : '',
    glassOpacity: Number.isFinite(Number(src.glassOpacity)) ? Number(src.glassOpacity) : 0.72,
    gridOpacity: Number.isFinite(Number(src.gridOpacity)) ? Number(src.gridOpacity) : 0.1,
    imageDim: Number.isFinite(Number(src.imageDim)) ? Number(src.imageDim) : 0.35,
    imageBlur: Number.isFinite(Number(src.imageBlur)) ? Number(src.imageBlur) : 0,
  }
}

function applyBackgroundDom(raw) {
  const bg = normalizeBgLocal(raw)
  const root = document.documentElement
  const body = document.body
  body.dataset.bgMode = bg.mode
  root.style.setProperty('--panel-glass-alpha', String(bg.glassOpacity))
  root.style.setProperty('--bg-grid-alpha', String(bg.gridOpacity))
  root.style.setProperty('--bg-image-dim', String(bg.imageDim))
  root.style.setProperty('--bg-image-blur', `${bg.imageBlur}px`)
  const layer = $('bg-image-layer')
  if (layer) {
    if (bg.mode === 'image' && bg.image) {
      layer.style.backgroundImage = `url("${bg.image.replace(/"/g, '')}")`
      layer.classList.remove('hidden')
    } else {
      layer.style.backgroundImage = ''
      layer.classList.add('hidden')
    }
  }
  globalThis.FixpointParticles?.setEnabled(bg.mode === 'particles')
  return bg
}

function fillBackgroundForm(raw) {
  const bg = normalizeBgLocal(raw)
  bgDraftImage = bg.image
  if ($('bg-mode')) $('bg-mode').value = bg.mode
  if ($('bg-glass-opacity')) $('bg-glass-opacity').value = String(Math.round(bg.glassOpacity * 100))
  if ($('bg-grid-opacity')) $('bg-grid-opacity').value = String(Math.round(bg.gridOpacity * 100))
  if ($('bg-image-dim')) $('bg-image-dim').value = String(Math.round(bg.imageDim * 100))
  if ($('bg-image-blur')) $('bg-image-blur').value = String(bg.imageBlur)
  syncBackgroundFormLabels()
}

function syncBackgroundFormLabels() {
  if ($('bg-glass-val')) $('bg-glass-val').textContent = `${$('bg-glass-opacity').value}%`
  if ($('bg-grid-val')) $('bg-grid-val').textContent = `${$('bg-grid-opacity').value}%`
  if ($('bg-dim-val')) $('bg-dim-val').textContent = `${$('bg-image-dim').value}%`
  if ($('bg-blur-val')) $('bg-blur-val').textContent = `${$('bg-image-blur').value} px`
  if ($('bg-image-state')) {
    $('bg-image-state').textContent = bgDraftImage ? t('已选择图片') : t('未选择图片')
  }
  const isImg = $('bg-mode')?.value === 'image'
  for (const id of ['bg-image-row', 'bg-dim-row', 'bg-blur-row']) {
    $(id)?.classList.toggle('hidden', !isImg)
  }
}

function readBackgroundForm() {
  return normalizeBgLocal({
    mode: $('bg-mode')?.value,
    image: bgDraftImage,
    glassOpacity: Number($('bg-glass-opacity')?.value ?? 72) / 100,
    gridOpacity: Number($('bg-grid-opacity')?.value ?? 10) / 100,
    imageDim: Number($('bg-image-dim')?.value ?? 35) / 100,
    imageBlur: Number($('bg-image-blur')?.value ?? 0),
  })
}

let bootSplashMinMs = 700

function normalizeSplashLocal(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const style = ['circuit', 'pulse', 'minimal'].includes(src.style) ? src.style : 'circuit'
  const accent = String(src.accentColor ?? '').trim()
  return {
    enabled: src.enabled !== false,
    style,
    title: String(src.title ?? 'Fixpoint').trim().slice(0, 40) || 'Fixpoint',
    subtitle: String(src.subtitle ?? '正在启动…').trim().slice(0, 80) || '正在启动…',
    durationMs: Number.isFinite(Number(src.durationMs)) ? Math.min(3000, Math.max(0, Math.round(Number(src.durationMs)))) : 700,
    accentColor: /^#[0-9a-f]{6}$/i.test(accent) ? accent : '',
  }
}

function applySplashDom(raw) {
  const sp = normalizeSplashLocal(raw)
  bootSplashMinMs = sp.enabled ? sp.durationMs : 0
  const screen = $('boot-screen')
  if (!screen) return sp
  screen.dataset.style = sp.style
  if (sp.accentColor) screen.style.setProperty('--boot-accent', sp.accentColor)
  else screen.style.removeProperty('--boot-accent')
  const word = $('boot-word')
  if (word) {
    word.textContent = ''
    if (sp.title === 'Fixpoint') {
      word.append('Fix')
      const b = document.createElement('b')
      b.textContent = 'point'
      word.append(b)
    } else {
      word.textContent = sp.title
    }
  }
  const cap = $('boot-caption')
  if (cap) cap.textContent = sp.subtitle === '正在启动…' ? t('正在启动…') : sp.subtitle
  return sp
}

function fillSplashForm(raw) {
  const sp = normalizeSplashLocal(raw)
  if ($('splash-enabled')) $('splash-enabled').checked = sp.enabled
  if ($('splash-style')) $('splash-style').value = sp.style
  if ($('splash-title')) $('splash-title').value = sp.title
  if ($('splash-subtitle')) $('splash-subtitle').value = sp.subtitle
  if ($('splash-duration')) $('splash-duration').value = String(sp.durationMs)
  if ($('splash-duration-val')) $('splash-duration-val').textContent = `${sp.durationMs}ms`
  if ($('splash-accent')) $('splash-accent').value = sp.accentColor
}

function readSplashForm() {
  return normalizeSplashLocal({
    enabled: $('splash-enabled')?.checked !== false,
    style: $('splash-style')?.value,
    title: $('splash-title')?.value,
    subtitle: $('splash-subtitle')?.value,
    durationMs: Number($('splash-duration')?.value ?? 700),
    accentColor: $('splash-accent')?.value,
  })
}

function previewSplash() {
  const sp = applySplashDom(readSplashForm())
  const screen = $('boot-screen')
  if (!screen) return
  clearTimeout(bootSplashFallback)
  bootSplashHiding = false
  bootSplashShownAt = typeof performance !== 'undefined' ? performance.now() : 0
  screen.classList.remove('leaving', 'hidden')
  screen.removeAttribute('aria-hidden')
  const dur = Math.max(700, sp.durationMs)
  bootSplashFallback = setTimeout(() => hideBootScreen({ skipMin: true }), dur + 200)
}

async function refreshLicenseStatus() {
  try {
    const lic = await api('/api/license')
    state.license = lic
    const chip = $('license-chip')
    if (chip) {
      chip.classList.remove('ok', 'bad', 'dim', 'hidden')
      if (lic.valid) {
        chip.classList.add('ok')
        chip.textContent = t('已授权') + (lic.licensee ? ` · ${lic.licensee}` : '')
      } else if (lic.status === 'expired' || lic.status === 'mismatch' || lic.status === 'invalid') {
        chip.classList.add('bad')
        chip.textContent = lic.status === 'expired' ? t('授权已过期') : t('授权无效')
      } else {
        chip.classList.add('dim', 'hidden')
        chip.textContent = t('未激活')
      }
    }
    if ($('lic-machine-id')) $('lic-machine-id').value = lic.currentMachineId || ''
    const badge = $('lic-status-badge')
    if (badge) {
      badge.classList.remove('ok', 'bad', 'dim')
      badge.classList.add(lic.valid ? 'ok' : (lic.status === 'unlicensed' ? 'dim' : 'bad'))
      badge.textContent = lic.valid ? `${t('状态')}: ${t('已激活')}` : `${t('状态')}: ${t(lic.status === 'unlicensed' ? '未激活' : '无效')}`
    }
    if ($('lic-meta')) {
      $('lic-meta').textContent = lic.valid
        ? `${lic.licensee || '-'} (${lic.plan || 'pro'})${lic.expiresAt ? ` · ${t('有效期至')} ${lic.expiresAt.slice(0, 10)}` : ` · ${t('永久')}`}`
        : (lic.error || '')
    }
  } catch { /* ignore when offline */ }
}

/** Apply immediately, then persist just the UI preference. Roll back on failure. */
async function setUiTheme(next, { persist = true } = {}) {
  const previous = currentUiTheme()
  const applied = normalizeUiTheme(next)
  state.settings.ui = { ...(state.settings.ui ?? {}), theme: applied }
  applyUiThemeDom(applied)
  if (!persist) return applied
  try {
    const saved = await post('/api/settings', { ui: { theme: applied } })
    state.settings.ui = { ...(state.settings.ui ?? {}), ...(saved.ui ?? {}) }
    return applied
  } catch (error) {
    const restored = previous
    state.settings.ui = { ...(state.settings.ui ?? {}), theme: restored }
    applyUiThemeDom(restored)
    $('btn-theme-toggle').title = t('主题保存失败，已恢复原设置')
    return restored
  }
}

/* ---------- rendering: toolbar, tree, problems, transcript ---------- */

function renderChips() {
  const hex = state.hex
  const chip = $('hex-chip')
  if (!hex || !hex.path) {
    chip.textContent = 'hex: —'
    chip.className = 'chip'
  } else if (hex.exists) {
    chip.textContent = `hex: ${baseName(hex.path)} ✔ ${formatTime(hex.mtime)} ${formatBytes(hex.bytes)}`
    chip.className = 'chip ok'
    chip.title = hex.path
  } else {
    chip.textContent = hex.enabled ? t('hex: 尚未生成') : t('hex: 工程未启用 CreateHexFile')
    chip.className = 'chip bad'
    chip.title = hex.path
  }
  $('device-chip').textContent = state.info ? `${state.info.device || '?'} · ${state.info.targetName || '?'}` : '—'
}

/** Render the µVision-like project tree: Project > Target > Group > File > headers. */
function renderTree() {
  const host = $('tree')
  host.textContent = ''
  // The tree itself carries the orphan group now, so the flat warning is redundant.
  $('orphan-note').classList.add('hidden')
  if (!state.tree) return
  host.appendChild(renderTreeNode(state.tree, 0))
}

function renderTreeNode(node, depth) {
  const children = node.children ?? []
  const li = document.createElement('li')
  li.className = `node kind-${node.kind}`
  const row = document.createElement('div')
  row.className = 'node-row'
  row.style.paddingLeft = `${depth * 14 + 4}px`
  row.dataset.kind = node.kind || ''
  if (node.path) row.dataset.path = node.path
  if (node.groupName) row.dataset.groupName = node.groupName
  if (node.label) row.dataset.label = node.label

  const twisty = document.createElement('span')
  twisty.className = 'twisty'
  twisty.textContent = children.length ? (node.collapsed ? '▸' : '▾') : '·'
  row.appendChild(twisty)

  const label = document.createElement('span')
  label.className = 'node-label'
  label.textContent = node.label
  if (node.kind === 'header' && node.resolved === false) {
    label.classList.add('unresolved')
    label.title = t('未找到该头文件')
  }
  if (node.missing) {
    label.classList.add('missing')
    label.title = t('文件不存在')
  } else if (node.path) {
    label.title = node.path
  }
  row.appendChild(label)

  if (node.kind === 'orphan') {
    const tag = document.createElement('span')
    tag.className = 'tag'
    tag.textContent = t('未加入构建')
    row.appendChild(tag)
  }
  if (state.current?.path && node.path && state.current.path.toLowerCase() === node.path.toLowerCase()) {
    li.classList.add('active')
  }
  li.appendChild(row)

  if (children.length) {
    const list = document.createElement('ul')
    list.className = 'children'
    for (const child of children) list.appendChild(renderTreeNode(child, depth + 1))
    if (node.collapsed) list.classList.add('hidden')
    li.appendChild(list)
    twisty.onclick = (event) => {
      event.stopPropagation()
      node.collapsed = !node.collapsed
      renderTree()
    }
  }

  if (node.kind === 'file' || node.kind === 'header' || node.kind === 'orphan') {
    row.onclick = () => {
      if (node.path) openFileByPath(node.path)
      else appendMessage('ai', t('打开文件'), t('{name} 没有解析到路径（头文件未找到）', { name: node.label }))
    }
  }
  if (node.kind === 'file' || node.kind === 'orphan') {
    row.addEventListener('contextmenu', (event) => {
      event.preventDefault()
      event.stopPropagation()
      openTreeContextMenu(node, event.clientX, event.clientY)
    })
  }
  return li
}

function renderProblems() {
  const list = $('problems')
  list.textContent = ''
  const build = state.lastBuild
  if (!build || !build.value) {
    $('problem-count').textContent = ''
    $('pane-problems').classList.add('empty')
    return
  }
  const value = build.value
  const items = [...value.errors, ...value.warnings]
  $('pane-problems').classList.toggle('empty', items.length === 0)
  $('problem-count').textContent = t('{errors} 错误 / {warnings} 警告 · ERRORLEVEL {code} · {status}', {
    errors: value.errors.length,
    warnings: value.warnings.length,
    code: value.exitCode,
    status: value.status,
  })
  for (const item of items) {
    const li = document.createElement('li')
    li.className = item.severity === 'warning' ? 'warning' : 'error'
    const loc = document.createElement('span')
    loc.className = 'loc'
    loc.textContent = item.file ? `${item.file}(${item.line})` : t('(链接)')
    const msg = document.createElement('span')
    msg.textContent = `${item.severity} ${item.code}: ${item.message}`
    li.append(loc, msg)
    li.onclick = async () => {
      if (!item.file) return
      await openFile(item.file)
      if (state.editor && item.line) {
        state.editor.revealLineInCenter(item.line)
        state.editor.setPosition({ lineNumber: item.line, column: 1 })
        state.editor.focus()
      }
    }
    list.appendChild(li)
  }
}

/* ---------- tiny Markdown renderer (no dependency, DOM-built so nothing is injected) ---------- */

/** Inline markdown → nodes appended to `host`. Text is set via textContent only. */
function renderInline(host, text) {
  const pattern = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\n]+\*)|(\[[^\]]+\]\([^)]+\))|(https?:\/\/[^\s)]+)/g
  let last = 0
  for (const match of String(text).matchAll(pattern)) {
    if (match.index > last) host.appendChild(document.createTextNode(text.slice(last, match.index)))
    const token = match[0]
    if (token.startsWith('`')) {
      const code = document.createElement('code')
      code.textContent = token.slice(1, -1)
      host.appendChild(code)
    } else if (token.startsWith('**')) {
      const strong = document.createElement('strong')
      strong.textContent = token.slice(2, -2)
      host.appendChild(strong)
    } else if (token.startsWith('*')) {
      const em = document.createElement('em')
      em.textContent = token.slice(1, -1)
      host.appendChild(em)
    } else {
      const labelled = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
      // Model output is untrusted text, but `href` turns it into an action: a model
      // that echoes `[点这里](javascript:…)` (or data:/vbscript:) used to get its
      // payload executed by the app itself. Only real web/mail targets become links;
      // anything else degrades to the link TEXT, unclickable, so the URL cannot be
      // armed by a click either.
      const href = (labelled ? labelled[2] : token).trim()
      if (!/^(https?:|mailto:)/i.test(href)) {
        host.appendChild(document.createTextNode(labelled ? labelled[1] : token))
      } else {
        const link = document.createElement('a')
        link.textContent = labelled ? labelled[1] : token
        link.href = href
        link.target = '_blank'
        link.rel = 'noreferrer'
        host.appendChild(link)
      }
    }
    last = match.index + token.length
  }
  if (last < String(text).length) host.appendChild(document.createTextNode(text.slice(last)))
}

const MD_BULLET = /^(\s*)[-*+]\s+(.*)$/
const MD_ORDERED = /^(\s*)\d+[.)]\s+(.*)$/

/**
 * Markdown text → DocumentFragment (headings, lists, quotes, fenced code, inline
 * styles). Written by hand because the answers MUST read as formatted text: the
 * transcript used to show the raw `##` / `**` / ``` markers.
 */
function renderMarkdown(text) {
  const fragment = document.createDocumentFragment()
  // Normalise line endings FIRST. `.` does not match `\r` in JavaScript (it is a
  // line terminator), so every `…(.*)$` pattern silently failed on CRLF lines —
  // which meant headings/lists/fences were never recognised, and a CRLF fence line
  // was claimed by no branch at all (that mismatch is what made the loop spin).
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  let index = 0
  while (index < lines.length) {
    const line = lines[index]

    // Accept ANY info string ("```c", "```c extra", "```"): the paragraph loop below
    // only checks `/^\s*```/`, so a stricter test here left lines claimed by nobody.
    const fence = /^\s*```(.*)$/.exec(line)
    if (fence) {
      const language = (fence[1] || 'c51').trim().split(/\s+/)[0] || 'c51'
      const body = []
      index += 1
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index])) {
        body.push(lines[index])
        index += 1
      }
      index += 1
      const block = document.createElement('div')
      block.className = 'code-block'
      const copy = document.createElement('button')
      copy.type = 'button'
      copy.className = 'code-copy tiny'
      copy.textContent = t('复制')
      copy.title = t('复制这段代码')
      const pre = document.createElement('pre')
      const code = document.createElement('code')
      // Render what would actually be written: drop a FILE: marker that the model
      // put inside the fence (it is a target, not code).
      const shown = /^(c|c51|cpp|h|hpp|inc|s|a51)$/i.test(language) ? splitFileMarker(body.join('\n')).code : body.join('\n')
      code.textContent = shown
      pre.appendChild(code)
      block.append(copy, pre)
      fragment.appendChild(block)
      copy.onclick = async () => {
        try {
          await copyText(shown)
          copy.textContent = t('已复制')
        } catch {
          copy.textContent = t('复制失败')
        }
        setTimeout(() => { copy.textContent = t('复制') }, 1200)
      }
      // Colour it with the editor's own tokenizer when available (best effort).
      if (state.monaco?.editor?.colorize) {
        state.monaco.editor
          .colorize(code.textContent, language, { tabSize: 4 })
          .then((html) => {
            pre.innerHTML = html
          })
          .catch(() => {})
      }
      continue
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      // Kept small on purpose: these live inside a chat bubble, not a document.
      const node = document.createElement(`h${Math.min(6, heading[1].length + 2)}`)
      renderInline(node, heading[2].trim())
      fragment.appendChild(node)
      index += 1
      continue
    }

    if (/^\s*>\s?/.test(line)) {
      const quote = document.createElement('blockquote')
      while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
        renderInline(quote, lines[index].replace(/^\s*>\s?/, ''))
        quote.appendChild(document.createElement('br'))
        index += 1
      }
      fragment.appendChild(quote)
      continue
    }

    if (MD_BULLET.test(line) || MD_ORDERED.test(line)) {
      const ordered = MD_ORDERED.test(line) && !MD_BULLET.test(line)
      const matcher = ordered ? MD_ORDERED : MD_BULLET
      const list = document.createElement(ordered ? 'ol' : 'ul')
      while (index < lines.length && matcher.test(lines[index])) {
        const [, indent, content] = matcher.exec(lines[index])
        const item = document.createElement('li')
        // Keep the nesting the model wrote, without a full list parser.
        item.style.marginLeft = `${Math.min(3, Math.floor(indent.length / 2)) * 14}px`
        renderInline(item, content)
        list.appendChild(item)
        index += 1
      }
      fragment.appendChild(list)
      continue
    }

    if (!line.trim()) {
      index += 1
      continue
    }

    const paragraph = document.createElement('p')
    // IMPORTANT: these predicates must match the branch guards above EXACTLY. When
    // they disagreed, a line was claimed by neither side: the paragraph loop refused
    // to consume it, `index` never advanced, and the outer loop spun forever,
    // appending an empty <p> every turn until the renderer ran out of memory and the
    // page froze. `verify/md-unit.mjs` (child process + watchdog) is what caught it.
    const isBlockStart = (value) =>
      /^\s*```/.test(value) ||
      /^#{1,6}\s+/.test(value) ||
      /^\s*>\s?/.test(value) ||
      MD_BULLET.test(value) ||
      MD_ORDERED.test(value)
    while (index < lines.length && lines[index].trim() && !isBlockStart(lines[index])) {
      if (paragraph.childNodes.length) paragraph.appendChild(document.createElement('br'))
      renderInline(paragraph, lines[index])
      index += 1
    }
    if (!paragraph.childNodes.length) {
      // Belt and braces: the outer loop must always make progress.
      index += 1
      continue
    }
    fragment.appendChild(paragraph)
  }
  return fragment
}

/** The "provider cut the answer" notice, shared by the streaming and plain paths. */
function truncationNote() {
  const note = document.createElement('div')
  note.className = 'md-note'
  const cap = state.ai?.maxTokens
  note.textContent = cap
    ? t('⚠ 回答到提供方的长度上限被截断了（本次最多 {cap} 个词元；可在"设置 → AI 后端"里调大"聊天最多生成"）', { cap })
    : t('⚠ 回答被提供方按自身的长度上限截断了（本地没有设词元上限；可把"输出字符上限"调大，或检查模型的最大输出）')
  return note
}

/** The character budget is the app's own runaway guard — say exactly where it stopped. */
function charLimitNote({ limit = 0, chars = 0 } = {}) {
  const note = document.createElement('div')
  note.className = 'md-note'
  note.textContent = t('⏹ 已达到输出字符上限（{chars} / {limit} 字，思考与正文合计），已强制结束并断开上游。可在「设置 → AI 后端 → 输出字符上限」调大，或设为 0 不限。', { chars, limit })
  return note
}

/** Collapsible "思考过程" block: created on the first reasoning chunk, updated live. */
function ensureThinkBlock(box) {
  if (box.thinkEl) return box
  const details = document.createElement('details')
  details.className = 'think'
  details.open = true
  const summary = document.createElement('summary')
  const pre = document.createElement('pre')
  details.append(summary, pre)
  box.insertBefore(details, box.bodyEl)
  box.thinkEl = details
  box.thinkSummary = summary
  box.thinkPre = pre
  return box
}

function setThinkText(box, text) {
  ensureThinkBlock(box)
  box.thinkPre.textContent = text
  box.thinkSummary.textContent = t('思考过程（{chars} 字，点击展开/收起）', { chars: text.length })
}

/**
 * Explain an AI bubble that ended up with no text at all.
 *
 * Thinking models stream the chain of thought in a field of its own and put the
 * answer in `content`. When reasoning eats the whole output budget, `content` is
 * empty and `finish_reason` is "length" — the reply used to look like a silent
 * blank. We still have the reasoning, so show it and name the cause.
 */
function emptyReplyNote({ reasoning = '', finishReason = '', usage = null, maxTokens = 0 } = {}) {
  const note = document.createElement('div')
  note.className = 'md-note'
  if (reasoning) {
    const completion = Number(usage?.completion_tokens ?? 0)
    const capText = maxTokens > 0 ? t('本次词元上限 {value}', { value: maxTokens }) : t('本次没有设词元上限（0 = 不限）')
    note.textContent = t(
      '上游只返回了思考过程，没有正文（思考 {chars} 字{completion}{finish}）。{cap}；如果词元也不限，那就是提供方/网关只回了 reasoning_content，或模型输出被上游截断——可把「输出字符上限」调大后重试。',
      {
        chars: reasoning.length,
        completion: completion ? t('，上游报告生成 {count} 个词元', { count: completion }) : '',
        finish: finishReason ? `，finish_reason=${finishReason}` : '',
        cap: capText,
      },
    )
  } else {
    note.textContent = t(
      '上游返回了空回复（HTTP 200，但 content 为空{finish}）。检查：该模型是否支持 /chat/completions；网关是否把正文放进了 reasoning_content；或输出上限太小。',
      { finish: finishReason ? `，finish_reason=${finishReason}` : '' },
    )
  }
  return note
}

function appendMessage(kind, title, text) {
  const box = document.createElement('div')
  box.className = `msg ${kind}`
  const meta = document.createElement('div')
  meta.className = 'meta'
  meta.textContent = title
  const body = document.createElement('div')
  // Only the AI's answers are markdown; everything else stays literal text.
  const markdown = kind === 'ai'
  if (markdown) {
    body.className = 'md'
    body.appendChild(renderMarkdown(text))
  } else {
    body.textContent = text
  }
  box.append(meta, body)
  box.bodyEl = body // streaming keeps re-rendering here
  box.setBody = (value) => {
    body.textContent = ''
    if (markdown) body.appendChild(renderMarkdown(value))
    else body.textContent = value
  }
  $('transcript').appendChild(box)
  $('transcript').scrollTop = $('transcript').scrollHeight
  return box
}

/**
 * Per-frame renderer for a streaming markdown bubble.
 *
 * The old code called `setBody(full)` every 120ms, i.e. re-parsed the WHOLE answer
 * and rebuilt every node each frame. Once an answer reached a few thousand chars the
 * second half of the stream spent every frame rebuilding DOM that had already been
 * there — the transcript crawled — and swapping the nodes threw away the user's
 * text selection and inner scroll position.
 *
 * `stream-blocks.mjs` cuts the text at the last blank line that is NOT inside an open
 * ``` fence. Everything before that cut is final (it can only grow), so it is
 * rendered once into `.md-stable` and only appended to. The remainder is rebuilt in
 * `.md-tail` per frame, which makes the per-frame cost follow the length of the last
 * block instead of the length of the answer.
 *
 * `full` is the only input: a shorter or rewritten text (the `done` frame carries the
 * server's final text) restarts the stable half instead of appending a stale prefix.
 * The final whole-text render is still `box.setBody(full)` — that is what keeps the
 * end-of-answer notes and the final layout exactly as before.
 */
function createStreamRenderer(box) {
  let renderedStable = ''
  let hosts = null
  const ensureHosts = () => {
    // `hosts` can be dropped by box.setBody (error text, final render): rebuild then.
    if (hosts && hosts.tail.parentNode === box.bodyEl) return hosts
    box.bodyEl.textContent = ''
    const stable = document.createElement('div')
    stable.className = 'md-stable'
    const tail = document.createElement('div')
    tail.className = 'md-tail'
    box.bodyEl.append(stable, tail)
    renderedStable = ''
    hosts = { stable, tail }
    return hosts
  }
  return (full) => {
    const split = window.__streamBlocks?.splitStreamBlocks
    if (typeof split !== 'function') {
      // The splitter is a deferred module and may simply never arrive: fall back to
      // the old whole-text path rather than leaving the answer blank.
      box.setBody(full)
      return
    }
    const { stable, tail } = split(full)
    const target = ensureHosts()
    if (stable !== renderedStable) {
      if (stable.startsWith(renderedStable)) {
        target.stable.appendChild(renderMarkdown(stable.slice(renderedStable.length)))
      } else {
        target.stable.textContent = ''
        target.stable.appendChild(renderMarkdown(stable))
      }
      renderedStable = stable
    }
    target.tail.textContent = ''
    target.tail.appendChild(renderMarkdown(tail))
  }
}

/** Clipboard API with a fallback for desktop shells that deny permission. */
async function copyText(text) {
  const value = String(text ?? '')
  if (!value) throw new Error(t('没有可复制的内容'))
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(value)
  const helper = document.createElement('textarea')
  helper.value = value
  helper.style.position = 'fixed'
  helper.style.opacity = '0'
  document.body.appendChild(helper)
  helper.select()
  const copied = document.execCommand?.('copy')
  helper.remove()
  if (!copied) throw new Error(t('剪贴板不可用'))
}

/** Abort only the current chat; completion requests have their own cancellation. */
function stopChat() {
  if (!state.chatAbort) return
  state.chatAbort.abort()
}

function resetChatButtons() {
  $('btn-stop-chat').disabled = true
  $('btn-send').disabled = false
  $('btn-send').textContent = t('发送')
}

function clearChat() {
  if (state.chatAbort && !confirm(t('正在生成回复，确定清空并停止吗？'))) return
  chatHistoryGeneration += 1
  stopChat()
  state.chatAbort = null
  resetChatButtons()
  $('transcript').textContent = ''
  state.lastReply = ''
  $('btn-apply').disabled = true
  closeDiff()
  post('/api/chat/history/clear', {}).catch(() => {})
}

/** Restore the selected project's text-only conversation from the host. */
async function loadChatHistory(project) {
  const generation = ++chatHistoryGeneration
  if (state.chatAbort) stopChat()
  state.chatAbort = null
  resetChatButtons()
  $('transcript').textContent = ''
  state.lastReply = ''
  $('btn-apply').disabled = true
  closeDiff()
  const data = await api(`/api/chat/history?project=${encodeURIComponent(project ?? '')}`).catch(() => null)
  // Switching projects twice must not let a slow first request paint project A's
  // conversation into project B's panel.
  if (generation !== chatHistoryGeneration || (state.settings.project ?? '') !== (project ?? '')) return
  for (const message of data?.messages ?? []) {
    if (message.role === 'user') appendMessage('user', t('我'), message.content)
    else if (message.role === 'assistant' && message.content) {
      appendMessage('ai', t('AI · 历史记录'), message.content)
      state.lastReply = message.content
    }
  }
  $('btn-apply').disabled = !extractCodeBlock(state.lastReply)
}

/** Show which AI backend the panel will use. */
function renderAiChip(ai) {
  const chip = $('ai-chip')
  if (!ai) {
    chip.textContent = '—'
    return
  }
  chip.textContent =
    ai.mode === 'openai'
      ? `${ai.model || t('(未设模型)')} @ ${ai.baseURL}${ai.apiKeySet ? ' 🔑' : ` ${t('(无密钥)')}`}`
      : t('本机 DSH headless')
  chip.title = ai.mode === 'openai' ? t('OpenAI 兼容接口') : t('dsh --profile headless（一次性）')
}

/* ---------- chat-side model + reasoning picker ---------- */

/** How the four catalogue ids read in the UI. */
const EFFORT_TEXT = () => ({ off: t('默认'), low: 'Low', high: 'High', max: 'Max' })

/** The model the chat footer button currently points at. */
function chatModelEntry() {
  const list = state.chatModels ?? []
  return list.find((entry) => entry.id === state.chatModelId) ?? list[0]
}

/** The footer chip: active model + reasoning level, like the harness's own picker. */
function renderChatModelChip() {
  const button = $('btn-model-picker')
  if (!button) return
  const entry = chatModelEntry()
  button.textContent = entry
    ? `${entry.label || entry.model || t('未命名模型')} · ${EFFORT_TEXT()[entry.reasoningEffort] ?? t('默认')}`
    : t('模型')
  button.title = entry
    ? [entry.baseURL, entry.model, entry.contextWindow ? t('上下文 {value}', { value: entry.contextWindow }) : '', t('点击切换模型与推理等级')].filter(Boolean).join('\n')
    : t('在设置 → AI 后端里添加模型')
}

function closeChatModelMenu() {
  $('model-menu').classList.add('hidden')
}

function modelMenuGroup(text) {
  const group = document.createElement('div')
  group.className = 'group'
  group.textContent = text
  return group
}

function modelMenuItem({ text, meta, active, onPick }) {
  const item = document.createElement('div')
  item.className = `item${active ? ' on' : ''}`
  const label = document.createElement('span')
  label.textContent = `${active ? '✓ ' : ''}${text}`
  item.appendChild(label)
  if (meta) {
    const side = document.createElement('span')
    side.className = 'meta'
    side.textContent = meta
    item.appendChild(side)
  }
  item.onclick = (event) => {
    event.stopPropagation()
    onPick()
  }
  return item
}

/** Build and place the popover ABOVE the button (flip down when there is no room). */
function openChatModelMenu() {
  const menu = $('model-menu')
  const button = $('btn-model-picker')
  const entry = chatModelEntry()
  menu.textContent = ''
  menu.appendChild(modelMenuGroup(t('模型')))
  if (!(state.chatModels ?? []).length) menu.appendChild(modelMenuGroup(t('（还没有模型：设置 → AI 后端 → 添加）')))
  for (const model of state.chatModels ?? []) {
    menu.appendChild(
      modelMenuItem({
        text: model.label || model.model || t('未命名模型'),
        meta: model.label ? model.model : '',
        active: model.id === state.chatModelId,
        onPick: () => pickChatModel(model.id),
      }),
    )
  }
  menu.appendChild(modelMenuGroup(t('推理等级')))
  for (const effort of ['off', 'low', 'high', 'max']) {
    menu.appendChild(
      modelMenuItem({
        text: EFFORT_TEXT()[effort],
        meta: effort === 'off' ? t('不发送') : effort === 'max' ? t('按 high 发送') : '',
        active: (entry?.reasoningEffort ?? 'off') === effort,
        onPick: () => pickChatEffort(effort),
      }),
    )
  }
  menu.classList.remove('hidden')
  const rect = button.getBoundingClientRect()
  const height = menu.offsetHeight
  const top = rect.top - height - 6 >= 8 ? rect.top - height - 6 : rect.bottom + 6
  menu.style.left = `${Math.max(8, Math.min(rect.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8))}px`
  menu.style.top = `${top}px`
}

/** Apply a `/api/models/select` answer to every surface that shows the model. */
function applyChatModelState(data) {
  if (data.models) {
    state.chatModels = data.models
    state.settings.models = data.models
  }
  if (data.activeModelId) {
    state.chatModelId = data.activeModelId
    state.settings.activeModelId = data.activeModelId
  }
  if (data.ai) {
    state.ai = data.ai
    renderAiChip(data.ai)
  }
  renderChatModelChip()
}

async function pickChatModel(id) {
  const data = await post('/api/models/select', { id }).catch((error) => ({ error: error.message }))
  if (data.error) {
    appendMessage('err', t('切换模型'), data.error)
    return
  }
  applyChatModelState(data)
  closeChatModelMenu()
  appendMessage('ai', t('已切换模型'), (data.models ?? []).find((entry) => entry.id === id)?.model ?? id)
}

async function pickChatEffort(effort) {
  const entry = chatModelEntry()
  if (!entry) return
  const data = await post('/api/models/select', { id: entry.id, reasoningEffort: effort }).catch((error) => ({ error: error.message }))
  if (data.error) {
    appendMessage('err', t('切换推理等级'), data.error)
    return
  }
  applyChatModelState(data)
  closeChatModelMenu()
}

/* ---------- inline image attachments ---------- */

/** Limits borrowed from the reference adapter's image policy (inline-data-URL form). */
const IMAGE_MAX_EDGE = 1600 // px on the long side, before upload
const IMAGE_MAX_BYTES = 2 * 1024 * 1024 // per image, after recompression
const IMAGE_MAX_COUNT = 4

/** Downscale + recompress ONE file into a data URL that is small enough to inline. */
async function prepareImage(file) {
  const bitmap = await createImageBitmap(file)
  const scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(bitmap.width, bitmap.height))
  const width = Math.max(1, Math.round(bitmap.width * scale))
  const height = Math.max(1, Math.round(bitmap.height * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height)
  bitmap.close?.()
  // Transparent sources keep WebP, everything else is cheaper as JPEG. Walk the
  // quality ladder until it fits — the same idea as the reference adapter's
  // WebP/JPEG choice and 85/75/60 steps.
  const keepAlpha = /png|webp|gif/i.test(file.type)
  let dataUrl = ''
  for (const quality of [0.85, 0.75, 0.6]) {
    dataUrl = canvas.toDataURL(keepAlpha ? 'image/webp' : 'image/jpeg', quality)
    if (dataUrl.length * 0.75 <= IMAGE_MAX_BYTES) break
  }
  const mime = dataUrl.slice(5, dataUrl.indexOf(';'))
  return {
    id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: file.name || t('粘贴的图片'),
    mime,
    width,
    height,
    dataUrl,
    bytes: Math.round(dataUrl.length * 0.75),
  }
}

async function addChatImages(files) {
  const list = [...files].filter((file) => /^image\//i.test(file.type))
  if (!list.length) return
  const room = IMAGE_MAX_COUNT - state.chatImages.length
  if (room <= 0) {
    appendMessage('err', t('图片'), t('一次最多 {count} 张图片', { count: IMAGE_MAX_COUNT }))
    return
  }
  const added = []
  for (const file of list.slice(0, room)) {
    const prepared = await prepareImage(file).catch(() => undefined)
    if (prepared) added.push(prepared)
  }
  if (!added.length) {
    appendMessage('err', t('图片'), t('这张图读不出来（格式不支持或文件损坏）'))
    return
  }
  state.chatImages = [...state.chatImages, ...added]
  renderChatImages()
}

function renderChatImages() {
  const host = $('chat-images')
  if (!host) return
  host.textContent = ''
  host.classList.toggle('hidden', !state.chatImages.length)
  for (const image of state.chatImages) {
    const chip = document.createElement('div')
    chip.className = 'chip-img'
    chip.title = `${image.name} · ${image.width}×${image.height} · ${Math.round(image.bytes / 1024)} KB`
    const thumb = document.createElement('img')
    thumb.src = image.dataUrl
    thumb.alt = image.name
    const label = document.createElement('span')
    label.textContent = `${image.name.length > 14 ? `${image.name.slice(0, 12)}…` : image.name} ${image.width}×${image.height}`
    const remove = document.createElement('button')
    remove.textContent = '×'
    remove.title = t('移除这张图片')
    remove.onclick = () => {
      state.chatImages = state.chatImages.filter((item) => item.id !== image.id)
      renderChatImages()
    }
    chip.append(thumb, label, remove)
    host.appendChild(chip)
  }
  // The catalogue flag is advisory: warn, never block (gateways lie about it).
  if (state.chatImages.length && chatModelEntry()?.supportsImages !== true) {
    const warn = document.createElement('div')
    warn.className = 'chip-img warn'
    warn.textContent = t('当前模型未标注支持图片；如果上游报错，请在设置里换成视觉模型')
    host.appendChild(warn)
  }
}

/* ---------- project + file operations (R1 Multi-Tab) ---------- */

const TABS_STORE_KEY = 'fixpoint.tabs.v1'

function normPathKey(path) {
  return String(path ?? '').trim().replace(/\\/g, '/').toLowerCase()
}

function findTab(path) {
  const key = normPathKey(path)
  if (!key) return null
  return state.tabs.find((tab) => normPathKey(tab.path) === key) ?? null
}

function activeTab() {
  return findTab(state.activeTabPath)
}

function loadProjectTabsStore() {
  try {
    const raw = localStorage.getItem(TABS_STORE_KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function saveProjectTabs(projectPath = state.settings?.project) {
  const key = normPathKey(projectPath)
  if (!key) return
  try {
    const store = loadProjectTabsStore()
    store[key] = {
      openPaths: state.tabs.map((tab) => tab.path),
      activePath: state.activeTabPath || '',
    }
    localStorage.setItem(TABS_STORE_KEY, JSON.stringify(store))
  } catch {
    // ignore storage failures
  }
}

function saveTabSnapshot() {
  const tab = activeTab()
  if (!tab) return
  if (state.editor) {
    tab.text = state.editor.getValue()
    tab.dirty = tab.text !== tab.savedText
    if (typeof state.editor.saveViewState === 'function') {
      tab.viewState = state.editor.saveViewState()
    }
    if (typeof state.editor.getPosition === 'function') {
      const pos = state.editor.getPosition()
      if (pos) tab.cursor = pos
    }
    if (typeof state.editor.getScrollTop === 'function') {
      tab.scrollTop = state.editor.getScrollTop()
    }
  }
  tab.mtimeMs = syncState.fileMtime ?? tab.mtimeMs ?? 0
  tab.conflict = Boolean(syncState.conflict)
}

function activateTab(path) {
  const tab = findTab(path)
  if (!tab) return null
  if (state.activeTabPath && normPathKey(state.activeTabPath) !== normPathKey(tab.path)) {
    saveTabSnapshot()
  }
  state.activeTabPath = tab.path
  state.current = { name: tab.name, path: tab.path, text: tab.savedText }
  closeDiff()
  state.dirty = Boolean(tab.dirty)
  syncState.fileMtime = tab.mtimeMs ?? 0
  syncState.conflict = Boolean(tab.conflict)
  if (state.editor) {
    const model = state.editor.getModel?.()
    if (model && state.monaco?.editor?.setModelLanguage) {
      state.monaco.editor.setModelLanguage(model, 'c51')
    }
    if (model && typeof model.setValue === 'function') {
      model.setValue(tab.text)
    } else if (typeof state.editor.setValue === 'function') {
      state.editor.setValue(tab.text)
    }
    if (tab.viewState && typeof state.editor.restoreViewState === 'function') {
      state.editor.restoreViewState(tab.viewState)
    } else {
      if (tab.cursor && typeof state.editor.setPosition === 'function') {
        state.editor.setPosition(tab.cursor)
      }
      if (Number.isFinite(tab.scrollTop) && typeof state.editor.setScrollTop === 'function') {
        state.editor.setScrollTop(tab.scrollTop)
      }
    }
  }
  renderTree()
  renderFileChip()
  renderEditorDebugDecorations()
  saveProjectTabs()
  return tab
}

function closeTab(path = state.activeTabPath, { force = false } = {}) {
  const key = normPathKey(path)
  const index = state.tabs.findIndex((tab) => normPathKey(tab.path) === key)
  if (index < 0) {
    if (!state.current) return false
    if (!force && state.dirty && !confirm(t('{name} 还有没保存的修改，确定要关掉吗？', { name: state.current.name }))) {
      return false
    }
    state.current = null
    state.activeTabPath = null
    state.dirty = false
    if (state.editor) state.editor.setValue('')
    renderTree()
    renderFileChip()
    renderEditorDebugDecorations()
    return true
  }
  const tab = state.tabs[index]
  if (normPathKey(state.activeTabPath) === key) saveTabSnapshot()
  if (!force && tab.dirty && !confirm(t('{name} 还有没保存的修改，确定要关掉吗？', { name: tab.name }))) {
    return false
  }
  state.tabs.splice(index, 1)
  if (state.diffTarget && normPathKey(state.diffTarget) === key) closeDiff()
  if (normPathKey(state.activeTabPath) === key) {
    if (state.tabs.length > 0) {
      const next = state.tabs[Math.min(index, state.tabs.length - 1)]
      state.activeTabPath = null
      activateTab(next.path)
    } else {
      state.activeTabPath = null
      state.current = null
      state.dirty = false
      syncState.fileMtime = 0
      syncState.conflict = false
      if (state.editor) state.editor.setValue('')
      renderTree()
      renderFileChip()
      renderEditorDebugDecorations()
    }
  } else {
    renderFileChip()
  }
  saveProjectTabs()
  return true
}

async function loadProject(project, { keepFile = false } = {}) {
  const target = project || state.settings.project
  if (!target) return false
  const prevProject = state.info ? state.settings.project : ''
  const projectChanged = !state.info || normPathKey(prevProject) !== normPathKey(target)
  if (state.info && projectChanged) {
    saveTabSnapshot()
    const hasDirty = state.tabs.some((tab) => tab.dirty) || state.dirty
    if (hasDirty && !confirm(t('当前工程有未保存的标签页，确定要切换工程并放弃未保存修改吗？'))) {
      return false
    }
    saveProjectTabs(prevProject)
    state.tabs = []
    state.activeTabPath = null
    state.current = null
    state.dirty = false
    syncState.fileMtime = 0
    syncState.conflict = false
    state.debugPc = null
    if (state.editor) state.editor.setValue('')
    renderFileChip()
    renderEditorDebugDecorations()
  }
  const data = await api(`/api/project?project=${encodeURIComponent(target)}`)
  if (data.error) {
    appendMessage('err', t('工程'), data.error)
    return false
  }
  state.settings.project = target
  state.info = data.info
  state.sources = data.sources
  state.hex = data.hex
  state.tree = data.tree
  state.readRoots = data.readRoots ?? []
  // The symbol index is best-effort: if it fails, word-based completion still works.
  state.symbols = await api(`/api/symbols?project=${encodeURIComponent(target)}`).catch(() => null)
  renderChips()
  renderSymbolChip()
  renderTree()
  await loadSkills()
  if (projectChanged) await loadChatHistory(target)
  const firstSource =
    data.sources.declared.find((n) => /\.c$/i.test(n)) || data.sources.declared[0] || data.sources.onDisk[0]
  // `keepFile` is for refreshes triggered by an external change: reopening the
  // first source would yank the file the user is actually editing.
  if (!keepFile) {
    let restored = false
    if (projectChanged || state.tabs.length === 0) {
      const saved = loadProjectTabsStore()[normPathKey(target)]
      if (saved && Array.isArray(saved.openPaths) && saved.openPaths.length > 0) {
        for (const openPath of saved.openPaths) {
          const opened = await openFileByPath(openPath, { silent: true })
          if (opened) restored = true
        }
        if (restored && saved.activePath && findTab(saved.activePath)) {
          activateTab(saved.activePath)
        }
      }
    }
    if (!restored && firstSource && !state.current) {
      await openFile(firstSource)
    }
  }
  return true
}

/** Open one absolute path (a project source, or a header under an include root). */
async function openFileByPath(path, { forceReload = false, silent = false } = {}) {
  const existing = findTab(path)
  if (existing && !forceReload) {
    activateTab(existing.path)
    return { ok: true, path: existing.path, text: existing.text, mtimeMs: existing.mtimeMs, cached: true }
  }
  const data = await api(
    `/api/file?project=${encodeURIComponent(state.settings.project)}&path=${encodeURIComponent(path)}`,
  )
  if (data.error) {
    if (!silent) appendMessage('err', t('打开文件'), `${path}\n${data.error}`)
    return undefined
  }
  if (state.activeTabPath && normPathKey(state.activeTabPath) !== normPathKey(data.path)) {
    saveTabSnapshot()
  }
  let tab = findTab(data.path)
  if (tab) {
    tab.name = baseName(data.path)
    tab.path = data.path
    tab.savedText = data.text
    tab.text = data.text
    tab.dirty = false
    tab.mtimeMs = data.mtimeMs ?? 0
    tab.conflict = false
  } else {
    tab = {
      path: data.path,
      name: baseName(data.path),
      savedText: data.text,
      text: data.text,
      dirty: false,
      mtimeMs: data.mtimeMs ?? 0,
      conflict: false,
      viewState: null,
      cursor: { lineNumber: 1, column: 1 },
      scrollTop: 0,
    }
    state.tabs.push(tab)
  }
  state.activeTabPath = null
  activateTab(tab.path)
  return data
}

/** Open a project-relative file name. */
function openFile(name) {
  return openFileByPath(absPath(name))
}

async function saveCurrent() {
  if (!state.current || !state.editor) return
  const text = state.editor.getValue()
  const data = await post('/api/file', {
    project: state.settings.project,
    path: state.current.path,
    text,
  })
  if (data.error) {
    appendMessage('err', t('保存失败'), data.error)
    return
  }
  state.current.text = text
  state.dirty = false
  if (data.mtimeMs) syncState.fileMtime = data.mtimeMs
  syncState.conflict = false
  const tab = activeTab()
  if (tab) {
    tab.savedText = text
    tab.text = text
    tab.dirty = false
    if (data.mtimeMs) tab.mtimeMs = data.mtimeMs
    tab.conflict = false
  }
  renderFileChip()
  appendMessage(
    'ai',
    t('已保存 {name}', { name: baseName(data.path) }),
    `${t('{bytes} 字节', { bytes: data.bytes })} · ${encodingNote(data.bomFree)}${backupNote(data)}`,
  )
}

function startBuildProgress(button, label) {
  if (buildPollTimer) return
  const generation = ++buildPollGeneration
  buildPollTimer = -1 // reserved while the first request is in flight
  const poll = async () => {
    const data = await api('/api/build/status').catch(() => null)
    // A stopped or superseded poll must never schedule another timer.
    if (generation !== buildPollGeneration) return
    if (data) {
      button.textContent = data.active || !data.queued
        ? t('{label}中…', { label })
        : t('排队中（{count}）…', { count: data.queued })
      button.title = data.current ? `${t(data.current.kind === 'workspace' ? '工作区' : '工程')}：${data.current.project}` : ''
    }
    // Schedule only after the previous request settles: no overlapping polls,
    // no out-of-order status updates, and no timer leak after a network error.
    buildPollTimer = setTimeout(poll, 600)
  }
  poll()
}

function stopBuildProgress() {
  buildPollGeneration += 1
  if (buildPollTimer) clearTimeout(buildPollTimer)
  buildPollTimer = 0
}

async function build(mode) {
  const button = $('btn-build')
  button.disabled = true
  button.textContent = t('编译中…')
  startBuildProgress(button, t('编译'))
  try {
    const data = await post('/api/build', { project: state.settings.project, mode })
    state.lastBuild = data
    if (data.error) {
      appendMessage('err', t('编译失败'), data.error)
    } else {
      state.hex = data.hex || state.hex
      renderChips()
      renderProblems()
      const value = data.value
      appendMessage(
        value.errorCount ? 'err' : 'ai',
        t('编译 {mode} → {status} (ERRORLEVEL {code})', { mode: value.mode, status: value.status, code: value.exitCode }),
        [
          value.programSize,
          value.summary,
          value.translated.length ? `translated: ${value.translated.join(', ')}` : '',
          t('{errors} 错误 / {warnings} 警告', { errors: value.errorCount, warnings: value.warningCount }),
        ]
          .filter(Boolean)
          .join('\n'),
      )
    }
  } catch (error) {
    appendMessage('err', t('编译异常'), error.message)
  } finally {
    stopBuildProgress()
    button.disabled = false
    button.innerHTML = `${t('编译')} <kbd>F7</kbd>`
    button.title = ''
  }
}

/* ---------- STC ISP flashing (the ONLY entry point is the 烧录 button) ---------- */

/** Fill one <select> from a list of {value,text}, keeping `selected` if still present. */
function fillSelect(select, items, selected) {
  if (!select) return
  const keep = selected ?? select.value
  select.textContent = ''
  for (const item of items) {
    const option = document.createElement('option')
    option.value = String(item.value)
    option.textContent = String(item.text ?? item.value)
    select.appendChild(option)
  }
  if (keep && [...select.options].some((option) => option.value === String(keep))) select.value = String(keep)
}

function flashLog(text) {
  const box = $('flash-log')
  if (!box) return
  const now = new Date().toLocaleTimeString(globalThis.FixpointI18n?.language === 'en' ? 'en-GB' : 'zh-CN', { hour12: false })
  box.textContent += `[${now}] ${text}\n`
  box.scrollTop = box.scrollHeight
}

function flashProgress(percent, detail) {
  const value = Math.max(0, Math.min(100, Number(percent) || 0))
  $('flash-bar-fill').style.width = `${value}%`
  $('flash-percent').textContent = `${value}%${detail ? ` · ${detail}` : ''}`
}

function flashStartUi(running) {
  $('btn-flash-start').disabled = running
  $('btn-flash-cancel').disabled = !running
  $('btn-flash-start').textContent = running ? t('烧录中…') : t('开始烧录')
}

let flashModeBaudEdited = false

function setFlashFieldVisible(id, visible) {
  const el = $(id)
  if (!el) return
  el.classList.toggle('hidden', !visible)
  el.style.display = visible ? '' : 'none'
}

function ensureFlashBaudOptions(bauds) {
  const select = $('flash-baud')
  if (!select) return
  const existing = new Set([...select.options].map((option) => option.value))
  for (const baud of bauds) {
    const val = String(baud)
    if (existing.has(val)) continue
    const option = document.createElement('option')
    option.value = val
    option.textContent = val
    select.appendChild(option)
    existing.add(val)
  }
}

function updateFlashModalForMode() {
  const mode = $('flash-mode')?.value || 'stc-native'
  const transport = $('flash-transport')?.value || 'usb'
  const isSwd = mode === 'stm32-swd'
  const isWch = mode === 'wch'
  const isEsp = mode === 'esp'
  const isAvr = mode === 'avr'
  const isStm32Isp = mode === 'stm32-isp'
  const isStcNative = mode === 'stc-native'
  const isC51 = mode === 'c51'
  const showSerial = !isSwd && (!isWch || transport === 'serial')

  setFlashFieldVisible('flash-probe-field', isSwd)
  setFlashFieldVisible('flash-transport-field', isWch)
  setFlashFieldVisible('flash-address-field', isSwd || isEsp)
  setFlashFieldVisible('flash-port-field', showSerial)
  setFlashFieldVisible('btn-flash-ports', showSerial)
  setFlashFieldVisible('flash-baud-field', showSerial)
  setFlashFieldVisible('flash-protocol-field', isStcNative)
  setFlashFieldVisible('flash-autoreset-field', isStcNative)

  const addrInput = $('flash-address')
  if (addrInput) {
    addrInput.placeholder = isEsp ? '0x0 (App 常用 0x10000)' : '0x08000000'
  }

  if (showSerial) {
    const baudSelect = $('flash-baud')
    if (isEsp) {
      ensureFlashBaudOptions([57600, 115200, 230400, 460800, 921600])
      if (!flashModeBaudEdited && baudSelect && [...baudSelect.options].some((o) => o.value === '460800')) {
        baudSelect.value = '460800'
      }
    } else if (isAvr || isWch || isStm32Isp || isC51) {
      ensureFlashBaudOptions([9600, 19200, 38400, 57600, 115200])
      if (!flashModeBaudEdited && baudSelect && [...baudSelect.options].some((o) => o.value === '115200')) {
        baudSelect.value = '115200'
      }
    } else if (isStcNative) {
      const rememberedBaud = state.flashStatus?.flash?.baud ?? 115200
      if (!flashModeBaudEdited && baudSelect && rememberedBaud && [...baudSelect.options].some((o) => o.value === String(rememberedBaud))) {
        baudSelect.value = String(rememberedBaud)
      }
    }
  }

  const tip = $('flash-tip')
  if (tip) {
    if (isSwd) {
      tip.innerHTML = 'STM32 SWD 模式：请仅连接 <b>3.3V SWDIO / SWCLK / GND</b>（无需选择 COM 口）；烧录基址留空默认 <code>0x08000000</code>。'
    } else if (isWch) {
      tip.innerHTML = transport === 'serial'
        ? '沁恒 WCH (CH32 / CH5xx) 串口 ISP：上电前请按住 <b>BOOT</b> 键进入 Bootloader，仅使用 <b>3.3V</b> TX/RX 接线，默认波特率 <code>115200</code>。'
        : '沁恒 WCH (CH32 / CH5xx) USB ISP 直连：上电前请按住 <b>BOOT</b> 键（或短接 BOOT 引脚）再接入 USB，无需选择 COM 口。'
    } else if (isEsp) {
      tip.innerHTML = 'ESP32 / ESP8266 模式：仅支持 <b>3.3V 电平</b>（严禁 5V 直连）；若未自动进入下载模式，请按住 <b>BOOT</b> 再短按 <b>EN/RST</b>，默认波特率 <code>460800</code>。'
    } else if (isAvr) {
      tip.innerHTML = 'AVR / Arduino 模式：请确认开发板供电电压（3.3V / 5V）匹配，默认波特率 <code>115200</code>（老款 Arduino Nano Bootloader 请选择 <code>57600</code>）。'
    } else if (isStm32Isp) {
      tip.innerHTML = 'STM32 串口 ISP 模式：仅支持 <b>3.3V 串口</b>（严禁 5V 直连）；烧录前请将 <b>BOOT0=1</b> 并复位，烧录完成后恢复 BOOT0=0。'
    } else if (isC51) {
      tip.innerHTML = 'STC 8051 (通用 c51) 模式：点击「开始烧录」后请给单片机<b>断电再上电</b>（冷启动）以触发 ISP 握手；<b>不要把 5V 串口直连 3.3V 芯片</b>。'
    } else {
      tip.innerHTML = '点击「开始烧录」后，请给单片机<b>断电再上电</b>（冷启动）以触发 ISP 握手。本功能只面向 STC / 8051；<b>不要把 5V 串口直连 3.3V 芯片</b>。'
    }
  }

  const hint = $('flash-hint')
  if (hint) {
    if (isSwd) hint.textContent = t('使用当前工程固件（或 .bin）经 pyOCD / SWD 探针烧录')
    else if (isWch) hint.textContent = t('使用当前工程固件经 wch_isp（USB / 串口 ISP）烧录')
    else if (isEsp) hint.textContent = t('使用当前工程固件经 esptool 串口烧录')
    else if (isAvr) hint.textContent = t('使用当前工程 hex 经 STK500 / Arduino Bootloader 烧录')
    else if (isStm32Isp) hint.textContent = t('使用当前工程固件经 STM32 UART Bootloader 烧录')
    else if (isC51) hint.textContent = t('使用当前工程的 hex；经 Universal MCU Flasher (c51) 烧录')
    else hint.textContent = t('使用当前工程的 hex；引擎来自你本机的 stcgal')
  }
}

/** GET /api/flash/status → refresh engine chip, COM list and remembered choices. */
async function refreshFlashStatus({ resetLog = false } = {}) {
  const [data, uData] = await Promise.all([
    api('/api/flash/status').catch((error) => ({ error: error.message })),
    api('/api/universal-flash/status').catch(() => null),
  ])
  if (data.error) {
    $('flash-engine').textContent = t('引擎: 检查失败')
    $('flash-engine').className = 'chip bad'
    flashLog(t('状态检查失败: {error}', { error: data.error }))
    return data
  }
  const engine = $('flash-engine')
  const uReady = uData?.linked ? ` | ${t('通用: {count}模式', { count: uData.modes?.length || 0 })}` : ''
  engine.textContent = (data.stcgal ? t('引擎: stcgal {version}', { version: data.stcgal }) : t('引擎: 未找到（设置 → 烧录）')) + uReady
  engine.className = `chip ${data.stcgal || uData?.linked ? 'ok' : 'bad'}`
  engine.title = [data.python, ...(data.tried ?? []), uData?.root ? `Universal: ${uData.root}` : ''].filter(Boolean).join('\n')
  if (uData && $('flash-universal-modules')) renderUniversalFlashModules(uData)
  fillSelect($('flash-port'), (data.ports ?? []).map((port) => ({ value: port.port, text: `${port.port} — ${port.name}` })), data.flash?.port)
  fillSelect($('flash-baud'), (data.bauds ?? []).map((baud) => ({ value: baud, text: String(baud) })), data.flash?.baud ?? 115200)
  fillSelect($('flash-protocol'), (data.protocols ?? []).map((protocol) => ({ value: protocol, text: protocol })), data.flash?.protocol ?? 'auto')
  $('flash-autoreset').checked = data.flash?.autoreset === true
  const probeSelect = $('flash-probe')
  if (probeSelect) {
    const probeItems = [{ value: '', text: t('自动检测默认探针') }]
    for (const probe of uData?.probes ?? []) {
      const value = probe?.uid || probe?.id || probe?.name || ''
      if (!value) continue
      const label = probe.name && probe.uid && probe.name !== probe.uid
        ? `${probe.name} (${probe.uid})`
        : (probe.name || probe.uid || probe.id)
      probeItems.push({ value, text: label })
    }
    fillSelect(probeSelect, probeItems)
  }
  updateFlashModalForMode()
  if (data.busy) {
    flashStartUi(true)
    $('flash-status').textContent = t('烧录任务仍在进行（关闭弹层期间不会续传日志）')
    $('flash-tip').classList.add('danger')
  } else if (resetLog) {
    flashStartUi(false)
    $('flash-status').textContent = t('准备就绪')
    $('flash-tip').classList.remove('danger')
    $('flash-log').textContent = ''
  }
  return data
}

function renderUniversalFlashModules(uData) {
  const box = $('flash-universal-modules')
  if (!box) return
  if (!uData || !uData.linked) {
    box.textContent = t('未识别到有效烧录器：{error}', {
      error: uData?.error || t('请重新选择包含 flasher-cli.js 或 Universal-MCU-Flasher.exe 的文件夹'),
    })
    return
  }
  const layoutLabel = uData.layout === 'installed' ? t('独立安装目录') : t('源码工程目录')
  const lines = [
    t('目录: {root} ({layout})', { root: uData.root, layout: layoutLabel }),
    t('独立桌面程序 (EXE): {status}', { status: uData.hasExe ? `✔ ${uData.exePath}` : t('✘ 未打包') }),
    t('识别烧录通道 ({count} 个): {modes}', {
      count: uData.modes?.length || 0,
      modes: (uData.modes || []).map((m) => `${m.mode}[${m.engine}]`).join(' · '),
    }),
    t('SWD 硬件探针: {probes}', {
      probes: uData.probes?.length ? uData.probes.map((p) => p.name).join(', ') : t('未检测到硬件探针'),
    }),
  ]
  if (uData.doctor?.tools?.length) {
    lines.push(t('底层引擎体检 ({ready}/{total}):', { ready: uData.doctor.readyCount, total: uData.doctor.totalCount }))
    for (const tool of uData.doctor.tools) {
      lines.push(`  ${tool.ok ? '✔' : '✘'} ${tool.name}: ${tool.detail}`)
    }
  }
  box.textContent = lines.join('\n')
}

async function detectUniversalFlasherModules(dir = '', { fromModal = false } = {}) {
  const targetDir = (dir || $('flash-universal-dir')?.value || '').trim()
  const qs = targetDir ? `?dir=${encodeURIComponent(targetDir)}` : ''
  const uData = await api(`/api/universal-flash/status${qs}`).catch((err) => ({ linked: false, error: err.message }))
  renderUniversalFlashModules(uData)
  if (fromModal) {
    if (uData.linked) {
      flashLog(t('✔ 已识别烧录器目录 ({layout}): {root}', {
        layout: uData.layout === 'installed' ? t('独立安装版') : t('源码版'),
        root: uData.root,
      }))
      flashLog(`  ${t('支持通道 ({count}): {modes}', {
        count: uData.modes?.length || 0,
        modes: (uData.modes || []).map((m) => m.mode).join(', '),
      })}`)
      if (uData.doctor) {
        flashLog(`  ${t('底层引擎就绪: {ready}/{total}', {
          ready: uData.doctor.readyCount,
          total: uData.doctor.totalCount,
        })}`)
      }
    } else {
      flashLog(t('✘ 目录识别失败: {error}', { error: uData.error || t('未找到有效烧录器模块') }))
    }
    await refreshFlashStatus({ resetLog: false })
  }
  return uData
}

async function pickUniversalFlasherDir({ fromModal = false } = {}) {
  const result = await post('/api/pick-folder', {
    title: t('选择 Universal MCU Flasher 安装文件夹'),
    defaultPath: $('flash-universal-dir')?.value?.trim() || state.settings.flash?.universalDir || '',
  }).catch((err) => ({ ok: false, error: err.message }))

  if (!result?.ok || !result.path) return
  const chosen = result.path.trim()
  if ($('flash-universal-dir')) $('flash-universal-dir').value = chosen
  const saved = await post('/api/settings', {
    flash: {
      ...(state.settings.flash || {}),
      universalDir: chosen,
    },
  }).catch(() => null)
  if (saved) state.settings = { ...state.settings, ...saved }
  await detectUniversalFlasherModules(chosen, { fromModal })
}

async function openFlash() {
  $('flash-modal').classList.remove('hidden')
  updateFlashModalForMode()
  if (!state.flashStatus || state.flashStatus.busy) {
    state.flashStatus = await refreshFlashStatus({ resetLog: true })
  }
}

async function closeFlash() {
  $('flash-modal').classList.add('hidden')
}

/** Read one SSE response fully: status / progress / log / done frames. */
async function consumeFlashStream(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const handle = (payload) => {
    if (payload.status) {
      $('flash-status').textContent = t(payload.status)
      $('flash-tip').classList.toggle('danger', /等待|冷启动|断电|wait|cold|power/i.test(payload.status))
      flashLog(payload.status)
    }
    if (payload.progress) flashProgress(payload.progress.percent, payload.progress.detail)
    if (payload.log) flashLog(payload.log)
    if (payload.done) {
      flashProgress(payload.done.success ? 100 : $('flash-percent').textContent.replace('%', ''), '')
      if (payload.done.success) {
        $('flash-status').textContent = t('🎉 烧录成功')
        $('flash-status').style.color = 'var(--ok)'
      } else {
        $('flash-status').textContent = payload.done.cancelled
          ? t('已中止')
          : t('烧录失败: {error}', { error: payload.done.error ?? `exit ${payload.done.exitCode}` })
        $('flash-status').style.color = 'var(--err)'
      }
      flashLog(payload.done.success ? t('烧录完成，芯片已运行') : JSON.stringify(payload.done))
    }
  }
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let index
    while ((index = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, index)
      buffer = buffer.slice(index + 2)
      const line = frame.split('\n').find((part) => part.startsWith('data:'))
      if (!line) continue
      try {
        handle(JSON.parse(line.slice(5).trim()))
      } catch {
        // partial frame — ignore
      }
    }
  }
  buffer += decoder.decode()
  for (const part of buffer.split('\n')) {
    const line = part.trim()
    if (!line.startsWith('data:')) continue
    try {
      handle(JSON.parse(line.slice(5).trim()))
    } catch {
      // partial frame at EOF — ignore
    }
  }
}

async function startFlash() {
  const mode = $('flash-mode')?.value || 'stc-native'
  const transport = $('flash-transport')?.value || 'usb'
  const usesSerial = mode !== 'stm32-swd' && !(mode === 'wch' && transport !== 'serial')
  const port = usesSerial ? ($('flash-port')?.value || '') : ''
  if (!state.settings.project) {
    flashLog(t('没有打开工程：先新建或打开一个 .uvproj'))
    return
  }
  if (mode === 'stc-native') {
    if (!state.flashStatus?.stcgal) {
      flashLog(t('没有找到 stcgal：先 pip install stcgal，或在 设置 → 烧录 里指定 Python 路径'))
      return
    }
    if (!port) {
      flashLog(t('未选择 COM 口：点「刷新」扫描串口'))
      return
    }
  } else if (usesSerial && !port) {
    flashLog(t('未选择 COM 口：点「刷新」扫描串口'))
    return
  }

  // Nothing writes to hardware until this exact button click reaches the POST.
  flashStartUi(true)
  $('flash-status').style.color = ''
  $('flash-log').textContent = ''
  const target = $('flash-target')?.value?.trim() || ''
  const address = $('flash-address')?.value?.trim() || ''
  const probeId = $('flash-probe')?.value || ''
  const baud = usesSerial ? (Number($('flash-baud')?.value) || 115200) : undefined
  flashLog(t('开始烧录: {port} · {baud} · {protocol}', {
    port: usesSerial ? (port || mode) : (mode === 'stm32-swd' ? (probeId || 'SWD') : `WCH-${transport.toUpperCase()}`),
    baud: usesSerial ? baud : (address || 'auto'),
    protocol: mode === 'stc-native' ? $('flash-protocol').value : `${mode}${target ? ` (${target})` : ''}`,
  }))
  try {
    const endpoint = mode === 'stc-native' ? '/api/flash/start' : '/api/universal-flash/start'
    const payload = mode === 'stc-native'
      ? {
          project: state.settings.project,
          port,
          baud,
          protocol: $('flash-protocol').value,
          autoreset: $('flash-autoreset').checked,
        }
      : {
          project: state.settings.project,
          mode,
          ...(usesSerial ? { port, baud } : {}),
          ...(target ? { target } : {}),
          ...(mode === 'stm32-swd' && probeId ? { probeId } : {}),
          ...((mode === 'stm32-swd' || mode === 'esp') && address ? { address } : {}),
          ...(mode === 'wch' ? { transport } : {}),
        }
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(payload),
    })
    if (!String(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
      const data = await response.json().catch(() => ({}))
      flashLog(t('烧录未开始: {error}', { error: data.error ?? `HTTP ${response.status}` }))
      flashStartUi(false)
      return
    }
    await consumeFlashStream(response)
    state.flashStatus = await refreshFlashStatus({ resetLog: false })
  } catch (error) {
    flashLog(t('烧录异常: {error}', { error: error.message }))
  } finally {
    flashStartUi(false)
  }
}

async function cancelFlash() {
  $('btn-flash-cancel').disabled = true
  $('btn-flash-cancel').textContent = t('中止中…')
  const result = await post('/api/flash/cancel').catch((error) => ({ error: error.message }))
  if (result.error) flashLog(t('中止请求失败: {error}', { error: result.error }))
  else flashLog(result.cancelled ? t('已发出中止请求') : t('当前没有正在进行的烧录'))
  $('btn-flash-cancel').textContent = t('中止')
}

/* ---------- AI panel ---------- */

/** What is attached to the outgoing request — as ONE short line for the transcript. */
function describeAttachments() {
  const bits = []
  if ($('ctx-file').checked && state.current) bits.push(t('当前文件 {name}', { name: state.current.name }))
  if ($('ctx-errors').checked && state.lastBuild?.value) {
    const items = [...(state.lastBuild.value.errors ?? []), ...(state.lastBuild.value.warnings ?? [])]
    if (items.length) bits.push(t('编译信息 {count} 条', { count: items.length }))
  }
  if (state.chatImages.length) bits.push(t('图片 {count} 张', { count: state.chatImages.length }))
  return bits.length ? t('（已附带：{items}）', { items: bits.join(' · ') }) : ''
}

function buildPrompt(userText) {
  const parts = []
  if ($('ctx-file').checked && state.current) {
    parts.push(`当前文件: ${state.current.path}\n\`\`\`c\n${state.editor ? state.editor.getValue() : state.current.text}\n\`\`\``)
  }
  if ($('ctx-errors').checked && state.lastBuild?.value) {
    const value = state.lastBuild.value
    const items = [...value.errors, ...value.warnings]
    if (items.length) {
      parts.push(
        `最近一次编译 (${value.status}, ERRORLEVEL ${value.exitCode}):\n` +
          items.map((i) => `${i.file || '(link)'}(${i.line ?? '-'}): ${i.severity} ${i.code}: ${i.message}`).join('\n'),
      )
    }
  }
  parts.push((userText ?? $('prompt').value).trim())
  return parts.filter(Boolean).join('\n\n')
}

const SKILL_SOURCE_LABEL = () => ({
  'project-ide': t('工程'),
  'project-dsh': t('工程·DSH'),
  'project-agents': t('工程·agents'),
  custom: t('自定义'),
  'user-ide': t('用户'),
  'user-dsh': t('用户·DSH'),
  bundled: t('内置'),
})

/**
 * Load the skill catalog for the current project.
 *
 * Two DSH rules are honoured here: this picker is the HUMAN surface, so only
 * `userInvocable` skills are listed (a model-only skill stays out of the menu);
 * and an incomplete discovery (`complete: false`) must NOT blank the picker —
 * the last good catalog is kept instead.
 */
async function loadSkills() {
  const select = $('skill')
  const previous = select.value
  const data = await api(`/api/skills?project=${encodeURIComponent(state.settings.project ?? '')}`).catch(() => null)
  if (!data || (data.complete === false && select.options.length > 1)) {
    select.title = t('技能目录暂时不完整，已保留上一次的结果')
    return
  }
  select.textContent = ''
  const none = document.createElement('option')
  none.value = ''
  none.textContent = t('（自动匹配）')
  select.appendChild(none)
  for (const skill of data.skills ?? []) {
    if (!skill.invocation?.userInvocable) continue
    const option = document.createElement('option')
    option.value = skill.name
    const where = SKILL_SOURCE_LABEL()[skill.source] ?? skill.source
    const modelOnly = skill.invocation?.modelInvocable === false ? t('·仅用户') : ''
    option.textContent = `${skill.name}（${where}${modelOnly}）`
    option.title = [skill.description, skill.whenToUse ? t('适用场景: {text}', { text: skill.whenToUse }) : '', skill.path ?? '']
      .filter(Boolean)
      .join('\n')
    select.appendChild(option)
  }
  if (previous && [...select.options].some((option) => option.value === previous)) select.value = previous
  select.title = [
    ...(data.roots ?? []).map((root) => `${root.rank}  ${root.source}  ${root.dir}`),
    ...(data.problems ?? []),
  ].join('\n')
  renderSkillHint()
}

/** Show the selected skill's description next to the picker. */
function renderSkillHint() {
  const select = $('skill')
  const option = select.selectedOptions?.[0]
  const hint = $('skill-hint')
  if (!hint) return
  hint.textContent = select.value ? option?.title ?? '' : ''
  hint.title = hint.textContent
}

function applySkillBadge(box, skill, skillAuto) {
  const name = String(skill ?? '').trim()
  if (!box || !name) return
  const meta = box.querySelector('.meta')
  if (!meta) return
  let badge = meta.querySelector('.skill-badge')
  if (!badge) {
    badge = document.createElement('span')
    badge.className = 'skill-badge'
    meta.appendChild(badge)
  }
  badge.textContent = skillAuto ? `${name} · ${t('自动')}` : name
  badge.title = skillAuto ? t('自动匹配技能: {name}', { name }) : t('已使用技能: {name}', { name })
}

async function send() {
  if (state.chatAbort) return
  // `/skill-name rest…` picks a skill for this one message (Continue-style slash
  // command); otherwise the picker decides.
  const typed = $('prompt').value.trim()
  if (/^\/(egg|author|fixpoint)$/i.test(typed)) {
    const _w = ['wang', 'cang', 'xing'].join('')
    const dev = state.info?.device || '8051'
    appendMessage('user', t('我'), typed)
    $('prompt').value = ''
    globalThis.FixpointParticles?.burst?.()
    appendMessage('ai', 'Fixpoint', `**Fixpoint** · Powered by **${_w}**\n\n\`\`\`asm\nMOV A, #51H      ; Target: ${dev}\nMOV DPTR, #0x4870 ; Crafted by ${_w}\nSJMP $\n\`\`\`\n\n> 彩蛋提示：试试连续点击左上角 **Fixpoint** 5 次，或在非输入区敲 \`↑↑↓↓←→←→BA\`！`)
    return
  }
  let skill = $('skill').value
  let userText = typed
  const slash = /^\/([^\s/]+)\s*([\s\S]*)$/.exec(typed)
  if (slash) {
    const wanted = slash[1].toLowerCase()
    const option = [...$('skill').options].find((item) => item.value.toLowerCase() === wanted)
    if (option) {
      skill = option.value
      userText = slash[2].trim()
    }
  }
  const prompt = buildPrompt(userText)
  if (!prompt) return
  // Snapshot the pending images: the request needs the raw base64 (no data: prefix).
  const images = state.chatImages.map((image) => ({
    name: image.name,
    mime: image.mime,
    width: image.width,
    height: image.height,
    data: image.dataUrl.slice(image.dataUrl.indexOf(',') + 1),
  }))
  // The skill rides INSIDE the request: the server picks/loads it and prepends it
  // to the user turn, so neither this composer nor the transcript carries skill
  // text or a skill marker. "静默注入" is a server-side property here.
  const attachmentNote = describeAttachments()
  appendMessage('user', t('我'), attachmentNote ? `${userText}\n${attachmentNote}` : userText)
  $('prompt').value = ''
  const button = $('btn-send')
  button.disabled = true
  button.textContent = t('思考中…')
  const controller = new AbortController()
  state.chatAbort = controller
  $('btn-stop-chat').disabled = false
  const ai = state.ai ?? {}
  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ prompt, project: state.settings.project, skill, images, useTools: true }),
      signal: controller.signal,
    })
    const type = response.headers.get('content-type') ?? ''
    // The request already carries them; clear the composer so the next message does
    // not silently re-send the same images (and the chips match the pending state).
    state.chatImages = []
    renderChatImages()

    // Streaming path (OpenAI-compatible backend): render tokens as they arrive.
    if (type.includes('text/event-stream')) {
      const box = appendMessage('ai', t('AI（流式 · {model}）', { model: ai.model || 'openai' }), '')
      // Incremental: appends finished blocks, re-renders only the last open one.
      const renderStreaming = createStreamRenderer(box)
      let full = ''
      let reasoning = ''
      let usage = null
      let lastRender = 0
      let finishReason = ''
      let charLimit = 0
      let usedSkill = ''
      let usedSkillAuto = false
      const finalizeStream = () => {
        state.lastReply = full
        if (usedSkill) applySkillBadge(box, usedSkill, usedSkillAuto)
        if (reasoning) setThinkText(box, reasoning)
        if (full) {
          box.setBody(full)
          if (finishReason === 'chars') {
            box.bodyEl.appendChild(charLimitNote({ limit: charLimit, chars: full.length + reasoning.length }))
          } else if (finishReason === 'length') {
            box.bodyEl.appendChild(truncationNote())
          }
        } else if (!box.querySelector('.tool-approval')) {
          box.setBody('')
          box.bodyEl.appendChild(
            emptyReplyNote({
              reasoning,
              finishReason,
              usage,
              maxTokens: chatModelEntry()?.maxOutputTokens || ai.maxTokens,
            }),
          )
        }
        $('transcript').scrollTop = $('transcript').scrollHeight
        $('btn-apply').disabled = !extractCodeBlock(full)
        maybeAutoDiff(full)
      }
      const consumeSse = async (resp) => {
        const reader = resp.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        const handlePayload = (payload) => {
          if (payload.error) {
            box.className = 'msg err'
            box.setBody(t('调用失败: {error}', { error: payload.error }))
          }
          if (payload.reason) {
            reasoning += payload.reason
            setThinkText(box, reasoning)
          }
          if (payload.toolCall) {
            let trace = box.querySelector('.tool-trace')
            if (!trace) {
              trace = document.createElement('div')
              trace.className = 'tool-trace'
              box.bodyEl.parentNode.insertBefore(trace, box.bodyEl)
            }
            const det = document.createElement('details')
            det.className = 'tool-card'
            det.dataset.toolId = payload.toolCall.id
            const sum = document.createElement('summary')
            sum.textContent = `⚙ ${payload.toolCall.name} · ${t('执行中…')}`
            const pre = document.createElement('pre')
            pre.textContent = JSON.stringify(payload.toolCall.args ?? {}, null, 2)
            det.append(sum, pre)
            trace.appendChild(det)
          }
          if (payload.toolResult) {
            const det = box.querySelector(`.tool-card[data-tool-id="${CSS.escape(payload.toolResult.id)}"]`)
            if (det) {
              const sum = det.querySelector('summary')
              if (sum) {
                sum.textContent = `${payload.toolResult.ok ? '✓' : '✕'} ${payload.toolResult.name}`
                sum.classList.add(payload.toolResult.ok ? 'ok' : 'bad')
              }
              const resPre = document.createElement('pre')
              resPre.className = 'tool-result-pre'
              resPre.textContent = JSON.stringify(payload.toolResult.result ?? {}, null, 2).slice(0, 1800)
              det.appendChild(resPre)
            }
            if (
              payload.toolResult.ok &&
              (payload.toolResult.name === 'keil_write_file' || payload.toolResult.name === 'keil_patch_file') &&
              payload.toolResult.result?.path
            ) {
              const targetTab = findTab(payload.toolResult.result.path)
              if (targetTab && !targetTab.dirty) {
                openFileByPath(targetTab.path, { forceReload: true }).catch(() => {})
              }
              if (state.settings?.project) {
                loadProject(state.settings.project, { keepFile: true }).catch(() => {})
              }
            }
          }
          if (payload.toolApproval) {
            let trace = box.querySelector('.tool-trace')
            if (!trace) {
              trace = document.createElement('div')
              trace.className = 'tool-trace'
              box.bodyEl.parentNode.insertBefore(trace, box.bodyEl)
            }
            const card = document.createElement('div')
            card.className = 'tool-approval'
            const title = document.createElement('div')
            title.className = 'tool-approval-title'
            title.textContent = t('需要审批才能执行以下工具：')
            const list = document.createElement('pre')
            list.textContent = (payload.toolApproval.calls ?? []).map((c) => `${c.name}(${JSON.stringify(c.args)})`).join('\n')
            const row = document.createElement('div')
            row.className = 'tool-approval-actions'
            const btnOk = document.createElement('button')
            btnOk.className = 'primary tiny'
            btnOk.textContent = t('允许执行')
            const btnNo = document.createElement('button')
            btnNo.className = 'tiny ghost'
            btnNo.textContent = t('拒绝')
            const decide = async (decision) => {
              btnOk.disabled = true
              btnNo.disabled = true
              title.textContent = decision === 'approve' ? t('已允许执行，继续生成…') : t('已拒绝执行，继续生成…')
              try {
                const nextResp = await fetch('/api/chat/tool-decision', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
                  body: JSON.stringify({ approvalId: payload.toolApproval.approvalId, decision }),
                })
                if (nextResp.ok && (nextResp.headers.get('content-type') ?? '').includes('text/event-stream')) {
                  await consumeSse(nextResp)
                  finalizeStream()
                }
              } catch (err) {
                title.textContent = t('审批提交失败: {error}', { error: err.message })
              }
            }
            btnOk.onclick = () => decide('approve')
            btnNo.onclick = () => decide('deny')
            row.append(btnOk, btnNo)
            card.append(title, list, row)
            trace.appendChild(card)
            const pane = $('transcript')
            pane.scrollTop = pane.scrollHeight
          }
        if (payload.delta) {
          // First real answer token: fold the thoughts away so the answer is the
          // thing being read (it can still be reopened).
          if (box.thinkEl && box.thinkEl.open && !full) box.thinkEl.open = false
          full += payload.delta
          // Render markdown as it grows, but not on every single token.
          const now = Date.now()
          if (now - lastRender > 120) {
            lastRender = now
            // Only follow the tail when the reader is already there. Re-rendering
            // resets every inner scroll position, and an unconditional jump to the
            // bottom yanked anyone who had scrolled up in a long code answer back
            // down on every frame ("the reply keeps jumping / I cannot read it").
            const pane = $('transcript')
            const wasAtTail = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 48
            renderStreaming(full)
            if (wasAtTail) pane.scrollTop = pane.scrollHeight
          }
        }
        if (payload.done) {
          if (payload.text) full = payload.text
          if (typeof payload.reasoning === 'string' && payload.reasoning) reasoning = payload.reasoning
          if (payload.usage) usage = payload.usage
          if (payload.limit) charLimit = Number(payload.limit)
          if (payload.finishReason) finishReason = String(payload.finishReason)
          if (typeof payload.skill === 'string') usedSkill = payload.skill
          if (payload.skillAuto !== undefined) usedSkillAuto = Boolean(payload.skillAuto)
        }
      }
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let index
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          const line = frame.split('\n').find((part) => part.startsWith('data:'))
          if (!line) continue
          try {
            handlePayload(JSON.parse(line.slice(5).trim()))
          } catch {
            continue
          }
        }
      }
      // Flush the tail: the last frame may arrive WITHOUT its blank-line terminator
      // (and the decoder may still hold a partial multi-byte character). Dropping it
      // is one of the two ways a reply came out truncated.
      buffer += decoder.decode()
      for (const part of buffer.split('\n')) {
        const line = part.trim()
        if (!line.startsWith('data:')) continue
        try {
          handlePayload(JSON.parse(line.slice(5).trim()))
        } catch {
          // ignore a partial frame at EOF
        }
      }
      }
      await consumeSse(response)
      finalizeStream()
      return
    }

    const data = await response.json()
    state.lastReply = data.text || ''
    if (data.ok) {
      const box = appendMessage('ai', `AI · ${data.model || ai.model || ''}`, '')
      if (data.skill) applySkillBadge(box, data.skill, Boolean(data.skillAuto))
      const reasoning = data.reasoning ?? ''
      if (reasoning) setThinkText(box, reasoning)
      if (data.text) {
        box.setBody(data.text)
        if (data.finishReason === 'chars') {
          box.bodyEl.appendChild(
            charLimitNote({ limit: data.limit ?? 0, chars: data.text.length + (data.reasoning ?? '').length }),
          )
        } else if (data.finishReason === 'length') {
          box.bodyEl.appendChild(truncationNote())
        }
      } else {
        box.bodyEl.appendChild(
          emptyReplyNote({
            reasoning,
            finishReason: data.finishReason ?? '',
            usage: data.usage,
            maxTokens: chatModelEntry()?.maxOutputTokens || ai.maxTokens,
          }),
        )
      }
    } else {
      appendMessage('err', t('AI 调用失败'), `${data.error || t('(无错误信息)')}${data.url ? `\nurl: ${data.url}` : ''}`)
    }
    $('btn-apply').disabled = !extractCodeBlock(state.lastReply)
    maybeAutoDiff(state.lastReply)
  } catch (error) {
    // Clear/project-switch invalidates this request; its late abort must not
    // reinsert a "stopped" bubble into the freshly cleared panel.
    if (state.chatAbort !== controller) return
    if (error.name === 'AbortError') appendMessage('ai', t('已停止'), t('本轮生成已停止，未保存到对话历史。'))
    else appendMessage('err', t('AI 调用异常'), error.message)
  } finally {
    if (state.chatAbort === controller) {
      state.chatAbort = null
      resetChatButtons()
    }
  }
}

/**
 * Models often put the `FILE:` marker INSIDE the fence despite the prompt
 * (measured: it then becomes line 1 of the file and the compiler reports
 * `main.c(1): error C129: missing ';' before ':'`). Treat it as a target marker,
 * never as code, wherever it appears.
 */
function splitFileMarker(code) {
  const text = String(code ?? '')
  const leadingMatch = /^(?:[ \t]*\r?\n)*/.exec(text)
  const leading = leadingMatch ? leadingMatch[0] : ''
  const rest = text.slice(leading.length)
  const firstLine = rest.split('\n')[0]
  const match = /^[ \t]*(?:(?:\/\/|\/\*)[ \t]*)?FILE:[ \t]*(.+?)\s*$/.exec(firstLine)
  if (!match) return { code: text, file: '' }
  const file = match[1].replace(/\s*\*\/\s*$/, '').trim()
  return { code: rest.slice(firstLine.length).replace(/^\r?\n/, ''), file }
}

/** Pull the first fenced code block (and an optional `FILE:` line) out of a reply. */
function extractCodeBlock(text) {
  if (!text) return null
  const match = /```(?:c|c51|cpp)?\s*\n([\s\S]*?)```/.exec(text)
  if (!match) return null
  const before = text.slice(0, match.index)
  const fileMatch = /FILE:\s*(.+)\s*$/m.exec(before)
  const parsed = splitFileMarker(match[1])
  const file = (fileMatch ? fileMatch[1].trim() : '') || parsed.file
  return { code: parsed.code, file }
}

async function applyReply() {
  const block = extractCodeBlock(state.lastReply)
  if (!block) return
  const target = block.file || state.current?.path
  if (!target) {
    appendMessage('err', t('应用失败'), t('回复里没有 FILE: 行，且当前没有打开文件'))
    return
  }
  if (!confirm(t('用 AI 的代码块覆盖这个文件？\n\n{target}\n\n（覆盖前的旧内容会自动备份；备份文件夹可在"设置 → 文件"里指定）', { target }))) return
  const data = await post('/api/file', { project: state.settings.project, path: target, text: block.code })
  if (data.error) {
    appendMessage('err', t('应用失败'), data.error)
    return
  }
  appendMessage('ai', t('已保存 {name}', { name: baseName(data.path) }), `${t('{bytes} 字节', { bytes: data.bytes })} · ${encodingNote(data.bomFree)}${backupNote(data)}`)
  // Reopen by the FULL path the server wrote, not by basename: /api/file also writes
  // files opened from outside the project, and `openFile(basename)` resolved those
  // against the project dir, so the just-written file failed to open.
  await openFileByPath(data.path, { forceReload: true })
}

/* ---------- AI diff: 当前文件 ↔ 回复里的代码块（并排、增绿删红） ---------- */

/**
 * Monaco's DiffEditor gives exactly the requested presentation: left = what is on
 * disk/buffer now, right = the AI's proposal, added lines green and removed lines
 * red. It is built once and reused; the models are kept so a new reply only fills
 * text instead of rebuilding the editor.
 */
function ensureDiffEditor() {
  if (state.diffEditor) return state.diffEditor
  state.diffModels = {
    original: monaco.editor.createModel('', 'c51'),
    modified: monaco.editor.createModel('', 'c51'),
  }
  state.diffEditor = monaco.editor.createDiffEditor($('diff-editor'), {
    theme: monacoThemeName(currentUiTheme()),
    automaticLayout: true,
    readOnly: true,
    originalEditable: false,
    renderSideBySide: true,
    // Monaco silently falls back to an inline (one-column) view when the editor is
    // narrower than ~900px — measured: the editor pane here is ~840px, so without
    // this the "split" the user asked for would look like a single column.
    useInlineViewWhenSpaceIsLimited: false,
    scrollBeyondLastLine: false,
    fontSize: 13,
    minimap: { enabled: false },
    renderOverviewRuler: false,
    // Each pane is half of a ~840px editor, so long C lines must wrap.
    wordWrap: 'on',
    diffWordWrap: 'on',
  })
  state.diffEditor.setModel(state.diffModels)
  return state.diffEditor
}

/** +added / −removed line counts (LCS); null above ~4M cell pairs to stay snappy. */
function lineDiffStats(before, after) {
  const a = String(before).split('\n')
  const b = String(after).split('\n')
  if (a.length * b.length > 4000000) return { added: null, removed: null }
  const width = b.length + 1
  let previous = new Uint32Array(width)
  let current = new Uint32Array(width)
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j < width; j += 1) {
      current[j] = a[i - 1] === b[j - 1] ? previous[j - 1] + 1 : Math.max(previous[j], current[j - 1])
    }
    const swap = previous
    previous = current
    current = swap
    current.fill(0)
  }
  const common = previous[width - 1]
  return { added: b.length - common, removed: a.length - common }
}

/** Show the diff for `original` -> `modified` against `target`. */
function showDiff(original, modified, target) {
  ensureDiffEditor()
  state.diffModels.original.setValue(original)
  state.diffModels.modified.setValue(modified)
  state.diffTarget = target
  state.diffModified = modified
  const stats = lineDiffStats(original, modified)
  $('diff-title').textContent = t('{name} · 当前 ↔ AI 建议', { name: baseName(target) })
  $('diff-stats').innerHTML =
    stats.added === null
      ? ''
      : `<span class="add">+${stats.added}</span> <span class="del">−${stats.removed}</span>`
  $('diff-view').classList.remove('hidden')
  // The layer was display:none while hidden, so Monaco must re-measure now.
  state.diffEditor.layout()
}

function closeDiff() {
  const view = $('diff-view')
  if (!view || view.classList.contains('hidden')) return
  view.classList.add('hidden')
  state.diffTarget = ''
  state.diffModified = ''
}

/** Which open file does a reply's `FILE:` line refer to? Empty when it is another file. */
function currentFileMatch(file) {
  if (!state.current) return ''
  const target = String(file ?? '').trim()
  if (!target) return state.current.path
  return baseName(target).toLowerCase() === state.current.name.toLowerCase() ? state.current.path : ''
}

/**
 * Open the diff automatically when a reply carries a code block for the file the
 * user is looking at. A reply about a different file keeps the old explicit
 * "write it" button, so nothing is silently switched under the user.
 */
function maybeAutoDiff(text = state.lastReply) {
  const block = extractCodeBlock(text)
  if (!block || !state.current || !state.editor) return false
  const target = currentFileMatch(block.file)
  if (!target) return false
  const original = state.editor.getValue()
  if (original === block.code) return false
  showDiff(original, block.code, target)
  return true
}

/** Write the AI side of the diff (the same backup path as a manual save). */
async function applyDiff() {
  const target = state.diffTarget
  if (!target) return
  const data = await post('/api/file', { project: state.settings.project, path: target, text: state.diffModified })
  if (data.error) {
    appendMessage('err', t('应用失败'), data.error)
    return
  }
  closeDiff()
  appendMessage('ai', t('已保存 {name}', { name: baseName(data.path) }), `${t('{bytes} 字节', { bytes: data.bytes })} · ${encodingNote(data.bomFree)}${backupNote(data)}`)
  // Full path for the same reason as applyReply(): the diff target may be a file the
  // user opened from outside the project, and a basename would be resolved inside it.
  await openFileByPath(data.path, { forceReload: true })
}

/** Resolve a reply's `FILE:` value to an absolute path (project-relative or absolute). */
function resolveReplyPath(file) {
  const value = String(file ?? '').trim()
  if (!value) return state.current?.path ?? ''
  if (/^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\')) return value
  return absPath(value)
}

/**
 * The chat button: show a diff before writing. The open file uses the live buffer
 * (unsaved edits included); another file is read from disk and stays unopened.
 * Only when the target cannot be read (e.g. a brand-new file) does it fall back to
 * the old confirm-and-write flow.
 */
async function previewOrApply() {
  if (maybeAutoDiff()) return
  const block = extractCodeBlock(state.lastReply)
  if (!block) return
  const target = resolveReplyPath(block.file || state.current?.path)
  if (!target) {
    appendMessage('err', t('应用失败'), t('回复里没有 FILE: 行，且当前没有打开文件'))
    return
  }
  const query = `/api/file?project=${encodeURIComponent(state.settings.project)}&path=${encodeURIComponent(target)}`
  const data = await api(query).catch(() => null)
  if (!data || data.error) {
    await applyReply()
    return
  }
  if (data.text === block.code) {
    appendMessage('ai', t('无需修改'), t('AI 给的代码和这个文件一致'))
    return
  }
  showDiff(data.text, block.code, data.path)
}

/* ---------- Settings dialog: AI / 补全 / 编辑器 / 技能 / 诊断 ---------- */

/** Switch the visible settings tab (the choice sticks while the app runs). */
function showSettingsTab(name) {
  for (const button of document.querySelectorAll('.settings-tabs .tab')) {
    button.classList.toggle('active', button.dataset.tab === name)
  }
  for (const pane of document.querySelectorAll('.settings-panes .pane-tab')) {
    pane.classList.toggle('active', pane.dataset.pane === name)
  }
  state.settingsTab = name
}

/** Editor preferences apply immediately (and persist on save). */
function applyEditorSettings() {
  const editor = state.settings?.editor ?? {}
  if (!state.editor) return
  state.editor.updateOptions({
    fontSize: Number(editor.fontSize) || 13,
    wordWrap: editor.wordWrap === 'on' ? 'on' : 'off',
    minimap: { enabled: editor.minimap === true },
    tabSize: Number(editor.tabSize) || 4,
  })
}

/** Skills tab: which roots were scanned, what went wrong, and what is installed. */
async function refreshSkillsAdmin() {
  const data = await api(`/api/skills?project=${encodeURIComponent(state.settings.project ?? '')}`).catch(() => null)
  const roots = data?.roots ?? []
  state.skillRoots = roots
  $('skills-roots').textContent = [
    t('完整: {value}', { value: data?.complete ? t('是') : t('否（有读取错误，界面保留上一次目录）') }),
    ...roots.map((root) => `${t('优先级 {rank}', { rank: String(root.rank).padStart(3) })} · ${SKILL_SOURCE_LABEL()[root.source] ?? root.source} · ${root.dir}`),
    ...(data?.problems ?? []).map((line) => `⚠ ${line}`),
  ].join('\n')

  // Only skills living in THIS IDE's own tables can be uninstalled.
  const ownSources = ['project-ide', 'user-ide', 'custom']
  const installed = (data?.skills ?? []).filter((skill) => ownSources.includes(skill.source))
  const list = $('skills-installed')
  list.textContent = ''
  if (!installed.length) {
    const empty = document.createElement('div')
    empty.className = 'dim'
    empty.textContent = t('还没有单独安装的技能（内置技能随 IDE 提供，不可卸载）')
    list.appendChild(empty)
    return
  }
  for (const skill of installed) {
    const row = document.createElement('div')
    row.className = 'row'
    const label = document.createElement('span')
    label.textContent = `${skill.name}（${SKILL_SOURCE_LABEL()[skill.source] ?? skill.source}${skill.bytes ? ` · ${skill.bytes} B` : ''}）`
    row.appendChild(label)
    const spacer = document.createElement('span')
    spacer.className = 'spacer'
    row.appendChild(spacer)
    const button = document.createElement('button')
    button.textContent = t('卸载')
    button.onclick = () => uninstallSkillByName(skill.name)
    row.appendChild(button)
    list.appendChild(row)
  }
}

/** Install one skill (absolute path: .md file, directory bundle, or .zip). */
async function installSkillFromForm() {
  const source = $('skills-source').value.trim()
  if (!source) {
    $('settings-status').textContent = t('请先选择技能来源（点"选择文件…"或"选择文件夹…"）')
    return
  }
  const result = await post('/api/skills/install', {
    source,
    scope: $('skills-scope').value,
    force: $('skills-force').checked,
    project: state.settings.project,
  }).catch((error) => ({ ok: false, error: error.message }))
  $('settings-status').textContent = result.ok
    ? t('已安装 {name}（{kind}，{files} 个文件，{bytes} 字节）', {
        name: result.name,
        kind: result.form === 'bundle' ? t('目录包') : t('单文件'),
        files: result.files,
        bytes: result.bytes,
      })
    : t('安装失败: {error}', { error: result.error })
  if (result.ok) $('skills-source').value = ''
  await loadSkills()
  await refreshSkillsAdmin()
}

/**
 * Pick the skill source with a native dialog, so nobody has to type a path.
 *
 * `kind === 'file'` takes a `.md` / `.prompt` / `.zip`; `kind === 'dir'` takes a
 * directory bundle. They are two calls because Windows cannot show a dialog that
 * selects files AND folders at once.
 */
async function pickSkillSource(kind) {
  const startDir = state.info?.projectDir || ''
  const data =
    kind === 'dir'
      ? await post('/api/pick-folder', {
          title: t('选择技能文件夹（里面要有 SKILL.md）'),
          defaultPath: startDir,
        }).catch((error) => ({ error: error.message }))
      : await post('/api/pick-file', {
          title: t('选择技能文件'),
          defaultPath: startDir,
          filters: [
            { name: t('技能文件'), extensions: ['md', 'prompt', 'zip'] },
            { name: t('全部文件'), extensions: ['*'] },
          ],
        }).catch((error) => ({ error: error.message }))
  if (data.error) {
    $('settings-status').textContent = data.error
    return
  }
  if (!data.ok) return // the user cancelled
  $('skills-source').value = data.path
  $('settings-status').textContent = t('已选择 {path}，点"安装"即可', { path: data.path })
}

/** Remove an installed skill from this IDE's own table. */
async function uninstallSkillByName(name) {
  const result = await post('/api/skills/uninstall', { name, project: state.settings.project }).catch((error) => ({
    ok: false,
    error: error.message,
  }))
  $('settings-status').textContent = result.ok ? t('已卸载 {name}', { name }) : t('卸载失败: {error}', { error: result.error })
  await loadSkills()
  await refreshSkillsAdmin()
}

/** Token chip (DSH "Token 计量"): surface price per fold + the signed delta. */
async function refreshTokens() {
  const data = await api('/api/tokens').catch(() => null)
  const chip = $('token-chip')
  if (!chip) return
  if (!data) {
    chip.textContent = 'tokens: —'
    return
  }
  const format = (value) => (value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value ?? 0))
  const chat = data.chat ?? {}
  const inline = data.complete ?? {}
  const delta = chat.surfaceDeltaTokens ?? 0
  chip.textContent = t('用量: 对话 {chat} · 补全 {inline}', { chat: format(chat.surfaceTokens), inline: format(inline.surfaceTokens) })
  chip.className = `chip ${chat.baseline?.kind === 'usage' ? '' : 'dim'}`
  chip.title = [
    t('这次对话要发出去的内容约 {tokens} 个词元（大致 2 个字符算 1 个），比上次的真实用量{delta}', {
      tokens: chat.surfaceTokens,
      delta: delta > 0 ? t('多 {delta}', { delta }) : delta < 0 ? t('少 {delta}', { delta: -delta }) : t('一样多'),
    }),
    chat.baseline?.kind === 'usage'
      ? t('上游上次报的真实用量：发送 {prompt} + 生成 {completion} 个词元', {
          prompt: chat.baseline.promptTokens,
          completion: chat.baseline.completionTokens,
        })
      : t('还没拿到上游报的真实用量，所以这里是估算值'),
    t('累计（按上游报告算）：{tokens} 个词元', { tokens: chat.totalTokens }),
    t('代码补全：这次要发出约 {tokens} 个词元，累计 {total}', {
      tokens: inline.surfaceTokens,
      total: inline.totalTokens ?? 0,
    }),
    t('按 {model} 的价格估算：¥{cost}', {
      model: chat.route?.model || '-',
      cost: (chat.cost?.surface ?? 0).toFixed(4),
    }),
  ].join('\n')
}

/** Diagnostics tab: toolchain facts + where settings live. */
async function refreshDiagnostics(settings) {
  $('about-settings-file').value = settings?.paths?.settingsFile ?? ''
  const doctor = await api('/api/doctor').catch(() => null)
  state.doctor = doctor
  if (doctor) {
    const lines = [
      t('编译器: {path}', { path: doctor.uv4Path || t('(未找到)') }),
      t('来源: {source}    版本: {version}', { source: doctor.uv4Source || '-', version: doctor.c51Version || '-' }),
      t('头文件根: {path}', { path: doctor.c51Root || '-' }),
    ]
    if (doctor.compilers?.keil) {
      const k = doctor.compilers.keil
      lines.push(t('Keil 后端: {status} ({path})', {
        status: k.available ? t('可用') : t('不可用'),
        path: k.uv4Path || '-',
      }))
    }
    if (doctor.compilers?.sdcc) {
      const s = doctor.compilers.sdcc
      lines.push(t('SDCC 后端: {status} · {version} ({path})', {
        status: s.available ? t('可用') : t('不可用'),
        version: s.version || '-',
        path: s.sdccPath || '-',
      }))
    }
    if (doctor.compilers?.fp51) {
      const f = doctor.compilers.fp51
      lines.push(t('Fixpoint 后端: {status} · {version} ({source})', {
        status: f.available ? t('可用') : t('不可用'),
        version: f.version || '-',
        source: f.source || 'builtin',
      }))
    }
    $('about-doctor').textContent = lines.join('\n')
  } else {
    $('about-doctor').textContent = t('(诊断接口不可用)')
  }
  const tokens = await api('/api/tokens').catch(() => null)
  const about = $('about-tokens')
  if (about) {
    about.textContent = tokens
      ? [
          t('对话：这次发出 {tokens} 个词元（分 {nodes} 段） · 真实用量来源：{source} · 比上次 {delta} · 累计 {total}', {
            tokens: tokens.chat.surfaceTokens,
            nodes: tokens.chat.nodes?.length ?? 0,
            source: tokens.chat.baseline?.kind === 'usage' ? t('上游报告') : t('本地估算'),
            delta: `${tokens.chat.surfaceDeltaTokens > 0 ? '+' : ''}${tokens.chat.surfaceDeltaTokens}`,
            total: tokens.chat.totalTokens,
          }),
          t('代码补全：这次发出 {tokens} 个词元 · 真实用量来源：{source} · 累计 {total}', {
            tokens: tokens.complete.surfaceTokens,
            source: tokens.complete.baseline?.kind === 'usage' ? t('上游报告') : t('本地估算'),
            total: tokens.complete.totalTokens,
          }),
          t('分段用量：对话 {chat} · 补全 {inline}', {
            chat: JSON.stringify(tokens.breakdown?.chat ?? {}),
            inline: JSON.stringify(tokens.breakdown?.complete ?? {}),
          }),
          t('按价格表估算：对话 ¥{chat} · 补全 ¥{inline}（{model}，输入 {input} / 输出 {output} 元每百万词元）', {
            chat: (tokens.chat.cost?.surface ?? 0).toFixed(4),
            inline: (tokens.complete.cost?.surface ?? 0).toFixed(4),
            model: tokens.chat.route?.model || '-',
            input: tokens.chat.route?.input ?? 0,
            output: tokens.chat.route?.output ?? 0,
          }),
        ].join('\n')
      : t('(token 计量不可用)')
  }
}

/** Reveal a path in Explorer; when the host refuses, at least show the path. */
async function revealPath(path, label) {
  if (!path) return
  const result = await post('/api/reveal', { path }).catch(() => ({ error: t('调用失败') }))
  $('settings-status').textContent = result?.error ? `${label}: ${path}` : t('已在资源管理器中定位{label}', { label })
}

/**
 * Ask the endpoint for its model list (DeepSeek documents this as `GET /models`,
 * also reachable as `/v1/models`) and fill the model picker. Unsaved credentials
 * in the form are used, so it works before "保存".
 */
async function fetchModels({ silent = false } = {}) {
  const hint = $('model-hint')
  const list = $('ai-model-select')
  if (!hint || !list) return
  if (!silent) hint.textContent = t('获取中…')
  // An explicit click must be a LIVE probe (a stale cache must never look like a
  // fresh answer); the silent pre-fill on opening the dialog may use the cache.
  const result = await post('/api/models', { ai: formSettingsPatch().ai, refresh: !silent }).catch((error) => ({
    ok: false,
    error: error.message,
  }))
  if (!result.ok) {
    hint.textContent = silent ? '' : t('没拿到模型列表: {error}', { error: result.error })
    hint.title = (result.tried ?? []).join('\n')
    return
  }
  const current = $('ai-model').value.trim()
  list.textContent = ''
  for (const entry of result.detailed ?? []) {
    const option = document.createElement('option')
    option.value = entry.id
    option.textContent = entry.ownedBy ? t('{id}（提供方: {owner}）', { id: entry.id, owner: entry.ownedBy }) : entry.id
    list.appendChild(option)
  }
  const custom = document.createElement('option')
  custom.value = ''
  custom.textContent = t('（手动填写下面的模型名）')
  list.appendChild(custom)
  // Preselect what is configured, when the endpoint still offers it.
  list.value = (result.models ?? []).includes(current) ? current : ''
  hint.textContent = t('{count} 个可用模型{cached}', { count: result.models.length, cached: result.cached ? t('（刚查过，用的缓存）') : '' })
  hint.title = [result.url, ...(result.detailed ?? []).map((entry) => entry.id)].join('\n')
  // The key in the box only lives in this form until "保存全部设置" is pressed —
  // chat would then run without it, which is worth saying out loud.
  if (!silent && $('ai-key').value.trim()) {
    $('settings-status').textContent = t('模型列表已更新。注意：密钥还没保存，聊天之前记得点"保存全部设置"。')
  }
}

/** Read the model-edit fields into the selected entry (before switching or saving). */
function flushModelEntry() {
  const entry = state.modelConfigs.find((item) => item.id === state.activeModelId)
  if (!entry) return
  entry.label = $('ai-label').value.trim()
  entry.mode = $('ai-mode').value === 'dsh' ? 'dsh' : 'openai'
  entry.baseURL = $('ai-baseurl').value.trim()
  entry.model = $('ai-model').value.trim()
  // Catalogue metadata (context window / thinking / images) plus the output cap and
  // the reasoning-effort id; the server decides which of them reach the request.
  entry.contextWindow = Number($('ai-context').value) || 0
  entry.maxOutputTokens = Number($('ai-max-output').value) || 0
  entry.reasoningEffort = $('ai-effort').value || 'off'
  entry.thinking = $('ai-thinking').checked
  entry.supportsImages = $('ai-images').checked
  const typed = $('ai-key').value.trim()
  if (typed) entry.apiKey = typed
}

/** Fill the edit fields from one model entry. */
function loadModelEntry(entry) {
  if (!entry) return
  state.activeModelId = entry.id
  $('ai-label').value = entry.label ?? ''
  $('ai-mode').value = entry.mode === 'dsh' ? 'dsh' : 'openai'
  $('ai-baseurl').value = entry.baseURL ?? ''
  $('ai-model').value = entry.model ?? ''
  $('ai-context').value = entry.contextWindow ? String(entry.contextWindow) : ''
  $('ai-max-output').value = entry.maxOutputTokens ? String(entry.maxOutputTokens) : ''
  $('ai-effort').value = ['off', 'low', 'high', 'max'].includes(entry.reasoningEffort) ? entry.reasoningEffort : 'off'
  $('ai-thinking').checked = entry.thinking === true
  $('ai-images').checked = entry.supportsImages === true
  const key = $('ai-key')
  key.value = entry.apiKey ?? ''
  key.placeholder = entry.apiKey
    ? t('刚输入、还没保存（点"保存全部设置"生效）')
    : entry.apiKeySet
      ? t('已保存 {hint}（留空表示不修改）', { hint: entry.apiKeyHint })
      : t('粘贴 API Key（本地端点可留空）')
}

/** Rebuild the "已添加模型" dropdown. */
function renderModelList() {
  const list = $('ai-model-list')
  list.textContent = ''
  for (const entry of state.modelConfigs) {
    const option = document.createElement('option')
    option.value = entry.id
    option.textContent = entry.label || entry.model || entry.baseURL || t('（未命名模型）')
    option.title = [
      entry.mode === 'dsh' ? t('本机 DSH headless') : entry.baseURL,
      entry.model,
      entry.contextWindow ? t('上下文 {value}', { value: entry.contextWindow }) : '',
      entry.maxOutputTokens ? t('输出上限 {value}', { value: entry.maxOutputTokens }) : '',
      entry.reasoningEffort && entry.reasoningEffort !== 'off' ? t('推理 {value}', { value: entry.reasoningEffort }) : '',
      entry.thinking ? t('thinking') : '',
      entry.supportsImages ? t('图片') : '',
    ]
      .filter(Boolean)
      .join(' · ')
    list.appendChild(option)
  }
  list.value = state.activeModelId
  $('btn-model-delete').disabled = state.modelConfigs.length <= 1
}

async function openSettings() {
  const settings = await api('/api/settings')
  state.settings = { ...state.settings, ...settings }
  state.ai = settings.ai

  // --- AI 后端：模型列表 + 当前选中的模型 ---
  state.modelConfigs = (settings.models ?? []).map((entry) => ({ ...entry }))
  state.activeModelId = settings.activeModelId || state.modelConfigs[0]?.id || 'default'
  renderModelList()
  loadModelEntry(state.modelConfigs.find((entry) => entry.id === state.activeModelId) ?? state.modelConfigs[0])
  $('ai-temp').value = settings.ai.temperature
  $('ai-max-tokens').value = settings.ai.maxTokens ?? 0
  $('ai-max-chars').value = settings.ai.maxOutputChars ?? 20000

  // --- 代码补全 ---
  const inline = settings.ai.inline ?? {}
  $('ai-inline').checked = inline.enabled !== false
  $('ai-inline-tokens').value = inline.maxTokens ?? 96
  $('ai-inline-debounce').value = inline.debounceMs ?? 300
  $('ai-inline-url').value = inline.url ?? ''
  $('ai-inline-model').value = inline.model ?? ''
  $('ai-inline-baseurl').value = inline.baseURL ?? ''
  $('ai-inline-multiline').value = inline.multiline ?? 'auto'
  $('ai-inline-api-style').value = inline.apiStyle ?? 'auto'
  $('ai-inline-disable-thinking').checked = inline.disableThinking !== false
  $('ai-inline-prompt-tokens').value = inline.maxPromptTokens ?? 2048
  $('ai-inline-partial').value = inline.partialMs ?? 350
  if ($('ai-inline-disable-files')) {
    $('ai-inline-disable-files').value = Array.isArray(inline.disableInFiles)
      ? inline.disableInFiles.join('\n')
      : String(inline.disableInFiles ?? '')
  }
  const inlineKey = $('ai-inline-key')
  inlineKey.value = ''
  inlineKey.placeholder = settings.ai.inlineApiKeySet
    ? t('已保存 {hint}（留空表示不修改）', { hint: settings.ai.inlineApiKeyHint })
    : t('留空 = 用聊天的 Key')

  // --- 编辑器 ---
  const editor = settings.editor ?? {}
  $('editor-fontsize').value = editor.fontSize ?? 13
  $('editor-wordwrap').checked = editor.wordWrap === 'on'
  $('editor-minimap').checked = editor.minimap === true
  $('editor-tabsize').value = editor.tabSize ?? 4
  fillBackgroundForm(settings.background)
  fillSplashForm(settings.splash)
  await refreshLicenseStatus()

  // --- 技能 ---
  const skills = settings.skills ?? {}
  $('skills-auto-inject').checked = skills.autoInject !== false
  $('skills-shared-dsh').checked = skills.sharedDsh !== false
  $('skills-dirs').value = (skills.dirs ?? []).join('\n')
  $('skills-desc-max').value = skills.descriptionMaxLength ?? 500

  // --- 文件：备份 + 跟随外部改动 ---
  const backup = settings.backup ?? {}
  $('backup-enabled').checked = backup.enabled !== false
  $('backup-dir').value = backup.dir ?? ''
  const sync = settings.sync ?? {}
  $('sync-enabled').checked = sync.enabled !== false
  $('sync-interval').value = sync.intervalMs ?? 2000

  // --- 烧录（STC ISP）---
  $('flash-python').value = settings.flash?.python ?? ''
  if ($('flash-universal-dir')) $('flash-universal-dir').value = settings.flash?.universalDir ?? ''

  // --- 资源发现索引 ---
  discoveryIndexesDraft = Array.isArray(settings.discovery?.indexes)
    ? settings.discovery.indexes.map((entry) => ({
        name: String(entry?.name ?? ''),
        url: String(entry?.url ?? ''),
        enabled: entry?.enabled !== false,
      }))
    : []
  renderDiscoveryIndexes()
  if ($('discovery-status')) $('discovery-status').textContent = ''

  // --- 编译器后端 ---
  const compiler = settings.compiler ?? {}
  if ($('compiler-backend')) $('compiler-backend').value = compiler.backend ?? 'keil'
  if ($('compiler-sdcc-path')) $('compiler-sdcc-path').value = compiler.sdccPath ?? ''
  if ($('compiler-model')) $('compiler-model').value = compiler.model ?? 'small'

  // --- 自动更新 ---
  const updater = settings.updater ?? {}
  if ($('updater-enabled')) $('updater-enabled').checked = updater.enabled === true
  if ($('updater-autodownload')) $('updater-autodownload').checked = updater.autoDownload === true
  if ($('updater-channel')) $('updater-channel').value = updater.channel ?? 'latest'
  if ($('updater-feed-url')) $('updater-feed-url').value = updater.feedUrl ?? ''
  api('/api/updater/status').then(renderUpdaterStatus).catch(() => renderUpdaterStatus(null))

  // --- 预设提示词（外挂文件，可在界面里改）---
  const prompts = settings.prompts ?? {}
  $('prompts-file').value = prompts.file ?? ''
  await refreshPresetsAdmin()
  await loadPresets()
  // Start on the user layer, which is the one people normally edit.
  $('presets-which').value = 'user'
  await loadPresetsSource()

  await refreshSkillsAdmin()
  await refreshDiagnostics(settings)
  await refreshTokens()
  $('settings-status').textContent = ''
  showSettingsTab(state.settingsTab ?? 'ai')
  // Silent pre-fill when there is something to authenticate with (a stored key or a
  // local endpoint); remote endpoints without a key would only 401.
  if (settings.ai.apiKeySet || /127\.0\.0\.1|localhost/.test(settings.ai.baseURL)) fetchModels({ silent: true })
  $('settings').classList.remove('hidden')
}

/** Every settings field as one patch (keys only when the user typed one). */
function formSettingsPatch() {
  flushModelEntry()
  const ai = {
    mode: $('ai-mode').value,
    baseURL: $('ai-baseurl').value.trim(),
    model: $('ai-model').value.trim(),
    temperature: Number($('ai-temp').value) || 0,
    // The CHAT answer limit (the inline-completion limit lives under ai.inline).
    maxTokens: Number($('ai-max-tokens').value) || 0,
    maxOutputChars: Number($('ai-max-chars').value) || 0,
    inline: {
      enabled: $('ai-inline').checked,
      maxTokens: Number($('ai-inline-tokens').value) || 96,
      debounceMs: Number($('ai-inline-debounce').value) || 300,
      url: $('ai-inline-url').value.trim(),
      model: $('ai-inline-model').value.trim(),
      baseURL: $('ai-inline-baseurl').value.trim(),
      multiline: $('ai-inline-multiline').value,
      apiStyle: $('ai-inline-api-style').value,
      disableThinking: $('ai-inline-disable-thinking').checked,
      maxPromptTokens: Number($('ai-inline-prompt-tokens').value) || 2048,
      partialMs: Number($('ai-inline-partial').value) || 350,
      disableInFiles: ($('ai-inline-disable-files')?.value ?? '')
        .split(/\r?\n|,/)
        .map((entry) => entry.trim())
        .filter(Boolean),
    },
  }
  const inlineKey = $('ai-inline-key').value.trim()
  if (inlineKey) ai.inline.apiKey = inlineKey
  const key = $('ai-key').value.trim()
  if (key) ai.apiKey = key
  return {
    ui: { language: globalThis.FixpointI18n?.language ?? state.settings.ui?.language ?? 'zh', theme: currentUiTheme() },
    ai,
    // The whole list, not just the active entry: the dialog edits several models
    // and one save should persist them all.
    models: state.modelConfigs.map((entry) => ({
      id: entry.id,
      label: entry.label ?? '',
      mode: entry.mode,
      baseURL: entry.baseURL,
      model: entry.model,
      contextWindow: entry.contextWindow ?? 0,
      maxOutputTokens: entry.maxOutputTokens ?? 0,
      reasoningEffort: entry.reasoningEffort ?? 'off',
      thinking: entry.thinking === true,
      supportsImages: entry.supportsImages === true,
      ...(entry.apiKey ? { apiKey: entry.apiKey } : {}),
    })),
    activeModelId: state.activeModelId,
    editor: {
      fontSize: Number($('editor-fontsize').value) || 13,
      wordWrap: $('editor-wordwrap').checked ? 'on' : 'off',
      minimap: $('editor-minimap').checked,
      tabSize: Number($('editor-tabsize').value) || 4,
    },
    background: readBackgroundForm(),
    splash: readSplashForm(),
    skills: {
      autoInject: $('skills-auto-inject').checked,
      sharedDsh: $('skills-shared-dsh').checked,
      dirs: $('skills-dirs')
        .value.split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
      descriptionMaxLength: Number($('skills-desc-max').value) || 500,
    },
    backup: {
      enabled: $('backup-enabled').checked,
      dir: $('backup-dir').value.trim(),
    },
    sync: {
      enabled: $('sync-enabled').checked,
      intervalMs: Number($('sync-interval').value) || 2000,
    },
    // Only the python path is a settings-level choice; port/baud/protocol are
    // remembered by the server after each flash and shown in the dialog.
    flash: {
      python: $('flash-python').value.trim(),
      universalDir: $('flash-universal-dir')?.value?.trim() ?? '',
    },
    prompts: {
      file: $('prompts-file').value.trim(),
    },
    discovery: {
      indexes: discoveryIndexesDraft,
    },
    compiler: {
      backend: $('compiler-backend')?.value || 'keil',
      sdccPath: $('compiler-sdcc-path')?.value?.trim() ?? '',
      model: $('compiler-model')?.value || 'small',
    },
    updater: readUpdaterForm(),
  }
}

async function saveSettings() {
  const saved = await post('/api/settings', formSettingsPatch())
  if (saved.error) {
    $('settings-status').textContent = t('保存失败: {error}', { error: saved.error })
    return
  }
  state.settings = { ...state.settings, ...saved }
  state.ai = saved.ai
  // The server redacts keys, so rebuild the list from what it returned: the typed
  // key leaves this page's memory and the placeholder becomes "已保存 ****abcd".
  state.modelConfigs = (saved.models ?? []).map((entry) => ({ ...entry }))
  state.activeModelId = saved.activeModelId ?? state.activeModelId
  renderModelList()
  loadModelEntry(state.modelConfigs.find((entry) => entry.id === state.activeModelId) ?? state.modelConfigs[0])
  state.chatModels = saved.models ?? state.chatModels
  state.chatModelId = saved.activeModelId ?? state.chatModelId
  renderChatModelChip()
  applyEditorSettings()
  applyBackgroundDom(saved.background)
  applySplashDom(saved.splash)
  renderAiChip(saved.ai)
  renderInlineChip()
  await loadSkills()
  await loadPresets()
  await refreshSkillsAdmin()
  await refreshPresetsAdmin()
  await refreshDiagnostics(state.settings)
  api('/api/updater/status').then(renderUpdaterStatus).catch(() => {})
  startSync()
  $('settings-status').textContent = t('已保存到 settings.json')
}

async function testAi() {
  $('settings-status').textContent = t('测试中…')
  const data = await post('/api/ai/test', { ai: formSettingsPatch().ai })
  if (data.ok) {
    $('settings-status').textContent = t('连接成功 ✔ {url} · 拿到 {count} 个模型{key}', {
      url: data.url,
      count: data.models.length,
      key: data.usedKey ? '' : t('（这个端点不需要密钥）'),
    })
    return
  }
  // A failed live probe can coexist with a cached list — say both, so the dialog
  // never shows "连接失败" next to a filled-in dropdown without explanation.
  const stale = (data.cachedModels ?? []).length
    ? `\n${t('（下拉里的 {count} 个模型是 {time} 缓存的，不是刚拿到的）', { count: data.cachedModels.length, time: formatTime(data.cachedAt) })}`
    : ''
  $('settings-status').textContent = t('连接失败 ✘ {error}{stale}', { error: data.error, stale })
  $('settings-status').title = (data.tried ?? []).join('\n')
}

async function clearAiKey() {
  const saved = await post('/api/settings', { ai: { clearApiKey: true } })
  state.ai = saved.ai
  state.modelConfigs = (saved.models ?? []).map((entry) => ({ ...entry }))
  renderModelList()
  loadModelEntry(state.modelConfigs.find((entry) => entry.id === state.activeModelId) ?? state.modelConfigs[0])
  renderAiChip(saved.ai)
  $('settings-status').textContent = t('已清除所有模型的密钥（含补全角色）')
}

/* ---------- C51 symbol intelligence: completion / hover / signature / F12 ---------- */

const C51_KEYWORDS = [
  'bit', 'sbit', 'sfr', 'sfr16', 'data', 'idata', 'pdata', 'xdata', 'code', 'bdata',
  'interrupt', 'using', 'reentrant', 'compact', 'large', 'small', '_at_', '_nop_', 'alien',
  'static', 'extern', 'const', 'volatile', 'unsigned', 'signed', 'char', 'int', 'long',
  'float', 'double', 'void', 'struct', 'union', 'enum', 'typedef', 'return', 'if', 'else',
  'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue', 'goto', 'sizeof',
]

/** Index entries minus C51 runtime internals (empty until /api/symbols answers). */
function indexedSymbols() {
  return (state.symbols?.symbols ?? []).filter((symbol) => !symbol.system)
}

/** Case-insensitive symbol lookup. */
function findSymbol(name) {
  const wanted = String(name ?? '').toLowerCase()
  return indexedSymbols().find((symbol) => symbol.name.toLowerCase() === wanted)
}

/** Right-hand text of a completion row: address, parameter list, or type. */
function symbolDetailText(symbol) {
  if (symbol.address) return `${symbol.space ? `${symbol.space}:` : ''}${symbol.address}`
  if (symbol.params?.length) return `(${symbol.params.join(', ')})`
  return symbol.type || symbol.detail || ''
}

/** Monaco completion kind for one index entry. */
function symbolCompletionKind(monaco, symbol) {
  switch (symbol.kind) {
    case 'function': return monaco.languages.CompletionItemKind.Function
    case 'macro': return monaco.languages.CompletionItemKind.Constant
    case 'struct': return monaco.languages.CompletionItemKind.Struct
    case 'typedef': return monaco.languages.CompletionItemKind.Interface
    default: return monaco.languages.CompletionItemKind.Variable
  }
}

/** Markdown for the hover card. */
function symbolMarkdown(symbol) {
  const lines = [`**${symbol.name}** · ${symbol.kind}${symbol.from === 'linker' ? t('（来自链接映射）') : ''}`]
  if (symbol.type) lines.push(t('类型: {type}', { type: `\`${symbol.type}\`` }))
  if (symbol.params?.length) lines.push(t('参数: {params}', { params: `\`(${symbol.params.join(', ')})\`` }))
  if (symbol.address) lines.push(t('地址: {address}', { address: `\`${symbol.space ? `${symbol.space}:` : ''}${symbol.address}\`` }))
  if (symbol.members?.length) lines.push(t('成员: {members}', { members: symbol.members.map((member) => `${member.type} ${member.name}`).join('; ') }))
  if (symbol.detail && !symbol.address) lines.push(symbol.detail)
  if (symbol.source?.file) lines.push(t('定义: {file}:{line}', { file: symbol.source.file, line: symbol.source.line }))
  return { value: lines.join('\n\n') }
}

/** Show what the index found, and whether the linker map may be stale. */
function renderSymbolChip() {
  const chip = $('symbol-chip')
  const index = state.symbols
  if (!index || index.error) {
    chip.textContent = t('符号: 不可用')
    chip.className = 'chip bad'
    chip.title = index?.error ?? ''
    return
  }
  const stats = index.stats ?? {}
  const bits = (stats.sfr ?? 0) + (stats.sfr16 ?? 0) + (stats.sbit ?? 0)
  chip.textContent = t('符号: {bits} 个寄存器/位 · {functions} 个函数 · {headers} 个头文件', {
    bits,
    functions: stats.function ?? 0,
    headers: index.headers?.length ?? 0,
  })
  chip.className = `chip ${index.linkerMap?.stale ? 'bad' : ''}`
  chip.title = [
    t('索引头文件: {files}', { files: (index.headers ?? []).join(', ') || t('(无)') }),
    t('链接映射: {count} 个符号{stale}', {
      count: index.linkerMap?.count ?? 0,
      stale: index.linkerMap?.stale ? t('（⚠ 可能过期：源码比映射新，先编译一次）') : '',
    }),
    t('工程源码: {files}', { files: (index.sources?.sources ?? []).join(', ') || t('(无)') }),
  ].join('\n')
}

/** Register C51 completion, hover, signature help and the F12 jump. */
function registerC51Intelligence(monaco) {
  const linePrefix = (model, position) =>
    model.getValueInRange({
      startLineNumber: position.lineNumber,
      startColumn: 1,
      endLineNumber: position.lineNumber,
      endColumn: position.column,
    })

  monaco.languages.registerCompletionItemProvider('c51', {
    triggerCharacters: ['.', '>'],
    provideCompletionItems(model, position) {
      const line = linePrefix(model, position)
      // Member completion: `obj.` or `ptr->`
      const member = /([A-Za-z_]\w*)\s*(?:\.|->)\s*\w*$/.exec(line)
      if (member) {
        const variable = findSymbol(member[1])
        const typeName = (variable?.type ?? '').replace(/^struct\s+/, '').trim()
        const members = variable?.members ?? state.symbols?.structs?.[typeName] ?? []
        const memberSuggestions = members.map((entry) => ({
          label: entry.name,
          kind: monaco.languages.CompletionItemKind.Field,
          detail: entry.type,
          insertText: entry.name,
        }))
        if (memberSuggestions.length) return { suggestions: memberSuggestions }
      }

      const word = /([A-Za-z_]\w*)$/.exec(line)?.[1] ?? ''
      const range = word
        ? {
            startLineNumber: position.lineNumber,
            startColumn: position.column - word.length,
            endLineNumber: position.lineNumber,
            endColumn: position.column,
          }
        : undefined
      const suggestions = []
      for (const symbol of indexedSymbols()) {
        suggestions.push({
          label: symbol.name,
          kind: symbolCompletionKind(monaco, symbol),
          detail: symbolDetailText(symbol),
          documentation: symbolMarkdown(symbol),
          insertText: symbol.name,
          range,
          // project symbols first, then header symbols, then linker-only names
          sortText: `${symbol.from === 'source' ? '0' : symbol.from === 'header' ? '1' : '2'}${symbol.name}`,
        })
      }
      for (const keyword of C51_KEYWORDS) {
        suggestions.push({
          label: keyword,
          kind: monaco.languages.CompletionItemKind.Keyword,
          insertText: keyword,
          range,
          sortText: `3${keyword}`,
        })
      }
      return { suggestions }
    },
  })

  monaco.languages.registerHoverProvider('c51', {
    provideHover(model, position) {
      const word = model.getWordAtPosition(position)
      const symbol = word ? findSymbol(word.word) : undefined
      if (!symbol) return null
      return {
        range: new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn),
        contents: [symbolMarkdown(symbol)],
      }
    },
  })

  monaco.languages.registerSignatureHelpProvider('c51', {
    signatureHelpTriggerCharacters: ['(', ','],
    provideSignatureHelp(model, position) {
      const text = model.getValueInRange({
        startLineNumber: 1,
        startColumn: 1,
        endLineNumber: position.lineNumber,
        endColumn: position.column,
      })
      const call = /([A-Za-z_]\w*)\s*\(([^()]*)$/.exec(text)
      const symbol = call ? findSymbol(call[1]) : undefined
      if (!symbol?.params?.length) return null
      return {
        value: {
          signatures: [
            {
              label: `${symbol.type ?? 'void'} ${symbol.name}(${symbol.params.join(', ')})`,
              parameters: symbol.params.map((parameter) => ({ label: parameter })),
            },
          ],
          activeSignature: 0,
          activeParameter: call[2].split(',').length - 1,
        },
        dispose() {},
      }
    },
  })

  // F12 goes through the host instead of Monaco's file URIs: standalone Monaco
  // cannot open arbitrary files, and the host enforces the project-directory rule.
  state.editor.addAction({
    id: 'c51.gotoDefinition',
    label: t('跳转到定义'),
    keybindings: [monaco.KeyCode.F12],
    run: async () => {
      const position = state.editor.getPosition()
      const word = state.editor.getModel().getWordAtPosition(position)
      const symbol = word ? findSymbol(word.word) : undefined
      if (!symbol?.source?.file) {
        appendMessage('ai', t('跳转'), t('未找到 {word} 的定义', { word: word?.word ?? t('(空白)') }))
        return
      }
      const file = symbol.source.file
      const allowed = (state.readRoots ?? []).some((root) => {
        const prefix = root.replace(/[\\/]+$/, '').toLowerCase()
        return file.toLowerCase() === prefix || file.toLowerCase().startsWith(`${prefix}\\`)
      })
      if (!allowed) {
        appendMessage('ai', t('跳转到定义'), t('{name} 定义在可读范围之外：\n{file}:{line}', { name: symbol.name, file, line: symbol.source.line }))
        return
      }
      const opened = await openFileByPath(file)
      if (!opened) return
      state.editor.revealLineInCenter(symbol.source.line)
      state.editor.setPosition({ lineNumber: symbol.source.line, column: 1 })
      state.editor.focus()
    },
  })
}

/* ---------- Inline (ghost text) completion ---------- */

const inlineStats = { ms: 0, cached: false, errors: 0, shown: 0 }

/** Show inline-completion latency/state in the toolbar. */
function renderInlineChip() {
  const chip = $('inline-chip')
  const config = state.ai?.inline
  if (!chip) return
  if (!config) {
    chip.textContent = t('补全: —')
    chip.className = 'chip dim'
    return
  }
  if (!config.enabled) {
    chip.textContent = t('补全: 已关闭')
    chip.className = 'chip dim'
    chip.title = t('在 ⚙ AI 设置里可打开行内补全')
    return
  }
  const parts = [inlineStats.ms ? `${inlineStats.ms} ms` : t('待触发')]
  if (inlineStats.cached) parts.push(t('缓存'))
  if (inlineStats.deduped) parts.push(t('合并'))
  if (inlineStats.plan) parts.push(inlineStats.plan === 'chat' ? t('对话兜底') : 'FIM')
  if (inlineStats.shown) parts.push(t('出字 {count} 次', { count: inlineStats.shown }))
  if (inlineStats.notes?.length) parts.push(t('后处理 {count}', { count: inlineStats.notes.length }))
  if (inlineStats.errors) parts.push(t('失败 {count}', { count: inlineStats.errors }))
  chip.textContent = t('补全: {parts}', { parts: parts.join(' · ') })
  chip.className = `chip ${inlineStats.errors ? 'bad' : ''}`
  chip.title = [
    t('行内补全（Ghost text）：{url}', { url: config.url || t('(自动选择端点)') }),
    t('协议: {style}  最近一次: {plan}', { style: config.apiStyle || 'auto', plan: inlineStats.plan || t('(未触发)') }),
    t('模型: {model}  端点: {url}', { model: config.model || t('(跟随聊天模型)'), url: config.baseURL || t('(跟随聊天 BaseURL)') }),
    t('一次最多生成 {max} 个词元 · 参考上文最多 {context} 个词元 · 停 {debounce} 毫秒才请求 · {multiline}', {
      max: config.maxTokens,
      context: config.maxPromptTokens,
      debounce: config.debounceMs,
      multiline: multilineNote(config.multiline),
    }),
    t('停止符={stop}', { stop: JSON.stringify(config.stop) }),
    inlineStats.notes?.length ? t('最近一次后处理: {notes}', { notes: inlineStats.notes.join('；') }) : '',
    inlineStats.context,
    t('Tab 接受；输入时自动请求，上一条请求会被取消'),
  ]
    .filter(Boolean)
    .join('\n')
}

/**
 * Register inline (ghost text) completion.
 *
 * Monaco calls this on every keystroke and cancels the previous token, so the
 * pattern is: debounce inside the provider, abort the in-flight request when the
 * token is cancelled, and keep the answer tiny — a late ghost text is worse than
 * none. Only a cursor right after non-blank code is worth asking about.
 */
function registerInlineCompletion(monaco) {
  monaco.languages.registerInlineCompletionsProvider('c51', {
    async provideInlineCompletions(model, position, context, token) {
      const config = state.ai?.inline
      // Instrumentation for verify/inline-test.mjs: prove what the provider saw
      // and returned, independent of whether Monaco chose to paint it.
      const debug = (window.__inlineDebug = window.__inlineDebug ?? { calls: 0, returned: 0, lastText: '', lastError: '' })
      debug.calls += 1
      debug.lastError = ''
      if (!config?.enabled) {
        debug.lastError = 'disabled'
        return { items: [] }
      }

      const lineBefore = model.getLineContent(position.lineNumber).slice(0, position.column - 1)
      if (!lineBefore.trim()) return { items: [] } // never guess on a blank line
      if (position.column <= 1) return { items: [] }

      await new Promise((resolve) => setTimeout(resolve, config.debounceMs ?? 300))
      if (token.isCancellationRequested) return { items: [] }

      const firstLine = Math.max(1, position.lineNumber - 80)
      const lastLine = Math.min(model.getLineCount(), position.lineNumber + 40)
      const prefix = model
        .getValueInRange({
          startLineNumber: firstLine,
          startColumn: 1,
          endLineNumber: position.lineNumber,
          endColumn: position.column,
        })
        .slice(-2000)
      const suffix = model
        .getValueInRange({
          startLineNumber: position.lineNumber,
          startColumn: position.column,
          endLineNumber: lastLine,
          endColumn: model.getLineMaxColumn(lastLine),
        })
        .slice(0, 600)

      // The multi-line decision is made by the host (keil-completion.mjs), so the
      // rule exists in exactly one place and is unit-tested.
      const controller = new AbortController()
      token.onCancellationRequested(() => controller.abort())
      try {
        const data = await api('/api/complete', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            project: state.settings.project,
            filePath: state.current?.path ?? '',
            prefix,
            suffix,
            multilineMode: config.multiline,
            maxPromptTokens: config.maxPromptTokens,
          }),
          signal: controller.signal,
        })
        if (!data.ok || !data.text) {
          if (data.error) {
            inlineStats.errors += 1
            renderInlineChip()
          }
          return { items: [] }
        }
        inlineStats.ms = data.ms ?? 0
        inlineStats.cached = Boolean(data.cached)
        inlineStats.deduped = Boolean(data.deduped)
        inlineStats.plan = data.plan?.kind || inlineStats.plan || ''
        inlineStats.notes = data.notes ?? []
        inlineStats.model = data.model ?? ''
        inlineStats.context = data.truncated ? t('上文太长，已自动截断') : ''
        inlineStats.shown += 1
        renderInlineChip()
        const text = String(data.text).replace(/\s+$/, '')
        if (!text.trim()) return { items: [] }
        debug.returned += 1
        debug.lastText = text
        // Monaco REQUIRES an explicit range. Without one it assumes the current
        // word is the replacement range and then silently drops any item whose
        // insertText does not start with that word — every completion vanished.
        // An empty range at the cursor means "insert here, replace nothing".
        // (Verified with verify/inline-range.mjs: no range -> ghostCount 0,
        //  empty range -> ghostCount 1.)
        const range = new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column)
        return { items: [{ insertText: text, range, completeBracketPairs: true }] }
      } catch (error) {
        if (error.name !== 'AbortError') {
          inlineStats.errors += 1
          renderInlineChip()
        }
        return { items: [] }
      }
    },
    freeInlineCompletions() {
      // Nothing to release: items are plain objects.
    },
  })
}

/* ---------- Monaco bootstrap ---------- */

/** Load Monaco and create the editor. Returns a promise that resolves once the
 *  editor exists, because the AMD load is asynchronous and the first
 *  openFile() would otherwise race it and render nothing. */
function startMonaco() {
  return new Promise((resolve) => {
    require.config({ paths: { vs: '/vs' } })
    require(['vs/editor/editor.main'], (monaco) => {
    state.monaco = monaco
    defineFixpointMonacoThemes(monaco)
    monaco.languages.register({ id: 'c51' })
    monaco.languages.setLanguageConfiguration('c51', {
      comments: { lineComment: '//', blockComment: ['/*', '*/'] },
      brackets: [
        ['{', '}'],
        ['[', ']'],
        ['(', ')'],
      ],
      autoClosingPairs: [
        { open: '{', close: '}' },
        { open: '[', close: ']' },
        { open: '(', close: ')' },
        { open: '"', close: '"' },
        { open: "'", close: "'" },
      ],
    })
    // C51 adds storage classes, memory-space keywords and SFR syntax on top of C.
    monaco.languages.setMonarchTokensProvider('c51', {
      keywords: [
        'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum', 'extern',
        'float', 'for', 'goto', 'if', 'int', 'long', 'register', 'return', 'short', 'signed', 'sizeof', 'static',
        'struct', 'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while',
        'bit', 'sbit', 'sfr', 'sfr16', 'data', 'idata', 'pdata', 'xdata', 'code', 'bdata', 'interrupt', 'using',
        'reentrant', 'compact', 'large', 'small', '_at_', '_nop_', 'alien',
      ],
      builtins: [
        'P0', 'P1', 'P2', 'P3', 'PSW', 'ACC', 'B', 'SP', 'DPL', 'DPH', 'IE', 'IP', 'TMOD', 'TCON', 'TH0', 'TL0',
        'TH1', 'TL1', 'SCON', 'SBUF', 'PCON', 'EA', 'ET0', 'ET1', 'EX0', 'EX1', 'ES', 'TR0', 'TR1', 'TF0', 'TF1',
        'TI', 'RI', 'IT0', 'IT1',
      ],
      tokenizer: {
        root: [
          [/[a-zA-Z_]\w*/, { cases: { '@keywords': 'keyword', '@builtins': 'type.identifier', '@default': 'identifier' } }],
          { include: '@whitespace' },
          [/[{}()\[\]]/, '@brackets'],
          [/[;,.]/, 'delimiter'],
          [/\d*\.\d+([eE][\-+]?\d+)?/, 'number.float'],
          [/0[xX][0-9a-fA-F]+/, 'number.hex'],
          [/\d+/, 'number'],
          [/"([^"\\]|\\.)*$/, 'string.invalid'],
          [/"/, 'string', '@string'],
        ],
        whitespace: [
          [/[ \t\r\n]+/, ''],
          [/\/\*/, 'comment', '@comment'],
          [/\/\/.*$/, 'comment'],
        ],
        comment: [
          [/[^\/*]+/, 'comment'],
          [/\*\//, 'comment', '@pop'],
          [/[\/*]/, 'comment'],
        ],
        string: [
          [/[^\\"]+/, 'string'],
          [/\\./, 'string.escape.invalid'],
          [/"/, 'string', '@pop'],
        ],
      },
    })

    state.editor = monaco.editor.create($('editor'), {
      value: t('// 选择左侧文件开始编辑'),
      language: 'c51',
      theme: monacoThemeName(currentUiTheme()),
      automaticLayout: true,
      glyphMargin: true,
      fontSize: 13,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      inlineSuggest: { enabled: true },
    })
    state.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveCurrent())
    state.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyS, () => saveAs())
    state.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyF, () => openSearchModal())
    state.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyW, () => closeTab())
    state.editor.addCommand(monaco.KeyCode.F7, () => build('build'))
    // Track "has unsaved edits" so the external-change watcher knows whether it may
    // reload the file silently or must ask first.
    state.editor.onDidChangeModelContent(() => {
      if (state.current) {
        const value = state.editor.getValue()
        state.dirty = value !== state.current.text
        const tab = activeTab()
        if (tab) {
          tab.text = value
          tab.dirty = state.dirty
        }
      }
      renderFileChip()
    })
    state.editor.onMouseDown((event) => handleEditorMouseDown(event))
    registerC51Intelligence(monaco)
    registerInlineCompletion(monaco)
      resolve()
    })
  })
}

/* ---------- resizable panes + minimisable AI panel ---------- */

/**
 * Three columns are drag-resizable left/right; the AI reply area and the problems
 * pane are drag-resizable up/down (double-click a splitter resets it). The AI
 * column can be folded into a narrow rail — "closed" but recoverable. All of it is
 * per-machine view state in localStorage, not settings.json.
 */
// v2: the reply area's meaning changed (it is a hard height inside a pane that now
// keeps the composer intact). A v1 `reply` value made the answer area stay at the
// old, tiny height forever, so v1's reply is deliberately NOT carried over — one
// fresh start, the other columns are kept.
const PANE_STORE_KEY = 'fixpoint.panes.v2'
const PANE_STORE_KEY_V1 = 'fixpoint.panes.v1'
const PANE_DEFAULTS = { files: null, chat: null, reply: null, problems: null, minimized: false }
let paneState = { ...PANE_DEFAULTS }

function loadPaneState() {
  try {
    const raw = localStorage.getItem(PANE_STORE_KEY)
    if (raw) return { ...PANE_DEFAULTS, ...JSON.parse(raw) }
    const legacy = localStorage.getItem(PANE_STORE_KEY_V1)
    if (!legacy) return { ...PANE_DEFAULTS }
    const old = JSON.parse(legacy)
    return { ...PANE_DEFAULTS, ...old, reply: null }
  } catch {
    return { ...PANE_DEFAULTS }
  }
}

function savePaneState() {
  try {
    localStorage.setItem(PANE_STORE_KEY, JSON.stringify(paneState))
  } catch {
    // private mode / storage full: the layout just will not stick
  }
}

const PANE_PROPERTIES = {
  files: '--files-w',
  chat: '--chat-w',
  reply: '--reply-h',
  problems: '--problems-h',
}

/**
 * Height the composer keeps when the reply area is dragged/resized.
 *
 * The composer is content-sized and pinned to the bottom (`margin-top: auto`), so
 * this is measured from the DOM; the constant is only a floor for the first frame,
 * when the controls block may still be 0 tall.
 */
const REPLY_RESERVE_PX = 210

/** Measured composer height (+ the splitter), with REPLY_RESERVE_PX as a floor. */
function composerReserve() {
  const height = document.querySelector('.chat-controls')?.getBoundingClientRect().height ?? 0
  return Math.max(REPLY_RESERVE_PX, Math.round(height) + 12)
}

function applyPaneSize(which) {
  const property = PANE_PROPERTIES[which]
  const value = paneState[which]
  if (Number.isFinite(value)) document.documentElement.style.setProperty(property, `${value}px`)
  else document.documentElement.style.removeProperty(property)
  if (which === 'reply') $('pane-chat').classList.toggle('sized', Number.isFinite(value))
}

function setChatMinimized(minimized, { persist = true } = {}) {
  $('pane-chat').classList.toggle('minimized', minimized)
  $('split-chat').classList.toggle('hidden', minimized)
  paneState.minimized = minimized
  if (persist) savePaneState()
  // The editor gained/lost width; Monaco's automaticLayout handles the normal
  // editor, but the diff layer may need an explicit measure.
  requestAnimationFrame(() => {
    state.editor?.layout()
    if (state.diffEditor) state.diffEditor.layout()
  })
}

/** Left/right splitter: files | editor | AI. */
function startColumnDrag(which, handle, event) {
  event.preventDefault()
  const pane = $(which === 'files' ? 'pane-files' : 'pane-chat')
  const startX = event.clientX
  const startWidth = pane.getBoundingClientRect().width
  const editorMinimum = 320
  const otherPane = which === 'files'
    ? (paneState.minimized ? 42 : (paneState.chat ?? 340))
    : (paneState.files ?? 230)
  const room = window.innerWidth - otherPane - editorMinimum - 20
  const minimum = which === 'files' ? 150 : 240
  const maximum = Math.max(minimum, Math.min(which === 'files' ? 520 : 760, room))
  handle.classList.add('dragging')
  document.body.classList.add('resizing')
  const move = (moveEvent) => {
    const delta = which === 'files' ? moveEvent.clientX - startX : startX - moveEvent.clientX
    const width = Math.round(Math.min(maximum, Math.max(minimum, startWidth + delta)))
    paneState[which] = width
    applyPaneSize(which)
  }
  const finish = () => {
    handle.classList.remove('dragging')
    document.body.classList.remove('resizing')
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', finish)
    savePaneState()
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', finish)
}

/**
 * Up/down splitter: the AI reply area (above) and the problems pane (below).
 * `reply` grows downwards; `problems` grows upwards (drag the bar up).
 */
function startRowDrag(which, handle, event) {
  event.preventDefault()
  const chatPane = $('pane-chat')
  const startY = event.clientY
  const startHeight = which === 'reply'
    ? $('transcript').getBoundingClientRect().height
    : $('pane-problems').getBoundingClientRect().height
  const minimum = which === 'reply' ? 80 : 60
  // Always leave the composer intact (reply) / a usable editor (problems). The
  // composer's height is measured, not assumed: it is sized by its content now.
  const maximum = which === 'reply'
    ? Math.max(minimum, chatPane.getBoundingClientRect().height - composerReserve())
    : Math.max(minimum, Math.min(420, window.innerHeight * 0.45))
  handle.classList.add('dragging')
  document.body.classList.add('resizing-v')
  const move = (moveEvent) => {
    const delta = which === 'reply' ? moveEvent.clientY - startY : startY - moveEvent.clientY
    const height = Math.round(Math.min(maximum, Math.max(minimum, startHeight + delta)))
    paneState[which] = height
    applyPaneSize(which)
  }
  const finish = () => {
    handle.classList.remove('dragging')
    document.body.classList.remove('resizing-v')
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', finish)
    savePaneState()
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', finish)
}

/**
 * Keep every pane inside the window after a resize.
 *
 * Two failures this exists for, both measured on a 400x866 window:
 *   - a stored `--chat-w: 380px` put the AI pane's right edge at x=540, i.e. 140px
 *     of it rendered past the window and looked "cut off";
 *   - a stored `--reply-h: 700px` inside a 548px pane pushed the textarea to
 *     y=981, entirely below the window, so the composer disappeared.
 * Stored values are what CSS actually applied, so they are the primary source;
 * measurements are only a fallback (at first paint the panes can still be 0 wide).
 */
function fitPanesToWindow() {
  const width = window.innerWidth
  const height = window.innerHeight
  const chatPane = $('pane-chat')
  const filesPane = $('pane-files')
  let chat = paneState.minimized
    ? 42
    : Number.isFinite(paneState.chat)
      ? paneState.chat
      : (chatPane?.getBoundingClientRect().width ?? 0)
  const files = Number.isFinite(paneState.files)
    ? paneState.files
    : (filesPane?.getBoundingClientRect().width ?? 0)

  // Columns: never wider than the window (the editor flexes into what is left).
  const room = Math.max(240, width - 20)
  if (files + chat > room) {
    const overflow = files + chat - room
    if (!paneState.minimized && chat > 240) {
      paneState.chat = Math.max(240, Math.round(chat - overflow))
      applyPaneSize('chat')
      chat = paneState.chat
    }
    const filesTarget = Math.max(150, Math.round(files - Math.max(0, files + chat - room)))
    if (Number.isFinite(paneState.files) && filesTarget < files) {
      paneState.files = filesTarget
      applyPaneSize('files')
    }
  }

  if (Number.isFinite(paneState.problems)) {
    const maximum = Math.max(60, Math.min(420, Math.round(height * 0.45)))
    if (paneState.problems > maximum) {
      paneState.problems = maximum
      applyPaneSize('problems')
    }
  }

  // Rows: the reply area may use whatever the measured composer leaves.
  if (Number.isFinite(paneState.reply)) {
    const paneHeight = chatPane?.getBoundingClientRect().height || Math.max(320, height - 140)
    const maximum = Math.max(80, Math.round(paneHeight - composerReserve()))
    if (paneState.reply > maximum) {
      paneState.reply = maximum
      applyPaneSize('reply')
    }
  }
  savePaneState()
}

function initPanes() {
  paneState = loadPaneState()
  for (const which of ['files', 'chat', 'reply', 'problems']) applyPaneSize(which)
  setChatMinimized(paneState.minimized === true, { persist: false })
  for (const [which, id] of [
    ['files', 'split-files'],
    ['chat', 'split-chat'],
  ]) {
    const handle = $(id)
    handle.addEventListener('pointerdown', (event) => startColumnDrag(which, handle, event))
    handle.addEventListener('dblclick', () => {
      paneState[which] = null
      applyPaneSize(which)
      savePaneState()
    })
  }
  for (const [which, id] of [
    ['reply', 'split-reply'],
    ['problems', 'split-problems'],
  ]) {
    const handle = $(id)
    handle.addEventListener('pointerdown', (event) => startRowDrag(which, handle, event))
    handle.addEventListener('dblclick', () => {
      paneState[which] = null
      applyPaneSize(which)
      savePaneState()
    })
  }
  $('btn-chat-min').onclick = () => setChatMinimized(true)
  $('btn-chat-restore').onclick = () => setChatMinimized(false)
  window.addEventListener('resize', () => {
    syncComposerHeight()
    fitPanesToWindow()
  })
  // The composer's height changes with the window width (the button rows wrap), so
  // keep `--composer-h` in step instead of trusting one measurement.
  if (typeof ResizeObserver === 'function') {
    const controls = document.querySelector('.chat-controls')
    if (controls) new ResizeObserver(() => syncComposerHeight()).observe(controls)
  }
  // Stored sizes are applied before this point; a window that is now smaller than
  // they are would otherwise keep the oversized layout until the next resize.
  syncComposerHeight()
  fitPanesToWindow()
}

/**
 * Publish the composer's measured height as `--composer-h`.
 *
 * style.css uses it as the reply area's ceiling (`calc(100% - var(--composer-h))`).
 * Hard-coding a number there is what left the last button row clipped: the composer
 * is 286px tall in a wide window and taller when the button rows wrap.
 */
function syncComposerHeight() {
  const controls = document.querySelector('.chat-controls')
  if (!controls) return
  // scrollHeight is the height the block NEEDS; rect.height is what it currently has.
  // Taking the larger one matters: feeding a squeezed height back into the ceiling
  // would ratchet the reply area up and squeeze the composer further each frame.
  const height = Math.round(Math.max(controls.getBoundingClientRect().height, controls.scrollHeight))
  if (height <= 0) return
  const value = `${height + 6}px`
  if (document.documentElement.style.getPropertyValue('--composer-h') === value) return
  document.documentElement.style.setProperty('--composer-h', value)
}

/* ---------- following files changed by other programs ---------- */

/** Small toolbar chip: what the external-change watcher is doing right now. */
function setSyncChip(text, kind = 'dim', title = '') {
  const chip = $('sync-chip')
  if (!chip) return
  chip.textContent = t('同步: {text}', { text })
  chip.className = `chip ${kind}`
  chip.title = title
}

/**
 * A message that must SURVIVE the next poll. Without this the "read in an
 * external change" notice was overwritten by "up to date" within milliseconds —
 * the end-to-end test caught exactly that.
 */
function setSyncNotice(text, kind = '', title = '', holdMs = 6000) {
  setSyncChip(text, kind, title)
  syncState.noticeUntil = Date.now() + holdMs
}

/** One poll: pick up files changed outside this window, never clobbering edits. */
async function pollSync() {
  if (syncState.busy || state.settings?.sync?.enabled === false) return
  const project = state.settings?.project
  if (!project) return
  syncState.busy = true
  try {
    const current = state.current?.path ?? ''
    const query = `/api/sync?project=${encodeURIComponent(project)}${current ? `&path=${encodeURIComponent(current)}` : ''}`
    const data = await api(query).catch(() => null)
    if (!data?.ok) {
      setSyncChip(t('检查失败'), 'dim', t('拿不到文件改动时间，工程可能被移动了'))
      return
    }
    // 1) the file open in the editor
    const fileMtime = data.file?.mtimeMs ?? 0
    if (current && fileMtime) {
      if (syncState.fileMtime && fileMtime !== syncState.fileMtime) await handleExternalChange(current)
      syncState.fileMtime = fileMtime
    }
    // 2) the project's sources and the hex artefact: refresh the tree and chips only
    let changed = false
    for (const source of data.sources ?? []) {
      const known = syncState.sources.get(source.path)
      if (known !== undefined && known !== source.mtimeMs) changed = true
      syncState.sources.set(source.path, source.mtimeMs)
    }
    if (changed) await loadProject(project, { keepFile: true })
    if (!syncState.conflict && Date.now() > syncState.noticeUntil) {
      setSyncChip(
        t('已是最新 {time}', { time: formatTime(new Date().toISOString()) }),
        'dim',
        t('每 {ms} 毫秒检查一次工程里的文件变化', { ms: data.intervalMs ?? 2000 }),
      )
    }
  } finally {
    syncState.busy = false
  }
}

/** A file changed on disk: read it in, unless this window has unsaved edits. */
async function handleExternalChange(path) {
  if (!state.dirty) {
    await openFileByPath(path, { forceReload: true })
    setSyncNotice(t('已自动读入外部改动'), '', t('{time} 重新读取了 {path}', { time: formatTime(new Date().toISOString()), path }))
    return
  }
  syncState.conflict = true
  const tab = findTab(path)
  if (tab) tab.conflict = true
  setSyncChip(
    t('有冲突：文件被外部改过'),
    'bad',
    t('{path}\n你在本窗口也有还没保存的修改，所以我没有覆盖它。\n点这里 = 放弃你的修改，重新读磁盘上的那一版。', { path }),
  )
}

/** (Re)start the watcher according to the settings. */
function startSync() {
  clearInterval(syncState.timer)
  if (state.settings?.sync?.enabled === false) {
    setSyncChip(t('已关闭'), 'dim', t('可以在"设置 → 文件"里打开'))
    return
  }
  const interval = Math.max(500, Number(state.settings?.sync?.intervalMs ?? 2000))
  syncState.timer = setInterval(pollSync, interval)
  pollSync()
}

/**
 * A promise-based text prompt.
 *
 * IMPORTANT: `window.prompt()` is NOT supported in Electron (it logs an error and
 * returns null), so every "type a name" flow must use this instead.
 */
function askText({ title, label = t('名称'), value = '', hint = '' }) {
  return new Promise((resolve) => {
    $('prompt-title').textContent = title
    $('prompt-label').textContent = label
    $('prompt-input').value = value
    $('prompt-hint').textContent = hint
    $('prompt-status').textContent = ''
    // `#ask-modal`, NOT `#prompt`: the chat textarea already owns that id, and
    // reusing it made getElementById return the textarea so this dialog never
    // appeared (the "新建文件没反应" bug).
    $('ask-modal').classList.remove('hidden')
    $('prompt-input').focus()
    $('prompt-input').select()
    const finish = (result) => {
      $('ask-modal').classList.add('hidden')
      $('btn-prompt-ok').onclick = null
      $('btn-prompt-close').onclick = null
      $('prompt-input').onkeydown = null
      resolve(result)
    }
    $('btn-prompt-ok').onclick = () => finish($('prompt-input').value.trim() || null)
    $('btn-prompt-close').onclick = () => finish(null)
    $('prompt-input').onkeydown = (event) => {
      if (event.key === 'Enter') finish($('prompt-input').value.trim() || null)
      if (event.key === 'Escape') finish(null)
    }
  })
}

/* ---------- preset prompts (external files, editable) ---------- */

/** Load the merged preset list and fill the dropdown. */
async function loadPresets() {
  const select = $('preset')
  if (!select) return
  const data = await api(`/api/prompts?project=${encodeURIComponent(state.settings.project ?? '')}`).catch(() => null)
  state.presets = data?.prompts ?? []
  state.presetsUsedBundled = data?.usedBundled === true
  state.presetsBundledReason = data?.bundledReason ?? ''
  const previous = select.value
  select.textContent = ''
  const none = document.createElement('option')
  none.value = ''
  none.textContent = state.presets.length
    ? t('（选一条预设提示词，填进下面的输入框）')
    : t('（没有预设：见"设置 → 预设提示词"）')
  select.appendChild(none)
  for (const preset of state.presets) {
    const option = document.createElement('option')
    option.value = preset.name
    option.textContent = preset.name
    option.title = [preset.description, t('来自: {path}', { path: preset.path })].filter(Boolean).join('\n')
    select.appendChild(option)
  }
  select.value = state.presets.some((preset) => preset.name === previous) ? previous : ''
  $('preset-hint').textContent = state.presets.length
    ? t('{count} 条{bundled}', { count: state.presets.length, bundled: state.presetsUsedBundled ? t('（内置兜底）') : '' })
    : ''
  $('preset-hint').title = state.presetsUsedBundled ? state.presetsBundledReason : t('来自你自己的预设文件')
}

/** Put the chosen preset text into the chat box (the user can still edit it). */
function applyPreset() {
  const preset = (state.presets ?? []).find((entry) => entry.name === $('preset').value)
  if (!preset) return
  $('prompt').value = preset.text
  $('prompt').focus()
  $('preset-hint').textContent = preset.from === 'bundled' ? t('内置兜底（你还没配置预设）') : t('来自 {source}', { source: preset.from })
}

/** Load one preset layer into the JSON editor. */
async function loadPresetsSource() {
  const which = $('presets-which').value
  const data = await api(
    `/api/prompts/source?which=${encodeURIComponent(which)}&project=${encodeURIComponent(state.settings.project ?? '')}`,
  ).catch((error) => ({ error: error.message }))
  if (data.error) {
    $('settings-status').textContent = t('载入失败: {error}', { error: data.error })
    return
  }
  $('presets-json').value = data.text
  $('settings-status').textContent = data.exists
    ? t('已载入 {which} 层: {path}', { which, path: data.path })
    : t('这一层还没有文件（{path}）——点"生成可编辑副本"或直接在下面写内容后保存', { path: data.path })
}

/** Save the JSON editor back into the chosen layer (the server validates it). */
async function savePresetsSource() {
  const which = $('presets-which').value
  const data = await post('/api/prompts/save', {
    which,
    text: $('presets-json').value,
    project: state.settings.project,
  }).catch((error) => ({ error: error.message }))
  $('settings-status').textContent = data.error
    ? t('保存失败: {error}', { error: data.error })
    : t('已保存 {count} 条预设到 {which} 层: {path}', { count: data.count, which, path: data.path })
  if (!data.error) {
    await loadPresets()
    await refreshPresetsAdmin()
  }
}

/** Show where presets come from, and let the user open/create the editable file. */
async function refreshPresetsAdmin() {
  const host = $('presets-info')
  if (!host) return
  const data = await api(`/api/prompts?project=${encodeURIComponent(state.settings.project ?? '')}`).catch(() => null)
  const files = data?.files ?? []
  host.textContent = [
    data?.usedBundled
      ? t('正在用**内置**预设：{reason}', { reason: data.bundledReason ?? '' })
      : t('正在用你自己的预设（{count} 条），内置的不参与', { count: data?.prompts?.length ?? 0 }),
    ...files.map(
      (file) =>
        `${file.used ? '▶' : file.exists ? '✔' : '·'} ${String(file.from).padEnd(8)} ${String(file.count ?? 0).padStart(2)} ${t('条')}  ${file.path}`,
    ),
    ...(data?.problems ?? []).map((line) => `⚠ ${line}`),
  ].join('\n')
}

/* ---------- file / project commands (the File and Project menus) ---------- */

/** Toolbar chip: which file is open, and whether it has unsaved edits. */
function renderFileChip() {
  const chip = $('file-chip')
  const current = state.current
  if (chip) {
    chip.textContent = current
      ? `${t('文件: {name}', { name: current.name })}${state.dirty ? t(' ● 未保存') : ''}`
      : t('文件: 未打开')
    chip.className = `chip ${state.dirty ? 'bad' : current ? '' : 'dim'}`
    chip.title = current ? `${current.path}\n${t('（● = 还没保存）')}` : t('用左侧的"打开"按钮选一个文件')
  }
  const tabBar = $('file-tab')
  const tabsList = $('file-tabs-list')
  const empty = $('empty-state')
  const hasTabs = (state.tabs?.length ?? 0) > 0 || Boolean(current)
  if (tabsList) {
    tabsList.textContent = ''
    for (const item of state.tabs ?? []) {
      const isActive = normPathKey(item.path) === normPathKey(state.activeTabPath)
      const tabEl = document.createElement('div')
      tabEl.className = `editor-tab${isActive ? ' active' : ''}`
      tabEl.setAttribute('role', 'tab')
      tabEl.dataset.path = item.path
      tabEl.setAttribute('aria-selected', isActive ? 'true' : 'false')
      tabEl.title = item.path

      const nameEl = document.createElement('span')
      nameEl.className = 'editor-tab-name'
      nameEl.textContent = item.name

      const dirtyEl = document.createElement('span')
      dirtyEl.className = `editor-tab-dirty${item.dirty ? '' : ' hidden'}`
      dirtyEl.textContent = '●'

      const closeBtn = document.createElement('button')
      closeBtn.type = 'button'
      closeBtn.className = 'editor-tab-close'
      closeBtn.title = t('关闭标签')
      closeBtn.textContent = '×'
      closeBtn.onclick = (event) => {
        event.stopPropagation()
        closeTab(item.path)
      }

      tabEl.onclick = () => activateTab(item.path)
      tabEl.addEventListener('auxclick', (event) => {
        if (event.button === 1) {
          event.preventDefault()
          closeTab(item.path)
        }
      })
      tabEl.append(nameEl, dirtyEl, closeBtn)
      tabsList.appendChild(tabEl)
    }
  }
  if (tabBar) {
    tabBar.classList.toggle('hidden', !hasTabs)
    if ($('file-tab-name')) $('file-tab-name').textContent = current?.name ?? ''
    if ($('file-tab-path')) $('file-tab-path').textContent = current?.path ?? ''
    if ($('file-tab-dirty')) $('file-tab-dirty').classList.toggle('hidden', !state.dirty)
    tabBar.title = current?.path ?? ''
  }
  if (empty) empty.classList.toggle('hidden', hasTabs)
}

/** Create a source file in the project; optionally declare it in the .uvproj. */
async function newFile() {
  const name = await askText({
    title: t('新建文件'),
    label: t('文件名'),
    value: 'led.c',
    hint: t('只能是不带路径的名字，例如 led.c / led.h / test.a51（会按扩展名填一个起始骨架）'),
  })
  if (!name) return
  const data = await post('/api/file/new', { project: state.settings.project, name }).catch((error) => ({ error: error.message }))
  if (data.error) {
    appendMessage('err', t('新建文件'), data.error)
    return
  }
  let extra = ''
  // µVision only builds the files its project declares, so offer to declare it.
  if (confirm(t('已创建：\n{path}\n\n要把它加进工程吗？\n（不加进去就不会参与编译）', { path: data.path }))) {
    const added = await post('/api/project/add-file', { project: state.settings.project, name }).catch((error) => ({
      error: error.message,
    }))
    extra = added.error
      ? `\n${t('加入工程失败: {error}', { error: added.error })}`
      : `\n${t('已加入工程')}${added.backup ? t('（工程文件已备份: {path}）', { path: added.backup }) : t('（未备份：备份开关是关的）')}`
  }
  appendMessage('ai', t('新建文件 {name}', { name }), `${t('{bytes} 字节', { bytes: data.bytes })}${data.fromTemplate ? t('（已填入起始骨架）') : ''}${extra}`)
  await loadProject(state.settings.project, { keepFile: true })
  await openFileByPath(data.path)
}

/** Open any file through the native dialog — it may live outside the project. */
async function openPickedFile() {
  const data = await post('/api/pick-file', {}).catch((error) => ({ error: error.message }))
  if (data.error) {
    appendMessage('err', t('打开文件'), data.error)
    return
  }
  if (data.canceled) return
  await openFileByPath(data.path)
  appendMessage('ai', t('已打开 {name}', { name: baseName(data.path) }), `${data.path}\n${t('{bytes} 字节', { bytes: data.bytes })}`)
}

/** Browse for an existing project and switch to it. */
async function openProject() {
  const data = await post('/api/pick-project', {}).catch((error) => ({ error: error.message }))
  if (data.error) {
    appendMessage('err', t('打开工程'), data.error)
    return
  }
  if (data.canceled) return
  state.settings.project = data.project
  state.settings.recent = data.recent ?? state.settings.recent
  await refreshProjectSelect()
  await loadProject(data.project)
  startSync()
  appendMessage('ai', t('已打开工程'), data.project)
}

/** Rebuild the project dropdown from settings (after opening or creating one). */
async function refreshProjectSelect() {
  const settings = await api('/api/settings').catch(() => null)
  if (settings) state.settings = { ...state.settings, ...settings }
  const select = $('project')
  const options = [...new Set([state.settings.project, ...(state.settings.recent || [])])].filter(Boolean)
  select.textContent = ''
  if (!options.length) {
    // First run (or a project that no longer exists): say so instead of showing a
    // blank box — the old build seeded a path from the author's own machine here.
    const option = document.createElement('option')
    option.value = ''
    option.textContent = t('（还没有打开工程）')
    select.appendChild(option)
    return
  }
  for (const project of options) {
    const option = document.createElement('option')
    option.value = project
    option.textContent = project
    select.appendChild(option)
  }
  select.value = state.settings.project ?? ''
}

/** Save the current buffer under another name inside the project. */
async function saveAs() {
  if (!state.editor) return
  const name = await askText({
    title: t('另存为'),
    label: t('文件名'),
    value: state.current?.name ?? 'main.c',
    hint: t('存到当前工程目录里；如果这个名字还没在工程里，我可以接着帮你加进去'),
  })
  if (!name) return
  const data = await post('/api/file', {
    project: state.settings.project,
    path: absPath(name),
    text: state.editor.getValue(),
  }).catch((error) => ({ error: error.message }))
  if (data.error) {
    appendMessage('err', t('另存为失败'), data.error)
    return
  }
  appendMessage('ai', t('已另存为 {name}', { name }), `${t('{bytes} 字节', { bytes: data.bytes })} · ${encodingNote(data.bomFree)}${backupNote(data)}`)
  await loadProject(state.settings.project, { keepFile: true })
  await openFileByPath(data.path)
}

/** Close the file in the editor (the buffer stays on disk). */
function closeFile() {
  closeTab(state.activeTabPath)
}

/* ---------- 新建工程：器件库选择 ---------- */

/** The whole C51 device list (fetched once) and the device the user picked. */
let deviceLibrary = null
let npDevice = null
const DEVICE_MENU_MAX = 60

async function ensureDeviceLibrary() {
  if (deviceLibrary) return deviceLibrary
  const info = $('np-device-info')
  if (info) info.textContent = t('正在读取 Keil 器件库…')
  const data = await api('/api/devices').catch((error) => ({ error: error.message }))
  if (data.error) {
    if (info) info.textContent = t('器件库读取失败：{error}（仍可手填型号）', { error: data.error })
    return null
  }
  deviceLibrary = data
  if (info) info.textContent = t('已从本机 Keil 读到 {total} 个 C51 器件（{vendors} 个厂商）', { total: data.total, vendors: data.vendors.length })
  return deviceLibrary
}

/** Filter by substring, prefix matches first. 1703 items is small enough to scan. */
function deviceMatches(query) {
  if (!deviceLibrary) return { devices: [], total: 0 }
  const needle = query.trim().toLowerCase()
  if (!needle) return { devices: deviceLibrary.devices.slice(0, DEVICE_MENU_MAX), total: deviceLibrary.total }
  const hits = []
  for (const device of deviceLibrary.devices) {
    const at = device.name.toLowerCase().indexOf(needle)
    if (at !== -1) hits.push({ device, at })
  }
  hits.sort((left, right) => (left.at === 0 ? 0 : 1) - (right.at === 0 ? 0 : 1) || left.at - right.at)
  return { devices: hits.slice(0, DEVICE_MENU_MAX).map((hit) => hit.device), total: hits.length }
}

/** Place the fixed-position list under the input, flipping up when space is short. */
function positionDeviceMenu() {
  const input = $('np-device')
  const menu = $('np-device-menu')
  if (!input || !menu || menu.classList.contains('hidden')) return
  const rect = input.getBoundingClientRect()
  const gap = 2
  const margin = 8
  const below = window.innerHeight - rect.bottom - gap - margin
  const above = rect.top - gap - margin
  const openUp = below < 160 && above > below
  const space = Math.max(120, openUp ? above : below)
  menu.style.left = `${Math.round(rect.left)}px`
  menu.style.width = `${Math.round(rect.width)}px`
  menu.style.maxHeight = `${Math.floor(Math.min(240, space))}px`
  if (openUp) {
    menu.style.top = 'auto'
    menu.style.bottom = `${Math.round(window.innerHeight - rect.top + gap)}px`
  } else {
    menu.style.bottom = 'auto'
    menu.style.top = `${Math.round(rect.bottom + gap)}px`
  }
}

function renderDeviceMenu() {
  const menu = $('np-device-menu')
  menu.replaceChildren()
  if (!deviceLibrary) {
    menu.classList.add('hidden')
    return
  }
  const query = $('np-device').value
  const { devices, total } = deviceMatches(query)
  if (!devices.length) {
    const empty = document.createElement('div')
    empty.className = 'item'
    empty.textContent = t('没有匹配的器件（可手填型号，内存配置会沿用 AT89C51）')
    menu.append(empty)
  }
  for (const device of devices) {
    const item = document.createElement('div')
    item.className = 'item'
    item.dataset.name = device.name
    const name = document.createElement('span')
    name.textContent = device.name
    const meta = document.createElement('span')
    meta.className = 'vendor'
    meta.textContent = `${device.vendor}${device.hasMemory ? '' : t(' · 无内存配置')}`
    item.append(name, meta)
    // mousedown, not click: the input's blur would hide the menu first.
    item.onmousedown = (event) => {
      event.preventDefault()
      selectDevice(device.name)
    }
    menu.append(item)
  }
  // Say so when the list is truncated — the count sits on top (sticky) so it is
  // visible before scrolling, not only after the last row.
  if (total > devices.length) {
    const more = document.createElement('div')
    more.className = 'item more'
    more.textContent = query.trim()
      ? t('共 {total} 个匹配，这里显示前 {shown} 个 —— 继续输入可缩小范围', { total, shown: devices.length })
      : t('共 {total} 个器件，这里显示前 {shown} 个 —— 输入型号可筛选', { total, shown: devices.length })
    menu.prepend(more)
  }
  menu.classList.remove('hidden')
  positionDeviceMenu()
}

/** Load one device's real parameters and show them under the field. */
async function selectDevice(name) {
  const input = $('np-device')
  input.value = name
  $('np-device-menu').classList.add('hidden')
  const info = $('np-device-info')
  if (info) info.textContent = t('正在读取 {name} 的参数…', { name })
  const data = await api(`/api/device?name=${encodeURIComponent(name)}`).catch((error) => ({ error: error.message }))
  if (data.error) {
    npDevice = null
    if (info) info.textContent = t('读取失败：{error}', { error: data.error })
    return
  }
  npDevice = data.device
  const project = data.project || {}
  const memory = project.iramSize
    ? `ROM ${project.iromSize || '0x0'} / RAM ${project.iramSize}`
    : t('库中没有内存配置（将沿用默认值）')
  const description = String(data.device.description ?? '').replace(/\s+/g, ' ').slice(0, 120)
  if (info) {
    info.textContent = [
      `${data.device.vendor} · ${memory} · ${t('头文件 {file}', { file: project.registerFile || t('(无)') })}`,
      description,
    ]
      .filter(Boolean)
      .join(' — ')
  }
}

/** The 新建工程 dialog. */
function openNewProject() {
  const currentDir = state.info?.projectDir ?? ''
  $('np-dir').value = currentDir.replace(/[\\/][^\\/]*$/, '')
  $('np-name').value = 'led'
  $('np-device').value = 'AT89C51'
  $('np-status').textContent = ''
  npDevice = null
  $('new-project').classList.remove('hidden')
  ensureDeviceLibrary().then(() => {
    if (deviceLibrary?.devices.some((device) => device.name === 'AT89C51')) selectDevice('AT89C51')
    else renderDeviceMenu()
  })
}

async function createNewProject() {
  const dir = $('np-dir').value.trim()
  const name = $('np-name').value.trim()
  if (!dir || !name) {
    $('np-status').textContent = t('文件夹和工程名都要填')
    return
  }
  $('np-status').textContent = t('创建中…')
  const typed = $('np-device').value.trim() || 'AT89C51'
  // Only trust the picked device when the input still shows it; typing after a
  // pick must not silently keep the previous chip's memory map.
  const chosen = npDevice && npDevice.name.toLowerCase() === typed.toLowerCase() ? npDevice : null
  const device = chosen
    ? {
        device: chosen.name,
        vendor: chosen.vendor,
        cpu: chosen.cpu,
        registerFile: chosen.registerFile,
        iromSize: chosen.iromSize || '0x0',
        iramSize: chosen.iramSize,
        xramSize: chosen.xramSize || '0x0',
      }
    : { device: typed }
  const data = await post('/api/project/new', { dir, name, device }).catch((error) => ({ error: error.message }))
  if (data.error) {
    $('np-status').textContent = t('失败: {error}', { error: data.error })
    return
  }
  await post('/api/settings', { project: data.project, recent: [...new Set([data.project, ...(state.settings.recent ?? [])])] })
  $('new-project').classList.add('hidden')
  await refreshProjectSelect()
  await loadProject(data.project)
  startSync()
  appendMessage(
    'ai',
    t('新建工程完成'),
    [
      data.project,
      t('器件: {device}（{vendor}）', { device: data.device.device, vendor: data.device.vendor }),
      data.memorySource === 'library' || data.memorySource === 'request'
        ? t('内存: ROM {rom} / RAM {ram}（取自器件库）', { rom: data.device.iromSize, ram: data.device.iramSize })
        : '',
      data.libraryNote ? `⚠ ${data.libraryNote}` : '',
      t('生成: {files}', { files: data.library.join(', ') }),
      data.startup ? t('STARTUP.A51 取自: {source}', { source: data.startupSource }) : t('（本机没找到 STARTUP.A51，未加入工程）'),
      '',
      t('现在可以直接点"编译"。'),
    ]
      .filter(Boolean)
      .join('\n'),
  )
}

/* ---------- multi-project workspace (.uvmpw) ---------- */

/** Fill the workspace dropdown from settings (current + recent). */
async function refreshWorkspaceSelect() {
  const settings = await api('/api/settings').catch(() => null)
  if (settings) state.settings = { ...state.settings, ...settings }
  const select = $('workspace')
  if (!select) return
  const options = [...new Set([state.settings.workspace, ...(state.settings.recentWorkspaces || [])])].filter(Boolean)
  select.textContent = ''
  const none = document.createElement('option')
  none.value = ''
  none.textContent = t('（单工程模式）')
  select.appendChild(none)
  for (const workspace of options) {
    const option = document.createElement('option')
    option.value = workspace
    option.textContent = workspace
    select.appendChild(option)
  }
  select.value = state.settings.workspace ?? ''
}

/** Render the workspace's member projects above the file tree. */
async function loadWorkspace() {
  const host = $('workspace-list')
  if (!host) return
  const data = await api(`/api/workspace?file=${encodeURIComponent(state.settings.workspace ?? '')}`).catch(() => null)
  state.workspace = data?.ok && data.workspace ? data : null
  if (!state.workspace) {
    host.classList.add('hidden')
    host.textContent = ''
    return
  }
  host.classList.remove('hidden')
  host.textContent = ''
  for (const member of data.projects) {
    const row = document.createElement('div')
    row.className = `row${member.isCurrent ? ' current' : ''}`
    row.title = [
      member.absPath,
      t('器件: {device}', { device: member.device || '?' }),
      member.selectedForBatchBuild ? t('已参与 µVision 的批量编译') : t('未参与 µVision 的批量编译（可用下面的按钮一键打开）'),
    ].join('\n')
    const label = document.createElement('span')
    label.className = 'name'
    label.textContent = `${member.active ? '▶' : '·'} ${member.name}${member.exists ? '' : t('文件不存在')}`
    row.appendChild(label)
    if (!member.exists) {
      const warn = document.createElement('span')
      warn.className = 'bad'
      warn.textContent = t('缺失')
      row.appendChild(warn)
    }
    const remove = document.createElement('button')
    remove.className = 'tiny'
    remove.textContent = t('移出')
    remove.onclick = async (event) => {
      event.stopPropagation()
      await workspaceRemove(member.absPath)
    }
    row.appendChild(remove)
    row.onclick = async () => {
      const ok = await loadProject(member.absPath)
      if (!ok) return
      await post('/api/settings', { project: member.absPath })
      state.settings.project = member.absPath
      await refreshProjectSelect()
      startSync()
      await loadWorkspace()
    }
    host.appendChild(row)
  }
  const actions = document.createElement('div')
  actions.className = 'row'
  const add = document.createElement('button')
  add.className = 'tiny'
  add.textContent = t('+ 当前工程')
  add.title = t('把当前打开的工程加进这个工作区')
  add.onclick = async () => {
    const added = await post('/api/workspace/add', {
      file: state.settings.workspace,
      project: state.settings.project,
    }).catch((error) => ({ error: error.message }))
    appendMessage(added.error ? 'err' : 'ai', t('加入工作区'), added.error ?? t('已加入{backup}', { backup: added.backup ? t('（工作区文件已备份）') : '' }))
    await loadWorkspace()
  }
  actions.appendChild(add)
  const allow = document.createElement('button')
  allow.className = 'tiny'
  allow.textContent = t('🔧 参与批量编译')
  allow.title = t('把每个工程里的 SelectedForBatchBuild 改成 1，这样 µVision 自己的 Batch Build 也会编译它们（改前备份 .uvproj）')
  allow.onclick = async () => {
    const done = await post('/api/workspace/allow-batch', { file: state.settings.workspace }).catch((error) => ({ error: error.message }))
    appendMessage(done.error ? 'err' : 'ai', t('批量编译开关'), done.error ?? t('已修改 {count} 个工程（改过的都在 .backups 里）', { count: done.count }))
    await loadWorkspace()
  }
  actions.appendChild(allow)
  host.appendChild(actions)
}

/** Open a `.uvmpw` through the native dialog. */
async function openWorkspace() {
  const data = await post('/api/pick-workspace', {}).catch((error) => ({ error: error.message }))
  if (data.error) {
    appendMessage('err', t('打开工作区'), data.error)
    return
  }
  if (data.canceled) return
  state.settings.workspace = data.workspace
  state.settings.recentWorkspaces = data.recentWorkspaces ?? state.settings.recentWorkspaces
  await refreshWorkspaceSelect()
  await loadWorkspace()
  appendMessage('ai', t('已打开工作区'), data.workspace)
}

/** Create a workspace in a chosen folder, with the current project as member #1. */
async function newWorkspace() {
  const dir = await post('/api/pick-folder', {
    title: t('选择工作区文件夹'),
    defaultPath: state.info?.projectDir ?? '',
  }).catch((error) => ({ error: error.message }))
  if (dir.error) {
    appendMessage('err', t('新建工作区'), dir.error)
    return
  }
  if (!dir.path) return
  const name = await askText({
    title: t('新建工作区'),
    label: t('工作区名'),
    value: 'workspace',
    hint: t('会生成 <名字>.uvmpw（µVision 的多工程工作区），并把当前工程作为第一个成员'),
  })
  if (!name) return
  const data = await post('/api/workspace/new', {
    dir: dir.path,
    name,
    projects: state.settings.project ? [state.settings.project] : [],
  }).catch((error) => ({ error: error.message }))
  if (data.error) {
    appendMessage('err', t('新建工作区失败'), data.error)
    return
  }
  state.settings.workspace = data.workspace
  await refreshWorkspaceSelect()
  await loadWorkspace()
  appendMessage('ai', t('新建工作区'), t('{workspace}\n成员: {count} 个', { workspace: data.workspace, count: data.projects }))
}

/** Build every member that is checked for batch build, in order. */
async function buildWorkspace() {
  if (!state.settings.workspace) {
    appendMessage('err', t('全部编译'), t('还没有打开工作区'))
    return
  }
  appendMessage('ai', t('全部编译'), t('按顺序编译工作区里的工程…'))
  const button = $('btn-build-workspace')
  button.disabled = true
  startBuildProgress(button, t('全部编译'))
  try {
    const data = await post('/api/workspace/build', { file: state.settings.workspace }).catch((error) => ({ error: error.message }))
    if (data.error) {
      appendMessage('err', t('全部编译失败'), data.error)
      return
    }
    const lines = data.results.map((result) =>
      result.skipped
        ? t('跳过 {name}: {reason}', { name: result.name, reason: result.reason })
        : t('{mark} {name}: {status}，错误 {errors}，警告 {warnings}{hex}', {
            mark: result.status === 'ok' ? '✔' : '✘',
            name: result.name,
            status: result.status,
            errors: result.errors ?? 0,
            warnings: result.warnings ?? 0,
            hex: result.hex?.exists ? t('，hex {bytes} 字节', { bytes: result.hex.bytes }) : '',
          }),
    )
    const ok = data.results.filter((result) => !result.skipped && result.status === 'ok').length
    appendMessage(data.failed ? 'err' : 'ai', t('全部编译完成（成功 {ok} / 失败 {failed}）', { ok, failed: data.failed }), lines.join('\n'))
    await loadProject(state.settings.project, { keepFile: true })
    renderChips()
  } finally {
    stopBuildProgress()
    button.disabled = false
    button.textContent = t('全部编译')
    button.title = ''
  }
}

/** Drop one project from the workspace. */
async function workspaceRemove(project) {
  const data = await post('/api/workspace/remove', { file: state.settings.workspace, project }).catch((error) => ({
    error: error.message,
  }))
  appendMessage(data.error ? 'err' : 'ai', t('移出工作区'), data.error ?? t('已移出{backup}', { backup: data.backup ? t('（工作区文件已备份）') : '' }))
  await loadWorkspace()
}

/* ---------- devtools modal (C51 lint / memory map / timer / SFR / pipeline) ---------- */

function openDevtools() {
  const modal = $('devtools-modal')
  if (modal) modal.classList.remove('hidden')
}

function closeDevtools() {
  const modal = $('devtools-modal')
  if (modal) modal.classList.add('hidden')
}

function setDevOutput(id, text) {
  const box = $(id)
  if (box) box.textContent = String(text ?? '')
}

function clearDevOutput(id) {
  const box = $(id)
  if (box) box.textContent = ''
}

/** Append one `.dev-line` row built from strings / styled text / link buttons. */
function appendDevLine(id, parts, className) {
  const box = $(id)
  if (!box) return null
  const row = document.createElement('div')
  row.className = `dev-line${className ? ` ${className}` : ''}`
  const list = Array.isArray(parts) ? parts : [parts]
  for (const part of list) {
    if (part == null) continue
    if (typeof part === 'string') {
      row.appendChild(document.createTextNode(part))
      continue
    }
    if (part.link) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = `dev-link${part.className ? ` ${part.className}` : ''}`
      button.textContent = String(part.text ?? '')
      if (part.title) button.title = String(part.title)
      if (typeof part.onClick === 'function') button.addEventListener('click', part.onClick)
      row.appendChild(button)
      continue
    }
    if (part.className) {
      const span = document.createElement('span')
      span.className = part.className
      span.textContent = String(part.text ?? '')
      row.appendChild(span)
      continue
    }
    row.appendChild(document.createTextNode(String(part.text ?? '')))
  }
  box.appendChild(row)
  return row
}

/** Append a `.dev-actions` row of tiny buttons. */
function appendDevActions(id, actions) {
  const box = $(id)
  if (!box) return null
  const row = document.createElement('div')
  row.className = 'dev-actions'
  for (const action of actions ?? []) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'tiny'
    button.textContent = String(action.label ?? '')
    if (action.title) button.title = String(action.title)
    if (action.disabled) button.disabled = true
    if (typeof action.onClick === 'function') button.addEventListener('click', action.onClick)
    row.appendChild(button)
  }
  box.appendChild(row)
  return row
}

/** Close devtools and reveal a line in the current editor. */
function jumpToCurrentLine(line) {
  closeDevtools()
  if (!state.editor || !state.current) return
  const target = Number(line)
  if (!Number.isFinite(target) || target < 1) return
  state.editor.revealLineInCenter(target)
  state.editor.setPosition({ lineNumber: target, column: 1 })
  state.editor.focus()
}

/** Jump from a memory-map symbol row to its definition, honouring readRoots. */
async function jumpToSymbol(name) {
  const symbol = findSymbol(name)
  if (!symbol?.source?.file) return
  closeDevtools()
  const file = symbol.source.file
  const line = symbol.source.line ?? 1
  const allowed = (state.readRoots ?? []).some((root) => {
    const prefix = String(root).replace(/[\\/]+$/, '').toLowerCase()
    return file.toLowerCase() === prefix || file.toLowerCase().startsWith(`${prefix}\\`)
  })
  if (!allowed) {
    appendMessage('ai', t('跳转'), `${file}:${line}`)
    return
  }
  const opened = await openFileByPath(file)
  if (!opened || !state.editor) return
  state.editor.revealLineInCenter(line)
  state.editor.setPosition({ lineNumber: line, column: 1 })
  state.editor.focus()
}

/** Insert code at the editor cursor/selection, then announce it in the chat. */
function insertDevCode(text, outputId, title, messageText) {
  if (!state.current || !state.editor) {
    appendDevLine(outputId, t('当前没有打开的文件，无法插入'), 'dev-error')
    return false
  }
  const editor = state.editor
  const value = String(text ?? '')
  let range = editor.getSelection()
  if (!range) {
    const position = editor.getPosition() ?? { lineNumber: 1, column: 1 }
    range = state.monaco?.Range
      ? new state.monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column)
      : {
          startLineNumber: position.lineNumber,
          startColumn: position.column,
          endLineNumber: position.lineNumber,
          endColumn: position.column,
        }
  }
  editor.executeEdits('devtools-insert', [{ range, text: value, forceMoveMarkers: true }])
  closeDevtools()
  editor.focus()
  appendMessage('ai', title, messageText)
  return true
}

async function devLint() {
  const source = state.editor ? state.editor.getValue() : (state.current?.text ?? '')
  if (!String(source).trim()) {
    setDevOutput('dev-lint-output', t('当前没有打开的文件'))
    return
  }
  setDevOutput('dev-lint-output', t('检查中…'))
  try {
    const data = await post('/api/project/lint-c51', { source, filePath: state.current?.path ?? '' })
    const diags = data.diagnostics ?? []
    clearDevOutput('dev-lint-output')
    appendDevLine(
      'dev-lint-output',
      t('C51 静态检查：{errors} 错误 / {warnings} 警告', { errors: data.errors ?? 0, warnings: data.warnings ?? 0 }),
    )
    for (const d of diags) {
      const severity = d.severity || 'info'
      const parts = [`[${d.rule || 'lint'}] ${severity} `]
      if (d.line != null) {
        parts.push({
          link: true,
          text: `L${d.line}`,
          title: t('点击跳到对应行'),
          onClick: () => jumpToCurrentLine(d.line),
        })
      }
      parts.push(`: ${d.message || ''}`)
      const lineClass = severity === 'error' ? 'dev-error' : severity === 'warning' ? 'dev-warn' : ''
      appendDevLine('dev-lint-output', parts, lineClass)
    }
    if (!diags.length) appendDevLine('dev-lint-output', t('未发现问题'))
  } catch (error) {
    setDevOutput('dev-lint-output', t('检查失败: {error}', { error: error.message }))
  }
}

async function devMemory() {
  const project = state.settings.project || ''
  if (!project) {
    setDevOutput('dev-memory-output', t('还没有打开工程'))
    return
  }
  setDevOutput('dev-memory-output', t('分析中…'))
  try {
    const data = await api(`/api/project/memory?project=${encodeURIComponent(project)}`)
    if (!data.ok) {
      setDevOutput('dev-memory-output', data.error || t('分析失败'))
      return
    }
    const id = 'dev-memory-output'
    const summary = data.summary ?? {}
    clearDevOutput(id)
    appendDevLine(id, t('工程: {project} ｜ 器件: {device}', { project: data.project || project, device: data.device || '—' }))
    for (const [name, info] of Object.entries(summary.spaces ?? {})) {
      const pct = Number(info?.utilizationPct ?? 0)
      const used = info?.usedBytes ?? 0
      const limit = info?.limitBytes ?? 0
      const overflow = Boolean(info?.overflow)
      const statusText = overflow ? t('溢出') : pct >= 85 ? t('偏高') : t('正常')
      const statusClass = overflow ? 'dev-error' : pct >= 85 ? 'dev-warn' : ''
      appendDevLine(id, [
        `${name}  ${used} / ${limit} B  ${pct}%  `,
        { text: statusText, className: statusClass },
      ])
    }
    for (const warning of summary.warnings ?? []) {
      appendDevLine(id, String(warning), 'dev-warn')
    }
    if (!(state.symbols?.symbols ?? []).length && state.settings.project) {
      const loaded = await api(`/api/symbols?project=${encodeURIComponent(state.settings.project)}`).catch(() => null)
      if (loaded && Array.isArray(loaded.symbols)) state.symbols = loaded
    }
    const listable = (state.symbols?.symbols ?? []).filter(
      (symbol) => symbol.source?.file && symbol.space && symbol.address && !symbol.system,
    )
    if (listable.length) {
      appendDevLine(id, t('符号（点击定位到定义）：'))
      const max = 40
      for (const symbol of listable.slice(0, max)) {
        appendDevLine(id, [
          {
            link: true,
            text: `${symbol.space}:${symbol.address} ${symbol.name}`,
            title: t('点击定位到定义'),
            onClick: () => {
              jumpToSymbol(symbol.name).catch(() => {})
            },
          },
        ])
      }
      if (listable.length > max) {
        appendDevLine(id, t('… 其余 {count} 个符号未列出', { count: listable.length - max }))
      }
    }
  } catch (error) {
    setDevOutput('dev-memory-output', t('分析失败: {error}', { error: error.message }))
  }
}

async function devTimer() {
  const kind = $('dev-timer-kind').value
  const params = new URLSearchParams({ kind, foscMHz: $('dev-timer-fosc').value })
  if (kind === 'uart1') params.set('baud', $('dev-timer-baud').value)
  else {
    params.set('periodUs', $('dev-timer-period').value)
    params.set('mode', $('dev-timer-mode').value)
  }
  try {
    const data = await api(`/api/timer/calc?${params.toString()}`)
    if (data.ok === false) {
      setDevOutput('dev-timer-output', t('计算失败: {error}', { error: data.error || '—' }))
      return
    }
    const id = 'dev-timer-output'
    clearDevOutput(id)
    const actualKind = data.kind || kind
    if (actualKind === 'uart1') {
      appendDevLine(
        id,
        `fosc = ${data.foscMHz} MHz | mode = Timer1 8-bit auto-reload | SMOD = ${data.smod ?? 0}`,
      )
      appendDevLine(
        id,
        `baud = ${data.requestedBaud} -> ${data.actualBaud} bps | error = ${data.errorPct}%`,
      )
      appendDevLine(id, `TH1 = ${data.th1Hex} | TL1 = ${data.th1Hex}`)
    } else {
      appendDevLine(
        id,
        `fosc = ${data.foscMHz} MHz | mode = ${data.mode} | period = ${data.requestedUs} us`,
      )
      appendDevLine(id, `actual = ${data.actualUs} us | error = ${data.errorPct}%`)
      appendDevLine(id, `TH0 = ${data.thHex} | TL0 = ${data.tlHex} | reload = ${data.reloadHex}`)
      if (data.outOfRange) {
        appendDevLine(id, t('注意：目标周期超出该模式可计范围，已取边界值'), 'dev-warn')
      }
    }
    const code = String(data.cCode ?? '')
    if (code) appendDevLine(id, code, 'dev-code')
    appendDevActions(id, [
      {
        label: t('插入到编辑器'),
        onClick: () => {
          insertDevCode(data.cCode, id, t('已插入到编辑器'), t('已插入定时器初始化代码'))
        },
      },
      {
        label: t('复制代码'),
        onClick: async () => {
          try {
            await copyText(data.cCode)
            appendDevLine(id, t('已复制'))
          } catch (error) {
            appendDevLine(id, t('复制失败: {error}', { error: error.message }), 'dev-error')
          }
        },
      },
    ])
  } catch (error) {
    setDevOutput('dev-timer-output', t('计算失败: {error}', { error: error.message }))
  }
}

async function devSfr() {
  const q = $('dev-sfr-q').value.trim()
  const device = $('dev-sfr-device').value.trim()
  const params = new URLSearchParams({ q })
  if (device) params.set('device', device)
  try {
    const data = await api(`/api/sfr/lookup?${params.toString()}`)
    if (data.ok === false) {
      setDevOutput('dev-sfr-output', t('查询失败: {error}', { error: data.error || '—' }))
      return
    }
    const id = 'dev-sfr-output'
    const matches = data.matches ?? []
    clearDevOutput(id)
    appendDevLine(
      id,
      t('来源: {source} ｜ 命中 {count}/{total}', {
        source: data.source || '—',
        count: data.count ?? matches.length,
        total: data.total ?? 0,
      }),
    )
    if (!matches.length) {
      appendDevLine(id, t('未找到匹配的 SFR'))
      return
    }
    for (const m of matches.slice(0, 60)) {
      const parts = [
        {
          link: true,
          text: m.name,
          title: t('点击插入到编辑器'),
          onClick: () => {
            insertDevCode(m.name, id, t('插入到编辑器'), t('已插入 {text}', { text: m.name }))
          },
        },
        ` = ${m.address || '—'}`,
      ]
      if (m.kind === 'sbit') parts.push(` (${m.base ?? ''}^${m.bit ?? ''})`)
      parts.push(` · ${m.kind ?? ''}`)
      appendDevLine(id, parts)
    }
  } catch (error) {
    setDevOutput('dev-sfr-output', t('查询失败: {error}', { error: error.message }))
  }
}

/** Parse one SSE `data:` frame and hand its JSON payload to `onEvent`. */
function handlePipelineFrame(frame, onEvent) {
  for (const rawLine of String(frame).split('\n')) {
    const line = rawLine.trimStart()
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload) continue
    try {
      onEvent(JSON.parse(payload))
    } catch {
      // ignore malformed frames
    }
  }
}

/** Read an SSE response body to EOF, flushing decoder and buffered tail frames. */
async function consumePipelineStream(response, onEvent) {
  if (!response.body?.getReader) {
    const text = await response.text()
    const normalized = String(text).replace(/\r\n/g, '\n')
    for (const frame of normalized.split('\n\n')) handlePipelineFrame(frame, onEvent)
    return
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const drain = () => {
    let index = buffer.indexOf('\n\n')
    while (index >= 0) {
      const frame = buffer.slice(0, index)
      buffer = buffer.slice(index + 2)
      handlePipelineFrame(frame, onEvent)
      index = buffer.indexOf('\n\n')
    }
  }
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n')
    drain()
  }
  buffer = (buffer + decoder.decode()).replace(/\r\n/g, '\n')
  drain()
  if (buffer.trim()) handlePipelineFrame(buffer, onEvent)
}

/** Render the final pipeline result under the stage rows. */
function renderPipelineResult(result) {
  const id = 'dev-pipeline-output'
  if (!result) {
    appendDevLine(id, t('流水线未返回结果'), 'dev-error')
    return
  }
  const ok = Boolean(result.ok)
  appendDevLine(
    id,
    t('流水线结果：{status} ｜ dryRun={dryRun} ｜ mode={mode}', {
      status: ok ? t('通过') : t('失败'),
      dryRun: result.dryRun ? 'yes' : 'no',
      mode: result.mode || '—',
    }),
    ok ? '' : 'dev-error',
  )
  if (result.error) appendDevLine(id, String(result.error), 'dev-error')
  for (const [name, stage] of Object.entries(result.stages ?? {})) {
    if (stage?.error) appendDevLine(id, `${name}: ${stage.error}`, 'dev-error')
  }
  if (result.reportMarkdown) appendDevLine(id, String(result.reportMarkdown), 'dev-code')
}

async function devPlugins() {
  const id = 'dev-plugins-output'
  setDevOutput(id, t('插件列表加载中…'))
  try {
    const data = await api('/api/plugins')
    const plugins = data.plugins ?? []
    const tools = data.tools ?? []
    clearDevOutput(id)
    appendDevLine(id, t('插件: {plugins} 个（启用 {active}）｜ 工具: {tools} 个', {
      plugins: data.counts?.plugins ?? plugins.length,
      active: data.counts?.active ?? plugins.filter((plugin) => plugin.status === 'active').length,
      tools: data.counts?.tools ?? tools.length,
    }))
    for (const plugin of plugins) {
      const status = plugin.status || 'unknown'
      const cls = status === 'active' ? '' : (status === 'disabled' ? 'dev-warn' : 'dev-error')
      const toolsText = plugin.tools?.length ? `  [${plugin.tools.join(', ')}]` : ''
      appendDevLine(id, [
        { text: `${plugin.name} · ${plugin.source || 'builtin'} · ${t('状态: {status}', { status })}` },
        { text: toolsText },
      ], cls)
      if (plugin.description) appendDevLine(id, `  ${plugin.description}`)
      if (plugin.error) appendDevLine(id, `  ! ${plugin.error}`, 'dev-error')
      const config = plugin.config ?? {}
      if (Object.keys(config).length) appendDevLine(id, `  config: ${JSON.stringify(config)}`)
    }
  } catch (error) {
    setDevOutput(id, t('插件列表失败: {error}', { error: error.message }))
  }
}

let pipelineAbortController = null

function abortPipeline() {
  if (pipelineAbortController) pipelineAbortController.abort()
}

async function devPipeline(dryRun) {
  const id = 'dev-pipeline-output'
  const mode = $('dev-pipeline-mode').value
  const dryButton = $('btn-dev-pipeline-dry')
  const runButton = $('btn-dev-pipeline-run')
  const abortButton = $('btn-dev-pipeline-abort')
  if (pipelineAbortController) pipelineAbortController.abort()
  const controller = new AbortController()
  pipelineAbortController = controller
  if (dryButton) dryButton.disabled = true
  if (runButton) runButton.disabled = true
  if (abortButton) abortButton.disabled = false
  try {
    clearDevOutput(id)
    const statusLabels = {
      pending: t('等待'),
      running: t('进行中'),
      ok: t('成功'),
      skipped: t('跳过'),
      failed: t('失败'),
    }
    const stageDefs = [
      { key: 'inspect', label: t('检查工程') },
      { key: 'build', label: t('编译') },
      { key: 'artifact', label: t('校验 hex') },
      { key: 'flash', label: t('烧录') },
      { key: 'serial', label: t('串口采集') },
      { key: 'verify', label: t('回读校验') },
      { key: 'simulate', label: t('Proteus 仿真') },
    ]
    const stageRows = new Map()
    for (const def of stageDefs) {
      const row = appendDevLine(id, `[${statusLabels.pending}] ${def.label}`, 'dev-stage')
      if (row) {
        row.dataset.status = 'pending'
        stageRows.set(def.key, { row, label: def.label })
      }
    }
    const updateStage = (stageKey, status, detail) => {
      const entry = stageRows.get(stageKey)
      if (!entry) return
      const normalized = String(status ?? 'pending')
      entry.row.dataset.status = normalized
      const label = statusLabels[normalized] ?? normalized
      entry.row.textContent = `[${label}] ${entry.label}${detail ? ` — ${detail}` : ''}`
    }

    const response = await fetch('/api/pipeline/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({
        mode,
        dryRun: Boolean(dryRun),
        skipBuild: Boolean($('dev-pipeline-skip-build')?.checked),
      }),
      signal: controller.signal,
    })
    const contentType = String(response.headers.get('content-type') ?? '').toLowerCase()
    if (!contentType.includes('text/event-stream')) {
      let data = null
      try {
        data = await response.json()
      } catch {
        data = null
      }
      appendDevLine(id, String(data?.error || `HTTP ${response.status}`), 'dev-error')
      return
    }

    let result = null
    const onEvent = (event) => {
      if (!event || typeof event !== 'object') return
      if (event.type === 'stage') {
        updateStage(event.stage, event.status, event.error || event.detail || '')
      } else if (event.type === 'done') {
        result = event.result ?? null
      }
    }
    await consumePipelineStream(response, onEvent)
    renderPipelineResult(result)
  } catch (error) {
    if (error?.name === 'AbortError') {
      appendDevLine(id, t('流水线已中止'), 'dev-warn')
    } else {
      appendDevLine(id, t('流水线失败: {error}', { error: error.message }), 'dev-error')
    }
  } finally {
    if (pipelineAbortController === controller) pipelineAbortController = null
    if (dryButton) dryButton.disabled = false
    if (runButton) runButton.disabled = false
    if (abortButton) abortButton.disabled = true
  }
}

/* ---------- Discovery index subscriptions & catalog ---------- */

let discoveryIndexesDraft = []

function renderDiscoveryIndexes() {
  const host = $('discovery-indexes')
  if (!host) return
  host.textContent = ''
  if (!discoveryIndexesDraft.length) {
    const empty = document.createElement('div')
    empty.className = 'dim'
    empty.textContent = t('还没有订阅索引源（支持静态 JSON 索引 URL）')
    host.appendChild(empty)
    return
  }
  discoveryIndexesDraft.forEach((entry, index) => {
    const row = document.createElement('div')
    row.className = 'discovery-row'
    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.checked = entry.enabled !== false
    cb.title = t('启用或停用该索引')
    cb.onchange = async () => {
      const next = discoveryIndexesDraft.map((item, idx) => (idx === index ? { ...item, enabled: cb.checked } : item))
      await persistDiscoveryIndexes(next)
    }
    const label = document.createElement('span')
    label.textContent = entry.name || t('未命名索引')
    const urlSpan = document.createElement('span')
    urlSpan.className = 'discovery-row-url'
    urlSpan.textContent = entry.url
    urlSpan.title = entry.url
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'tiny ghost'
    remove.textContent = t('移除')
    remove.onclick = async () => {
      const next = discoveryIndexesDraft.filter((_, idx) => idx !== index)
      await persistDiscoveryIndexes(next)
    }
    row.append(cb, label, urlSpan, remove)
    host.appendChild(row)
  })
}

async function persistDiscoveryIndexes(nextIndexes) {
  const status = $('discovery-status')
  const saved = await post('/api/settings', { discovery: { indexes: nextIndexes } }).catch((err) => ({ ok: false, error: err.message }))
  if (saved.error) {
    if (status) status.textContent = saved.error
    renderDiscoveryIndexes()
    return false
  }
  discoveryIndexesDraft = Array.isArray(saved.discovery?.indexes) ? saved.discovery.indexes : nextIndexes
  state.settings.discovery = { indexes: discoveryIndexesDraft }
  renderDiscoveryIndexes()
  if (status) status.textContent = t('索引列表已更新')
  return true
}

async function addDiscoveryIndex() {
  const name = $('discovery-index-name')?.value?.trim() ?? ''
  const url = $('discovery-index-url')?.value?.trim() ?? ''
  const status = $('discovery-status')
  if (!url) {
    if (status) status.textContent = t('请先输入索引 URL')
    return
  }
  const ok = await persistDiscoveryIndexes([...discoveryIndexesDraft, { name, url, enabled: true }])
  if (ok) {
    if ($('discovery-index-name')) $('discovery-index-name').value = ''
    if ($('discovery-index-url')) $('discovery-index-url').value = ''
  }
}

async function installDiscoveryCatalogItem(item, button) {
  const status = $('discovery-status')
  const scope = $('discovery-scope')?.value === 'project' ? 'project' : 'user'
  if (button) button.disabled = true
  if (status) status.textContent = t('正在安装 {name}…', { name: item.name || item.id })
  try {
    const res = await post('/api/discovery/install', {
      item,
      scope,
      project: state.settings.project,
    })
    if (!res.ok) {
      if (status) status.textContent = t('安装失败: {error}', { error: res.error || t('未知错误') })
      return
    }
    if (status) status.textContent = t('已安装 {name}（{kind}）', { name: res.name || item.name, kind: res.kind || item.kind })
    if (item.kind === 'skill') {
      await loadSkills()
      await refreshSkillsAdmin()
    } else if (item.kind === 'device') {
      deviceLibrary = null
    }
  } catch (error) {
    if (status) status.textContent = t('安装失败: {error}', { error: error.message })
  } finally {
    if (button) button.disabled = false
  }
}

async function browseDiscoveryCatalog() {
  const status = $('discovery-status')
  const host = $('discovery-catalog')
  if (!host) return
  if (status) status.textContent = t('正在读取发现目录…')
  host.textContent = ''
  try {
    const data = await api('/api/discovery/catalog')
    if (!data.ok) {
      if (status) status.textContent = t('读取失败: {error}', { error: data.error || t('未知错误') })
      return
    }
    const items = data.items ?? []
    const errCount = (data.errors ?? []).length
    if (status) {
      status.textContent = errCount
        ? t('共 {count} 项可用（{errors} 个索引失败）', { count: items.length, errors: errCount })
        : t('共 {count} 项可用', { count: items.length })
    }
    if (!items.length) {
      const empty = document.createElement('div')
      empty.className = 'dim'
      empty.textContent = t('目录为空（请先添加并启用至少一个静态 JSON 索引 URL）')
      host.appendChild(empty)
      return
    }
    for (const item of items) {
      const card = document.createElement('div')
      card.className = 'discovery-card'
      const info = document.createElement('div')
      info.className = 'discovery-card-info'
      const title = document.createElement('div')
      title.className = 'discovery-card-title'
      title.textContent = `${item.name}${item.version ? ` v${item.version}` : ''} [${item.kind}]`
      const meta = document.createElement('div')
      meta.className = 'discovery-card-meta'
      meta.textContent = [item.description, item.indexName || item.indexUrl].filter(Boolean).join(' · ')
      info.append(title, meta)
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'tiny primary'
      btn.textContent = t('安装')
      btn.onclick = () => installDiscoveryCatalogItem(item, btn)
      card.append(info, btn)
      host.appendChild(card)
    }
  } catch (error) {
    if (status) status.textContent = t('读取失败: {error}', { error: error.message })
  }
}

/* ---------- Auto-updater settings UI ---------- */

function readUpdaterForm() {
  return {
    enabled: $('updater-enabled')?.checked === true,
    autoDownload: $('updater-autodownload')?.checked === true,
    channel: $('updater-channel')?.value?.trim() || 'latest',
    feedUrl: $('updater-feed-url')?.value?.trim() ?? '',
  }
}

function renderUpdaterStatus(data) {
  const label = $('updater-status-label')
  if (!label) return
  if (!data) {
    label.textContent = `${t('状态')}: ${t('未检查')}`
    return
  }
  const statusMap = {
    idle: t('空闲'),
    checking: t('检查中…'),
    available: t('发现新版本 {version}', { version: data.latestVersion || '' }),
    'not-available': t('已是最新版本'),
    downloading: t('下载中…'),
    downloaded: t('已下载，重启后安装'),
    unavailable: t('当前环境不可用（仅打包桌面版支持）'),
    error: t('更新检查失败: {error}', { error: data.error || t('未知错误') }),
  }
  const text = statusMap[data.status] ?? String(data.status || t('未检查'))
  label.textContent = `${t('状态')}: ${text}${data.currentVersion ? ` (v${data.currentVersion})` : ''}`
}

async function saveUpdaterConfig() {
  const res = await post('/api/updater/config', readUpdaterForm()).catch((err) => ({ ok: false, error: err.message }))
  if (!res.ok) {
    $('settings-status').textContent = t('保存失败: {error}', { error: res.error || t('未知错误') })
    return
  }
  state.settings.updater = res.config ?? res.updater
  renderUpdaterStatus(res.status)
  $('settings-status').textContent = t('已保存更新配置')
}

async function checkForUpdates() {
  const label = $('updater-status-label')
  if (label) label.textContent = `${t('状态')}: ${t('检查中…')}`
  const res = await post('/api/updater/check', {}).catch((err) => ({ ok: false, status: 'error', error: err.message }))
  renderUpdaterStatus(res)
}

/* ---------- UVSOCK debug & simulator modal ---------- */

function openDebugModal() {
  const modal = $('debug-modal')
  if (!modal) return
  modal.classList.remove('hidden')
  if ($('debug-project') && !$('debug-project').value.trim() && state.settings.project) {
    $('debug-project').value = state.settings.project
  }
  refreshDebugStatus()
}

function closeDebugModal() {
  $('debug-modal')?.classList.add('hidden')
}

function setDebugOutput(value) {
  const box = $('debug-output')
  if (!box) return
  box.textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

function renderDebugBreakpoints(list) {
  const host = $('debug-bp-list')
  if (!host) return
  host.textContent = ''
  const items = Array.isArray(list) ? list : []
  if (!items.length) {
    const empty = document.createElement('div')
    empty.className = 'dim'
    empty.textContent = t('当前无活动断点')
    host.appendChild(empty)
    return
  }
  for (const bp of items) {
    const row = document.createElement('div')
    row.className = 'debug-bp-item'
    const text = document.createElement('span')
    text.textContent = `#${bp.tickMark ?? '?'} · ${bp.expression || ''}${bp.address ? ` (${bp.address})` : ''}`
    const spacer = document.createElement('span')
    spacer.className = 'spacer'
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'tiny ghost'
    btn.textContent = t('清除')
    btn.onclick = () => debugClearBreakpoint(bp.tickMark)
    row.append(text, spacer, btn)
    host.appendChild(row)
  }
}

async function refreshDebugStatus() {
  const badge = $('debug-status-badge')
  const msg = $('debug-friendly-msg')
  const execEl = $('debug-exec-state')
  const data = await api('/api/debug/status').catch((err) => ({ ok: false, available: false, connected: false, friendlyMessage: err.message }))
  const wasConnected = state.debugConnected
  state.debugConnected = Boolean(data.connected)
  if (!state.debugConnected && wasConnected) {
    clearDebuggerTickMarksPreserveLocal()
  }
  if (state.debugConnected && Array.isArray(data.breakpoints)) {
    syncRemoteBreakpointsIntoLocal(data.breakpoints)
  }
  if (badge) {
    badge.classList.remove('ok', 'bad', 'dim')
    if (data.connected) {
      badge.classList.add('ok')
      badge.textContent = `${t('状态')}: ${t('已连接')} (${data.snapshot?.mode || 'attach'})`
    } else if (data.available) {
      badge.classList.add('dim')
      badge.textContent = `${t('状态')}: ${t('未连接')}`
    } else {
      badge.classList.add('bad')
      badge.textContent = `${t('状态')}: ${t('桥接不可用')}`
    }
  }
  if (msg) msg.textContent = data.friendlyMessage || ''
  if (execEl) {
    execEl.textContent = data.execution ? JSON.stringify(data.execution) : ''
  }
  renderDebugBreakpoints(data.breakpoints ?? [])
  return data
}

async function debugConnect() {
  const mode = $('debug-mode')?.value || 'attach'
  const port = Number($('debug-port')?.value) || 4823
  const projectFile = $('debug-project')?.value?.trim() ?? ''
  const data = await post('/api/debug/connect', { mode, port, projectFile }).catch((err) => ({ ok: false, error: err.message }))
  setDebugOutput(data.ok ? data : (data.error || data))
  if (data.ok) {
    state.debugConnected = true
    await syncPendingBreakpointsToDebugger()
  }
  await refreshDebugStatus()
}

async function debugDisconnect() {
  const data = await post('/api/debug/disconnect', {}).catch((err) => ({ ok: false, error: err.message }))
  setDebugOutput(data.ok ? data : (data.error || data))
  state.debugConnected = false
  clearDebuggerTickMarksPreserveLocal()
  await refreshDebugStatus()
}

async function debugEnter() {
  const data = await post('/api/debug/enter', {}).catch((err) => ({ ok: false, error: err.message }))
  setDebugOutput(data.ok ? data : (data.error || data))
  if (data.ok) {
    state.debugConnected = true
    await syncPendingBreakpointsToDebugger()
    const pcData = await api(`/api/debug/pc?project=${encodeURIComponent(state.settings.project ?? '')}`).catch(() => null)
    if (pcData?.location) await updateDebugPcHighlight({ ...pcData.location, pcHex: pcData.pcHex })
  }
  await refreshDebugStatus()
}

async function debugExit() {
  const data = await post('/api/debug/exit', {}).catch((err) => ({ ok: false, error: err.message }))
  setDebugOutput(data.ok ? data : (data.error || data))
  state.debugConnected = false
  clearDebuggerTickMarksPreserveLocal()
  await refreshDebugStatus()
}

async function debugControl(action) {
  const data = await post('/api/debug/control', { action, project: state.settings.project }).catch((err) => ({ ok: false, error: err.message }))
  setDebugOutput(data.ok ? data : (data.error || data))
  const execState = data.execution_state ?? data.result?.execution_state
  if (action === 'run' || execState === 'running') {
    await updateDebugPcHighlight(null)
  } else if (data.pcLocation) {
    await updateDebugPcHighlight({ ...data.pcLocation, pcHex: data.pcHex || '' })
  } else if (action === 'stop' || action === 'reset' || action === 'stepInstruction' || action === 'stepOver') {
    const pcData = await api(`/api/debug/pc?project=${encodeURIComponent(state.settings.project ?? '')}`).catch(() => null)
    if (pcData?.location) await updateDebugPcHighlight({ ...pcData.location, pcHex: pcData.pcHex || '' })
  }
  await refreshDebugStatus()
}

async function debugSetBreakpoint() {
  const expression = $('debug-bp-expr')?.value?.trim() ?? ''
  if (!expression) {
    setDebugOutput(t('请输入断点表达式'))
    return
  }
  const parsed = parseBreakpointExprLocation(expression)
  const payload = { expression }
  if (parsed?.file) payload.file = parsed.file
  if (parsed?.line) payload.line = parsed.line
  const data = await post('/api/debug/breakpoint/set', payload).catch((err) => ({ ok: false, error: err.message }))
  if (data.ok && $('debug-bp-expr')) $('debug-bp-expr').value = ''
  setDebugOutput(data.ok ? data : (data.error || data))
  if (data.ok) syncRemoteBreakpointsIntoLocal(data.breakpoints ?? [])
  renderDebugBreakpoints(data.breakpoints ?? [])
}

async function debugClearBreakpoint(tickMark) {
  const data = await post('/api/debug/breakpoint/clear', { tickMark }).catch((err) => ({ ok: false, error: err.message }))
  setDebugOutput(data.ok ? data : (data.error || data))
  if (data.ok) removeLocalBreakpointByTickMark(tickMark)
  if (data.breakpoints) renderDebugBreakpoints(data.breakpoints)
  else await refreshDebugStatus()
}

function parseHexByteList(text) {
  const tokens = String(text ?? '').trim().split(/[\s,]+/).filter(Boolean)
  if (!tokens.length) throw new Error(t('请输入至少一个字节（如 12 34 AB）'))
  return tokens.map((tok) => {
    const cleaned = tok.replace(/^0x/i, '')
    if (!/^[0-9a-fA-F]{1,2}$/.test(cleaned)) {
      throw new Error(t('无效字节: {token}', { token: tok }))
    }
    return Number.parseInt(cleaned, 16)
  })
}

async function debugRead() {
  const kind = $('debug-rw-kind')?.value || 'registers'
  const target = $('debug-rw-target')?.value?.trim() ?? ''
  const length = Number($('debug-rw-length')?.value) || 16
  let payload = { kind }
  if (kind === 'register') payload = { kind, register: target }
  else if (kind === 'memory') payload = { kind, address: target, length }
  else if (kind === 'variable') payload = { kind, variable: target }
  else if (kind === 'expression') payload = { kind, expression: target }
  const data = await post('/api/debug/read', payload).catch((err) => ({ ok: false, error: err.message }))
  setDebugOutput(data.ok ? data : (data.error || data))
}

async function debugWrite() {
  const kind = $('debug-rw-kind')?.value || 'register'
  const target = $('debug-rw-target')?.value?.trim() ?? ''
  const rawVal = $('debug-rw-value')?.value?.trim() ?? ''
  if (kind === 'registers' || kind === 'expression') {
    setDebugOutput(t('当前检查类型只支持读取'))
    return
  }
  try {
    let payload
    if (kind === 'register') {
      payload = { kind, register: target, value: rawVal }
    } else if (kind === 'memory') {
      payload = { kind, address: target, bytes: parseHexByteList(rawVal) }
    } else {
      const hasByteSeq = /[\s,]/.test(rawVal)
      payload = hasByteSeq
        ? { kind, variable: target, bytes: parseHexByteList(rawVal) }
        : { kind, variable: target, value: Number(rawVal) }
    }
    const data = await post('/api/debug/write', payload)
    setDebugOutput(data.ok ? data : (data.error || data))
  } catch (error) {
    setDebugOutput(error.message)
  }
}

/* ---------- R2: Project-wide search & replace (Ctrl+Shift+F) ---------- */

function openSearchModal() {
  const modal = $('search-modal')
  if (!modal) return
  modal.classList.remove('hidden')
  const input = $('search-query')
  if (state.editor && input) {
    const sel = state.editor.getSelection?.()
    const model = state.editor.getModel?.()
    const selectedText = sel && model ? model.getValueInRange(sel) : ''
    if (selectedText && !selectedText.includes('\n')) input.value = selectedText
  }
  if (input) {
    input.focus()
    input.select()
  }
}

function closeSearchModal() {
  $('search-modal')?.classList.add('hidden')
}

function renderSearchResults(data) {
  const host = $('search-results')
  const summary = $('search-summary')
  if (!host) return
  host.textContent = ''
  const results = Array.isArray(data?.results) ? data.results : []
  state.lastSearchResults = results
  if (summary) {
    summary.textContent = t('共 {files} 个文件 · {matches} 处匹配{truncated}', {
      files: data?.matchedFiles ?? results.length,
      matches: data?.totalMatches ?? 0,
      truncated: data?.truncated ? t('（已截断）') : '',
    })
  }
  if (!results.length) {
    const empty = document.createElement('div')
    empty.className = 'dim'
    empty.textContent = t('未找到匹配结果')
    host.appendChild(empty)
    return
  }
  for (const group of results) {
    const box = document.createElement('div')
    box.className = 'search-file-group'
    const head = document.createElement('div')
    head.className = 'search-file-head'
    const pathEl = document.createElement('span')
    pathEl.className = 'search-file-path'
    pathEl.textContent = group.relativePath || group.path
    pathEl.title = group.path
    const countEl = document.createElement('span')
    countEl.className = 'search-file-count'
    countEl.textContent = String(group.matches?.length ?? 0)
    const replaceBtn = document.createElement('button')
    replaceBtn.type = 'button'
    replaceBtn.className = 'tiny search-file-replace'
    replaceBtn.textContent = t('替换此文件')
    replaceBtn.onclick = () => replaceProjectMatches([group.path])
    head.append(pathEl, countEl, replaceBtn)
    box.appendChild(head)

    for (const match of group.matches ?? []) {
      const row = document.createElement('div')
      row.className = 'search-match-item'
      const loc = document.createElement('span')
      loc.className = 'search-match-loc'
      loc.textContent = `L${match.line}:${match.column}`
      const txt = document.createElement('span')
      txt.className = 'search-match-text'
      txt.textContent = String(match.lineText ?? '').trim()
      row.append(loc, txt)
      row.onclick = () => openSearchMatch(group.path, match.line, match.column)
      box.appendChild(row)
    }
    host.appendChild(box)
  }
}

async function openSearchMatch(filePath, line, column = 1) {
  closeSearchModal()
  const opened = await openFileByPath(filePath)
  if (opened && state.editor) {
    state.editor.revealLineInCenter?.(line)
    state.editor.setPosition?.({ lineNumber: line, column: column || 1 })
    state.editor.focus?.()
  }
}

async function runProjectSearch() {
  const query = $('search-query')?.value ?? ''
  const summary = $('search-summary')
  const host = $('search-results')
  if (!query) {
    if (summary) summary.textContent = t('请输入搜索关键字')
    return null
  }
  if (summary) summary.textContent = t('搜索中…')
  if (host) host.textContent = ''
  const data = await post('/api/search', {
    project: state.settings.project,
    query,
    isRegex: $('search-regex')?.checked === true,
    caseSensitive: $('search-case')?.checked === true,
    wholeWord: $('search-whole')?.checked === true,
  }).catch((error) => ({ ok: false, error: error.message }))
  if (!data?.ok) {
    if (summary) summary.textContent = t('搜索失败: {error}', { error: data?.error || t('未知错误') })
    return data
  }
  renderSearchResults(data)
  return data
}

async function replaceProjectMatches(files = undefined) {
  const query = $('search-query')?.value ?? ''
  const replaceText = $('search-replace')?.value ?? ''
  const summary = $('search-summary')
  if (!query) {
    if (summary) summary.textContent = t('请输入搜索关键字')
    return null
  }
  const targetKeys = Array.isArray(files)
    ? new Set(files.map(normPathKey))
    : new Set((state.lastSearchResults ?? []).map((entry) => normPathKey(entry.path)))
  const dirtyTabs = (state.tabs ?? []).filter((tab) => {
    if (!tab.dirty) return false
    if (targetKeys.size === 0) return true
    return targetKeys.has(normPathKey(tab.path))
  })
  if (dirtyTabs.length > 0) {
    const names = dirtyTabs.map((tab) => tab.name).join(', ')
    if (!confirm(t('以下文件有未保存修改，替换将覆盖磁盘内容：\n{files}\n\n确定继续替换吗？', { files: names }))) {
      return null
    }
  }
  if (summary) summary.textContent = t('替换中…')
  const data = await post('/api/search/replace', {
    project: state.settings.project,
    query,
    replaceText,
    isRegex: $('search-regex')?.checked === true,
    caseSensitive: $('search-case')?.checked === true,
    wholeWord: $('search-whole')?.checked === true,
    ...(Array.isArray(files) ? { files } : {}),
  }).catch((error) => ({ ok: false, error: error.message }))
  if (!data?.ok) {
    if (summary) summary.textContent = t('替换失败: {error}', { error: data?.error || t('未知错误') })
    return data
  }
  for (const changed of data.files ?? []) {
    if (findTab(changed.path)) {
      await openFileByPath(changed.path, { forceReload: true })
    }
  }
  if (state.settings.project) await loadProject(state.settings.project, { keepFile: true })
  await runProjectSearch()
  if (summary) {
    summary.textContent = t('已替换 {files} 个文件，共 {count} 处', {
      files: data.filesChanged ?? 0,
      count: data.totalReplacements ?? 0,
    })
  }
  return data
}

/* ---------- R3: File tree context menu ---------- */

function closeTreeContextMenu() {
  const menu = $('tree-context-menu')
  if (menu) {
    menu.classList.add('hidden')
    menu.textContent = ''
  }
}

function collectProjectGroups() {
  const groups = []
  const visit = (node) => {
    if (!node) return
    if (node.kind === 'group') groups.push(node.groupName || node.label)
    for (const child of node.children ?? []) visit(child)
  }
  visit(state.tree)
  return [...new Set(groups.filter(Boolean))]
}

function openTreeContextMenu(node, clientX, clientY) {
  const menu = $('tree-context-menu')
  if (!menu || !node?.path) return
  menu.textContent = ''
  const addItem = (label, onClick, { danger = false } = {}) => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `tree-context-item${danger ? ' danger' : ''}`
    btn.setAttribute('role', 'menuitem')
    btn.textContent = label
    btn.onclick = (event) => {
      event.stopPropagation()
      closeTreeContextMenu()
      onClick()
    }
    menu.appendChild(btn)
  }
  const addSep = () => {
    const sep = document.createElement('div')
    sep.className = 'tree-context-sep'
    menu.appendChild(sep)
  }

  if (node.kind === 'file') {
    addItem(t('重命名文件…'), () => treeRenameFile(node))
    addItem(t('从 Group 移除'), () => treeRemoveFromGroup(node))
    addSep()
    addItem(t('删除文件…'), () => treeDeleteFile(node), { danger: true })
  } else if (node.kind === 'orphan') {
    addItem(t('加入工程 Group…'), () => treeAddToGroup(node))
    addItem(t('重命名文件…'), () => treeRenameFile(node))
    addSep()
    addItem(t('删除文件…'), () => treeDeleteFile(node), { danger: true })
  } else {
    return
  }

  menu.classList.remove('hidden')
  const rect = menu.getBoundingClientRect()
  const vw = window.innerWidth || 1024
  const vh = window.innerHeight || 768
  const left = Math.max(8, Math.min(clientX, vw - (rect.width || 180) - 8))
  const top = Math.max(8, Math.min(clientY, vh - (rect.height || 140) - 8))
  menu.style.left = `${Math.round(left)}px`
  menu.style.top = `${Math.round(top)}px`
}

async function treeRenameFile(node) {
  const newName = await askText({
    title: t('重命名文件'),
    label: t('新文件名'),
    value: node.label || baseName(node.path),
    hint: t('可输入新文件名或工程内相对路径'),
  })
  if (!newName) return
  const res = await post('/api/project/file/rename', {
    project: state.settings.project,
    path: node.path,
    newName,
  }).catch((error) => ({ ok: false, error: error.message }))
  if (!res?.ok || res.error) {
    appendMessage('err', t('重命名失败'), res?.error || t('未知错误'))
    return
  }
  const oldPath = res.oldPath || node.path
  const newPath = res.newPath
  if (state.diffTarget && normPathKey(state.diffTarget) === normPathKey(oldPath)) closeDiff()
  const tab = findTab(oldPath)
  if (tab && newPath) {
    tab.path = newPath
    tab.name = baseName(newPath)
    if (normPathKey(state.activeTabPath) === normPathKey(oldPath)) {
      state.activeTabPath = newPath
      if (state.current) state.current = { ...state.current, name: tab.name, path: newPath }
    }
    saveProjectTabs()
  }
  if (newPath) migrateFileBreakpoints(oldPath, newPath)
  await loadProject(state.settings.project, { keepFile: true })
  renderFileChip()
  renderEditorDebugDecorations()
  appendMessage('ai', t('重命名文件'), t('已重命名: {oldName} → {newName}', { oldName: baseName(oldPath), newName: baseName(newPath || newName) }))
}

async function treeDeleteFile(node) {
  if (!confirm(t('确定删除文件吗？（删除前会自动备份到 .backups）\n\n{path}', { path: node.path }))) return
  const res = await post('/api/project/file/delete', {
    project: state.settings.project,
    path: node.path,
    removeFromProject: true,
  }).catch((error) => ({ ok: false, error: error.message }))
  if (!res?.ok || res.error) {
    appendMessage('err', t('删除失败'), res?.error || t('未知错误'))
    return
  }
  if (state.diffTarget && normPathKey(state.diffTarget) === normPathKey(node.path)) closeDiff()
  if (findTab(node.path)) closeTab(node.path, { force: true })
  removeFileBreakpoints(node.path)
  await loadProject(state.settings.project, { keepFile: true })
  renderEditorDebugDecorations()
  appendMessage('ai', t('删除文件…'), t('已删除文件: {path}', { path: node.path }))
}

async function treeAddToGroup(node) {
  const groups = collectProjectGroups()
  let groupName = groups[0] || ''
  if (groups.length > 1) {
    const picked = await askText({
      title: t('加入工程 Group'),
      label: t('Group 名称'),
      value: groups[0],
      hint: t('可选 Group: {groups}', { groups: groups.join(', ') }),
    })
    if (!picked) return
    groupName = picked
  }
  const res = await post('/api/project/group/add-file', {
    project: state.settings.project,
    path: node.path,
    groupName,
  }).catch((error) => ({ ok: false, error: error.message }))
  if (!res?.ok || res.error) {
    appendMessage('err', t('加入工程失败: {error}', { error: res?.error || t('未知错误') }), node.path)
    return
  }
  await loadProject(state.settings.project, { keepFile: true })
  appendMessage('ai', t('已加入工程'), `${node.path}${res.groupName ? ` (${res.groupName})` : ''}`)
}

async function treeRemoveFromGroup(node) {
  if (!confirm(t('确定将该文件从 Group 中移除吗？（磁盘文件不会被删除）\n\n{path}', { path: node.path }))) return
  const res = await post('/api/project/group/remove-file', {
    project: state.settings.project,
    path: node.path,
    groupName: node.groupName || '',
  }).catch((error) => ({ ok: false, error: error.message }))
  if (!res?.ok || res.error) {
    appendMessage('err', t('从 Group 移除失败'), res?.error || t('未知错误'))
    return
  }
  await loadProject(state.settings.project, { keepFile: true })
  appendMessage('ai', t('从 Group 移除'), t('已从 Group 移除: {path}', { path: node.path }))
}

/* ---------- R4: Gutter breakpoints & step PC highlight ---------- */

const BP_STORE_KEY = 'fixpoint.breakpoints.v1'

function loadBreakpoints() {
  state.breakpoints = new Map()
  try {
    const raw = localStorage.getItem(BP_STORE_KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    if (!parsed || typeof parsed !== 'object') return
    for (const [key, list] of Object.entries(parsed)) {
      if (!Array.isArray(list)) continue
      const fileMap = new Map()
      for (const bp of list) {
        const line = Number(bp?.line)
        if (!Number.isInteger(line) || line <= 0) continue
        fileMap.set(line, {
          path: String(bp.path || key),
          line,
          tickMark: null,
          expression: String(bp.expression || `${baseName(bp.path || key)}\\${line}`),
        })
      }
      if (fileMap.size > 0) state.breakpoints.set(key, fileMap)
    }
  } catch {
    state.breakpoints = new Map()
  }
}

function saveBreakpoints() {
  try {
    const out = {}
    for (const [key, fileMap] of state.breakpoints.entries()) {
      const items = [...fileMap.values()].map((bp) => ({
        path: bp.path,
        line: bp.line,
        expression: bp.expression || `${baseName(bp.path)}\\${bp.line}`,
      }))
      if (items.length > 0) out[key] = items
    }
    localStorage.setItem(BP_STORE_KEY, JSON.stringify(out))
  } catch {
    // ignore storage errors
  }
}

function migrateFileBreakpoints(oldPath, newPath) {
  const oldKey = normPathKey(oldPath)
  const newKey = normPathKey(newPath)
  const existing = state.breakpoints.get(oldKey)
  if (!existing) return
  state.breakpoints.delete(oldKey)
  const targetMap = state.breakpoints.get(newKey) ?? new Map()
  for (const [line, bp] of existing.entries()) {
    targetMap.set(line, {
      ...bp,
      path: newPath,
      expression: `${baseName(newPath)}\\${line}`,
    })
  }
  state.breakpoints.set(newKey, targetMap)
  saveBreakpoints()
}

function removeFileBreakpoints(filePath) {
  const key = normPathKey(filePath)
  if (state.breakpoints.delete(key)) {
    saveBreakpoints()
  }
}

function parseBreakpointExprLocation(expression) {
  const match = /^(.+?)[\\#:](\d+)$/.exec(String(expression ?? '').trim())
  if (!match) return null
  const filePart = match[1].trim()
  const line = Number(match[2])
  if (!filePart || !Number.isInteger(line) || line <= 0) return null
  const matchedTab = (state.tabs ?? []).find((tab) => normPathKey(tab.path) === normPathKey(filePart) || tab.name.toLowerCase() === baseName(filePart).toLowerCase())
  if (matchedTab) return { file: matchedTab.path, line }
  const declared = (state.info?.declaredSources ?? []).find((src) => normPathKey(src.path) === normPathKey(filePart) || baseName(src.name).toLowerCase() === baseName(filePart).toLowerCase())
  if (declared) return { file: declared.path || absPath(declared.name), line }
  return { file: filePart, line }
}

function syncRemoteBreakpointsIntoLocal(breakpoints) {
  if (!Array.isArray(breakpoints)) return
  for (const bp of breakpoints) {
    const file = bp?.file || parseBreakpointExprLocation(bp?.expression)?.file
    const line = Number(bp?.line ?? parseBreakpointExprLocation(bp?.expression)?.line)
    if (!file || !Number.isInteger(line) || line <= 0) continue
    const fullPath = /^[a-zA-Z]:[\\/]|^\\\\|^\//.test(file) ? file : absPath(file)
    const key = normPathKey(fullPath)
    let fileMap = state.breakpoints.get(key)
    if (!fileMap) {
      fileMap = new Map()
      state.breakpoints.set(key, fileMap)
    }
    const existing = fileMap.get(line) ?? { path: fullPath, line, expression: bp.expression || `${baseName(fullPath)}\\${line}` }
    existing.tickMark = bp.tickMark ?? existing.tickMark ?? null
    if (bp.address) existing.address = bp.address
    fileMap.set(line, existing)
  }
  saveBreakpoints()
  renderEditorDebugDecorations()
}

function removeLocalBreakpointByTickMark(tickMark) {
  if (tickMark == null) return
  let changed = false
  for (const [key, fileMap] of state.breakpoints.entries()) {
    for (const [line, bp] of fileMap.entries()) {
      if (bp.tickMark === tickMark) {
        fileMap.delete(line)
        changed = true
      }
    }
    if (fileMap.size === 0) state.breakpoints.delete(key)
  }
  if (changed) {
    saveBreakpoints()
    renderEditorDebugDecorations()
  }
}

function clearDebuggerTickMarksPreserveLocal() {
  for (const fileMap of state.breakpoints.values()) {
    for (const bp of fileMap.values()) {
      bp.tickMark = null
    }
  }
  state.debugPc = null
  renderEditorDebugDecorations()
}

async function syncPendingBreakpointsToDebugger() {
  let latestList = null
  for (const fileMap of state.breakpoints.values()) {
    for (const bp of fileMap.values()) {
      if (bp.tickMark != null) continue
      const data = await post('/api/debug/breakpoint/set', {
        file: bp.path,
        line: bp.line,
        expression: bp.expression || `${baseName(bp.path)}\\${bp.line}`,
      }).catch(() => null)
      if (data?.ok) {
        if (data.result?.tickMark != null) bp.tickMark = data.result.tickMark
        if (data.result?.address) bp.address = data.result.address
        if (Array.isArray(data.breakpoints)) {
          latestList = data.breakpoints
          const matched = data.breakpoints.find((item) =>
            (item.file && normPathKey(item.file) === normPathKey(bp.path) && Number(item.line) === bp.line) ||
            item.expression === (bp.expression || `${baseName(bp.path)}\\${bp.line}`),
          )
          if (matched?.tickMark != null) bp.tickMark = matched.tickMark
        }
      }
    }
  }
  saveBreakpoints()
  renderEditorDebugDecorations()
  if (latestList) renderDebugBreakpoints(latestList)
}

function handleEditorMouseDown(event) {
  if (!event?.event?.leftButton) return
  const line = event?.target?.position?.lineNumber
  if (!Number.isInteger(line) || line <= 0) return
  if (!state.current?.path) return
  const mt = state.monaco?.editor?.MouseTargetType
  const type = event.target.type
  const isGutter = mt
    ? (type === mt.GUTTER_GLYPH_MARGIN || type === mt.GUTTER_LINE_NUMBERS)
    : (type === 2 || type === 3)
  if (!isGutter) return
  toggleGutterBreakpoint(state.current.path, line)
}

async function toggleGutterBreakpoint(filePath, lineNumber) {
  const key = normPathKey(filePath)
  let fileMap = state.breakpoints.get(key)
  if (!fileMap) {
    fileMap = new Map()
    state.breakpoints.set(key, fileMap)
  }
  if (fileMap.has(lineNumber)) {
    const existing = fileMap.get(lineNumber)
    fileMap.delete(lineNumber)
    if (fileMap.size === 0) state.breakpoints.delete(key)
    saveBreakpoints()
    renderEditorDebugDecorations()
    if (state.debugConnected && existing?.tickMark != null) {
      const data = await post('/api/debug/breakpoint/clear', { tickMark: existing.tickMark }).catch(() => null)
      if (data?.breakpoints) renderDebugBreakpoints(data.breakpoints)
    }
    return false
  }
  const expression = `${baseName(filePath)}\\${lineNumber}`
  const entry = { path: filePath, line: lineNumber, tickMark: null, expression }
  fileMap.set(lineNumber, entry)
  saveBreakpoints()
  renderEditorDebugDecorations()
  if (state.debugConnected) {
    const data = await post('/api/debug/breakpoint/set', { file: filePath, line: lineNumber, expression }).catch(() => null)
    if (data?.ok) {
      if (data.result?.tickMark != null) entry.tickMark = data.result.tickMark
      if (data.result?.address) entry.address = data.result.address
      if (Array.isArray(data.breakpoints)) {
        const matched = data.breakpoints.find((item) =>
          (item.file && normPathKey(item.file) === key && Number(item.line) === lineNumber) ||
          item.expression === expression,
        )
        if (matched?.tickMark != null) entry.tickMark = matched.tickMark
        renderDebugBreakpoints(data.breakpoints)
      }
      renderEditorDebugDecorations()
    }
  }
  return true
}

function renderEditorDebugDecorations() {
  if (!state.editor || typeof state.editor.deltaDecorations !== 'function') return
  const makeRange = (line) =>
    state.monaco?.Range
      ? new state.monaco.Range(line, 1, line, 1)
      : { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 }
  const decs = []
  const currentKey = state.current?.path ? normPathKey(state.current.path) : ''
  if (currentKey) {
    const fileMap = state.breakpoints.get(currentKey)
    if (fileMap) {
      for (const bp of fileMap.values()) {
        decs.push({
          range: makeRange(bp.line),
          options: {
            isWholeLine: true,
            glyphMarginClassName: 'debug-bp-glyph',
            className: 'debug-bp-line',
            glyphMarginHoverMessage: {
              value: bp.tickMark != null
                ? t('断点 #{tick} · {expr}', { tick: bp.tickMark, expr: bp.expression || '' })
                : t('断点（待连接）'),
            },
          },
        })
      }
    }
    if (state.debugPc?.file && normPathKey(state.debugPc.file) === currentKey && Number(state.debugPc.line) > 0) {
      decs.push({
        range: makeRange(Number(state.debugPc.line)),
        options: {
          isWholeLine: true,
          glyphMarginClassName: 'debug-pc-glyph',
          className: 'debug-pc-line',
          glyphMarginHoverMessage: {
            value: state.debugPc.pcHex ? `PC ${state.debugPc.pcHex}` : 'PC',
          },
        },
      })
    }
  }
  state.debugDecorations = state.editor.deltaDecorations(state.debugDecorations ?? [], decs)
}

async function updateDebugPcHighlight(pcLocation) {
  if (!pcLocation?.file || !Number(pcLocation?.line)) {
    state.debugPc = null
    renderEditorDebugDecorations()
    return
  }
  const line = Number(pcLocation.line)
  state.debugPc = { file: pcLocation.file, line, pcHex: pcLocation.pcHex || '' }
  if (!state.current || normPathKey(state.current.path) !== normPathKey(pcLocation.file)) {
    await openFileByPath(pcLocation.file)
  }
  renderEditorDebugDecorations()
  if (state.editor) {
    state.editor.revealLineInCenter?.(line)
    state.editor.setPosition?.({ lineNumber: line, column: 1 })
  }
}

/* ---------- R5: Target Options modal ---------- */

async function openTargetOptions() {
  const modal = $('target-options-modal')
  if (!modal) return
  const project = state.settings.project || ''
  if (!project) {
    appendMessage('err', t('工程属性'), t('还没有打开工程'))
    return
  }
  modal.classList.remove('hidden')
  if ($('to-project')) $('to-project').value = project
  if ($('to-status')) $('to-status').textContent = t('获取中…')
  const data = await api(`/api/project/target-options?project=${encodeURIComponent(project)}`).catch((err) => ({ ok: false, error: err.message }))
  if (!data?.ok) {
    if ($('to-status')) $('to-status').textContent = t('读取失败: {error}', { error: data?.error || t('未知错误') })
    return
  }
  if ($('to-project')) $('to-project').value = data.project || project
  if ($('to-device')) $('to-device').value = data.device || ''
  if ($('to-target-name')) $('to-target-name').value = data.targetName || ''
  if ($('to-xtal')) $('to-xtal').value = data.xtalMHz != null ? String(data.xtalMHz) : '24'
  if ($('to-memory-model')) $('to-memory-model').value = data.memoryModel || 'small'
  if ($('to-optimize')) $('to-optimize').value = String(data.optimizeLevel ?? 8)
  if ($('to-create-hex')) $('to-create-hex').checked = data.createHexFile !== false
  if ($('to-compiler-backend')) $('to-compiler-backend').value = data.compilerBackend || 'keil'
  if ($('to-status')) $('to-status').textContent = ''
}

function closeTargetOptions() {
  $('target-options-modal')?.classList.add('hidden')
}

async function saveTargetOptions() {
  const project = state.settings.project || ''
  const statusEl = $('to-status')
  if (!project) {
    if (statusEl) statusEl.textContent = t('还没有打开工程')
    return
  }
  const xtalMHz = Number($('to-xtal')?.value?.trim())
  if (!Number.isFinite(xtalMHz) || xtalMHz <= 0 || xtalMHz > 200) {
    if (statusEl) statusEl.textContent = t('晶振频率必须是 0 到 200 之间的数字 (MHz)')
    return
  }
  if (statusEl) statusEl.textContent = t('保存中…')
  const payload = {
    project,
    xtalMHz,
    memoryModel: $('to-memory-model')?.value || 'small',
    optimizeLevel: Number($('to-optimize')?.value ?? 8),
    createHexFile: $('to-create-hex')?.checked !== false,
    compilerBackend: $('to-compiler-backend')?.value || 'keil',
  }
  const data = await post('/api/project/target-options', payload).catch((err) => ({ ok: false, error: err.message }))
  if (!data?.ok) {
    if (statusEl) statusEl.textContent = t('保存失败: {error}', { error: data?.error || t('未知错误') })
    return
  }
  if (statusEl) statusEl.textContent = t('目标参数已保存') + (data.backup ? ` · ${data.backup}` : '')
  await loadProject(project, { keepFile: true })
}

/* ---------- R6: Proteus Virtual Simulation modal ---------- */

function setProteusOutput(value) {
  const box = $('proteus-output')
  if (!box) return
  box.textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

async function refreshProteusStatus() {
  const badge = $('proteus-status-badge')
  const msg = $('proteus-friendly-msg')
  const data = await api('/api/proteus/status').catch((err) => ({
    ok: false,
    available: false,
    running: false,
    friendlyMessage: err.message,
  }))
  if (badge) {
    badge.classList.remove('ok', 'bad', 'dim')
    if (data.available) {
      badge.classList.add('ok')
      badge.textContent = `${t('状态')}: ${data.running ? t('Proteus 运行中') : t('Proteus 已就绪')}`
    } else {
      badge.classList.add('bad')
      badge.textContent = `${t('状态')}: ${t('未检测到本地 Proteus')}`
    }
  }
  if (msg) {
    msg.textContent = data.available
      ? [data.friendlyMessage, data.pdsPath].filter(Boolean).join(' · ')
      : [data.friendlyMessage, t('本地未检测到 Proteus（PDS.EXE）或仿真硬件；你仍可离线解析 .pdsprj/.xml 并绑定 .hex 固件，在安装 Proteus 的机器上直接打开仿真。')].filter(Boolean).join('\n')
  }
  if ($('proteus-hex-path') && !$('proteus-hex-path').value.trim() && data.hexPath) {
    $('proteus-hex-path').value = data.hexPath
  }
  return data
}

function openProteusModal() {
  const modal = $('proteus-modal')
  if (!modal) return
  modal.classList.remove('hidden')
  if ($('proteus-hex-path') && !$('proteus-hex-path').value.trim()) {
    const hexPath = state.hex?.path || state.info?.hexPath || ''
    if (hexPath) $('proteus-hex-path').value = hexPath
  }
  refreshProteusStatus()
}

function closeProteusModal() {
  $('proteus-modal')?.classList.add('hidden')
}

async function pickProteusFile() {
  const data = await post('/api/pick-file', {
    title: t('选择 Proteus 工程文件'),
    defaultPath: state.info?.projectDir || '',
    filters: [
      { name: t('Proteus 文件'), extensions: ['pdsprj', 'xml'] },
      { name: t('全部文件'), extensions: ['*'] },
    ],
  }).catch((err) => ({ ok: false, error: err.message }))
  if (data?.ok && data.path && $('proteus-pdsprj-path')) {
    $('proteus-pdsprj-path').value = data.path
  } else if (data?.error) {
    setProteusOutput(data.error)
  }
}

async function inspectProteusFile() {
  const filePath = $('proteus-pdsprj-path')?.value?.trim() || ''
  if (!filePath) {
    setProteusOutput(t('请先选择或输入 .pdsprj / .xml 文件路径'))
    return
  }
  setProteusOutput(t('解析中…'))
  const data = await post('/api/proteus/inspect', { filePath }).catch((err) => ({ ok: false, error: err.message }))
  setProteusOutput(data.ok ? data : (data.error || data))
}

async function bindProteusHex(dryRun = false) {
  const filePath = $('proteus-pdsprj-path')?.value?.trim() || ''
  const hexPath = $('proteus-hex-path')?.value?.trim() || state.hex?.path || state.info?.hexPath || ''
  if (!filePath) {
    setProteusOutput(t('请先选择或输入 .pdsprj / .xml 文件路径'))
    return
  }
  setProteusOutput(t('绑定中…'))
  const data = await post('/api/proteus/bind', { filePath, hexPath, dryRun }).catch((err) => ({ ok: false, error: err.message }))
  setProteusOutput(data.ok ? data : (data.error || data))
}

async function launchProteusSim() {
  const filePath = $('proteus-pdsprj-path')?.value?.trim() || ''
  setProteusOutput(t('启动中…'))
  const data = await post('/api/proteus/launch', { filePath }).catch((err) => ({ ok: false, error: err.message }))
  setProteusOutput(data.ok ? data : (data.friendlyMessage || data.error || data))
}

async function runProteusSim() {
  const filePath = $('proteus-pdsprj-path')?.value?.trim() || ''
  if (!filePath) {
    setProteusOutput(t('请先选择或输入 .pdsprj / .xml 文件路径'))
    return
  }
  const hexPath = $('proteus-hex-path')?.value?.trim() || state.hex?.path || state.info?.hexPath || ''
  const rawSeconds = Number($('proteus-seconds')?.value ?? 3)
  const seconds = Math.max(0, Math.min(300, Number.isFinite(rawSeconds) ? rawSeconds : 3))
  setProteusOutput(t('仿真中…（隔离实例，不改原工程）'))
  const data = await post('/api/proteus/run', { filePath, hexPath, seconds, log: seconds > 0 }).catch((err) => ({ ok: false, error: err.message }))
  setProteusOutput(data)
}

let serialStreamAbort = null

function setSerialConnectedUi(connected, port, baudRate) {
  const badge = $('serial-status-badge')
  if (badge) {
    badge.classList.remove('ok', 'bad', 'dim')
    badge.classList.add(connected ? 'ok' : 'dim')
    badge.textContent = connected
      ? `${t('状态')}: ${t('已连接')} ${port || ''}${baudRate ? ` (${baudRate})` : ''}`
      : `${t('状态')}: ${t('未连接')}`
  }
  if ($('btn-serial-open')) $('btn-serial-open').disabled = Boolean(connected)
  if ($('btn-serial-close-port')) $('btn-serial-close-port').disabled = !connected
  if ($('btn-serial-send')) $('btn-serial-send').disabled = !connected
}

function appendSerialLog(text) {
  const box = $('serial-log')
  if (!box) return
  const now = new Date().toLocaleTimeString(globalThis.FixpointI18n?.language === 'en' ? 'en-GB' : 'zh-CN', { hour12: false })
  box.textContent += `[${now}] ${text}\n`
  box.scrollTop = box.scrollHeight
}

function stopSerialStream() {
  if (serialStreamAbort) {
    serialStreamAbort.abort()
    serialStreamAbort = null
  }
}

async function startSerialStream() {
  stopSerialStream()
  const controller = new AbortController()
  serialStreamAbort = controller
  try {
    const response = await fetch('/api/serial/stream', {
      headers: { accept: 'text/event-stream' },
      signal: controller.signal,
    })
    if (!response.ok || !response.body) return
    await consumePipelineStream(response, (frame) => {
      if (!frame || typeof frame !== 'object') return
      if (frame.type === 'snapshot') {
        setSerialConnectedUi(frame.connected, frame.port, frame.baudRate)
        if (Array.isArray(frame.lines) && frame.lines.length) {
          const box = $('serial-log')
          if (box) {
            box.textContent = frame.lines.map((entry) => entry.text).join('\n') + '\n'
            box.scrollTop = box.scrollHeight
          }
        }
      } else if (frame.type === 'line') {
        appendSerialLog(frame.line?.text ?? '')
      } else if (frame.type === 'status') {
        setSerialConnectedUi(frame.status === 'open', frame.port, frame.baudRate)
      } else if (frame.type === 'error') {
        appendSerialLog(`[ERR] ${frame.error || ''}`)
      }
    })
  } catch (error) {
    if (error?.name !== 'AbortError') appendSerialLog(`[ERR] ${error.message}`)
  } finally {
    if (serialStreamAbort === controller) serialStreamAbort = null
  }
}

async function refreshSerialStatus() {
  const msg = $('serial-friendly-msg')
  const data = await api('/api/serial/status').catch((err) => ({ ok: false, ports: [], connected: false, friendlyMessage: err.message }))
  fillSelect(
    $('serial-port'),
    (data.ports ?? []).map((p) => ({ value: p.port, text: `${p.port} — ${p.name}` })),
    data.port,
  )
  if (data.baudRate && $('serial-baud')) $('serial-baud').value = String(data.baudRate)
  if (msg) {
    msg.textContent = data.busyFlash
      ? `${data.friendlyMessage || ''} (${t('烧录进行中，暂不可打开串口')})`
      : (data.friendlyMessage || '')
  }
  setSerialConnectedUi(data.connected, data.port, data.baudRate)
  return data
}

async function openSerialPort() {
  const port = $('serial-port')?.value ?? ''
  const baudRate = Number($('serial-baud')?.value) || 115200
  const data = await post('/api/serial/open', { port, baudRate }).catch((err) => ({ ok: false, error: err.message }))
  if (!data.ok) {
    appendSerialLog(`[ERR] ${data.error || t('打开串口失败')}`)
    return
  }
  setSerialConnectedUi(true, data.port, data.baudRate)
  startSerialStream()
}

async function closeSerialPort() {
  const data = await post('/api/serial/close', {}).catch((err) => ({ ok: false, error: err.message }))
  if (!data.ok) {
    appendSerialLog(`[ERR] ${data.error || t('关闭串口失败')}`)
    return
  }
  setSerialConnectedUi(false, '', 115200)
}

async function sendSerialText() {
  const input = $('serial-send-input')
  if (!input) return
  const text = input.value
  const appendNewline = $('serial-append-nl')?.checked !== false
  const data = await post('/api/serial/send', { text, appendNewline }).catch((err) => ({ ok: false, error: err.message }))
  if (!data.ok) {
    appendSerialLog(`[ERR] ${data.error || t('发送失败')}`)
    return
  }
  appendSerialLog(`> ${text}`)
  input.value = ''
}

async function openSerialModal() {
  const modal = $('serial-modal')
  if (!modal) return
  modal.classList.remove('hidden')
  const st = await refreshSerialStatus()
  if ($('serial-log') && !st?.connected && $('serial-log').textContent.trim() === '') {
    $('serial-log').textContent = t('等待打开串口…')
  }
  startSerialStream()
}

function closeSerialModal() {
  stopSerialStream()
  $('serial-modal')?.classList.add('hidden')
}

/* ---------- boot ---------- */

async function boot() {
  // Apply the stored pane widths BEFORE Monaco measures its container.
  initPanes()
  loadBreakpoints()
  // Bind STC ISP flash dialog handlers synchronously before async boot fetches so UI tests/clicks never race.
  $('btn-flash').onclick = openFlash
  $('btn-flash-close').onclick = closeFlash
  $('btn-flash-ports').onclick = () => refreshFlashStatus({ resetLog: false })
  $('btn-flash-start').onclick = startFlash
  $('btn-flash-cancel').onclick = cancelFlash
  if ($('flash-mode')) {
    $('flash-mode').onchange = () => {
      flashModeBaudEdited = false
      updateFlashModalForMode()
    }
  }
  if ($('flash-transport')) {
    $('flash-transport').onchange = () => {
      flashModeBaudEdited = false
      updateFlashModalForMode()
    }
  }
  if ($('flash-baud')) {
    $('flash-baud').onchange = () => {
      flashModeBaudEdited = true
    }
  }
  updateFlashModalForMode()
  $('btn-flash-open-serial').onclick = () => {
    closeFlash()
    openSerialModal()
  }
  $('btn-debug').onclick = openDebugModal
  $('btn-debug-close').onclick = closeDebugModal
  $('btn-debug-refresh').onclick = refreshDebugStatus
  $('btn-debug-connect').onclick = debugConnect
  $('btn-debug-disconnect').onclick = debugDisconnect
  $('btn-debug-enter').onclick = debugEnter
  $('btn-debug-exit').onclick = debugExit
  $('btn-debug-run').onclick = () => debugControl('run')
  $('btn-debug-stop').onclick = () => debugControl('stop')
  $('btn-debug-reset').onclick = () => debugControl('reset')
  $('btn-debug-step').onclick = () => debugControl('stepInstruction')
  $('btn-debug-step-over').onclick = () => debugControl('stepOver')
  $('btn-debug-bp-set').onclick = debugSetBreakpoint
  $('btn-debug-read').onclick = debugRead
  $('btn-debug-write').onclick = debugWrite
  $('btn-serial').onclick = openSerialModal
  $('btn-serial-close').onclick = closeSerialModal
  $('btn-serial-ports').onclick = refreshSerialStatus
  $('btn-serial-open').onclick = openSerialPort
  $('btn-serial-close-port').onclick = closeSerialPort
  $('btn-serial-clear').onclick = () => { $('serial-log').textContent = '' }
  $('btn-serial-send').onclick = sendSerialText
  $('serial-send-input').onkeydown = (event) => {
    if (event.key === 'Enter') sendSerialText()
  }
  $('btn-discovery-add').onclick = addDiscoveryIndex
  $('btn-discovery-browse').onclick = browseDiscoveryCatalog
  $('btn-updater-check').onclick = checkForUpdates
  $('btn-updater-save').onclick = saveUpdaterConfig
  $('btn-devtools').onclick = openDevtools
  $('btn-devtools-close').onclick = closeDevtools
  $('btn-dev-lint').onclick = devLint
  $('btn-dev-memory').onclick = devMemory
  $('btn-dev-timer').onclick = devTimer
  $('btn-dev-sfr').onclick = devSfr
  $('btn-dev-plugins').onclick = devPlugins
  $('btn-dev-pipeline-dry').onclick = () => devPipeline(true)
  $('btn-dev-pipeline-run').onclick = () => devPipeline(false)
  $('btn-dev-pipeline-abort').onclick = abortPipeline
  $('btn-search').onclick = openSearchModal
  $('btn-search-close').onclick = closeSearchModal
  $('btn-search-run').onclick = runProjectSearch
  $('btn-search-replace-all').onclick = () => replaceProjectMatches()
  $('search-query').onkeydown = (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      runProjectSearch()
    }
  }
  $('btn-target-options').onclick = openTargetOptions
  $('device-chip').onclick = openTargetOptions
  $('btn-target-options-close').onclick = closeTargetOptions
  $('btn-target-options-save').onclick = saveTargetOptions
  $('btn-proteus').onclick = openProteusModal
  $('btn-proteus-close').onclick = closeProteusModal
  $('btn-proteus-refresh').onclick = refreshProteusStatus
  $('btn-proteus-pick').onclick = pickProteusFile
  $('btn-proteus-inspect').onclick = inspectProteusFile
  $('btn-proteus-bind-dry').onclick = () => bindProteusHex(true)
  $('btn-proteus-bind').onclick = () => bindProteusHex(false)
  $('btn-proteus-launch').onclick = launchProteusSim
  $('btn-proteus-run').onclick = runProteusSim
  if (globalThis.FixpointVboard?.init) {
    globalThis.FixpointVboard.init({
      api,
      post,
      t,
      getCurrentSource: () => ({
        source: state.editor?.getValue?.() ?? state.current?.text ?? '',
        file: state.current?.name || 'main.c',
        path: state.current?.path || '',
      }),
    })
  }
  if ($('btn-vboard')) $('btn-vboard').onclick = () => globalThis.FixpointVboard?.open()
  if ($('btn-vboard-close')) $('btn-vboard-close').onclick = () => globalThis.FixpointVboard?.close()
  if (globalThis.FixpointSchematic?.init) {
    globalThis.FixpointSchematic.init({
      api,
      post,
      t,
      getCurrentSource: () => ({
        source: state.editor?.getValue?.() ?? state.current?.text ?? '',
        file: state.current?.name || 'main.c',
        path: state.current?.path || '',
      }),
    })
  }
  if ($('btn-schematic')) $('btn-schematic').onclick = () => globalThis.FixpointSchematic?.open()
  if ($('btn-schematic-close')) $('btn-schematic-close').onclick = () => globalThis.FixpointSchematic?.close()
  if (globalThis.FixpointLogs?.init) {
    globalThis.FixpointLogs.init({ t })
  }
  document.addEventListener('click', (event) => {
    const menu = $('tree-context-menu')
    if (menu && !menu.classList.contains('hidden') && !menu.contains(event.target)) {
      closeTreeContextMenu()
    }
  })
  window.addEventListener('resize', closeTreeContextMenu)
  window.addEventListener('scroll', closeTreeContextMenu, true)
  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'f') {
      event.preventDefault()
      openSearchModal()
      return
    }
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'w') {
      if (state.activeTabPath || state.current) {
        event.preventDefault()
        closeTab()
        return
      }
    }
    if (event.key === 'Escape') {
      closeTreeContextMenu()
      if (!$('devtools-modal').classList.contains('hidden')) closeDevtools()
      if (!$('debug-modal').classList.contains('hidden')) closeDebugModal()
      if (!$('serial-modal').classList.contains('hidden')) closeSerialModal()
      if (!$('search-modal').classList.contains('hidden')) closeSearchModal()
      if (!$('target-options-modal').classList.contains('hidden')) closeTargetOptions()
      if (!$('proteus-modal').classList.contains('hidden')) closeProteusModal()
      if ($('vboard-modal') && !$('vboard-modal').classList.contains('hidden')) {
        globalThis.FixpointVboard?.close()
      }
      if ($('schematic-modal') && !$('schematic-modal').classList.contains('hidden')) {
        if (!globalThis.FixpointSchematic?.handleEscape?.()) {
          globalThis.FixpointSchematic?.close()
        }
      }
    }
  })
  if ($('btn-flash-pick-dir')) {
    $('btn-flash-pick-dir').onclick = () => pickUniversalFlasherDir({ fromModal: false })
  }
  if ($('btn-flash-detect-dir')) {
    $('btn-flash-detect-dir').onclick = () => detectUniversalFlasherModules('', { fromModal: false })
  }
  if ($('btn-flash-pick-dir-modal')) {
    $('btn-flash-pick-dir-modal').onclick = () => pickUniversalFlasherDir({ fromModal: true })
  }
  if ($('btn-flash-open-gui')) {
    $('btn-flash-open-gui').onclick = async () => {
      const res = await post('/api/universal-flash/open-gui').catch((err) => ({ ok: false, error: err.message }))
      if (res?.ok) flashLog(t('已启动独立烧录器: {target}', { target: res.target }))
      else flashLog(t('启动独立烧录器失败: {error}', { error: res?.error || t('未知错误') }))
    }
  }
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !$('flash-modal').classList.contains('hidden')) closeFlash()
  })
  const settings = await api('/api/settings')
  state.settings = settings
  applyUiThemeDom(settings.ui?.theme ?? 'dark')
  applyBackgroundDom(settings.background)
  const sp = applySplashDom(settings.splash)
  if (!sp.enabled) hideBootScreen({ immediate: true })
  refreshLicenseStatus()
  const _author = ['wang', 'cang', 'xing'].join('')
  if (typeof console !== 'undefined' && console.info) {
    console.info(`%c Fixpoint %c Powered by ${_author} `, 'background:#4c8dff;color:#fff;border-radius:4px 0 0 4px;padding:2px 6px;font-weight:700', 'background:#22252b;color:#cfe0ff;border-radius:0 4px 4px 0;padding:2px 6px')
  }
  const brandBox = document.querySelector('.toolbar-brand')
  if (brandBox) {
    let taps = 0
    let tapTimer = 0
    brandBox.addEventListener('click', () => {
      taps += 1
      clearTimeout(tapTimer)
      tapTimer = setTimeout(() => { taps = 0 }, 1600)
      if (taps >= 5) {
        taps = 0
        globalThis.FixpointParticles?.burst?.()
        const cr = brandBox.querySelector('.credit')
        if (cr) {
          const prev = cr.textContent
          cr.textContent = `✦ Crafted by ${_author}`
          cr.style.color = 'var(--accent)'
          setTimeout(() => {
            cr.textContent = prev || `Powered by ${_author}`
            cr.style.color = ''
          }, 3200)
        }
      }
    })
  }
  const konami = ['ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ArrowLeft', 'ArrowRight', 'b', 'a']
  let kIdx = 0
  document.addEventListener('keydown', (e) => {
    const tag = (e.target?.tagName || '').toLowerCase()
    if (tag === 'input' || tag === 'textarea' || e.target?.closest?.('.monaco-editor')) return
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key
    kIdx = key === konami[kIdx] ? kIdx + 1 : (key === konami[0] ? 1 : 0)
    if (kIdx === konami.length) {
      kIdx = 0
      globalThis.FixpointParticles?.burst?.()
      const cr = document.querySelector('.toolbar-brand .credit')
      if (cr) {
        const prev = cr.textContent
        cr.textContent = `⚡ 0x51 MODE · ${_author}`
        cr.style.color = 'var(--ok)'
        setTimeout(() => {
          cr.textContent = prev || `Powered by ${_author}`
          cr.style.color = ''
        }, 4000)
      }
    }
  })
  const aboutHint = document.querySelector('[data-pane="about"] .hint')
  if (aboutHint) {
    aboutHint.style.cursor = 'pointer'
    aboutHint.addEventListener('dblclick', () => {
      globalThis.FixpointParticles?.burst?.()
      aboutHint.textContent = `MOV A, #51H ; Fixpoint · Crafted by ${_author}`
    })
  }
  state.ai = settings.ai
  state.chatModels = settings.models ?? []
  state.chatModelId = settings.activeModelId ?? ''
  await setUiLanguage(settings.ui?.language ?? 'zh', { persist: false })
  await startMonaco()
  applyEditorSettings()
  applyBackgroundDom(settings.background)
  applySplashDom(settings.splash)
  renderAiChip(settings.ai)
  renderChatModelChip()
  renderInlineChip()
  renderFileChip()
  renderProblems()
  const select = $('project')
  await refreshProjectSelect()
  await refreshWorkspaceSelect()
  await loadWorkspace()
  select.onchange = async () => {
    const nextProject = select.value
    const ok = await loadProject(nextProject)
    if (!ok) {
      select.value = state.settings.project ?? ''
      return
    }
    await post('/api/settings', { project: nextProject, recent: [...new Set([nextProject, ...(state.settings.recent ?? [])])] })
    state.settings.project = nextProject
    startSync()
  }

  $('ui-language').onchange = () => setUiLanguage($('ui-language').value)
  $('btn-theme-toggle').onclick = () => setUiTheme(currentUiTheme() === 'light' ? 'dark' : 'light')
  $('btn-build').onclick = () => build('build')
  $('btn-rebuild').onclick = () => build('rebuild')
  $('btn-send').onclick = send
  $('btn-stop-chat').onclick = stopChat
  $('btn-clear-chat').onclick = clearChat
  $('btn-copy-chat').onclick = async () => {
    try {
      await copyText(state.lastReply)
      $('btn-copy-chat').textContent = t('已复制')
    } catch {
      $('btn-copy-chat').textContent = t('复制失败')
    }
    setTimeout(() => { $('btn-copy-chat').textContent = t('复制回复') }, 1200)
  }
  $('btn-empty-new').onclick = openNewProject
  $('btn-empty-open').onclick = openProject
  // Inline images: picker, paste into the box, or drag onto the whole AI panel.
  $('btn-attach-image').onclick = () => $('chat-image-input').click()
  $('chat-image-input').onchange = () => {
    addChatImages($('chat-image-input').files)
    $('chat-image-input').value = ''
  }
  $('prompt').addEventListener('paste', (event) => {
    const files = [...(event.clipboardData?.files ?? [])].filter((file) => file.type.startsWith('image/'))
    if (!files.length) return
    event.preventDefault()
    addChatImages(files)
  })
  const chatPane = $('pane-chat')
  chatPane.addEventListener('dragover', (event) => {
    if (![...(event.dataTransfer?.items ?? [])].some((item) => item.kind === 'file' && item.type.startsWith('image/'))) return
    event.preventDefault()
    chatPane.classList.add('drag-over')
  })
  chatPane.addEventListener('dragleave', () => chatPane.classList.remove('drag-over'))
  chatPane.addEventListener('drop', (event) => {
    const files = [...(event.dataTransfer?.files ?? [])].filter((file) => file.type.startsWith('image/'))
    if (!files.length) return
    event.preventDefault()
    chatPane.classList.remove('drag-over')
    addChatImages(files)
  })
  $('btn-model-picker').onclick = (event) => {
    event.stopPropagation()
    if ($('model-menu').classList.contains('hidden')) openChatModelMenu()
    else closeChatModelMenu()
  }
  // A fixed-position popover must not outlive the layout it was placed against.
  document.addEventListener('click', (event) => {
    const menu = $('model-menu')
    if (menu.classList.contains('hidden')) return
    if (menu.contains(event.target) || $('btn-model-picker').contains(event.target)) return
    closeChatModelMenu()
  })
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeChatModelMenu()
  })
  window.addEventListener('resize', closeChatModelMenu)
  $('skill').onchange = renderSkillHint
  // Preset prompts: re-read when the user reaches for the menu (the files are
  // external, so they may have been edited a second ago).
  $('preset').onchange = applyPreset
  $('preset').onfocus = () => loadPresets()
  $('btn-prompts-load').onclick = loadPresetsSource
  $('btn-prompts-save').onclick = savePresetsSource
  $('btn-prompts-ensure').onclick = async () => {
    const data = await post('/api/prompts/ensure', {}).catch((error) => ({ error: error.message }))
    $('settings-status').textContent = data.error
      ? t('失败: {error}', { error: data.error })
      : t('{state}: {path}', { state: data.created ? t('已生成') : t('已存在'), path: data.path })
    await loadPresetsSource()
    await refreshPresetsAdmin()
    await loadPresets()
  }
  $('btn-prompts-reload').onclick = async () => {
    await refreshPresetsAdmin()
    await loadPresets()
    $('settings-status').textContent = t('已重新读取预设')
  }
  $('btn-prompts-reveal').onclick = async () => {
    const which = $('presets-which').value
    const data = await api(
      `/api/prompts/source?which=${encodeURIComponent(which)}&project=${encodeURIComponent(state.settings.project ?? '')}`,
    ).catch(() => null)
    revealPath(data?.path ? data.path.replace(/[\\/][^\\/]*$/, '') : '', '预设文件夹')
  }
  // Poor-man's watcher: DSH invalidates its catalog via chokidar, we simply re-list
  // when the user reaches for the menu, so a newly added skill shows up immediately.
  $('skill').onfocus = () => {
    loadSkills()
  }
  $('btn-apply').onclick = previewOrApply
  $('btn-diff-apply').onclick = applyDiff
  $('btn-diff-close').onclick = closeDiff
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeDiff()
  })
  $('btn-reveal').onclick = async () => {
    // The server reports what it actually opened: the hex may not exist yet, in
    // which case it opens the folder that will contain it.
    const data = await post('/api/reveal', { path: state.hex?.path || state.info?.objectsDir }).catch((error) => ({
      error: error.message,
    }))
    if (data.error) {
      appendMessage('err', t('打开文件夹'), data.error)
      return
    }
    appendMessage(
      'ai',
      t('打开文件夹'),
      `${data.kind === 'directory' ? t('已打开文件夹') : t('已在文件夹里选中')}: ${data.revealed}` +
        (state.hex?.exists ? '' : `\n${t('（hex 还没生成，所以先打开它所在的文件夹）')}`),
    )
  }
  $('btn-settings').onclick = openSettings
  // File / project commands (the parts of the IDE menus that make sense here).
  $('btn-new-file').onclick = newFile
  $('btn-open-file').onclick = openPickedFile
  $('btn-new-project').onclick = openNewProject
  $('btn-open-project').onclick = openProject
  $('btn-new-project-close').onclick = () => {
    $('new-project').classList.add('hidden')
    $('np-device-menu').classList.add('hidden')
  }
  $('btn-new-project-create').onclick = createNewProject
  $('np-device').addEventListener('input', () => {
    npDevice = null
    if (deviceLibrary) renderDeviceMenu()
    else ensureDeviceLibrary().then(renderDeviceMenu)
  })
  $('np-device').addEventListener('focus', () => {
    if (deviceLibrary) renderDeviceMenu()
    else ensureDeviceLibrary().then(renderDeviceMenu)
  })
  $('np-device').addEventListener('blur', () => {
    // mousedown on an item prevents the default, so this delay only covers focus
    // moving away by keyboard/tab.
    setTimeout(() => $('np-device-menu').classList.add('hidden'), 150)
  })
  $('np-device').addEventListener('keydown', (event) => {
    const menu = $('np-device-menu')
    if (event.key === 'Escape') menu.classList.add('hidden')
    if (event.key === 'Enter' && !menu.classList.contains('hidden')) {
      const first = menu.querySelector('.item[data-name]')
      if (first) {
        event.preventDefault()
        selectDevice(first.dataset.name)
      }
    }
  })
  // The list is fixed-positioned against the input, so it must follow layout changes.
  window.addEventListener('resize', positionDeviceMenu)
  window.addEventListener(
    'scroll',
    () => {
      const menu = $('np-device-menu')
      if (menu && !menu.classList.contains('hidden')) positionDeviceMenu()
    },
    true,
  )
  // Multi-project workspace (`.uvmpw`).
  $('btn-open-workspace').onclick = openWorkspace
  $('btn-new-workspace').onclick = newWorkspace
  $('btn-build-workspace').onclick = buildWorkspace
  $('workspace').onchange = async () => {
    const value = $('workspace').value
    await post('/api/settings', { workspace: value })
    state.settings.workspace = value
    await loadWorkspace()
  }
  $('btn-np-pick-dir').onclick = async () => {
    const result = await post('/api/pick-folder', {
      title: t('选择工程文件夹'),
      defaultPath: $('np-dir').value.trim() || state.info?.projectDir || '',
    }).catch((error) => ({ ok: false, error: error.message }))
    if (result.ok) $('np-dir').value = result.path
    else $('np-status').textContent = result.error
  }
  $('btn-settings-save').onclick = saveSettings
  $('btn-settings-close').onclick = () => {
    $('settings').classList.add('hidden')
    applyBackgroundDom(state.settings?.background)
  }
  const previewBg = () => {
    syncBackgroundFormLabels()
    applyBackgroundDom(readBackgroundForm())
  }
  for (const id of ['bg-mode', 'bg-glass-opacity', 'bg-grid-opacity', 'bg-image-dim', 'bg-image-blur']) {
    $(id)?.addEventListener('input', previewBg)
    $(id)?.addEventListener('change', previewBg)
  }
  $('btn-bg-pick')?.addEventListener('click', () => $('bg-image-file')?.click())
  $('btn-bg-clear')?.addEventListener('click', () => {
    bgDraftImage = ''
    if ($('bg-image-file')) $('bg-image-file').value = ''
    previewBg()
  })
  $('bg-image-file')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    if (file.size > 5 * 1024 * 1024) {
      $('settings-status').textContent = t('图片不能超过 5 MB')
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      bgDraftImage = String(reader.result || '')
      if ($('bg-mode')) $('bg-mode').value = 'image'
      previewBg()
    }
    reader.readAsDataURL(file)
  })
  $('splash-duration')?.addEventListener('input', () => {
    if ($('splash-duration-val')) $('splash-duration-val').textContent = `${$('splash-duration').value}ms`
  })
  $('btn-splash-preview')?.addEventListener('click', previewSplash)
  $('license-chip')?.addEventListener('click', async () => {
    await openSettings()
    const tab = document.querySelector('.settings-tabs .tab[data-tab="license"]')
    if (tab) tab.click()
  })
  $('btn-lic-copy')?.addEventListener('click', async () => {
    const val = $('lic-machine-id')?.value
    if (!val) return
    await copyText(val)
    if ($('lic-msg')) $('lic-msg').textContent = t('已复制设备码')
  })
  $('btn-lic-activate')?.addEventListener('click', async () => {
    const token = $('lic-token')?.value?.trim() || ''
    if (!token) {
      if ($('lic-msg')) $('lic-msg').textContent = t('请先粘贴授权码')
      return
    }
    try {
      await post('/api/license/activate', { token })
      if ($('lic-msg')) $('lic-msg').textContent = t('授权激活成功')
      await refreshLicenseStatus()
    } catch (err) {
      if ($('lic-msg')) $('lic-msg').textContent = err.message
    }
  })
  $('btn-lic-clear')?.addEventListener('click', async () => {
    await post('/api/license/clear', {})
    if ($('lic-token')) $('lic-token').value = ''
    if ($('lic-msg')) $('lic-msg').textContent = t('已清除本地授权')
    await refreshLicenseStatus()
  })
  $('btn-ai-test').onclick = testAi
  $('btn-ai-clear').onclick = clearAiKey
  // Multi-model list: switch between entries, add a new one, delete the current one.
  $('ai-model-list').onchange = () => {
    flushModelEntry()
    loadModelEntry(state.modelConfigs.find((entry) => entry.id === $('ai-model-list').value))
  }
  $('btn-model-add').onclick = () => {
    flushModelEntry()
    const entry = {
      id: `m-${Date.now().toString(36)}`,
      label: '',
      mode: 'openai',
      baseURL: '',
      model: '',
      apiKey: '',
      apiKeySet: false,
      contextWindow: 0,
      maxOutputTokens: 0,
      reasoningEffort: 'off',
      thinking: false,
      supportsImages: false,
    }
    state.modelConfigs.push(entry)
    loadModelEntry(entry)
    renderModelList()
    $('settings-status').textContent = t('已添加一个模型：填好名称、Base URL、模型名和 Key 后点"保存全部设置"')
  }
  $('btn-model-delete').onclick = () => {
    if (state.modelConfigs.length <= 1) return
    const index = state.modelConfigs.findIndex((entry) => entry.id === state.activeModelId)
    if (index < 0) return
    const [removed] = state.modelConfigs.splice(index, 1)
    loadModelEntry(state.modelConfigs[Math.max(0, index - 1)])
    renderModelList()
    $('settings-status').textContent = t('已删除 {name}（点"保存全部设置"生效）', { name: removed.label || removed.model || t('这个模型') })
  }
  $('btn-fetch-models').onclick = () => fetchModels()
  // The dropdown only helps pick a name; the text field stays the source of truth.
  $('ai-model-select').onchange = () => {
    const chosen = $('ai-model-select').value
    if (chosen) $('ai-model').value = chosen
  }
  $('btn-pick-backup-dir').onclick = async () => {
    const result = await post('/api/pick-folder', {
      title: t('选择备份文件夹'),
      defaultPath: $('backup-dir').value.trim() || state.info?.projectDir || '',
    }).catch((error) => ({ ok: false, error: error.message }))
    if (result.ok) {
      $('backup-dir').value = result.path
      $('settings-status').textContent = t('备份文件夹已选好：{path}（记得点"保存全部设置"）', { path: result.path })
    } else {
      $('settings-status').textContent = result.error
    }
  }
  $('btn-open-backup-dir').onclick = () => {
    const fallback = `${(state.info?.projectDir ?? '').replace(/[\\/]+$/, '')}\\.backups`
    revealPath($('backup-dir').value.trim() || fallback, t('备份文件夹'))
  }
  $('sync-chip').onclick = () => {
    if (!syncState.conflict || !state.current) return
    if (!confirm(t('放弃你在这个窗口里的修改，重新读磁盘上的版本？\n\n{path}', { path: state.current.path }))) return
    syncState.conflict = false
    const tab = activeTab()
    if (tab) tab.conflict = false
    openFileByPath(state.current.path, { forceReload: true })
  }
  for (const tab of document.querySelectorAll('.settings-tabs .tab')) {
    tab.onclick = () => showSettingsTab(tab.dataset.tab)
  }
  $('btn-reload-skills').onclick = refreshSkillsAdmin
  $('btn-install-skill').onclick = installSkillFromForm
  $('btn-pick-skill-file').onclick = () => pickSkillSource('file')
  $('btn-pick-skill-dir').onclick = () => pickSkillSource('dir')
  $('btn-open-skills-dir').onclick = () => {
    const roots = state.skillRoots ?? []
    const root = roots.find((item) => item.source === 'project-ide') ?? roots.find((item) => item.rank <= 400) ?? roots[0]
    revealPath(root?.dir, t('技能目录'))
  }
  $('btn-open-settings-file').onclick = () => revealPath($('about-settings-file').value, t('设置文件'))
  $('btn-copy-doctor').onclick = async () => {
    const text = [$('about-doctor').textContent, $('about-settings-file').value].join('\n')
    await navigator.clipboard?.writeText(text).catch(() => {})
    $('settings-status').textContent = t('诊断信息已复制')
  }

  api('/api/doctor')
    .then((doctor) => {
      const chip = $('toolchain-chip')
      chip.textContent = doctor.uv4Path
        ? t('编译器: {version}（{source}）', { version: doctor.c51Version, source: toolchainSourceNote(doctor.uv4Source) })
        : t('编译器: 没找到（看"设置 → 诊断"）')
      chip.className = `chip ${doctor.uv4Path ? '' : 'bad'}`
      chip.title = doctor.uv4Path || doctor.tried.join('\n')
    })
    .catch(() => {
      $('toolchain-chip').textContent = t('编译器: 检查失败')
    })

  if (settings.project) {
    await loadProject(settings.project)
  } else {
    // No project is a normal first-run state, not an error. The old default baked
    // in the author's own path, so every other machine opened a missing file.
    appendMessage(
      'ai',
      t('欢迎使用 Fixpoint'),
      [
        t('还没有打开工程。点右上角：'),
        t('· 「新建工程…」：选一个空文件夹，自动生成 .uvproj + main.c + STARTUP.A51'),
        t('· 「打开工程…」：打开已有的 .uvproj（Keil 新建的也可以）'),
        '',
        t('编译器用的是你本机装的 Keil C51；没装的话，编辑器、补全和 AI 仍然能用。'),
      ].join('\n'),
    )
  }
  await refreshTokens()
  await loadPresets()
  startSync()
}

/* ---------- startup splash ---------- */

const BOOT_SPLASH_MIN_MS = 700
let bootSplashHiding = false
let bootSplashShownAt = typeof performance !== 'undefined' ? performance.now() : 0
let bootSplashFallback = 0
let bootSplashKeyHandler = null

/** Fade out the boot overlay once the app is ready (or when skipped). */
function hideBootScreen({ skipMin = false, immediate = false } = {}) {
  if (bootSplashHiding) return
  const screen = $('boot-screen')
  if (!screen) return
  bootSplashHiding = true
  clearTimeout(bootSplashFallback)
  if (bootSplashKeyHandler) document.removeEventListener('keydown', bootSplashKeyHandler, true)
  const reduce = Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  const elapsed = typeof performance !== 'undefined' ? performance.now() - bootSplashShownAt : BOOT_SPLASH_MIN_MS
  const wait = skipMin || reduce ? 0 : Math.max(0, bootSplashMinMs - elapsed)
  const finish = () => {
    screen.classList.add('hidden')
    screen.setAttribute('aria-hidden', 'true')
  }
  const leave = () => {
    if (immediate || reduce) {
      finish()
      return
    }
    screen.classList.add('leaving')
    setTimeout(finish, 400)
  }
  if (wait > 0) setTimeout(leave, wait)
  else leave()
}

function initBootSplash() {
  const screen = $('boot-screen')
  if (!screen) return
  bootSplashShownAt = typeof performance !== 'undefined' ? performance.now() : 0
  // A stalled boot must never leave the window covered forever.
  bootSplashFallback = setTimeout(() => hideBootScreen({ skipMin: true, immediate: true }), 8000)
  screen.addEventListener('click', () => hideBootScreen({ skipMin: true }))
  bootSplashKeyHandler = (event) => {
    if (event.key !== 'Escape' && event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    hideBootScreen({ skipMin: true })
  }
  document.addEventListener('keydown', bootSplashKeyHandler, true)
}

initBootSplash()
boot()
  .then(() => hideBootScreen())
  .catch((error) => {
    appendMessage('err', t('启动失败'), error.message)
    hideBootScreen({ immediate: true })
  })
