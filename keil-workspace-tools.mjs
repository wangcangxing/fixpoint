/**
 * Workspace-scoped file read, write, and atomic patch tools with path-containment
 * guards, automatic pre-write backups, and BOM-free UTF-8 enforcement.
 *
 * @module keil-workspace-tools
 */
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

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

async function resolveRealWithAncestors(absPath) {
  let current = absPath
  const tail = []
  while (true) {
    try {
      const real = await realpath(current)
      return tail.length ? join(real, ...tail.reverse()) : real
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      const parent = dirname(current)
      if (parent === current) {
        return tail.length ? join(current, ...tail.reverse()) : current
      }
      tail.push(basename(current))
      current = parent
    }
  }
}

function stripLeadingBom(text) {
  return String(text ?? '').replace(/^\uFEFF+/, '')
}

function hasUtf8Bom(buffer) {
  return buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
}

async function createPreWriteBackup(projectDir, safePath, existingBuffer, backup = { enabled: true, dir: '' }) {
  if (!existingBuffer || backup?.enabled === false) return ''
  const backupDir = backup?.dir ? resolve(String(backup.dir)) : join(projectDir, '.backups')
  await mkdir(backupDir, { recursive: true })
  const base = basename(safePath)
  let backupPath = join(backupDir, `${Date.now()}-${base}`)
  // Guard against sub-millisecond collisions on rapid consecutive writes.
  let suffix = 1
  while (await stat(backupPath).then(() => true, () => false)) {
    backupPath = join(backupDir, `${Date.now()}-${suffix}-${base}`)
    suffix += 1
  }
  await writeFile(backupPath, existingBuffer)
  return backupPath
}

/**
 * Resolve `targetPath` relative to `projectDir` (or absolute) and verify both
 * lexical `resolve()` containment and `realpath()` ancestor-walk containment.
 */
export async function resolveWorkspaceTarget({ projectDir, targetPath, path } = {}) {
  const rootRaw = String(projectDir ?? '').trim()
  const rawTarget = String(targetPath ?? path ?? '').trim()
  if (!rootRaw) {
    return { ok: false, code: 'PATH_OUT_OF_BOUNDS', error: '缺少工程目录 (projectDir)' }
  }
  if (!rawTarget) {
    return { ok: false, code: 'PATH_OUT_OF_BOUNDS', error: '缺少目标文件路径 (path)' }
  }
  // Reject drive-relative paths like "C:foo.c" on Windows.
  if (/^[A-Za-z]:(?![\\/])/.test(rawTarget)) {
    return { ok: false, code: 'PATH_OUT_OF_BOUNDS', error: `不允许使用盘符相对路径: ${rawTarget}` }
  }

  const rootResolved = resolve(rootRaw)
  const targetResolved = isAbsolute(rawTarget) ? resolve(rawTarget) : resolve(rootResolved, rawTarget)

  if (!isPathWithin(rootResolved, targetResolved)) {
    return { ok: false, code: 'PATH_OUT_OF_BOUNDS', error: `路径越界（超出工程目录）: ${rawTarget}` }
  }

  let projectReal
  try {
    projectReal = await realpath(rootResolved)
  } catch (error) {
    return { ok: false, code: 'PATH_OUT_OF_BOUNDS', error: `工程目录不可访问: ${error.message}` }
  }

  let targetReal
  try {
    targetReal = await resolveRealWithAncestors(targetResolved)
  } catch (error) {
    return { ok: false, code: 'PATH_OUT_OF_BOUNDS', error: `无法解析目标路径: ${error.message}` }
  }

  if (!isPathWithin(projectReal, targetReal)) {
    return { ok: false, code: 'PATH_OUT_OF_BOUNDS', error: `路径越界（符号链接逃逸）: ${rawTarget}` }
  }

  return {
    ok: true,
    path: targetResolved,
    realPath: targetReal,
    projectDir: rootResolved,
    projectReal,
  }
}

/**
 * Read a UTF-8 file inside `projectDir` or any allowed `readRoots`.
 */
export async function readWorkspaceFile({ projectDir, path, readRoots = [] } = {}) {
  const roots = [projectDir, ...(Array.isArray(readRoots) ? readRoots : [])].filter(Boolean)
  let resolved = null
  for (const root of roots) {
    const check = await resolveWorkspaceTarget({ projectDir: root, targetPath: path })
    if (check.ok) {
      resolved = check
      break
    }
  }
  if (!resolved) {
    return { ok: false, code: 'PATH_OUT_OF_BOUNDS', error: `读取路径越界（不在工程或允许的只读目录内）: ${path}` }
  }

  let buf
  try {
    buf = await readFile(resolved.path)
  } catch (error) {
    return {
      ok: false,
      code: error?.code || 'READ_ERROR',
      error: error?.code === 'ENOENT' ? `文件不存在: ${resolved.path}` : `读取文件失败: ${error.message}`,
    }
  }

  const bomFree = !hasUtf8Bom(buf)
  const text = buf.toString('utf8')
  return {
    ok: true,
    path: resolved.path,
    text,
    bytes: buf.length,
    bomFree,
  }
}

/**
 * Write UTF-8 text (always BOM-free) to a file inside `projectDir`, creating a
 * pre-write backup of any existing file first.
 */
