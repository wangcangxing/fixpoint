#!/usr/bin/env node
/** Static regression for the startup splash overlay. */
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
const i18n = read('i18n.js')

test('startup overlay is the first body layer with brand, wave and progress bar', () => {
  assert.equal((html.match(/\bid\s*=\s*["']boot-screen["']/gi) ?? []).length, 1)
  assert.match(html, /<div\b[^>]*\bid\s*=\s*["']boot-screen["'][^>]*\brole\s*=\s*["']status["']/i)
  assert.ok(html.indexOf('id="boot-screen"') < html.indexOf('id="bg-particles"'))
  assert.match(html, /class="boot-word"/)
  assert.match(html, /class="boot-wave"/)
  assert.match(html, /class="boot-bar"/)
})

test('splash styles are theme-aware, compositor-friendly and reduced-motion safe', () => {
  assert.match(css, /\.boot-screen\s*\{[^}]*z-index:\s*300/s)
  assert.match(css, /var\(--boot-glow\)/)
  assert.match(css, /:root\[data-theme="light"\][\s\S]*?--boot-glow:/)
  assert.match(css, /@keyframes boot-word-in/)
  assert.match(css, /@keyframes boot-wave-draw/)
  assert.match(css, /@keyframes boot-bar-slide/)
  assert.match(css, /prefers-reduced-motion:\s*reduce[^}]*\{[\s\S]*?\.boot-bar span[\s\S]*?animation:\s*none/)
})

test('app fades the splash after boot and allows click / key / timeout exit', () => {
  assert.match(app, /function hideBootScreen\s*\(/)
  assert.match(app, /BOOT_SPLASH_MIN_MS\s*=\s*\d+/)
  assert.match(app, /boot\(\)\s*\n?\s*\.then\(\(\)\s*=>\s*hideBootScreen\(\)\)/)
  assert.match(app, /bootSplashFallback\s*=\s*setTimeout\(/)
  assert.match(app, /screen\.addEventListener\(['"]click['"],\s*\(\)\s*=>\s*hideBootScreen/)
  assert.match(app, /event\.key !== ['"]Escape['"]/)
  assert.match(app, /screen\.classList\.add\(['"]leaving['"]\)/)
  assert.match(app, /screen\.classList\.add\(['"]hidden['"]\)/)
})

test('splash copy has English translations', () => {
  for (const key of ['正在启动…', '正在启动 Fixpoint', '点击跳过启动动画']) {
    assert.ok(i18n.includes(`'${key}':`), `missing EN key ${key}`)
  }
})
