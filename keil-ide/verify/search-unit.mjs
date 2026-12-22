#!/usr/bin/env node
/**
 * Unit tests for ../../keil-search.mjs, ../../keil-ide/routes/search-routes.mjs,
 * and keil_grep in ../../keil-builtin-plugins.mjs.
 * Usage: node keil-ide/verify/search-unit.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_SEARCH_EXTENSIONS,
  replaceInProjectFiles,
  searchProjectFiles,
} from '../../keil-search.mjs'
import { createPluginHost } from '../../keil-plugin-host.mjs'
import { BUILTIN_PLUGINS } from '../../keil-builtin-plugins.mjs'
import { handleSearchRoute } from '../routes/search-routes.mjs'

async function inTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'keil-search-unit-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function createSampleProject(dir) {
  const projectDir = join(dir, 'proj')
  const outsideDir = join(dir, 'outside')
  await mkdir(join(projectDir, 'src'), { recursive: true })
  await mkdir(join(projectDir, 'Objects'), { recursive: true })
  await mkdir(join(projectDir, 'Listings'), { recursive: true })
  await mkdir(join(projectDir, '.git'), { recursive: true })
  await mkdir(join(projectDir, '.backups'), { recursive: true })
  await mkdir(join(projectDir, 'node_modules'), { recursive: true })
  await mkdir(outsideDir, { recursive: true })

  const uvproj = join(projectDir, 'demo.uvproj')
  await writeFile(uvproj, '<Project><Targets><Target><OutputName>demo</OutputName></Target></Targets></Project>', 'utf8')
  await writeFile(
    join(projectDir, 'main.c'),
    'void main(void) {\r\n  int led_val = 1;\r\n  int led_value = 2;\r\n  LED_ON();\r\n}\r\n',
    'utf8',
  )
  await writeFile(
    join(projectDir, 'src', 'delay.h'),
    '#ifndef DELAY_H\n#define DELAY_H\nvoid delay_ms(unsigned int ms);\n#endif\n',
    'utf8',
  )
  await writeFile(
    join(projectDir, 'src', 'startup.a51'),
    '; LED_ON boot\n        ORG 0000H\n        END\n',
    'utf8',
  )
  // Ignored directories & non-default extensions
  await writeFile(join(projectDir, 'Objects', 'ignored.c'), 'LED_ON();\n', 'utf8')
  await writeFile(join(projectDir, 'Listings', 'ignored.c'), 'LED_ON();\n', 'utf8')
  await writeFile(join(projectDir, '.git', 'ignored.c'), 'LED_ON();\n', 'utf8')
  await writeFile(join(projectDir, '.backups', 'ignored.c'), 'LED_ON();\n', 'utf8')
  await writeFile(join(projectDir, 'node_modules', 'ignored.c'), 'LED_ON();\n', 'utf8')
  await writeFile(join(projectDir, 'notes.txt'), 'LED_ON in txt\n', 'utf8')

  // Binary and oversized files inside projectDir
  await writeFile(
    join(projectDir, 'bin.c'),
    Buffer.from([0x4c, 0x45, 0x44, 0x00, 0x5f, 0x4f, 0x4e]), // "LED\0_ON"
  )
  await writeFile(
    join(projectDir, 'huge.c'),
    `/* ${'A'.repeat(2 * 1024 * 1024 + 64)} */\nLED_ON();\n`,
    'utf8',
  )

  await writeFile(join(outsideDir, 'secret.c'), 'LED_ON secret_outside\n', 'utf8')
  return { projectDir, outsideDir, uvproj }
}

test('DEFAULT_SEARCH_EXTENSIONS includes C51 and assembly extensions', () => {
  for (const ext of ['.c', '.h', '.a51', '.s', '.asm', '.inc']) {
    assert.ok(DEFAULT_SEARCH_EXTENSIONS.includes(ext), `missing ${ext}`)
  }
})

test('searchProjectFiles supports keyword, caseSensitive, wholeWord, regex, and skips ignored/binary/oversized files', async () => {
  await inTempDir(async (dir) => {
    const { projectDir, uvproj } = await createSampleProject(dir)

    // Case-insensitive keyword search via .uvproj path
    const kw = await searchProjectFiles({ project: uvproj, query: 'led_on' })
    assert.equal(kw.ok, true)
    assert.equal(kw.totalFilesScanned, 3) // main.c, src/delay.h, src/startup.a51
    assert.equal(kw.matchedFiles, 2)
    assert.equal(kw.totalMatches, 2)
    assert.equal(kw.truncated, false)
    assert.deepEqual(
      kw.results.map((r) => r.relativePath).sort(),
      ['main.c', 'src/startup.a51'],
    )

    // Case-sensitive search
    const cs = await searchProjectFiles({ projectDir, query: 'led_on', caseSensitive: true })
    assert.equal(cs.ok, true)
    assert.equal(cs.totalMatches, 0)

    // Whole-word search distinguishes led_val from led_value
    const partial = await searchProjectFiles({ projectDir, query: 'led_val', wholeWord: false })
    assert.equal(partial.totalMatches, 2)
    const whole = await searchProjectFiles({ projectDir, query: 'led_val', wholeWord: true })
    assert.equal(whole.totalMatches, 1)
    assert.equal(whole.results[0].matches[0].line, 2)
    assert.equal(whole.results[0].matches[0].matchText, 'led_val')

    // Regex search with anchors
    const rx = await searchProjectFiles({
      projectDir,
      query: '^void\\s+([a-z_]+)\\(',
      isRegex: true,
    })
    assert.equal(rx.ok, true)
    assert.equal(rx.totalMatches, 2) // void main(void) & void delay_ms(...)

    // Invalid query & invalid regex
    const emptyQuery = await searchProjectFiles({ projectDir, query: '' })
    assert.equal(emptyQuery.ok, false)
    assert.equal(emptyQuery.code, 'INVALID_ARGS')

    const badRegex = await searchProjectFiles({ projectDir, query: '[unclosed', isRegex: true })
    assert.equal(badRegex.ok, false)
    assert.equal(badRegex.code, 'INVALID_REGEX')
  })
})

test('searchProjectFiles and replaceInProjectFiles guard zero-width regex matches', async () => {
  await inTempDir(async (dir) => {
    const projectDir = join(dir, 'proj')
    await mkdir(projectDir, { recursive: true })
    await writeFile(join(projectDir, 'a.c'), 'ab\nc\n', 'utf8')

    const zeroWidth = await searchProjectFiles({
      projectDir,
      query: 'x*',
      isRegex: true,
      maxMatches: 50,
    })
    assert.equal(zeroWidth.ok, true)
    assert.ok(zeroWidth.totalMatches > 0)
    assert.ok(zeroWidth.totalMatches < 50)

    const anchorSearch = await searchProjectFiles({
      projectDir,
      query: '^',
      isRegex: true,
    })
    assert.equal(anchorSearch.ok, true)
    assert.equal(anchorSearch.totalMatches, 3)

    const anchorReplace = await replaceInProjectFiles({
      projectDir,
      query: '^',
      replaceText: '// ',
      isRegex: true,
      backup: { enabled: false },
    })
    assert.equal(anchorReplace.ok, true)
    assert.equal(anchorReplace.filesChanged, 1)
    assert.equal(anchorReplace.totalReplacements, 3)
    assert.equal(await readFile(join(projectDir, 'a.c'), 'utf8'), '// ab\n// c\n// ')
  })
})

test('replaceInProjectFiles inserts $1, $&, $$ literally when isRegex=false and expands captures when isRegex=true', async () => {
  await inTempDir(async (dir) => {
    const projectDir = join(dir, 'proj')
    await mkdir(projectDir, { recursive: true })
    const fileC = join(projectDir, 'main.c')
    const otherC = join(projectDir, 'untouched.c')
    await writeFile(fileC, '\uFEFFint x = foo(12);\r\nint y = foo(34);\r\n', 'utf8')
    await writeFile(otherC, 'int z = 0;\n', 'utf8')

    // Literal replacement containing $1, $&, $$ must NOT be interpreted as regex groups
    const lit = await replaceInProjectFiles({
      projectDir,
      query: 'foo(12)',
      replaceText: 'bar($1, $&, $$)',
      isRegex: false,
    })
    assert.equal(lit.ok, true)
    assert.equal(lit.filesChanged, 1)
    assert.equal(lit.totalReplacements, 1)
    assert.ok(lit.files[0].backup)
    assert.equal(
      await readFile(fileC, 'utf8'),
      'int x = bar($1, $&, $$);\r\nint y = foo(34);\r\n',
    )
    // Pre-write backup preserves original bytes
    assert.equal(await readFile(lit.files[0].backup, 'utf8'), '\uFEFFint x = foo(12);\r\nint y = foo(34);\r\n')

    // Regex replacement with capture group and line anchor semantics matching search
    const rx = await replaceInProjectFiles({
      projectDir,
      query: '^int (y) = foo\\((\\d+)\\);$',
      replaceText: 'unsigned $1 = baz($2);',
      isRegex: true,
    })
    assert.equal(rx.ok, true)
    assert.equal(rx.filesChanged, 1)
    assert.equal(rx.totalReplacements, 1)
    assert.equal(
      await readFile(fileC, 'utf8'),
      'int x = bar($1, $&, $$);\r\nunsigned y = baz(34);\r\n',
    )
    // Untouched file was not modified and generated no backup
    assert.equal(await readFile(otherC, 'utf8'), 'int z = 0;\n')
    const backups = await readdir(join(projectDir, '.backups'))
    assert.equal(backups.length, 2)
  })
})

test('symlink escapes and path traversal are rejected safely', async () => {
  await inTempDir(async (dir) => {
    const { projectDir, outsideDir } = await createSampleProject(dir)
    const linkDir = join(projectDir, 'escaped-dir')
    await symlink(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')

    // searchProjectFiles skips symlinked directory pointing outside projectDir
    const searched = await searchProjectFiles({ projectDir, query: 'secret_outside' })
    assert.equal(searched.ok, true)
    assert.equal(searched.totalMatches, 0)

    // replaceInProjectFiles rejects path traversal with PATH_OUT_OF_BOUNDS
    const traversal = await replaceInProjectFiles({
      projectDir,
      query: 'secret_outside',
      replaceText: 'hacked',
      files: ['../outside/secret.c'],
    })
    assert.equal(traversal.ok, false)
    assert.equal(traversal.code, 'PATH_OUT_OF_BOUNDS')

    // replaceInProjectFiles rejects symlink escape with PATH_OUT_OF_BOUNDS
    const symlinkEscape = await replaceInProjectFiles({
      projectDir,
      query: 'secret_outside',
      replaceText: 'hacked',
      files: ['escaped-dir/secret.c'],
    })
    assert.equal(symlinkEscape.ok, false)
    assert.equal(symlinkEscape.code, 'PATH_OUT_OF_BOUNDS')
    assert.equal(await readFile(join(outsideDir, 'secret.c'), 'utf8'), 'LED_ON secret_outside\n')
  })
})

test('keil_grep plugin executes via BUILTIN_PLUGINS with standalone args and live workspace context', async () => {
  await inTempDir(async (dir) => {
    const { projectDir, uvproj } = await createSampleProject(dir)

    const host = createPluginHost({ plugins: BUILTIN_PLUGINS })
    const res1 = await host.callTool('keil_grep', {
      project: uvproj,
      query: 'led_val',
      wholeWord: true,
    })
    assert.equal(res1.ok, true)
    assert.equal(res1.totalMatches, 1)
    assert.equal(res1.results[0].relativePath, 'main.c')
    host.dispose()

    const liveHost = createPluginHost({
      plugins: BUILTIN_PLUGINS,
      services: {
        workspace: {
          getContext: () => ({ project: uvproj, projectDir, backup: { enabled: true, dir: '' } }),
        },
      },
    })
    const res2 = await liveHost.callTool('keil_grep', {
      query: '^#define\\s+DELAY_H$',
      isRegex: true,
      caseSensitive: true,
    })
    assert.equal(res2.ok, true)
    assert.equal(res2.totalMatches, 1)
    assert.equal(res2.results[0].relativePath, 'src/delay.h')
    liveHost.dispose()
  })
})

test('handleSearchRoute handles GET/POST /api/search, POST /api/search/replace, and error statuses', async () => {
  await inTempDir(async (dir) => {
    const { projectDir, outsideDir, uvproj } = await createSampleProject(dir)
    const customBackupDir = join(dir, 'custom-backups')

    async function callRoute(method, pathname, body = null) {
      let statusCode = 0
      let payload = null
      const url = new URL(`http://127.0.0.1:4870${pathname}`)
      const handled = await handleSearchRoute({
        req: { method },
        res: {},
        url,
        settings: { project: uvproj, backup: { enabled: true, dir: customBackupDir } },
        readBody: async () => {
          if (body instanceof Error) throw body
          return body ?? {}
        },
        sendJson: (_res, status, data) => {
          statusCode = status
          payload = data
        },
      })
      return { handled, statusCode, payload }
    }

    const getSearch = await callRoute('GET', '/api/search?q=led_val&whole=1')
    assert.equal(getSearch.handled, true)
    assert.equal(getSearch.statusCode, 200)
    assert.equal(getSearch.payload.totalMatches, 1)

    const postSearch = await callRoute('POST', '/api/search', {
      query: '^void\\s+delay_ms',
      isRegex: true,
    })
    assert.equal(postSearch.statusCode, 200)
    assert.equal(postSearch.payload.totalMatches, 1)

    const badRegex = await callRoute('GET', '/api/search?q=[bad&regex=1')
    assert.equal(badRegex.statusCode, 400)
    assert.equal(badRegex.payload.code, 'INVALID_REGEX')

    const methodNotAllowed = await callRoute('GET', '/api/search/replace')
    assert.equal(methodNotAllowed.statusCode, 405)

    const oobReplace = await callRoute('POST', '/api/search/replace', {
      query: 'secret',
      replaceText: 'nope',
      files: [join(outsideDir, 'secret.c')],
    })
    assert.equal(oobReplace.statusCode, 403)
    assert.equal(oobReplace.payload.code, 'PATH_OUT_OF_BOUNDS')

    const okReplace = await callRoute('POST', '/api/search/replace', {
      query: 'LED_ON',
      replaceText: 'LED_OFF($1)',
      isRegex: false,
      files: ['main.c'],
    })
    assert.equal(okReplace.statusCode, 200)
    assert.equal(okReplace.payload.filesChanged, 1)
    assert.ok(okReplace.payload.files[0].backup.startsWith(customBackupDir))
    assert.match(await readFile(join(projectDir, 'main.c'), 'utf8'), /LED_OFF\(\$1\)\(\);/)
  })
})
