#!/usr/bin/env node
/** Static regression for the ambient background layer (particles + grid). */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const read = (name) => readFileSync(join(here, '..', 'public', name), 'utf8')
const html = read('index.html')
const css = read('style.css')
const app = read('app.js')
const bg = read('bg-particles.js')

test('index.html loads the background canvas and particle script', () => {
  assert.equal((html.match(/\bid\s*=\s*["']bg-particles["']/gi) ?? []).length, 1)
  assert.match(html, /<canvas\b[^>]*\bid\s*=\s*["']bg-particles["'][^>]*>/i)
  assert.match(html, /<script\b[^>]*\bsrc\s*=\s*["']\/bg-particles\.js["'][^>]*>/i)
  assert.ok(html.indexOf('id="bg-particles"') < html.indexOf('<header class="toolbar"'), 'canvas sits behind the toolbar in DOM order')
})

test('style.css defines grid and glass tokens for both themes', () => {
  for (const token of ['--bg-particle-a', '--bg-particle-b', '--bg-grid', '--bg-grid-size', '--panel-glass']) {
    assert.ok(css.includes(`${token}:`), `missing ${token}`)
  }
  assert.match(css, /:root\[data-theme="light"\]\s*\{[\s\S]*?--panel-glass:/)
  assert.match(css, /#bg-particles\s*\{[^}]*position:\s*fixed[^}]*pointer-events:\s*none/s)
  assert.match(css, /body\s*\{[^}]*background-image:\s*\n?\s*linear-gradient\(var\(--bg-grid\)/s)
  assert.match(css, /\.pane\s*\{[^}]*background:\s*var\(--panel-glass\)/)
})

test('particle engine pauses off-screen and honours reduced motion / theme switches', () => {
  assert.match(bg, /particleCount:\s*80/)
  assert.match(bg, /maxDistance:\s*150/)
  assert.match(bg, /prefers-reduced-motion:\s*reduce/)
  assert.match(bg, /visibilitychange/)
  assert.match(bg, /attributeFilter:\s*\[['"]data-theme['"]\]/)
  assert.match(bg, /--bg-particle-a/)
  assert.match(bg, /--bg-particle-b/)
  assert.doesNotMatch(bg, /innerHTML/)
})

test('Monaco editor background stays transparent over the ambient layer', () => {
  assert.match(app, /'editor\.background':\s*transparent/)
  assert.match(app, /'fixpoint-dark'/)
  assert.match(app, /'fixpoint-light'/)
})
