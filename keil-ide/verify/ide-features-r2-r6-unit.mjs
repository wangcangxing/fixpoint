#!/usr/bin/env node
/**
 * Unit & static regression tests for M5 R2-R6 Frontend UI, behavior, i18n & CSS tokens.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const publicDir = join(here, '..', 'public')
const html = readFileSync(join(publicDir, 'index.html'), 'utf8')
const css = readFileSync(join(publicDir, 'style.css'), 'utf8')
const app = readFileSync(join(publicDir, 'app.js'), 'utf8')
const i18nSrc = readFileSync(join(publicDir, 'i18n.js'), 'utf8')

function loadI18n() {
  const ctx = vm.createContext({})
  vm.runInContext(i18nSrc, ctx, { filename: 'public/i18n.js' })
  return ctx.FixpointI18n
}

function pickFunction(name) {
  const markers = [`\nfunction ${name}(`, `\nasync function ${name}(`]
  let at = -1
  for (const m of markers) {
    const idx = app.indexOf(m)
    if (idx >= 0) {
      at = idx
      break
    }
  }
  if (at < 0) throw new Error(`missing function ${name}`)
  const end = app.indexOf('\n}', at)
  if (end < 0) throw new Error(`unterminated function ${name}`)
  return app.slice(at + 1, end + 2)
}

function makeClassList(initial = []) {
  const set = new Set(initial)
  return {
    add: (...names) => names.forEach((n) => set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    toggle(name, force) {
      const enabled = force ?? !set.has(name)
      if (enabled) set.add(name)
      else set.delete(name)
      return enabled
    },
    contains: (name) => set.has(name),
  }
}

function makeNode(tagName = 'div') {
  return {
    tagName: tagName.toUpperCase(),
    className: '',
    classList: makeClassList(),
    dataset: {},
    style: {},
    children: [],
    value: '',
    checked: false,
    _textContent: '',
    get textContent() {
      return this._textContent
    },
    set textContent(v) {
      this._textContent = String(v ?? '')
      if (v === '') this.children = []
    },
    title: '',
    appendChild(c) {
      this.children.push(c)
      return c
    },
    append(...items) {
      for (const item of items) this.appendChild(item)
    },
    setAttribute() {},
    getBoundingClientRect: () => ({ width: 180, height: 140 }),
  }
}

test('R2-R6 HTML IDs, unique IDs, div balance, and endpoints exist', () => {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1])
  assert.equal(new Set(ids).size, ids.length, 'all HTML IDs must be unique')

  const openDivs = (html.match(/<div\b/gi) || []).length
  const closeDivs = (html.match(/<\/div\s*>/gi) || []).length
  assert.equal(openDivs, closeDivs, `div open/close mismatch: ${openDivs} vs ${closeDivs}`)

  const requiredIds = [
    // R2
    'btn-search', 'search-modal', 'search-query', 'search-replace',
    'search-regex', 'search-case', 'search-whole',
    'btn-search-run', 'btn-search-replace-all', 'btn-search-close',
    'search-summary', 'search-results',
    // R3
    'tree-context-menu',
    // R5
    'btn-target-options', 'target-options-modal', 'to-project', 'to-device',
    'to-target-name', 'to-xtal', 'to-memory-model', 'to-optimize',
    'to-create-hex', 'to-compiler-backend', 'to-status',
    'btn-target-options-save', 'btn-target-options-close',
    // R6
    'btn-proteus', 'proteus-modal', 'proteus-status-badge',
    'btn-proteus-refresh', 'btn-proteus-close', 'proteus-friendly-msg',
    'proteus-pdsprj-path', 'btn-proteus-pick', 'btn-proteus-inspect',
    'proteus-hex-path', 'btn-proteus-bind', 'btn-proteus-bind-dry',
    'btn-proteus-launch', 'proteus-output', 'proteus-seconds', 'btn-proteus-run',
  ]
  for (const id of requiredIds) {
    assert.ok(html.includes(`id="${id}"`), `missing ID #${id}`)
  }

  for (const ep of [
    '/api/search',
    '/api/search/replace',
    '/api/project/file/rename',
    '/api/project/file/delete',
    '/api/project/group/add-file',
    '/api/project/group/remove-file',
    '/api/debug/pc',
    '/api/debug/breakpoint/set',
    '/api/debug/breakpoint/clear',
    '/api/project/target-options',
    '/api/proteus/status',
    '/api/proteus/inspect',
    '/api/proteus/bind',
    '/api/proteus/launch',
    '/api/proteus/run',
  ]) {
    assert.ok(app.includes(ep), `app.js missing endpoint ${ep}`)
  }
})

test('R2 Search/Replace dirty-tab guard and match navigation behavior', async () => {
  const nodes = new Map([
    ['search-modal', makeNode('div')],
    ['search-query', makeNode('input')],
    ['search-replace', makeNode('input')],
    ['search-regex', makeNode('input')],
    ['search-case', makeNode('input')],
    ['search-whole', makeNode('input')],
    ['search-summary', makeNode('span')],
    ['search-results', makeNode('div')],
  ])
  nodes.get('search-query').value = 'LED_PIN'
  nodes.get('search-replace').value = 'P1_0'
  nodes.get('search-modal').classList.add('hidden')

  const calls = []
  let confirmReply = false
  let revealed = null
  let positioned = null
  const reloaded = []

  const state = {
    settings: { project: 'D:\\p\\app.uvproj' },
    tabs: [{ path: 'D:\\p\\main.c', name: 'main.c', dirty: true }],
    lastSearchResults: [{ path: 'D:\\p\\main.c', matches: [{ line: 5, column: 3, lineText: 'sbit LED_PIN = P1^0;' }] }],
    editor: {
      revealLineInCenter: (line) => { revealed = line },
      setPosition: (pos) => { positioned = pos },
      focus: () => {},
    },
  }

  const factory = new Function(
    'state',
    '$',
    'post',
    'confirm',
    't',
    'normPathKey',
    'findTab',
    'openFileByPath',
    'loadProject',
    'document',
    `
    ${pickFunction('closeSearchModal')}
    ${pickFunction('openSearchMatch')}
    ${pickFunction('renderSearchResults')}
    ${pickFunction('runProjectSearch')}
    ${pickFunction('replaceProjectMatches')}
    return { runProjectSearch, replaceProjectMatches, openSearchMatch }
    `,
  )

  const mod = factory(
    state,
    (id) => nodes.get(id),
    async (url, body) => {
      calls.push({ url, body })
      if (url === '/api/search/replace') {
        return { ok: true, filesChanged: 1, totalReplacements: 1, files: [{ path: 'D:\\p\\main.c' }] }
      }
      return { ok: true, matchedFiles: 1, totalMatches: 1, results: [] }
    },
    () => confirmReply,
    (s, vars) => String(s).replace(/\{(\w+)\}/g, (_, k) => vars?.[k] ?? ''),
    (p) => String(p).toLowerCase(),
    (p) => state.tabs.find((t) => t.path.toLowerCase() === String(p).toLowerCase()) ?? null,
    async (p, opts) => { reloaded.push({ p, opts }); return { ok: true } },
    async () => true,
    { createElement: makeNode },
  )

  // Dirty tab guard aborts replace when confirm returns false
  const aborted = await mod.replaceProjectMatches()
  assert.equal(aborted, null)
  assert.equal(calls.length, 0)

  // Accepting confirm proceeds with replace and reloads affected open tab
  confirmReply = true
  await mod.replaceProjectMatches()
  assert.equal(calls[0].url, '/api/search/replace')
  assert.deepEqual(reloaded[0], { p: 'D:\\p\\main.c', opts: { forceReload: true } })

  // Match click navigates and reveals line
  await mod.openSearchMatch('D:\\p\\main.c', 12, 4)
  assert.equal(revealed, 12)
  assert.deepEqual(positioned, { lineNumber: 12, column: 4 })
})

test('R3 Tree context menu rename/delete cleans up tabs, breakpoints, and diff-view', async () => {
  const menuNode = makeNode('div')
  menuNode.classList.add('hidden')
  const nodes = new Map([['tree-context-menu', menuNode]])
  const storage = new Map()
  const localStorageStub = {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, String(v)),
  }
  let diffClosed = 0
  let closedTabs = []

  const state = {
    settings: { project: 'D:\\p\\app.uvproj' },
    tabs: [{ path: 'D:\\p\\old.c', name: 'old.c' }],
    activeTabPath: 'D:\\p\\old.c',
    current: { path: 'D:\\p\\old.c', name: 'old.c', text: '' },
    diffTarget: 'D:\\p\\old.c',
    breakpoints: new Map([
      ['d:/p/old.c', new Map([[7, { path: 'D:\\p\\old.c', line: 7, tickMark: null, expression: 'old.c\\7' }]])],
    ]),
    tree: {
      kind: 'project',
      children: [{ kind: 'target', children: [{ kind: 'group', label: 'Source Group 1', groupName: 'Source Group 1', children: [] }] }],
    },
  }

  const factory = new Function(
    'state',
    'localStorage',
    'window',
    'document',
    '$',
    'post',
    'askText',
    'confirm',
    't',
    'baseName',
    'normPathKey',
    'findTab',
    'saveProjectTabs',
    'closeDiff',
    'closeTab',
    'loadProject',
    'renderFileChip',
    'renderEditorDebugDecorations',
    'appendMessage',
    `
    const BP_STORE_KEY = 'fixpoint.breakpoints.v1'
    ${pickFunction('saveBreakpoints')}
    ${pickFunction('migrateFileBreakpoints')}
    ${pickFunction('removeFileBreakpoints')}
    ${pickFunction('closeTreeContextMenu')}
    ${pickFunction('collectProjectGroups')}
    ${pickFunction('openTreeContextMenu')}
    ${pickFunction('treeRenameFile')}
    ${pickFunction('treeDeleteFile')}
    return { openTreeContextMenu, treeRenameFile, treeDeleteFile }
    `,
  )

  const mod = factory(
    state,
    localStorageStub,
    { innerWidth: 1200, innerHeight: 800 },
    { createElement: makeNode },
    (id) => nodes.get(id),
    async (url, body) => {
      if (url === '/api/project/file/rename') {
        return { ok: true, oldPath: body.path, newPath: 'D:\\p\\new.c' }
      }
      if (url === '/api/project/file/delete') {
        return { ok: true, deleted: body.path }
      }
      return { ok: true }
    },
    async () => 'new.c',
    () => true,
    (s, vars) => String(s).replace(/\{(\w+)\}/g, (_, k) => vars?.[k] ?? ''),
    (p) => String(p).split(/[\\/]/).pop(),
    (p) => String(p ?? '').trim().replace(/\\/g, '/').toLowerCase(),
    (p) => state.tabs.find((t) => t.path.toLowerCase() === String(p).toLowerCase()) ?? null,
    () => {},
    () => { diffClosed += 1; state.diffTarget = '' },
    (p, opts) => { closedTabs.push({ p, opts }) },
    async () => true,
    () => {},
    () => {},
    () => {},
  )

  // File node offers Rename, Remove from Group, Delete
  mod.openTreeContextMenu({ kind: 'file', path: 'D:\\p\\old.c', label: 'old.c', groupName: 'Source Group 1' }, 40, 50)
  const fileLabels = menuNode.children.map((c) => c.textContent).filter(Boolean)
  assert.deepEqual(fileLabels, ['重命名文件…', '从 Group 移除', '删除文件…'])

  // Orphan node offers Add to Group, Rename, Delete
  mod.openTreeContextMenu({ kind: 'orphan', path: 'D:\\p\\extra.c', label: 'extra.c' }, 40, 50)
  const orphanLabels = menuNode.children.map((c) => c.textContent).filter(Boolean)
  assert.deepEqual(orphanLabels, ['加入工程 Group…', '重命名文件…', '删除文件…'])

  // Rename migrates tab, breakpoints, and closes diff-view
  await mod.treeRenameFile({ kind: 'file', path: 'D:\\p\\old.c', label: 'old.c' })
  assert.equal(diffClosed, 1)
  assert.equal(state.tabs[0].path, 'D:\\p\\new.c')
  assert.equal(state.activeTabPath, 'D:\\p\\new.c')
  assert.equal(state.breakpoints.has('d:/p/old.c'), false)
  assert.equal(state.breakpoints.get('d:/p/new.c').get(7).path, 'D:\\p\\new.c')

  // Delete removes breakpoints and closes tab
  state.diffTarget = 'D:\\p\\new.c'
  await mod.treeDeleteFile({ kind: 'file', path: 'D:\\p\\new.c', label: 'new.c' })
  assert.equal(diffClosed, 2)
  assert.equal(closedTabs[0].p, 'D:\\p\\new.c')
  assert.equal(closedTabs[0].opts.force, true)
  assert.equal(state.breakpoints.has('d:/p/new.c'), false)
})

test('R4 Gutter breakpoints, connect/disconnect lifecycle, and PC highlight behavior', async () => {
  assert.match(app, /glyphMargin:\s*true/)

  const storage = new Map()
  const localStorageStub = {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, String(v)),
  }
  const nodes = new Map([
    ['debug-bp-list', makeNode('div')],
    ['debug-status-badge', makeNode('span')],
    ['debug-friendly-msg', makeNode('p')],
    ['debug-exec-state', makeNode('span')],
    ['debug-output', makeNode('pre')],
  ])

  let appliedDecorations = []
  let revealed = null
  let positioned = null
  const posted = []

  const state = {
    settings: { project: 'D:\\p\\app.uvproj' },
    current: { path: 'D:\\p\\main.c', name: 'main.c', text: '' },
    breakpoints: new Map(),
    debugPc: null,
    debugConnected: false,
    debugDecorations: [],
    monaco: {
      editor: { MouseTargetType: { GUTTER_GLYPH_MARGIN: 2, GUTTER_LINE_NUMBERS: 3, CONTENT_TEXT: 6 } },
      Range: function Range(a, b, c, d) {
        return { startLineNumber: a, startColumn: b, endLineNumber: c, endColumn: d }
      },
    },
    editor: {
      deltaDecorations(_prev, next) {
        appliedDecorations = next
        return ['d1']
      },
      revealLineInCenter(line) {
        revealed = line
      },
      setPosition(pos) {
        positioned = pos
      },
    },
  }

  const factory = new Function(
    'state',
    'localStorage',
    '$',
    'api',
    'post',
    't',
    'baseName',
    'absPath',
    'normPathKey',
    'openFileByPath',
    'renderDebugBreakpoints',
    'setDebugOutput',
    `
    const BP_STORE_KEY = 'fixpoint.breakpoints.v1'
    ${pickFunction('saveBreakpoints')}
    ${pickFunction('parseBreakpointExprLocation')}
    ${pickFunction('syncRemoteBreakpointsIntoLocal')}
    ${pickFunction('removeLocalBreakpointByTickMark')}
    ${pickFunction('clearDebuggerTickMarksPreserveLocal')}
    ${pickFunction('syncPendingBreakpointsToDebugger')}
    ${pickFunction('handleEditorMouseDown')}
    ${pickFunction('toggleGutterBreakpoint')}
    ${pickFunction('renderEditorDebugDecorations')}
    ${pickFunction('updateDebugPcHighlight')}
    ${pickFunction('debugControl')}
    ${pickFunction('refreshDebugStatus')}
    ${pickFunction('debugDisconnect')}
    return {
      handleEditorMouseDown,
      toggleGutterBreakpoint,
      syncPendingBreakpointsToDebugger,
      clearDebuggerTickMarksPreserveLocal,
      updateDebugPcHighlight,
      debugControl,
      debugDisconnect,
      renderEditorDebugDecorations,
    }
    `,
  )

  const mod = factory(
    state,
    localStorageStub,
    (id) => nodes.get(id),
    async () => ({ ok: true, connected: state.debugConnected, breakpoints: [] }),
    async (url, body) => {
      posted.push({ url, body })
      if (url === '/api/debug/breakpoint/set') {
        return {
          ok: true,
          result: { tickMark: 77, address: '0x0024' },
          breakpoints: [{ tickMark: 77, file: body.file, line: body.line, expression: body.expression, address: '0x0024' }],
        }
      }
      if (url === '/api/debug/control') {
        if (body.action === 'run') return { ok: true, execution_state: 'running' }
        return {
          ok: true,
          execution_state: 'stopped',
          pc: 0x0028,
          pcHex: '0x0028',
          pcLocation: { file: 'D:\\p\\main.c', line: 14 },
        }
      }
      return { ok: true }
    },
    (s, vars) => String(s).replace(/\{(\w+)\}/g, (_, k) => vars?.[k] ?? ''),
    (p) => String(p).split(/[\\/]/).pop(),
    (n) => `D:\\p\\${n}`,
    (p) => String(p ?? '').trim().replace(/\\/g, '/').toLowerCase(),
    async () => ({ ok: true }),
    () => {},
    () => {},
  )

  // Non-left-click or click below last line (position === null) or non-gutter click is ignored
  mod.handleEditorMouseDown({ event: { leftButton: false }, target: { type: 2, position: { lineNumber: 5 } } })
  mod.handleEditorMouseDown({ event: { leftButton: true }, target: { type: 2, position: null } })
  mod.handleEditorMouseDown({ event: { leftButton: true }, target: { type: 6, position: { lineNumber: 5 } } })
  assert.equal(state.breakpoints.size, 0)

  // Left click on gutter line numbers toggles local breakpoint before connect
  mod.handleEditorMouseDown({ event: { leftButton: true }, target: { type: 3, position: { lineNumber: 9 } } })
  assert.equal(state.breakpoints.get('d:/p/main.c').get(9).tickMark, null)
  assert.equal(appliedDecorations.some((d) => d.options.glyphMarginClassName === 'debug-bp-glyph'), true)

  // Connecting pushes pending local breakpoints and binds tickMark
  state.debugConnected = true
  await mod.syncPendingBreakpointsToDebugger()
  assert.equal(state.breakpoints.get('d:/p/main.c').get(9).tickMark, 77)
  assert.equal(posted.some((c) => c.url === '/api/debug/breakpoint/set' && c.body.line === 9), true)

  // Step updates PC highlight and jumps editor
  await mod.debugControl('stepInstruction')
  assert.deepEqual(state.debugPc, { file: 'D:\\p\\main.c', line: 14, pcHex: '0x0028' })
  assert.equal(revealed, 14)
  assert.deepEqual(positioned, { lineNumber: 14, column: 1 })
  assert.equal(appliedDecorations.some((d) => d.options.glyphMarginClassName === 'debug-pc-glyph'), true)

  // Run clears PC highlight
  await mod.debugControl('run')
  assert.equal(state.debugPc, null)
  assert.equal(appliedDecorations.some((d) => d.options.glyphMarginClassName === 'debug-pc-glyph'), false)

  // Disconnect preserves local breakpoint markers with tickMark = null
  await mod.debugDisconnect()
  assert.equal(state.breakpoints.get('d:/p/main.c').has(9), true)
  assert.equal(state.breakpoints.get('d:/p/main.c').get(9).tickMark, null)
})

test('R5 Target Options & R6 Proteus modal behavioral flows', async () => {
  const nodes = new Map([
    ['target-options-modal', makeNode('div')],
    ['to-project', makeNode('input')],
    ['to-device', makeNode('input')],
    ['to-target-name', makeNode('input')],
    ['to-xtal', makeNode('input')],
    ['to-memory-model', makeNode('select')],
    ['to-optimize', makeNode('select')],
    ['to-create-hex', makeNode('input')],
    ['to-compiler-backend', makeNode('select')],
    ['to-status', makeNode('span')],
    ['proteus-modal', makeNode('div')],
    ['proteus-status-badge', makeNode('span')],
    ['proteus-friendly-msg', makeNode('p')],
    ['proteus-pdsprj-path', makeNode('input')],
    ['proteus-hex-path', makeNode('input')],
    ['proteus-output', makeNode('pre')],
  ])
  const state = {
    settings: { project: 'D:\\p\\app.uvproj' },
    hex: { path: 'D:\\p\\Objects\\app.hex' },
    info: { hexPath: 'D:\\p\\Objects\\app.hex' },
  }
  let reloadProjectCount = 0
  let savedPayload = null

  const factory = new Function(
    'state',
    '$',
    'api',
    'post',
    'loadProject',
    'appendMessage',
    't',
    `
    ${pickFunction('openTargetOptions')}
    ${pickFunction('saveTargetOptions')}
    ${pickFunction('setProteusOutput')}
    ${pickFunction('refreshProteusStatus')}
    ${pickFunction('openProteusModal')}
    return { openTargetOptions, saveTargetOptions, openProteusModal, refreshProteusStatus }
    `,
  )

  const mod = factory(
    state,
    (id) => nodes.get(id),
    async (url) => {
      if (url.startsWith('/api/project/target-options')) {
        return {
          ok: true,
          project: 'D:\\p\\app.uvproj',
          device: 'AT89C52',
          targetName: 'Target 1',
          xtalMHz: 11.0592,
          memoryModel: 'compact',
          optimizeLevel: 6,
          createHexFile: true,
          compilerBackend: 'sdcc',
        }
      }
      if (url === '/api/proteus/status') {
        return {
          ok: true,
          available: false,
          running: false,
          pdsPath: '',
          friendlyMessage: '未检测到本地 Proteus',
          hexPath: 'D:\\p\\Objects\\app.hex',
        }
      }
      return { ok: true }
    },
    async (_url, body) => {
      savedPayload = body
      return { ok: true, backup: 'D:\\p\\.backups\\app.uvproj' }
    },
    async (_proj, opts) => {
      if (opts?.keepFile) reloadProjectCount += 1
      return true
    },
    () => {},
    (s, vars) => String(s).replace(/\{(\w+)\}/g, (_, k) => vars?.[k] ?? ''),
  )

  await mod.openTargetOptions()
  assert.equal(nodes.get('to-xtal').value, '11.0592')
  assert.equal(nodes.get('to-memory-model').value, 'compact')
  assert.equal(nodes.get('to-optimize').value, '6')
  assert.equal(nodes.get('to-compiler-backend').value, 'sdcc')

  nodes.get('to-xtal').value = '24'
  nodes.get('to-memory-model').value = 'large'
  await mod.saveTargetOptions()
  assert.equal(savedPayload.xtalMHz, 24)
  assert.equal(savedPayload.memoryModel, 'large')
  assert.equal(reloadProjectCount, 1)

  mod.openProteusModal()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(nodes.get('proteus-status-badge').classList.contains('bad'), true)
  assert.match(nodes.get('proteus-friendly-msg').textContent, /离线解析 \.pdsprj\/\.xml/)
})

test('i18n EN coverage for M5 strings and CSS zero-hex rule after M4 additions', () => {
  const i18n = loadI18n()
  i18n.apply('en')
  const requiredZh = [
    '工程属性',
    '搜索',
    '全工程搜索 / 替换',
    '全部替换',
    '正则',
    '区分大小写',
    '全字匹配',
    '工程目标参数（Target Options）',
    '晶振频率 (MHz)',
    '内存模型',
    '优化等级',
    '编译器后端',
    '生成 HEX 文件',
    '保存目标参数',
    'Proteus 虚拟仿真联动',
    '解析工程',
    '预演绑定',
    '写入绑定',
    '启动 Proteus',
    '关闭标签',
    '重命名文件…',
    '从 Group 移除',
    '删除文件…',
    '加入工程 Group…',
    '未检测到本地 Proteus',
  ]
  for (const key of requiredZh) {
    assert.ok(Object.hasOwn(i18n.EN, i18n.normalize(key)), `missing EN translation for "${key}"`)
  }

  for (const sel of [
    '.editor-tab',
    '.search-file-group',
    '.tree-context-menu',
    '.debug-bp-glyph',
    '.debug-pc-glyph',
    '.debug-pc-line',
    '#proteus-output',
  ]) {
    assert.ok(css.includes(sel), `missing CSS selector ${sel}`)
  }

  const m4AndLaterCss = css.slice(css.indexOf('/* ---- M4 UI additions'))
  assert.doesNotMatch(m4AndLaterCss, /#[0-9a-fA-F]{3,8}\b/, 'CSS after M4 marker must use var(--...) tokens, never hardcoded hex colors')
})
