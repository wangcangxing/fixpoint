#!/usr/bin/env node
/** Static regression checks for the UI language structure and trusted HTML boundary. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const read = (name) => readFileSync(join(here, '..', 'public', name), 'utf8')
const html = read('index.html')
const app = read('app.js')
const css = read('style.css')
const i18n = read('i18n.js')
const server = readFileSync(join(here, '..', 'server.mjs'), 'utf8')

function attributes(source, name) {
  return [...source.matchAll(new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'gi'))].map((match) => match[1])
}

test('exactly one language selector exists and i18n loads before app', () => {
  assert.equal(attributes(html, 'id').filter((id) => id === 'ui-language').length, 1)
  assert.equal((html.match(/<select\b[^>]*\bid\s*=\s*["']ui-language["'][^>]*>/gi) ?? []).length, 1)
  assert.match(html, /<select\b[^>]*\bid\s*=\s*["']ui-language["'][^>]*>[\s\S]*?<option\s+value\s*=\s*["']zh["']/i)
  assert.match(html, /<select\b[^>]*\bid\s*=\s*["']ui-language["'][^>]*>[\s\S]*?<option\s+value\s*=\s*["']en["']/i)
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)].map((match) => match[1])
  const i18nAt = scripts.findIndex((src) => /(?:^|\/)i18n\.js(?:\?|$)/.test(src))
  const appAt = scripts.findIndex((src) => /(?:^|\/)app\.js(?:\?|$)/.test(src))
  assert.ok(i18nAt >= 0 && appAt > i18nAt, 'i18n.js must load before app.js')
})

test('settings defaults and persistence include ui.language', () => {
  assert.match(server, /ui\s*:\s*\{\s*language\s*:\s*['"]zh['"]\s*,\s*theme\s*:\s*['"]dark['"]\s*\}/)
  assert.match(app, /state\.settings\.ui\s*=\s*\{\s*\.\.\.\(state\.settings\.ui\s*\?\?\s*\{\}\),\s*language\s*:/)
  assert.match(app, /post\(['"]\/api\/settings['"],\s*\{\s*ui\s*:\s*\{\s*language\s*:/)
})

test('theme defaults, toggle button and Monaco theme switching are wired', () => {
  assert.equal(attributes(html, 'id').filter((id) => id === 'btn-theme-toggle').length, 1)
  assert.match(html, /<button\b[^>]*\bid\s*=\s*["']btn-theme-toggle["'][^>]*>/i)
  assert.match(server, /ui\s*:\s*\{\s*language\s*:\s*['"]zh['"]\s*,\s*theme\s*:\s*['"]dark['"]\s*\}/)
  assert.match(server, /settings\.ui\?\.theme\s*!==\s*['"]light['"]\s*&&\s*settings\.ui\?\.theme\s*!==\s*['"]dark['"]/)
  assert.match(app, /async\s+function\s+setUiTheme\s*\(/)
  assert.match(app, /btn-theme-toggle['"]\)\.onclick\s*=/)
  assert.match(app, /document\.documentElement\.dataset\.theme\s*=/)
  assert.match(app, /theme\s*:\s*monacoThemeName\(currentUiTheme\(\)\)/)
  assert.match(app, /setTheme\(monacoThemeName\(applied\)\)/)
  assert.match(app, /defineTheme\(['"]fixpoint-dark['"],\s*\{\s*base:\s*['"]vs-dark['"]/)
  assert.match(app, /defineTheme\(['"]fixpoint-light['"],\s*\{\s*base:\s*['"]vs['"]/)
  assert.match(app, /ui\s*:\s*\{\s*language\s*:[^\n]*theme\s*:\s*currentUiTheme\(\)/)
})

test('English layout rules and visible keyboard focus styles exist', () => {
  assert.match(css, /body\.lang-en\s+\.settings-tabs\b/)
  assert.match(css, /body\.lang-en\s+\.field\b/)
  assert.match(css, /:focus-visible\s*\{[^}]*outline\s*:/s)
  assert.match(i18n, /document\.body\.classList\.toggle\(['"]lang-en['"],\s*language\s*===\s*['"]en['"]\)/)
})

test('data-i18n-html markup is limited to static trusted help nodes', () => {
  const nodes = [...html.matchAll(/<([a-z][\w-]*)\b[^>]*\bdata-i18n-html\s*=\s*["']([^"']+)["'][^>]*>/gi)]
  assert.ok(nodes.length > 0)
  assert.ok(nodes.every((match) => match[1].toLowerCase() === 'p' && /\bhint\b/.test(match[0])))
  const htmlKeys = new Set(nodes.map((match) => match[2]))
  const dictionaryHtmlKeys = new Set([...i18n.matchAll(/^\s*'([^']+)'\s*:\s*'[^']*<[^']*',?\s*$/gm)].map((match) => match[1]))
  for (const key of htmlKeys) assert.ok(dictionaryHtmlKeys.has(key), `missing trusted HTML translation: ${key}`)
  assert.doesNotMatch(app, /setAttribute\(['"]data-i18n-html|\.innerHTML\s*=.*\bdata-i18n-html/)
  assert.match(i18n, /parent\.closest\(['"]script,\s*style,\s*\[data-i18n-html\]['"]\)/)
  assert.match(i18n, /root\.querySelectorAll\(['"]\[data-i18n-html\]['"]\)/)
})

test('HTML translation only applies explicit markup dictionary entries', () => {
  assert.match(i18n, /item\.element\.innerHTML\s*=\s*language\s*===\s*['"]en['"]\s*&&\s*EN\[normalize\(key\)\]\s*\?\s*EN\[normalize\(key\)\]\s*:\s*item\.original/)
})

test('all static HTML ids are unique', () => {
  const ids = attributes(html, 'id').filter(Boolean)
  const duplicates = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))]
  assert.deepEqual(duplicates, [], `duplicate HTML ids: ${duplicates.join(', ')}`)
})
