#!/usr/bin/env node
/** Static regression for auto-hide transparent scrollbars. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const read = (name) => readFileSync(join(here, '..', 'public', name), 'utf8')
const css = read('style.css')
const app = read('app.js')

test('scrollbar track is transparent and no native arrow buttons remain', () => {
  assert.match(css, /\*::-webkit-scrollbar\s*\{[^}]*width:\s*10px[^}]*background:\s*transparent/s)
  assert.match(css, /\*::-webkit-scrollbar-track,\s*\*::-webkit-scrollbar-track-piece,\s*\*::-webkit-scrollbar-corner\s*\{[^}]*background:\s*transparent/s)
  assert.match(css, /\*::-webkit-scrollbar-button\s*\{[^}]*display:\s*none/s)
  assert.match(css, /\*::-webkit-scrollbar-thumb\s*\{[^}]*background-color:\s*transparent/s)
})

test('thumb only appears via .is-scrolling or hover/active, with theme tokens', () => {
  assert.match(css, /\.is-scrolling::-webkit-scrollbar-thumb\s*\{[^}]*background-color:\s*var\(--scroll-thumb\)/s)
  assert.match(css, /\*::-webkit-scrollbar-thumb:hover[\s\S]*?background-color:\s*var\(--scroll-thumb-hover\)/)
  assert.match(css, /:root\s*\{[\s\S]*?--scroll-thumb:\s*rgba\(/)
  assert.match(css, /:root\[data-theme="light"\]\s*\{[\s\S]*?--scroll-thumb:\s*rgba\(/)
})

test('Monaco overview ruler canvas and DOM scrollbar thumb stay transparent/capsule', () => {
  assert.match(app, /'editorOverviewRuler\.background':\s*transparent/)
  assert.match(app, /'editorOverviewRuler\.border':\s*transparent/)
  assert.match(css, /\.monaco-editor \.scrollbar\s*\{[^}]*background:\s*transparent/s)
  assert.match(css, /\.monaco-editor \.scrollbar > \.slider\s*\{[^}]*border-radius:\s*999px/s)
  assert.match(css, /\.monaco-editor \.scrollbar\.vertical > \.slider\s*\{[^}]*width:\s*6px/s)
  assert.match(css, /\.monaco-editor \.scrollbar\.horizontal > \.slider\s*\{[^}]*height:\s*6px/s)
})

test('sticky scroll is kept on, with opaque theme-matched covers; overview ruler stays transparent', () => {
  assert.doesNotMatch(app, /stickyScroll:\s*\{\s*enabled:\s*false\s*\}/)
  assert.doesNotMatch(app, /overviewRulerLanes:\s*0/)
  assert.match(app, /'editorStickyScroll\.background':\s*'#212328'/)
  assert.match(app, /'editorStickyScroll\.background':\s*'#fbfcfe'/)
  assert.match(app, /'editorStickyScrollHover\.background':\s*'#2a2e36'/)
  assert.match(app, /'editorStickyScrollHover\.background':\s*'#eef1f5'/)
  assert.match(app, /'editorOverviewRuler\.background':\s*transparent/)
})

test('scroll listener is capture/passive, re-arms and clears the 800ms fade timer', () => {
  assert.match(app, /document\.addEventListener\(['"]scroll['"],\s*\(event\)\s*=>\s*\{/)
  assert.match(app, /\{\s*capture:\s*true,\s*passive:\s*true\s*\}/)
  assert.match(app, /new WeakMap\(\)/)
  assert.match(app, /classList\.add\(['"]is-scrolling['"]\)/)
  assert.match(app, /clearTimeout\(previous\)/)
  assert.match(app, /classList\.remove\(['"]is-scrolling['"]\)[\s\S]*?800\)/)
})
