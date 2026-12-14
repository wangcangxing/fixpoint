#!/usr/bin/env node
import test from 'node:test'
import assert from 'node:assert/strict'
import { TokenMeter, costOf, pricingFor } from '../../keil-tokens.mjs'

test('invalid and negative usage never become NaN or Infinity', () => {
  const meter = new TokenMeter()
  meter.observeSurface({ model: 'deepseek-chat' }, [{ role: 'user', content: 'x'.repeat(400) }])
  meter.observeUsage({ prompt_tokens: -4, completion_tokens: Infinity, total_tokens: 'bad' })
  const measured = meter.measure()
  assert.equal(measured.baseline.kind, 'estimated')
  assert.ok(Number.isFinite(measured.totalTokens))
  assert.ok(Number.isFinite(measured.cost.surface))
})

test('valid usage fields survive malformed siblings', () => {
  const meter = new TokenMeter()
  meter.observeSurface({ model: 'deepseek-chat' }, [{ role: 'user', content: 'x'.repeat(400) }])
  meter.observeUsage({ prompt_tokens: 500, completion_tokens: 'bad', total_tokens: -1 })
  assert.equal(meter.measure().baseline.kind, 'usage')
  assert.equal(meter.measure().baseline.promptTokens, 500)
  assert.equal(meter.measure().totalTokens, 500)
})

test('cost calculation rejects negative and non-finite values', () => {
  assert.equal(costOf(-1, 2), 0)
  assert.equal(costOf(Infinity, 2), 0)
  assert.equal(costOf(100, NaN), 0)
})

test('malformed pricing tables and message lists are harmless', () => {
  assert.equal(pricingFor('x', null).prefix, '')
  assert.equal(pricingFor('x', [null, { prefix: 3 }]).prefix, '')
  const meter = new TokenMeter()
  assert.equal(meter.observeSurface({}, null).surfaceTokens, 0)
})

test('reset also clears the previous request envelope', () => {
  const meter = new TokenMeter()
  meter.observeSurface({ model: 'deepseek-chat' }, [{ role: 'user', content: 'x'.repeat(400) }])
  meter.observeUsage({ prompt_tokens: 500, completion_tokens: 20, total_tokens: 520 })
  meter.reset()
  const measured = meter.measure()
  assert.equal(measured.baseline.kind, 'estimated')
  assert.equal(measured.route.model, '')
  assert.equal(measured.totalTokens, 0)
})
