#!/usr/bin/env node
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildCompletionContext } from '../../keil-completion-context.mjs'

const symbols = [
  { name: 'P1', kind: 'sfr', address: '0x90', from: 'header' },
  { name: 'LED', kind: 'sbit', address: 'P1^0', from: 'header' },
  { name: 'delay', kind: 'function', type: 'void', params: ['unsigned int ms'], from: 'source' },
  { name: 'count', kind: 'variable', type: 'unsigned int', from: 'source' },
  { name: 'SET_BIT', kind: 'macro', params: ['x'], detail: '(x |= 1)', from: 'header' },
  { name: 'Config', kind: 'struct', members: [{ name: 'mode' }, { name: 'speed' }], from: 'source' },
]

test('empty or malformed input produces no context', () => {
  assert.equal(buildCompletionContext(), '')
  assert.equal(buildCompletionContext({ symbols: [] }), '')
  assert.equal(buildCompletionContext({ symbols: {} }), '')
  assert.equal(buildCompletionContext({ symbols, maxChars: 0 }), '')
  assert.equal(buildCompletionContext({ symbols, maxItems: 0 }), '')
})

test('identifiers near the cursor rank first and project sources beat unrelated headers', () => {
  const text = buildCompletionContext({ prefix: 'unsigned int count = 0; delay(', symbols })
  assert.ok(text.indexOf('delay(') < text.indexOf('sfr P1'))
  assert.ok(text.indexOf('count') < text.indexOf('sfr P1'))
})

test('formats real C51 symbol shapes', () => {
  const text = buildCompletionContext({ symbols, maxChars: 2000 })
  assert.match(text, /sfr P1 @ 0x90/)
  assert.match(text, /sbit LED @ P1\^0/)
  assert.match(text, /delay\(unsigned int ms\) -> void/)
  assert.match(text, /SET_BIT\(x\) = \(x \|= 1\)/)
  assert.match(text, /Config \{ mode, speed \}/)
})

test('deduplicates names and is deterministic', () => {
  const input = [...symbols, { ...symbols[0], from: 'source' }, null, { name: '' }]
  assert.equal(buildCompletionContext({ symbols: input }), buildCompletionContext({ symbols: input }))
  assert.equal((buildCompletionContext({ symbols: input }).match(/sfr P1/g) ?? []).length, 1)
})

test('character and item budgets are hard limits', () => {
  for (const maxChars of [1, 8, 24, 60]) {
    assert.ok(buildCompletionContext({ symbols, maxChars }).length <= maxChars)
  }
  const limited = buildCompletionContext({ symbols, maxChars: 2000, maxItems: 2 })
  assert.equal(limited.split('\n').length, 2)
})

test('malformed symbol fields never leak object stringification', () => {
  const text = buildCompletionContext({ symbols: [{ name: 'odd', kind: 'macro', detail: { secret: 'never' } }] })
  assert.ok(!text.includes('[object Object]'))
  assert.ok(!text.includes('never'))
})
