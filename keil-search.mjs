/**
 * Project-wide source search and replace engine with path-containment guards,
 * binary/size skipping, zero-width regex protection, and pre-write backups.
 *
 * @module keil-search
 */
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { extname, join, relative, resolve, sep } from 'node:path'
import { readProjectInfo } from './keil-core.mjs'
import { resolveWorkspaceTarget, writeWorkspaceFile } from './keil-workspace-tools.mjs'

export const DEFAULT_SEARCH_EXTENSIONS = ['.c', '.h', '.a51', '.s', '.asm', '.inc']

const SKIP_DIRS = new Set([
  '.git',
  '.backups',
  'node_modules',
  'objects',
  'listings',
  'build',
  'dist',
  'vendor',
])

const MAX_FILE_BYTES = 2 * 1024 * 1024
const BINARY_PROBE_BYTES = 8192

function isWinPathPair(left, right) {
  return process.platform === 'win32' || /^[A-Za-z]:/.test(left) || /^[A-Za-z]:/.test(right)
}

function isPathWithin(root, candidate) {
  const ci = isWinPathPair(root, candidate)
  const normRoot = ci ? root.toLowerCase() : root
  const normCandidate = ci ? candidate.toLowerCase() : candidate
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`
  return normCandidate === normRoot || normCandidate.startsWith(prefix)
}

function normPathKey(target) {
  return process.platform === 'win32' ? target.toLowerCase() : target
}

function toRelativeSlash(rootDir, filePath) {
  return relative(rootDir, filePath).split(sep).join('/')
}

function escapeRegexLiteral(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compileSearchPattern({ query, isRegex = false, caseSensitive = false, wholeWord = false }) {
  if (typeof query !== 'string' || query.length === 0) {
    return { ok: false, code: 'INVALID_ARGS', error: '搜索关键字不能为空 (query)' }
  }

  let rawSource
  if (isRegex) {
    rawSource = query
    try {
      new RegExp(rawSource)
    } catch (error) {
      return {
        ok: false,
        code: 'INVALID_REGEX',
        error: `正则表达式无效: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  } else {
    rawSource = escapeRegexLiteral(query)
  }

  const finalSource = wholeWord ? `(?<!\\w)(?:${rawSource})(?!\\w)` : rawSource
  const flags = caseSensitive ? 'g' : 'gi'
  try {
    const regex = new RegExp(finalSource, flags)
    return { ok: true, regex }
  } catch (error) {
    return {
      ok: false,
      code: 'INVALID_REGEX',
      error: `正则表达式无效: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

function normalizeExtensions(extensions) {
  if (extensions === undefined || extensions === null) {
    return new Set(DEFAULT_SEARCH_EXTENSIONS)
  }
  const rawList = Array.isArray(extensions)
    ? extensions
    : String(extensions).split(',')
  const cleaned = rawList
    .map((item) => String(item ?? '').trim().toLowerCase())
    .filter(Boolean)
  if (cleaned.length === 0) {
    return new Set(DEFAULT_SEARCH_EXTENSIONS)
  }
  if (cleaned.includes('*') || cleaned.includes('.*')) {
    return null
  }
  return new Set(cleaned.map((ext) => (ext.startsWith('.') ? ext : `.${ext}`)))
}

async function resolveSearchRoot({ projectDir, project }) {
  let rootDir = String(projectDir ?? '').trim()
  if (!rootDir) {
    const proj = String(project ?? '').trim()
    if (!proj) {
      return { ok: false, code: 'NO_PROJECT', error: '缺少工程目录或工程文件 (projectDir / project)' }
    }
    try {
      const info = await readProjectInfo(proj)
      rootDir = info.projectDir
    } catch (error) {
      return {
        ok: false,
        code: 'PROJECT_READ_ERROR',
        error: `无法读取工程文件 ${proj}: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  const resolvedDir = resolve(rootDir)
  let dirStat
  try {
    dirStat = await stat(resolvedDir)
  } catch (error) {
    return {
      ok: false,
      code: 'PATH_OUT_OF_BOUNDS',
      error: `工程目录不可访问: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!dirStat.isDirectory()) {
    return { ok: false, code: 'PATH_OUT_OF_BOUNDS', error: `工程路径不是目录: ${resolvedDir}` }
  }

  let projectReal
  try {
    projectReal = await realpath(resolvedDir)
  } catch (error) {
    return {
      ok: false,
      code: 'PATH_OUT_OF_BOUNDS',
      error: `无法解析工程目录真实路径: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  return { ok: true, projectDir: resolvedDir, projectReal }
}

async function collectSearchFiles({ projectDir, projectReal, extSet, maxFiles = 500 }) {
  const results = []
  const visitedDirs = new Set([normPathKey(projectReal)])
  let truncated = false

  async function walk(currentDir) {
    if (results.length >= maxFiles) {
      truncated = true
      return
    }
    let entries
    try {
      entries = await readdir(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      if (results.length >= maxFiles) {
        truncated = true
        return
      }
      const fullPath = join(currentDir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name.toLowerCase())) continue
        const real = await realpath(fullPath).catch(() => '')
        if (!real || !isPathWithin(projectReal, real)) continue
        const key = normPathKey(real)
        if (visitedDirs.has(key)) continue
        visitedDirs.add(key)
        await walk(fullPath)
      } else if (entry.isSymbolicLink()) {
        const real = await realpath(fullPath).catch(() => '')
        if (!real || !isPathWithin(projectReal, real)) continue
        const st = await stat(real).catch(() => null)
        if (!st) continue
        if (st.isDirectory()) {
          if (SKIP_DIRS.has(entry.name.toLowerCase())) continue
          const key = normPathKey(real)
          if (visitedDirs.has(key)) continue
          visitedDirs.add(key)
          await walk(fullPath)
        } else if (st.isFile()) {
          if (extSet && !extSet.has(extname(entry.name).toLowerCase())) continue
          results.push(fullPath)
        }
      } else if (entry.isFile()) {
        if (extSet && !extSet.has(extname(entry.name).toLowerCase())) continue
        results.push(fullPath)
      }
    }
  }

  await walk(projectDir)
  return { files: results, truncated }
}

async function readSearchableText(filePath) {
  let st
  try {
    st = await stat(filePath)
  } catch {
    return { skip: true, reason: 'stat-failed' }
  }
  if (!st.isFile() || st.size > MAX_FILE_BYTES) {
    return { skip: true, reason: st.size > MAX_FILE_BYTES ? 'too-large' : 'not-file' }
  }

  let buf
  try {
    buf = await readFile(filePath)
  } catch {
    return { skip: true, reason: 'read-failed' }
  }
  if (buf.length > MAX_FILE_BYTES) {
    return { skip: true, reason: 'too-large' }
  }

  const probe = buf.subarray(0, Math.min(buf.length, BINARY_PROBE_BYTES))
  if (probe.includes(0)) {
    return { skip: true, reason: 'binary' }
  }

  const text = buf.toString('utf8').replace(/^\uFEFF+/, '')
  return { skip: false, text }
}

function clampPositiveInt(value, fallback, min = 1, max = 5000) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

/**
 * Recursively search source files inside a Keil project directory.
 */
export async function searchProjectFiles({
  projectDir,
  project,
  query,
  isRegex = false,
  caseSensitive = false,
  wholeWord = false,
  extensions,
  maxMatches = 500,
  maxFiles = 500,
} = {}) {
  const compiled = compileSearchPattern({
    query,
    isRegex: Boolean(isRegex),
    caseSensitive: Boolean(caseSensitive),
    wholeWord: Boolean(wholeWord),
  })
  if (!compiled.ok) return compiled

  const root = await resolveSearchRoot({ projectDir, project })
  if (!root.ok) return root

  const limitMatches = clampPositiveInt(maxMatches, 500, 1, 5000)
  const limitFiles = clampPositiveInt(maxFiles, 500, 1, 5000)
  const extSet = normalizeExtensions(extensions)

  const collected = await collectSearchFiles({
    projectDir: root.projectDir,
    projectReal: root.projectReal,
    extSet,
    maxFiles: limitFiles,
  })

  const re = compiled.regex
  const results = []
  let totalFilesScanned = 0
  let totalMatches = 0
  let truncated = collected.truncated

  for (const filePath of collected.files) {
    if (totalMatches >= limitMatches) {
      truncated = true
      break
    }
    const readRes = await readSearchableText(filePath)
    if (readRes.skip) continue

    totalFilesScanned += 1
    const lines = readRes.text.split(/\r?\n/)
    const matches = []

    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      const lineText = lines[lineIdx]
      re.lastIndex = 0
      let match
      while ((match = re.exec(lineText)) !== null) {
        matches.push({
          line: lineIdx + 1,
          column: match.index + 1,
          length: match[0].length,
          lineText,
          matchText: match[0],
        })
        totalMatches += 1
        if (totalMatches >= limitMatches) {
          truncated = true
          break
        }
        if (match[0].length === 0) {
          if (re.lastIndex >= lineText.length) break
          re.lastIndex += 1
        }
      }
      if (totalMatches >= limitMatches) break
    }

    if (matches.length > 0) {
      results.push({
        path: filePath,
        relativePath: toRelativeSlash(root.projectDir, filePath),
        matches,
      })
    }
  }

  return {
    ok: true,
    projectDir: root.projectDir,
    query,
    isRegex: Boolean(isRegex),
    caseSensitive: Boolean(caseSensitive),
    wholeWord: Boolean(wholeWord),
    totalFilesScanned,
    matchedFiles: results.length,
    totalMatches,
    truncated,
    results,
  }
}

/**
 * Search and replace across project files with strict path containment and pre-write backups.
 */
export async function replaceInProjectFiles({
  projectDir,
  project,
  query,
  replaceText,
  isRegex = false,
  caseSensitive = false,
  wholeWord = false,
  files,
  extensions,
  backup = { enabled: true, dir: '' },
} = {}) {
  if (typeof replaceText !== 'string') {
    return { ok: false, code: 'INVALID_ARGS', error: 'replaceText 必须是字符串' }
  }

  const compiled = compileSearchPattern({
    query,
    isRegex: Boolean(isRegex),
    caseSensitive: Boolean(caseSensitive),
    wholeWord: Boolean(wholeWord),
  })
  if (!compiled.ok) return compiled

  if (files !== undefined && files !== null && !Array.isArray(files)) {
    return { ok: false, code: 'INVALID_ARGS', error: 'files 必须是路径数组' }
  }

  const root = await resolveSearchRoot({ projectDir, project })
  if (!root.ok) return root

  const candidatePaths = []
  const seenKeys = new Set()

  if (Array.isArray(files) && files.length > 0) {
    for (const rawTarget of files) {
      const check = await resolveWorkspaceTarget({
        projectDir: root.projectDir,
        targetPath: rawTarget,
      })
      if (!check.ok) return check
      const st = await stat(check.path).catch((error) => ({ error }))
      if (st?.error) {
        return {
          ok: false,
          code: st.error.code || 'ENOENT',
          error: `目标文件不存在或不可访问: ${check.path}`,
        }
      }
      if (st.isDirectory()) {
        return { ok: false, code: 'EISDIR', error: `目标路径是目录: ${check.path}` }
      }
      const key = normPathKey(check.realPath)
      if (!seenKeys.has(key)) {
        seenKeys.add(key)
        candidatePaths.push(check.path)
      }
    }
  } else {
    const extSet = normalizeExtensions(extensions)
    const collected = await collectSearchFiles({
      projectDir: root.projectDir,
      projectReal: root.projectReal,
      extSet,
      maxFiles: 5000,
    })
    for (const filePath of collected.files) {
      const check = await resolveWorkspaceTarget({
        projectDir: root.projectDir,
        targetPath: filePath,
      })
      if (!check.ok) return check
      const key = normPathKey(check.realPath)
      if (!seenKeys.has(key)) {
        seenKeys.add(key)
        candidatePaths.push(check.path)
      }
    }
  }

  const re = compiled.regex
  const useRegex = Boolean(isRegex)
  const changedFiles = []
  let totalReplacements = 0

  for (const filePath of candidatePaths) {
    const readRes = await readSearchableText(filePath)
    if (readRes.skip) continue

    const parts = readRes.text.split(/(\r?\n)/)
    let fileReplacements = 0

    for (let i = 0; i < parts.length; i += 2) {
      const line = parts[i]
      if (useRegex) {
        let lineMatches = 0
        re.lastIndex = 0
        let match
        while ((match = re.exec(line)) !== null) {
          lineMatches += 1
          if (match[0].length === 0) {
            if (re.lastIndex >= line.length) break
            re.lastIndex += 1
          }
        }
        if (lineMatches > 0) {
          re.lastIndex = 0
          parts[i] = line.replace(re, replaceText)
          fileReplacements += lineMatches
        }
      } else {
        let lineMatches = 0
        re.lastIndex = 0
        parts[i] = line.replace(re, () => {
          lineMatches += 1
          return replaceText
        })
        fileReplacements += lineMatches
      }
    }

    const nextText = parts.join('')
    if (fileReplacements > 0 && nextText !== readRes.text) {
      const written = await writeWorkspaceFile({
        projectDir: root.projectDir,
        path: filePath,
        text: nextText,
        backup,
      })
      if (!written.ok) return written
      totalReplacements += fileReplacements
      changedFiles.push({
        path: written.path,
        relativePath: toRelativeSlash(root.projectDir, written.path),
        replacements: fileReplacements,
        backup: written.backup,
      })
    }
  }

  return {
    ok: true,
    projectDir: root.projectDir,
    query,
    replaceText,
    isRegex: useRegex,
    caseSensitive: Boolean(caseSensitive),
    wholeWord: Boolean(wholeWord),
    filesChanged: changedFiles.length,
    totalReplacements,
    files: changedFiles,
  }
}
