#!/usr/bin/env node
/** Static regression for button micro-interactions (hover lift, press scale, ripple). */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const read = (name) => readFileSync(join(here, '..', 'public', name), 'utf8')
const css = read('style.css')
const app = read('app.js')

test('buttons have smooth multi-property transitions and a hover lift', () => {
  assert.match(css, /button\s*\{[^}]*position:\s*relative[^}]*overflow:\s*hidden/s)
  assert.match(css, /button\s*\{[^}]*transition:[\s\S]*?background-color[\s\S]*?transform 0\.14s[\s\S]*?box-shadow/s)
  assert.match(css, /@media \(hover: hover\)\s*\{[\s\S]*?button:hover:not\(:disabled\)\s*\{[^}]*transform:\s*translateY\(-1px\)[^}]*box-shadow:/s)
  assert.match(css, /--btn-glow:\s*rgba\(/)
})

test('press feedback scales down crisply and ripple is a CSS keyframe animation', () => {
  assert.match(css, /button:active:not\(:disabled\)\s*\{[^}]*transform:\s*translateY\(0\)\s*scale\(0\.96\)/s)
  assert.match(css, /button:active:not\(:disabled\)\s*\{[^}]*transition-duration:\s*0\.07s/s)
  assert.match(css, /\.btn-ripple\s*\{[^}]*animation:\s*btn-ripple/s)
  assert.match(css, /@keyframes btn-ripple\s*\{[\s\S]*?transform:\s*scale\(0\)[\s\S]*?transform:\s*scale\(1\)/s)
})

test('ripple only targets enabled buttons, respects reduced motion and cleans up', () => {
  assert.match(app, /document\.addEventListener\(['"]pointerdown['"],\s*\(event\)\s*=>\s*\{/)
  assert.match(app, /target\.closest\(['"]button['"]\)/)
  assert.match(app, /button\.disabled\)\s*return/)
  assert.match(app, /prefers-reduced-motion:\s*reduce/)
  assert.match(app, /createElement\(['"]span['"]\)/)
  assert.match(app, /className\s*=\s*['"]btn-ripple['"]/)
  assert.match(app, /const remove = \(\) => ripple\.remove\(\)[\s\S]*?addEventListener\(['"]animationend['"],\s*remove/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.btn-ripple\s*\{\s*display:\s*none/)
})
