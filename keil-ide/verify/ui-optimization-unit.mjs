#!/usr/bin/env node
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const publicDir = join(here, '..', 'public')
const html = await readFile(join(publicDir, 'index.html'), 'utf8')
const app = await readFile(join(publicDir, 'app.js'), 'utf8')
const css = await readFile(join(publicDir, 'style.css'), 'utf8')

test('new interface controls exist exactly once', () => {
  for (const id of [
    'btn-copy-chat', 'btn-clear-chat', 'btn-stop-chat',
    'file-tab', 'file-tab-name', 'file-tab-dirty', 'file-tab-path',
    'empty-state', 'btn-empty-new', 'btn-empty-open',
  ]) {
    assert.equal((html.match(new RegExp(`id=["']${id}["']`, 'g')) ?? []).length, 1, id)
  }
})

test('HTML has no duplicate IDs', () => {
  const ids = [...html.matchAll(/\bid=["']([^"']+)["']/g)].map((match) => match[1])
  assert.equal(new Set(ids).size, ids.length)
})

test('new controls are wired to behavior', () => {
  for (const id of ['btn-copy-chat', 'btn-clear-chat', 'btn-stop-chat', 'btn-empty-new', 'btn-empty-open']) {
    assert.ok(app.includes(`$('${id}')`), id)
  }
  assert.match(app, /new AbortController\(\)/)
  assert.match(app, /signal:\s*controller\.signal/)
  assert.match(app, /function loadChatHistory/)
  assert.match(app, /function startBuildProgress/)
})

test('file tab, empty state and chat toolbar have styles', () => {
  for (const selector of ['.toolbar-row', '.chat-toolbar', '.file-tab', '.empty-state', '.code-block', '.problems.empty']) {
    assert.ok(css.includes(selector), selector)
  }
})

test('code copy uses DOM text, never model-controlled HTML', () => {
  assert.match(app, /copy\.textContent = t\('复制'\)/)
  assert.match(app, /code\.textContent = shown/)
  assert.match(app, /await copyText\(shown\)/)
})
