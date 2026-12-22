#!/usr/bin/env node
/**
 * Unit & behavioral tests for R1 Multi-Tab editor (`keil-ide/public/*`).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const publicDir = join(here, '..', 'public')
const html = readFileSync(join(publicDir, 'index.html'), 'utf8')
const css = readFileSync(join(publicDir, 'style.css'), 'utf8')
const app = readFileSync(join(publicDir, 'app.js'), 'utf8')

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
    values: () => set.values(),
  }
}

function makeNode(tagName = 'div') {
  const attrs = new Map()
  const listeners = new Map()
  const classList = makeClassList()
  const node = {
    tagName: tagName.toUpperCase(),
    _className: '',
    get className() {
      return this._className
    },
    set className(v) {
      this._className = String(v ?? '')
      for (const existing of [...classList.values()]) classList.remove(existing)
      for (const part of this._className.split(/\s+/).filter(Boolean)) classList.add(part)
    },
    classList,
    dataset: {},
    children: [],
    title: '',
    _textContent: '',
    get textContent() {
      return this._textContent
    },
    set textContent(v) {
      this._textContent = String(v ?? '')
      if (v === '') this.children = []
    },
    appendChild(child) {
      this.children.push(child)
      return child
    },
    append(...items) {
      for (const item of items) this.appendChild(item)
    },
    setAttribute(k, v) {
      attrs.set(k, String(v))
    },
    getAttribute(k) {
      return attrs.get(k) ?? null
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(fn)
    },
    dispatch(type, event) {
      for (const fn of listeners.get(type) ?? []) fn(event)
    },
  }
  return node
}

function createMultiTabHarness({ files = {}, projects = {}, confirmImpl = () => true } = {}) {
  const nodes = new Map([
    ['file-chip', makeNode('span')],
    ['file-tab', makeNode('div')],
    ['file-tabs-list', makeNode('div')],
    ['file-tab-name', makeNode('span')],
    ['file-tab-dirty', makeNode('span')],
    ['file-tab-path', makeNode('span')],
    ['empty-state', makeNode('div')],
  ])
  nodes.get('file-tab').classList.add('hidden')
  nodes.get('file-tab-dirty').classList.add('hidden')

  const storage = new Map()
  const localStorageStub = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
  }

  let editorValue = ''
  let cursor = { lineNumber: 1, column: 1 }
  let scrollTop = 0
  let changeListener = null
  let restoreCount = 0

  const state = {
    settings: { project: 'D:\\projA\\app.uvproj', recent: [] },
    info: { projectDir: 'D:\\projA', declaredSources: [{ name: 'main.c' }, { name: 'led.h' }] },
    sources: null,
    hex: null,
    tree: null,
    readRoots: [],
    symbols: null,
    current: null,
    tabs: [],
    activeTabPath: null,
    dirty: false,
    monaco: { editor: { setModelLanguage: () => {} } },
    editor: null,
  }

  const model = {
    setValue(v) {
      editorValue = String(v ?? '')
      if (changeListener) changeListener()
    },
  }
  state.editor = {
    getModel: () => model,
    getValue: () => editorValue,
    setValue(v) {
      model.setValue(v)
    },
    setPosition(pos) {
      cursor = { ...pos }
    },
    getPosition: () => ({ ...cursor }),
    setScrollTop(top) {
      scrollTop = top
    },
    getScrollTop: () => scrollTop,
    saveViewState: () => ({ cursor: { ...cursor }, scrollTop }),
    restoreViewState(vs) {
      restoreCount += 1
      if (vs?.cursor) cursor = { ...vs.cursor }
      if (Number.isFinite(vs?.scrollTop)) scrollTop = vs.scrollTop
    },
    onDidChangeModelContent(fn) {
      changeListener = fn
    },
  }

  const syncState = { fileMtime: 0, conflict: false }

  const fnNames = [
    'baseName',
    'absPath',
    'normPathKey',
    'findTab',
    'activeTab',
    'loadProjectTabsStore',
    'saveProjectTabs',
    'saveTabSnapshot',
    'activateTab',
    'closeTab',
    'loadProject',
    'openFileByPath',
    'openFile',
    'saveCurrent',
    'renderFileChip',
  ]

  const apiStub = async (url) => {
    if (url.startsWith('/api/file?')) {
      const sp = new URLSearchParams(url.split('?')[1])
      const path = sp.get('path')
      const entry = files[path]
      if (!entry) return { error: `missing file: ${path}` }
      return { ok: true, path, text: entry.text, mtimeMs: entry.mtimeMs ?? 1000 }
    }
    if (url.startsWith('/api/project?')) {
      const sp = new URLSearchParams(url.split('?')[1])
      const proj = sp.get('project')
      return projects[proj] ?? { error: `missing project: ${proj}` }
    }
    if (url.startsWith('/api/symbols?')) return null
    return { ok: true }
  }

  const postStub = async (url, body) => {
    if (url === '/api/file') {
      files[body.path] = { text: body.text, mtimeMs: (files[body.path]?.mtimeMs ?? 1000) + 10 }
      return { ok: true, path: body.path, bytes: body.text.length, bomFree: true, mtimeMs: files[body.path].mtimeMs }
    }
    return { ok: true }
  }

  const factory = new Function(
    'state',
    'syncState',
    'localStorage',
    'document',
    '$',
    'api',
    'post',
    'confirm',
    't',
    'appendMessage',
    'closeDiff',
    'renderTree',
    'renderChips',
    'renderSymbolChip',
    'loadSkills',
    'loadChatHistory',
    'renderEditorDebugDecorations',
    'encodingNote',
    'backupNote',
    `
    const TABS_STORE_KEY = 'fixpoint.tabs.v1'
    ${fnNames.map(pickFunction).join('\n')}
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
    return {
      openFileByPath,
      openFile,
      activateTab,
      closeTab,
      saveCurrent,
      loadProject,
      renderFileChip,
      findTab,
      activeTab,
      setEditorText: (v) => state.editor.getModel().setValue(v),
      setCursor: (pos, top) => { state.editor.setPosition(pos); state.editor.setScrollTop(top) },
      getCursor: () => state.editor.getPosition(),
      getScrollTop: () => state.editor.getScrollTop(),
    }
    `,
  )

  const docStub = { createElement: makeNode }
  const h = factory(
    state,
    syncState,
    localStorageStub,
    docStub,
    (id) => nodes.get(id),
    apiStub,
    postStub,
    confirmImpl,
    (s, vars) => String(s).replace(/\{(\w+)\}/g, (_, k) => vars?.[k] ?? ''),
    () => {},
    () => {},
    () => {},
    () => {},
    () => {},
    async () => {},
    async () => {},
    () => {},
    () => 'ok',
    () => '',
  )

  return {
    ...h,
    state,
    syncState,
    nodes,
    storage,
    files,
    getRestoreCount: () => restoreCount,
  }
}

test('R1 HTML & CSS multi-tab structure preserves #file-tab compatibility', () => {
  for (const id of ['file-tab', 'file-tabs-list', 'file-tab-name', 'file-tab-dirty', 'file-tab-path']) {
    assert.equal((html.match(new RegExp(`id=["']${id}["']`, 'g')) ?? []).length, 1, `id #${id} must appear once`)
  }
  for (const sel of ['.file-tab', '.file-tabs-list', '.editor-tab', '.editor-tab.active', '.editor-tab-dirty', '.editor-tab-close']) {
    assert.ok(css.includes(sel), `style.css missing ${sel}`)
  }
  assert.match(app, /fixpoint\.tabs\.v1/)
  assert.match(app, /KeyCode\.KeyW/)
  assert.match(app, /auxclick/)
  assert.match(app, /keil_write_file[\s\S]*keil_patch_file[\s\S]*forceReload:\s*true/)
})

test('R1 multi-tab open, dirty isolation, viewState restore, save, and close', async () => {
  let confirmAnswer = true
  const confirmCalls = []
  const h = createMultiTabHarness({
    files: {
      'D:\\projA\\main.c': { text: 'void main() {}\n', mtimeMs: 100 },
      'D:\\projA\\led.h': { text: '#define LED P1\n', mtimeMs: 200 },
    },
    confirmImpl: (msg) => {
      confirmCalls.push(msg)
      return confirmAnswer
    },
  })

  await h.openFileByPath('D:\\projA\\main.c')
  assert.equal(h.state.tabs.length, 1)
  assert.equal(h.state.current.text, 'void main() {}\n')

  h.setCursor({ lineNumber: 1, column: 7 }, 42)
  h.setEditorText('void main() { /* edited */ }\n')
  assert.equal(h.state.dirty, true)
  assert.equal(h.state.tabs[0].dirty, true)

  // Open second file: switches away cleanly without losing main.c's dirty flag or cursor/scroll
  await h.openFileByPath('D:\\projA\\led.h')
  assert.equal(h.state.tabs.length, 2)
  assert.equal(h.state.activeTabPath, 'D:\\projA\\led.h')
  assert.equal(h.state.dirty, false)
  assert.equal(h.syncState.fileMtime, 200)

  const listNode = h.nodes.get('file-tabs-list')
  assert.equal(listNode.children.length, 2)
  assert.equal(listNode.children[0].children[1].classList.contains('hidden'), false, 'dirty dot visible on tab 0')
  assert.equal(listNode.children[1].classList.contains('active'), true, 'tab 1 active')

  // Re-opening already-open main.c without forceReload focuses tab and preserves unsaved edits & viewState
  const restoresBefore = h.getRestoreCount()
  await h.openFileByPath('D:\\projA\\main.c')
  assert.equal(h.state.activeTabPath, 'D:\\projA\\main.c')
  assert.equal(h.state.editor.getValue(), 'void main() { /* edited */ }\n')
  assert.equal(h.state.current.text, 'void main() {}\n', 'saved baseline stays intact')
  assert.equal(h.state.dirty, true, 'dirty state preserved across tab switch')
  assert.equal(h.syncState.fileMtime, 100)
  assert.ok(h.getRestoreCount() > restoresBefore, 'restoreViewState called on switch back')
  assert.deepEqual(h.getCursor(), { lineNumber: 1, column: 7 })
  assert.equal(h.getScrollTop(), 42)

  // Cancelling close on dirty tab keeps tab open
  confirmAnswer = false
  assert.equal(h.closeTab('D:\\projA\\main.c'), false)
  assert.equal(h.state.tabs.length, 2)
  assert.equal(confirmCalls.length, 1)

  // Save clears dirty flag and updates saved baseline
  await h.saveCurrent()
  assert.equal(h.state.dirty, false)
  assert.equal(h.state.current.text, 'void main() { /* edited */ }\n')
  assert.equal(h.state.tabs[0].dirty, false)

  // Close clean tab and then last tab enters empty state
  assert.equal(h.closeTab('D:\\projA\\main.c'), true)
  assert.equal(h.state.tabs.length, 1)
  assert.equal(h.state.activeTabPath, 'D:\\projA\\led.h')
  assert.equal(h.closeTab('D:\\projA\\led.h'), true)
  assert.equal(h.state.tabs.length, 0)
  assert.equal(h.state.current, null)
  assert.equal(h.nodes.get('empty-state').classList.contains('hidden'), false)
})

