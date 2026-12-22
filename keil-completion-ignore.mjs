/**
 * Continue-style `.continueignore` and `ai.inline.disableInFiles` path
 * filtering for inline code completion.
 *
 * @module keil-completion-ignore
 */
import { isAbsolute, relative, resolve } from 'node:path'

function toPosix(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/\/+/g, '/')
}

function escapeRegex(ch) {
  return ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
}

function globToRegexSource(glob) {
  let out = ''
  let i = 0
  while (i < glob.length) {
    if (glob.startsWith('**/', i)) {
      out += '(?:.*/)?'
      i += 3
      continue
    }
    if (glob.startsWith('**', i)) {
      out += '.*'
      i += 2
      continue
    }
    const ch = glob[i]
    if (ch === '*') {
      out += '[^/]*'
    } else if (ch === '?') {
      out += '[^/]'
    } else {
      out += escapeRegex(ch)
    }
    i += 1
  }
  return out
}

/**
 * Parse `.continueignore` text (or an array of glob strings) into structured
 * rule objects preserving order and `!` negation.
 */
export function parseIgnorePatterns(input) {
  const rawLines = Array.isArray(input) ? input : String(input ?? '').split(/\r?\n/)
  const rules = []
  for (const rawLine of rawLines) {
    let line = String(rawLine ?? '').trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('\\#') || line.startsWith('\\!')) {
      line = line.slice(1)
    }

    let negated = false
    if (line.startsWith('!')) {
      negated = true
      line = line.slice(1).trim()
    }
    if (!line) continue

    let pattern = toPosix(line)
    const anchored = pattern.startsWith('/')
    const dirOnly = pattern.endsWith('/')
    pattern = pattern.replace(/^\/+/, '').replace(/^\.\//, '').replace(/\/+$/, '')
    if (!pattern) continue

    const hasSlash = anchored || pattern.includes('/')
    rules.push({
      raw: String(rawLine ?? '').trim(),
      pattern,
      regexSource: globToRegexSource(pattern),
      negated,
      anchored,
      dirOnly,
      hasSlash,
    })
  }
  return rules
}

function matchSingleRule(normalizedPath, segments, parentSegments, isDirTarget, rule, flags) {
  if (!rule.hasSlash) {
    const segRe = new RegExp(`^${rule.regexSource}$`, flags)
    if (rule.dirOnly) {
      const dirsToCheck = isDirTarget ? segments : parentSegments
      return dirsToCheck.some((seg) => segRe.test(seg))
    }
    return segments.some((seg) => segRe.test(seg))
  }

  if (rule.dirOnly) {
    const dirRe = isDirTarget
      ? new RegExp(`^${rule.regexSource}(?:/.*)?$`, flags)
      : new RegExp(`^${rule.regexSource}/`, flags)
    return dirRe.test(normalizedPath)
  }

  const pathRe = new RegExp(`^${rule.regexSource}(?:/.*)?$`, flags)
  return pathRe.test(normalizedPath)
}

/**
 * Evaluate whether `targetPath` is ignored by `patterns` (parsed rules, raw text,
 * or string array). Last matching rule wins so `!negated` overrides earlier globs.
 */
export function matchesIgnorePatterns(
  targetPath,
  patterns,
  { caseInsensitive = process.platform === 'win32' } = {},
) {
  const raw = String(targetPath ?? '').trim()
  if (!raw) return false

  const rules = Array.isArray(patterns)
    ? (patterns.length > 0 && typeof patterns[0] === 'object' && patterns[0]?.regexSource
        ? patterns
        : parseIgnorePatterns(patterns))
    : parseIgnorePatterns(patterns)
  if (rules.length === 0) return false

  const isDirTarget = /[\\/]$/.test(raw)
  const normalizedPath = toPosix(raw).replace(/^\/+/, '').replace(/^\.\//, '').replace(/\/+$/, '')
  if (!normalizedPath) return false

  const segments = normalizedPath.split('/').filter(Boolean)
  const parentSegments = segments.slice(0, -1)
  const flags = caseInsensitive ? 'i' : ''

  let ignored = false
  for (const rule of rules) {
    if (matchSingleRule(normalizedPath, segments, parentSegments, isDirTarget, rule, flags)) {
      ignored = !rule.negated
    }
  }
  return ignored
}

function isInsideDir(rootDir, targetFile, caseInsensitive) {
  const root = resolve(rootDir)
  const target = isAbsolute(targetFile) ? resolve(targetFile) : resolve(root, targetFile)
  const rel = relative(
    caseInsensitive ? root.toLowerCase() : root,
    caseInsensitive ? target.toLowerCase() : target,
  )
  // Compute original-case relative path when inside.
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
    return { inside: true, relPosix: toPosix(relative(root, target)) }
  }
  if (rel === '') {
    return { inside: true, relPosix: '' }
  }
  return { inside: false, relPosix: '' }
}

/**
 * Check `.continueignore` and `ai.inline.disableInFiles` for a given file path.
 * Uses project-relative path when inside `projectDir`, and falls back to
 * full POSIX-normalized path (which also matches basename globs) when outside.
 */
export function shouldDisableCompletion({
  filePath = '',
  projectDir = '',
  ignoreText = '',
  disableInFiles = [],
  caseInsensitive,
} = {}) {
  const rawFile = String(filePath ?? '').trim()
  if (!rawFile) return { disabled: false, reason: '' }

  const ci =
    typeof caseInsensitive === 'boolean'
      ? caseInsensitive
      : process.platform === 'win32' || /^[A-Za-z]:/.test(rawFile) || /^[A-Za-z]:/.test(String(projectDir ?? ''))

  let candidate = toPosix(rawFile)
  const proj = String(projectDir ?? '').trim()
  if (proj) {
    const check = isInsideDir(proj, rawFile, ci)
    if (check.inside && check.relPosix) {
      candidate = check.relPosix
    } else {
      candidate = toPosix(isAbsolute(rawFile) ? resolve(rawFile) : rawFile)
    }
  }

  const ignoreRules = parseIgnorePatterns(ignoreText)
  if (ignoreRules.length > 0 && matchesIgnorePatterns(candidate, ignoreRules, { caseInsensitive: ci })) {
    return { disabled: true, reason: '.continueignore' }
  }

  const disableRules = parseIgnorePatterns(disableInFiles)
  if (disableRules.length > 0 && matchesIgnorePatterns(candidate, disableRules, { caseInsensitive: ci })) {
    return { disabled: true, reason: 'ai.inline.disableInFiles' }
  }

  return { disabled: false, reason: '' }
}
