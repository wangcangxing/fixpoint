/**
 * Unit tests for public/stream-blocks.mjs — the splitter behind incremental
 * streaming renders.
 *
 * Run from the project root:  node keil-ide/verify/stream-blocks-unit.mjs
 * Exits non-zero on failure (node:test sets process.exitCode itself).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { splitStreamBlocks } from '../public/stream-blocks.mjs'

const split = splitStreamBlocks

/** The invariant that matters most: the cut must not lose or invent a byte. */
function assertLossless(text) {
  const { stable, tail } = split(text)
  assert.equal(stable + tail, text, `stable+tail must equal the input:\n${JSON.stringify(text)}`)
  assert.ok(text.startsWith(stable), 'stable must be a real prefix of the text')
  return { stable, tail }
}

test('no blank line at all -> nothing is stable, everything is tail', () => {
  const { stable, tail } = assertLossless('abc\ndef\nghi')
  assert.equal(stable, '')
  assert.equal(tail, 'abc\ndef\nghi')
})

test('one blank line -> cut there, trailing block stays in tail', () => {
  const { stable, tail } = assertLossless('a\n\nb')
  assert.ok(stable.includes('a'))
  assert.equal(tail, 'b')
  assert.ok(!stable.includes('b'), 'tail block must not leak into stable')
})

test('several blank lines -> the LAST one wins (stable only grows)', () => {
  const { stable, tail } = assertLossless('one\n\ntwo\n\nthree')
  assert.equal(tail, 'three')
  assert.ok(stable.startsWith('one\n\ntwo\n\n'))
})

test('unclosed fence with a blank line inside: never cut inside the fence', () => {
  const text = 'x\n\n```c\nint a;\n\nint b;'
  const { stable, tail } = assertLossless(text)
  assert.ok(!stable.includes('```c'), 'the fence must not end up in stable')
  assert.equal(stable, 'x\n\n')
  assert.equal(tail, '```c\nint a;\n\nint b;')
})

test('only a blank line inside an unclosed fence -> stable stays empty', () => {
  const { stable, tail } = assertLossless('```c\nint a;\n\nint b;')
  assert.equal(stable, '')
  assert.ok(tail.startsWith('```c'))
})

test('closed fence: the blank line AFTER it may cut', () => {
  const text = '```c\na\n\nb\n```\n\ntail'
  const { stable, tail } = assertLossless(text)
  assert.ok(stable.includes('```c'), 'a closed block can be handed over whole')
  assert.ok(stable.trimEnd().endsWith('```'))
  assert.equal(tail, 'tail')
})

test('fence close then a new open fence: the cut sits between them', () => {
  const text = '```c\na\n```\n\n```c\nb\n\nc'
  const { stable, tail } = assertLossless(text)
  assert.equal(stable, '```c\na\n```\n\n')
  assert.equal(tail, '```c\nb\n\nc')
})

test('indented fences count as fences (renderer accepts leading spaces)', () => {
  const text = 'p\n\n  ```c\nx\n\ny\n  ```\n\nq'
  const { stable, tail } = assertLossless(text)
  assert.equal(tail, 'q')
  assert.ok(stable.includes('  ```'))
})

test('CRLF input is passed through unchanged (no normalising here)', () => {
  const text = 'a\r\n\r\nb'
  const { stable, tail } = assertLossless(text)
  // Split on \n only: the line between the CRLFs is "\r", whitespace-only, so it is
  // a real blank line and the cut lands right after it.
  assert.equal(stable, 'a\r\n\r\n')
  assert.equal(tail, 'b')
})

test('lossless on every prefix of a mixed answer (streaming simulation)', () => {
  const answer = [
    '## 结论',
    '',
    '把 `main.c` 里的延时换成定时器中断。',
    '',
    '```c',
    'void T0_ISR(void) interrupt 1',
    '{',
    '  TH0 = 0xFC;',
    '',
    '  TL0 = 0x18;',
    '}',
    '```',
    '',
    '- 第一点',
    '- 第二点',
    '',
    '结束语。',
  ].join('\n')
  let previousStable = ''
  for (let cut = 0; cut <= answer.length; cut += 1) {
    const piece = answer.slice(0, cut)
    const { stable } = assertLossless(piece)
    assert.ok(
      stable.length >= previousStable.length,
      `stable must never shrink while the answer grows (prefix of ${cut} chars)`,
    )
    assert.ok(stable.startsWith(previousStable), 'an earlier stable prefix must stay stable')
    previousStable = stable
  }
})

test('large text: 2000 lines x 3 blocks, 100 runs, no throw and still lossless', () => {
  const block = Array.from({ length: 2000 }, (_, i) =>
    i % 17 === 0 ? '' : `  reg[${i}] = ${i * 3}; // line ${i + 1}`,
  ).join('\n')
  const text = `说明\n\n\`\`\`c\n${block}\n\`\`\`\n\n${block}\n\n尾部\n\n\`\`\`c\n${block}`
  const started = Date.now()
  let stable = ''
  let tail = ''
  for (let run = 0; run < 100; run += 1) {
    const result = split(text)
    stable = result.stable
    tail = result.tail
  }
  const elapsed = Date.now() - started
  assert.equal(stable + tail, text, 'large input must stay lossless')
  // Generous bound: this only catches an accidental O(n^2)/infinite scan, not jitter.
  assert.ok(elapsed < 5000, `100 splits of ${text.length} chars took ${elapsed}ms`)
})