test('R1 project switch prompts on dirty tabs, persists outgoing tabs, and restores incoming tabs', async () => {
  let confirmAnswer = false
  const h = createMultiTabHarness({
    files: {
      'D:\\projA\\main.c': { text: 'A_main', mtimeMs: 1 },
      'D:\\projA\\sub.c': { text: 'A_sub', mtimeMs: 2 },
      'D:\\projB\\b.c': { text: 'B_main', mtimeMs: 3 },
      'D:\\projB\\b.h': { text: 'B_hdr', mtimeMs: 4 },
    },
    projects: {
      'D:\\projA\\app.uvproj': {
        info: { projectDir: 'D:\\projA', declaredSources: [{ name: 'main.c' }, { name: 'sub.c' }] },
        sources: { declared: ['main.c', 'sub.c'], onDisk: ['main.c', 'sub.c'] },
        hex: {},
        tree: {},
        readRoots: ['D:\\projA'],
      },
      'D:\\projB\\b.uvproj': {
        info: { projectDir: 'D:\\projB', declaredSources: [{ name: 'b.c' }, { name: 'b.h' }] },
        sources: { declared: ['b.c', 'b.h'], onDisk: ['b.c', 'b.h'] },
        hex: {},
        tree: {},
        readRoots: ['D:\\projB'],
      },
    },
    confirmImpl: () => confirmAnswer,
  })

  await h.openFileByPath('D:\\projA\\main.c')
  await h.openFileByPath('D:\\projA\\sub.c')
  h.setEditorText('A_sub_dirty')

  // Declining switch aborts loadProject
  const cancelled = await h.loadProject('D:\\projB\\b.uvproj')
  assert.equal(cancelled, false)
  assert.equal(h.state.tabs.length, 2)
  assert.equal(h.state.settings.project, 'D:\\projA\\app.uvproj')

  // Accepting switch saves projA tabs and opens projB
  confirmAnswer = true
  const switched = await h.loadProject('D:\\projB\\b.uvproj')
  assert.equal(switched, true)
  assert.equal(h.state.settings.project, 'D:\\projB\\b.uvproj')
  assert.equal(h.state.tabs.length, 1)
  assert.equal(h.state.activeTabPath, 'D:\\projB\\b.c')

  // Open a second tab in projB, switch back to projA -> projA restores both main.c & sub.c with sub.c active
  await h.openFileByPath('D:\\projB\\b.h')
  const backToA = await h.loadProject('D:\\projA\\app.uvproj')
  assert.equal(backToA, true)
  assert.deepEqual(
    h.state.tabs.map((t) => t.path),
    ['D:\\projA\\main.c', 'D:\\projA\\sub.c'],
  )
  assert.equal(h.state.activeTabPath, 'D:\\projA\\sub.c')
})
