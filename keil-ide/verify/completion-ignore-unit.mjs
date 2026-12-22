#!/usr/bin/env node
/**
 * Unit tests for ../../keil-completion-ignore.mjs.
 * Usage: node keil-ide/verify/completion-ignore-unit.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  matchesIgnorePatterns,
  parseIgnorePatterns,
  shouldDisableCompletion,
} from '../../keil-completion-ignore.mjs'

test('parseIgnorePatterns ignores comments/blanks and preserves negation/dirOnly metadata', () => {
  const rules = parseIgnorePatterns([
    '# secret headers',
    '',
    '  *.secret.h  ',
    '!public.secret.h',
    'vendor/',
    'src/**/generated/*.c',
  ].join('\n'))

  assert.equal(rules.length, 4)
  assert.equal(rules[0].pattern, '*.secret.h')
  assert.equal(rules[0].negated, false)
  assert.equal(rules[1].negated, true)
  assert.equal(rules[2].dirOnly, true)
  assert.equal(rules[2].hasSlash, false)
  assert.equal(rules[3].hasSlash, true)
})

test('matchesIgnorePatterns supports POSIX normalization, globs, negation, and case sensitivity', () => {
  const rules = parseIgnorePatterns([
    '*.h',
    '!reg51.h',
    'vendor/',
    'src/**/gen_*.c',
  ].join('\n'))

  assert.equal(matchesIgnorePatterns('inc\\secret.h', rules, { caseInsensitive: true }), true)
  assert.equal(matchesIgnorePatterns('inc/reg51.h', rules, { caseInsensitive: true }), false)
  assert.equal(matchesIgnorePatterns('src\\vendor\\driver.c', rules, { caseInsensitive: true }), true)
  assert.equal(matchesIgnorePatterns('vendor', rules, { caseInsensitive: true }), false) // file named vendor, not dir
  assert.equal(matchesIgnorePatterns('src\\hal\\gen_uart.c', rules, { caseInsensitive: true }), true)
  assert.equal(matchesIgnorePatterns('src\\hal\\uart.c', rules, { caseInsensitive: true }), false)

  assert.equal(matchesIgnorePatterns('SECRET.H', ['*.h'], { caseInsensitive: true }), true)
  assert.equal(matchesIgnorePatterns('SECRET.H', ['*.h'], { caseInsensitive: false }), false)
})

test('shouldDisableCompletion handles project-relative, mixed-case Windows paths, and outside-project fallback', () => {
  const projectDir = process.platform === 'win32' ? 'D:\\Projects\\Blink' : '/tmp/projects/blink'
  const ignoreText = [
    '# disable secrets and generated files',
    'secrets/**',
    '*.key.h',
    '!secrets/public.h',
  ].join('\n')

  const hitContinueIgnore = shouldDisableCompletion({
    filePath: join(projectDir, 'secrets', 'token.h'),
    projectDir,
    ignoreText,
    disableInFiles: [],
  })
  assert.deepEqual(hitContinueIgnore, { disabled: true, reason: '.continueignore' })

  const negated = shouldDisableCompletion({
    filePath: join(projectDir, 'secrets', 'public.h'),
    projectDir,
    ignoreText,
    disableInFiles: [],
  })
  assert.deepEqual(negated, { disabled: false, reason: '' })

  if (process.platform === 'win32') {
    const mixedCaseHit = shouldDisableCompletion({
      filePath: 'd:\\projects\\blink\\inc\\wifi.key.h',
      projectDir: 'D:\\Projects\\Blink',
      ignoreText,
      disableInFiles: [],
    })
    assert.deepEqual(mixedCaseHit, { disabled: true, reason: '.continueignore' })
  }

  const hitSettings = shouldDisableCompletion({
    filePath: join(projectDir, 'src', 'main.c'),
    projectDir,
    ignoreText,
    disableInFiles: ['src/*.c'],
  })
  assert.deepEqual(hitSettings, { disabled: true, reason: 'ai.inline.disableInFiles' })

  // Outside-project file (e.g. sessionFiles): basename & full POSIX fallback.
  const outsidePath = process.platform === 'win32' ? 'E:\\External\\private.key.h' : '/opt/external/private.key.h'
  const outsideBasename = shouldDisableCompletion({
    filePath: outsidePath,
    projectDir,
    ignoreText,
    disableInFiles: [],
  })
  assert.deepEqual(outsideBasename, { disabled: true, reason: '.continueignore' })

  const outsideFullPosix = shouldDisableCompletion({
    filePath: outsidePath,
    projectDir,
    ignoreText: '',
    disableInFiles: [process.platform === 'win32' ? 'e:/external/*.h' : '/opt/external/*.h'],
  })
  assert.deepEqual(outsideFullPosix, { disabled: true, reason: 'ai.inline.disableInFiles' })

  assert.deepEqual(
    shouldDisableCompletion({ filePath: '', projectDir, ignoreText, disableInFiles: ['*.c'] }),
    { disabled: false, reason: '' },
  )
})