export async function writeWorkspaceFile({ projectDir, path, text, backup = { enabled: true, dir: '' } } = {}) {
  if (typeof text !== 'string') {
    return { ok: false, code: 'INVALID_ARGS', error: 'text 必须是字符串' }
  }
  const resolved = await resolveWorkspaceTarget({ projectDir, targetPath: path })
  if (!resolved.ok) return resolved
  if (resolved.realPath === resolved.projectReal) {
    return { ok: false, code: 'EISDIR', error: '目标路径是工程根目录，不能当作文件写入' }
  }

  let existingBuffer
  try {
    const st = await stat(resolved.path)
    if (st.isDirectory()) {
      return { ok: false, code: 'EISDIR', error: `目标路径是目录: ${resolved.path}` }
    }
    existingBuffer = await readFile(resolved.path)
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      return { ok: false, code: error?.code || 'READ_ERROR', error: `检查目标文件失败: ${error.message}` }
    }
  }

  const created = existingBuffer === undefined
  const backupPath = await createPreWriteBackup(resolved.projectDir, resolved.path, existingBuffer, backup)
  const cleanText = stripLeadingBom(text)
  await mkdir(dirname(resolved.path), { recursive: true })
  await writeFile(resolved.path, cleanText, 'utf8')

  return {
    ok: true,
    path: resolved.path,
    bytes: Buffer.byteLength(cleanText, 'utf8'),
    backup: backupPath,
    bomFree: true,
    created,
  }
}

function applySingleEdit(draft, edit, index) {
  if (!edit || typeof edit !== 'object') {
    return { ok: false, error: `第 ${index + 1} 条编辑格式无效` }
  }

  if (edit.oldText !== undefined) {
    const oldText = String(edit.oldText)
    const newText = String(edit.newText ?? '')
    if (!oldText) {
      return { ok: false, error: `第 ${index + 1} 条编辑的 oldText 不能为空` }
    }
    const first = draft.indexOf(oldText)
    if (first === -1) {
      return { ok: false, error: `第 ${index + 1} 条编辑未找到匹配的 oldText` }
    }
    if (edit.replaceAll === true) {
      return { ok: true, text: draft.split(oldText).join(newText) }
    }
    if (draft.indexOf(oldText, first + oldText.length) !== -1) {
      return { ok: false, error: `第 ${index + 1} 条编辑的 oldText 匹配到多处（请提供更多上下文或设置 replaceAll: true）` }
    }
    return {
      ok: true,
      text: `${draft.slice(0, first)}${newText}${draft.slice(first + oldText.length)}`,
    }
  }

  if (edit.startLine !== undefined || edit.endLine !== undefined) {
    const startLine = Number(edit.startLine)
    const endLine = edit.endLine !== undefined ? Number(edit.endLine) : startLine
    if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) {
      return { ok: false, error: `第 ${index + 1} 条编辑的行号必须是整数` }
    }
    const eol = draft.includes('\r\n') ? '\r\n' : '\n'
    const lines = draft.split(/\r?\n/)
    if (startLine < 1 || endLine < startLine || endLine > lines.length) {
      return {
        ok: false,
        error: `第 ${index + 1} 条编辑的行范围 ${startLine}-${endLine} 超出文件总行数 (1..${lines.length})`,
      }
    }
    const replacement = String(edit.newText ?? '').split(/\r?\n/)
    lines.splice(startLine - 1, endLine - startLine + 1, ...replacement)
    return { ok: true, text: lines.join(eol) }
  }

  return { ok: false, error: `第 ${index + 1} 条编辑必须提供 oldText 或 startLine/endLine` }
}

/**
 * Atomically validate and apply all `edits` to an existing file inside
 * `projectDir`, writing a pre-write backup before touching the target file.
 */
export async function patchWorkspaceFile({ projectDir, path, edits = [], backup = { enabled: true, dir: '' } } = {}) {
  const resolved = await resolveWorkspaceTarget({ projectDir, targetPath: path })
  if (!resolved.ok) return resolved
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, code: 'INVALID_EDITS', error: 'edits 必须是非空数组' }
  }

  let existingBuffer
  try {
    const st = await stat(resolved.path)
    if (st.isDirectory()) {
      return { ok: false, code: 'EISDIR', error: `目标路径是目录: ${resolved.path}` }
    }
    existingBuffer = await readFile(resolved.path)
  } catch (error) {
    return {
      ok: false,
      code: error?.code || 'READ_ERROR',
      error: error?.code === 'ENOENT' ? `目标文件不存在: ${resolved.path}` : `读取目标文件失败: ${error.message}`,
    }
  }

  let draft = stripLeadingBom(existingBuffer.toString('utf8'))
  for (let index = 0; index < edits.length; index += 1) {
    const step = applySingleEdit(draft, edits[index], index)
    if (!step.ok) {
      return { ok: false, code: 'PATCH_FAILED', error: step.error }
    }
    draft = step.text
  }

  const finalText = stripLeadingBom(draft)
  const backupPath = await createPreWriteBackup(resolved.projectDir, resolved.path, existingBuffer, backup)
  await writeFile(resolved.path, finalText, 'utf8')

  return {
    ok: true,
    path: resolved.path,
    bytes: Buffer.byteLength(finalText, 'utf8'),
    applied: edits.length,
    backup: backupPath,
    bomFree: true,
  }
}
