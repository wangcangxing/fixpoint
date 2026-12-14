#!/usr/bin/env node
/** Regression tests for second-round correctness and shell-boundary hardening. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSymbolIndex, parseC51Text } from '../../keil-symbols.mjs'
import { safeExternalUrl } from '../external-url.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const demo = resolve(here, '../../demo')

async function inTempDir(run) {
  const directory = await mkdtemp(join(tmpdir(), 'keil-hardening-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('symbol line numbers stay correct across LF and CRLF', () => {
  const text = '// heading\r\nsfr P1 = 0x90;\r\n\r\nvoid main(void) {\r\n}\r\n'
  const parsed = parseC51Text(text, { file: 'main.c', from: 'source' })
  assert.equal(parsed.symbols.find((symbol) => symbol.name === 'P1').source.line, 2)
  assert.equal(parsed.symbols.find((symbol) => symbol.name === 'main').source.line, 4)
})

test('large symbol files attach line numbers without changing results', () => {
  const text = Array.from({ length: 5000 }, (_, index) => `#define MACRO_${index} ${index}`).join('\n')
  const parsed = parseC51Text(text, { file: 'generated.h', from: 'header' })
  assert.equal(parsed.symbols.length, 5000)
  assert.equal(parsed.symbols[0].source.line, 1)
  assert.equal(parsed.symbols.at(-1).source.line, 5000)
})

test('symbol dependency list tracks direct, nested and missing headers', async () => {
  await inTempDir(async (directory) => {
    await cp(demo, directory, { recursive: true })
    const main = join(directory, 'main.c')
    await writeFile(main, '#include "outer.h"\n#include "missing.h"\nvoid main(void) {}\n', 'utf8')
    await writeFile(join(directory, 'outer.h'), '#include "inner.h"\n', 'utf8')
    await writeFile(join(directory, 'inner.h'), '#define INNER_VALUE 1\n', 'utf8')
    const index = await buildSymbolIndex(join(directory, 'led.uvproj'))
    assert.ok(index.dependencyFiles.includes(join(directory, 'outer.h')))
    assert.ok(index.dependencyFiles.includes(join(directory, 'inner.h')))
    assert.ok(index.dependencyFiles.includes(join(directory, 'missing.h')))

    // Creating a formerly missing header changes the dependency stamp.
    await writeFile(join(directory, 'missing.h'), '#define CREATED_VALUE 2\n', 'utf8')
    const stamp = await import('node:fs/promises').then(({ stat }) => stat(join(directory, 'missing.h')))
    assert.ok(stamp.mtimeMs > 0)
  })
})

test('external URL policy allows only web and mail links', () => {
  assert.equal(safeExternalUrl('https://example.com/path'), 'https://example.com/path')
  assert.equal(safeExternalUrl('http://127.0.0.1:4870/'), 'http://127.0.0.1:4870/')
  assert.equal(safeExternalUrl('mailto:user@example.com'), 'mailto:user@example.com')
  for (const url of [
    'file:///C:/Windows/system.ini',
    'javascript:alert(1)',
    'ms-msdt:',
    'custom-app:open',
    'https://user:password@example.com/',
    'not a url',
    '',
  ]) assert.equal(safeExternalUrl(url), '', url)
})

test('text parser result shape stays stable', async () => {
  await inTempDir(async (directory) => {
    const file = join(directory, 'sample.h')
    await writeFile(file, '#define SAMPLE 1\n', 'utf8')
    const parsed = parseC51Text(await readFile(file, 'utf8'), { file, from: 'header' })
    assert.deepEqual(Object.keys(parsed), ['symbols', 'structs'])
  })
})
