/**
 * Project file management (R3) and Target Options XML read/write (R5) for Fixpoint.
 *
 * Pure Node ESM over `node:fs/promises`, `node:path`, `keil-core.mjs`, and
 * `keil-workspace-tools.mjs`. Every path mutation enforces workspace containment,
 * protects `.uvproj`/`.uvprojx`/`.uvmpw` project files from rename/delete,
 * writes pre-change backups, and outputs BOM-free UTF-8.
 *
 * @module keil-project-ops
 */
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { outerBlocks, readProjectInfo } from './keil-core.mjs'
import { resolveWorkspaceTarget } from './keil-workspace-tools.mjs'

const VALID_MEMORY_MODELS = new Map([
  ['small', '0'],
  ['compact', '1'],
  ['large', '2'],
])
const MEMORY_MODEL_BY_CODE = new Map([
  ['0', 'small'],
  ['1', 'compact'],
  ['2', 'large'],
])
const VALID_COMPILER_BACKENDS = new Set(['keil', 'sdcc', 'auto'])
const PROTECTED_PROJECT_EXT_RE = /\.(uvprojx?|uvmpw)$/i
const INVALID_PATH_CHARS_RE = /[*?"<>|:\x00-\x1f]/

/**
 * Normalize a project file path for use as a stable map key in
 * `settings.projectCompilers`. Resolves to an absolute path and lowercases on
 * Windows.
 *
 * @param {string} projectPath
 * @returns {string}
 */
export function normalizeProjectKey(projectPath) {
  const raw = String(projectPath ?? '').trim()
  if (!raw) return ''
  const resolved = resolve(raw)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function stripLeadingBom(text) {
  return String(text ?? '').replace(/^\uFEFF+/, '')
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function xmlUnescape(value) {
  return String(value ?? '')
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&')
}

function normalizeForCompare(absPath) {
  const resolved = resolve(String(absPath ?? ''))
  return process.platform === 'win32' || /^[A-Za-z]:/.test(resolved) ? resolved.toLowerCase() : resolved
}

function isProtectedProjectPath(targetAbsPath, projectDir, projectFile) {
  const normTarget = normalizeForCompare(targetAbsPath)
  const normRoot = normalizeForCompare(projectDir)
  const normProj = normalizeForCompare(projectFile)
  if (normTarget === normRoot || normTarget === normProj) return true
  return PROTECTED_PROJECT_EXT_RE.test(targetAbsPath)
}

function inferFileType(filePath) {
  const lower = String(filePath ?? '').toLowerCase()
  if (lower.endsWith('.c')) return 1
  if (lower.endsWith('.a51') || lower.endsWith('.s') || lower.endsWith('.asm')) return 2
  return 5
}

function toUvprojRelPath(projectDir, absFilePath) {
  const rel = relative(resolve(projectDir), resolve(absFilePath))
  const winRel = rel.split(/[\\/]+/).filter(Boolean).join('\\')
  if (!winRel) return '.\\'
  return winRel.startsWith('..') ? winRel : `.\\${winRel}`
}

async function createBackupFile(projectDir, targetPath, existingBuffer, backup = { enabled: true, dir: '' }) {
  if (existingBuffer === undefined || existingBuffer === null || backup?.enabled === false) return ''
  const backupDir = backup?.dir ? resolve(String(backup.dir)) : join(projectDir, '.backups')
  await mkdir(backupDir, { recursive: true })
  const base = basename(targetPath)
  let backupPath = join(backupDir, `${Date.now()}-${base}`)
  let suffix = 1
  while (await stat(backupPath).then(() => true, () => false)) {
    backupPath = join(backupDir, `${Date.now()}-${suffix}-${base}`)
    suffix += 1
  }
  await writeFile(backupPath, existingBuffer)
  return backupPath
}

function outerBlockRanges(text, tag) {
  const openToken = `<${tag}>`
  const closeToken = `</${tag}>`
  const events = []
  for (let index = text.indexOf(openToken); index !== -1; index = text.indexOf(openToken, index + 1)) {
    events.push({ index, delta: 1 })
  }
  for (let index = text.indexOf(closeToken); index !== -1; index = text.indexOf(closeToken, index + 1)) {
    events.push({ index: index + closeToken.length, delta: -1 })
  }
  events.sort((left, right) => left.index - right.index)
  const ranges = []
  let depth = 0
  let start = 0
  let started = false
  for (const event of events) {
    if (event.delta === 1) {
      if (!started) {
        start = event.index
        started = true
      }
      depth += 1
    } else {
      depth -= 1
      if (depth <= 0 && started) {
        ranges.push({ start, end: event.index, text: text.slice(start, event.index) })
        started = false
        depth = 0
      }
    }
  }
  return ranges
}

function applyRangeEdits(text, edits) {
  const sorted = [...edits].sort((a, b) => b.start - a.start)
  let out = text
  for (const edit of sorted) {
    out = `${out.slice(0, edit.start)}${edit.replacement}${out.slice(edit.end)}`
  }
  return out
}

function readTagText(xml, tag) {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)
  return match ? xmlUnescape(match[1].trim()) : ''
}

function resolveDeclaredFileAbs(projectDir, fileBlock) {
  const rawPath = readTagText(fileBlock, 'FilePath')
  const rawName = readTagText(fileBlock, 'FileName')
  const candidate = (rawPath || rawName).replace(/\\/g, sep)
  if (!candidate) return ''
  return isAbsolute(candidate) ? resolve(candidate) : resolve(projectDir, candidate)
}

function insertBeforeCloseIndex(blockText, closeIdx, content, closingIndent = '') {
  const lineStart = blockText.lastIndexOf('\n', closeIdx)
  const leadingOnCloseLine = blockText.slice(lineStart + 1, closeIdx)
  if (lineStart !== -1 && /^[ \t]*$/.test(leadingOnCloseLine)) {
    return `${blockText.slice(0, lineStart + 1)}${content}\n${blockText.slice(lineStart + 1)}`
  }
  return `${blockText.slice(0, closeIdx)}\n${content}\n${closingIndent}${blockText.slice(closeIdx)}`
}

function replaceOrInsertTag(blockText, tag, value, indent = '          ') {
  const escaped = xmlEscape(value)
  const re = new RegExp(`(<${tag}>)([\\s\\S]*?)(</${tag}>)`)
  if (re.test(blockText)) {
    return blockText.replace(re, (_m, open, _mid, close) => `${open}${escaped}${close}`)
  }
  const closeIdx = blockText.lastIndexOf('</')
  if (closeIdx === -1) return `${blockText}\n${indent}<${tag}>${escaped}</${tag}>`
  const closingIndent = indent.length >= 2 ? indent.slice(0, -2) : ''
  return insertBeforeCloseIndex(blockText, closeIdx, `${indent}<${tag}>${escaped}</${tag}>`, closingIndent)
}

function detectChildIndent(blockText, fallback = '            ') {
  const match = /\r?\n([ \t]+)<[A-Za-z]/.exec(blockText)
  return match ? match[1] : fallback
}

function renderFileBlock(fileName, fileType, filePathRel, indent = '            ') {
  return [
    `${indent}<File>`,
    `${indent}  <FileName>${xmlEscape(fileName)}</FileName>`,
    `${indent}  <FileType>${fileType}</FileType>`,
    `${indent}  <FilePath>${xmlEscape(filePathRel)}</FilePath>`,
    `${indent}</File>`,
  ].join('\n')
}

function updateFileBlock(fileBlock, newName, newType, newRelPath) {
  let out = replaceOrInsertTag(fileBlock, 'FileName', newName, detectChildIndent(fileBlock, '              '))
  out = replaceOrInsertTag(out, 'FileType', String(newType), detectChildIndent(fileBlock, '              '))
  out = replaceOrInsertTag(out, 'FilePath', newRelPath, detectChildIndent(fileBlock, '              '))
  return out
}

function removeSubRangeWithLineTrim(text, start, end) {
  let rmStart = start
  let rmEnd = end
  // Trim leading horizontal whitespace on the opening line.
  while (rmStart > 0 && (text[rmStart - 1] === ' ' || text[rmStart - 1] === '\t')) {
    rmStart -= 1
  }
  // If that reaches a line boundary, consume the trailing newline as well.
  if (rmStart === 0 || text[rmStart - 1] === '\n' || text[rmStart - 1] === '\r') {
    if (text[rmEnd] === '\r' && text[rmEnd + 1] === '\n') {
      rmEnd += 2
    } else if (text[rmEnd] === '\n' || text[rmEnd] === '\r') {
      rmEnd += 1
    }
  }
  return `${text.slice(0, rmStart)}${text.slice(rmEnd)}`
}

async function loadProjectContext(project) {
  const rawProject = String(project ?? '').trim()
  if (!rawProject) {
    return { ok: false, code: 'INVALID_ARGS', status: 400, error: '缺少工程路径 (project)' }
  }
  const resolvedProject = resolve(rawProject)
  const st = await stat(resolvedProject).catch(() => null)
  if (!st || !st.isFile()) {
    return { ok: false, code: 'NOT_FOUND', status: 404, error: `工程文件不存在: ${resolvedProject}` }
  }
  let info
  let xmlBuffer
  try {
    xmlBuffer = await readFile(resolvedProject)
    info = await readProjectInfo(resolvedProject)
  } catch (error) {
    return { ok: false, code: 'READ_ERROR', status: 400, error: `无法读取工程文件: ${error.message}` }
  }
  return {
    ok: true,
    project: resolvedProject,
    projectDir: info.projectDir,
    info,
    xmlBuffer,
    xmlText: stripLeadingBom(xmlBuffer.toString('utf8')),
  }
}

function validateNewNameInput(newNameRaw) {
  const trimmed = String(newNameRaw ?? '').trim()
  if (!trimmed) {
    return { ok: false, code: 'INVALID_ARGS', status: 400, error: '新文件名不能为空 (newName)' }
  }
  if (/^[A-Za-z]:(?![\\/])/.test(trimmed) || isAbsolute(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    return { ok: false, code: 'PATH_OUT_OF_BOUNDS', status: 403, error: `不允许使用绝对路径或盘符路径: ${trimmed}` }
  }
  if (INVALID_PATH_CHARS_RE.test(trimmed)) {
    return { ok: false, code: 'INVALID_ARGS', status: 400, error: `文件名包含非法字符: ${trimmed}` }
  }
  const parts = trimmed.split(/[\\/]+/)
  if (parts.includes('..')) {
    return { ok: false, code: 'PATH_OUT_OF_BOUNDS', status: 403, error: `不允许使用 .. 路径穿越: ${trimmed}` }
  }
  if (parts.some((p) => !p || p === '.')) {
    return { ok: false, code: 'INVALID_ARGS', status: 400, error: `新文件名路径无效: ${trimmed}` }
  }
  return { ok: true, value: trimmed, isBare: !/[\\/]/.test(trimmed) }
}

/**
 * Rename (or move within `projectDir`) a file in the project workspace and
 * update any matching `<File>` declaration in `.uvproj`.
 */
export async function renameProjectFile({ project, path, newName, backup = { enabled: true, dir: '' } } = {}) {
  const ctx = await loadProjectContext(project)
  if (!ctx.ok) return ctx

  const oldCheck = await resolveWorkspaceTarget({ projectDir: ctx.projectDir, targetPath: path })
  if (!oldCheck.ok) return { ...oldCheck, status: 403 }

  if (isProtectedProjectPath(oldCheck.path, ctx.projectDir, ctx.project)) {
    return { ok: false, code: 'PROTECTED_FILE', status: 403, error: '禁止重命名工程根目录或工程文件 (.uvproj/.uvprojx/.uvmpw)' }
  }

  let oldStat
  try {
    oldStat = await stat(oldCheck.path)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: false, code: 'NOT_FOUND', status: 404, error: `源文件不存在: ${oldCheck.path}` }
    }
    return { ok: false, code: error?.code || 'READ_ERROR', status: 400, error: `检查源文件失败: ${error.message}` }
  }
  if (oldStat.isDirectory()) {
    return { ok: false, code: 'EISDIR', status: 400, error: `不能重命名目录: ${oldCheck.path}` }
  }

  const nameCheck = validateNewNameInput(newName)
  if (!nameCheck.ok) return nameCheck

  const candidateDest = nameCheck.isBare
    ? join(dirname(oldCheck.path), nameCheck.value)
    : join(ctx.projectDir, nameCheck.value)

  const newCheck = await resolveWorkspaceTarget({ projectDir: ctx.projectDir, targetPath: candidateDest })
  if (!newCheck.ok) return { ...newCheck, status: 403 }

  if (isProtectedProjectPath(newCheck.path, ctx.projectDir, ctx.project)) {
    return { ok: false, code: 'PROTECTED_FILE', status: 403, error: '禁止将文件重命名为工程文件 (.uvproj/.uvprojx/.uvmpw)' }
  }

  if (oldCheck.path === newCheck.path) {
    return { ok: false, code: 'ALREADY_EXISTS', status: 409, error: `目标文件与源文件相同: ${newCheck.path}` }
  }

  const caseOnlyWin32 =
    process.platform === 'win32' && oldCheck.path.toLowerCase() === newCheck.path.toLowerCase()
  if (!caseOnlyWin32) {
    const destStat = await stat(newCheck.path).catch(() => null)
    if (destStat) {
      return { ok: false, code: 'ALREADY_EXISTS', status: 409, error: `目标路径已存在: ${newCheck.path}` }
    }
  }

  const existingBuffer = await readFile(oldCheck.path)
  const fileBackup = await createBackupFile(ctx.projectDir, oldCheck.path, existingBuffer, backup)

  await mkdir(dirname(newCheck.path), { recursive: true })
  await rename(oldCheck.path, newCheck.path)

  const normOld = normalizeForCompare(oldCheck.path)
  const newBase = basename(newCheck.path)
  const newType = inferFileType(newCheck.path)
  const newRelPath = toUvprojRelPath(ctx.projectDir, newCheck.path)

  let updatedProject = false
  let projectBackup = ''
  const targetEdits = []

  for (const targetRange of outerBlockRanges(ctx.xmlText, 'Target')) {
    const fileEdits = []
    for (const groupRange of outerBlockRanges(targetRange.text, 'Group')) {
      for (const fileRange of outerBlockRanges(groupRange.text, 'File')) {
        const declaredAbs = resolveDeclaredFileAbs(ctx.projectDir, fileRange.text)
        if (!declaredAbs || normalizeForCompare(declaredAbs) !== normOld) continue
        const absStart = groupRange.start + fileRange.start
        const absEnd = groupRange.start + fileRange.end
        fileEdits.push({
          start: absStart,
          end: absEnd,
          replacement: updateFileBlock(fileRange.text, newBase, newType, newRelPath),
        })
      }
    }
    if (fileEdits.length > 0) {
      targetEdits.push({
        start: targetRange.start,
        end: targetRange.end,
        replacement: applyRangeEdits(targetRange.text, fileEdits),
      })
    }
  }

  if (targetEdits.length > 0) {
    projectBackup = await createBackupFile(ctx.projectDir, ctx.project, ctx.xmlBuffer, backup)
    const updatedXml = stripLeadingBom(applyRangeEdits(ctx.xmlText, targetEdits))
    await writeFile(ctx.project, updatedXml, 'utf8')
    updatedProject = true
  }

  return {
    ok: true,
    oldPath: oldCheck.path,
    newPath: newCheck.path,
    updatedProject,
    backup: fileBackup,
    projectBackup,
  }
}

/**
 * Delete a file inside `projectDir` after creating a mandatory backup, and
 * optionally remove its `<File>` entry from `.uvproj`.
 */
export async function deleteProjectFile({
  project,
  path,
  removeFromProject = true,
  backup = { enabled: true, dir: '' },
} = {}) {
  const ctx = await loadProjectContext(project)
  if (!ctx.ok) return ctx

  const targetCheck = await resolveWorkspaceTarget({ projectDir: ctx.projectDir, targetPath: path })
  if (!targetCheck.ok) return { ...targetCheck, status: 403 }

  if (isProtectedProjectPath(targetCheck.path, ctx.projectDir, ctx.project)) {
    return { ok: false, code: 'PROTECTED_FILE', status: 403, error: '禁止删除工程根目录或工程文件 (.uvproj/.uvprojx/.uvmpw)' }
  }

  let st
  try {
    st = await stat(targetCheck.path)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: false, code: 'NOT_FOUND', status: 404, error: `文件不存在: ${targetCheck.path}` }
    }
    return { ok: false, code: error?.code || 'READ_ERROR', status: 400, error: `检查文件失败: ${error.message}` }
  }
  if (st.isDirectory()) {
    return { ok: false, code: 'EISDIR', status: 400, error: `不能删除目录: ${targetCheck.path}` }
  }

  const existingBuffer = await readFile(targetCheck.path)
  const fileBackup = await createBackupFile(ctx.projectDir, targetCheck.path, existingBuffer, backup)
  await unlink(targetCheck.path)

  let removedFromProject = false
  let projectBackup = ''

  if (removeFromProject !== false) {
    const normTarget = normalizeForCompare(targetCheck.path)
    const removals = []
    for (const targetRange of outerBlockRanges(ctx.xmlText, 'Target')) {
      for (const groupRange of outerBlockRanges(targetRange.text, 'Group')) {
        for (const fileRange of outerBlockRanges(groupRange.text, 'File')) {
          const declaredAbs = resolveDeclaredFileAbs(ctx.projectDir, fileRange.text)
          if (!declaredAbs || normalizeForCompare(declaredAbs) !== normTarget) continue
          removals.push({
            start: targetRange.start + groupRange.start + fileRange.start,
            end: targetRange.start + groupRange.start + fileRange.end,
          })
        }
      }
    }

    if (removals.length > 0) {
      projectBackup = await createBackupFile(ctx.projectDir, ctx.project, ctx.xmlBuffer, backup)
      let updatedXml = ctx.xmlText
      for (const range of removals.sort((a, b) => b.start - a.start)) {
        updatedXml = removeSubRangeWithLineTrim(updatedXml, range.start, range.end)
      }
      await writeFile(ctx.project, stripLeadingBom(updatedXml), 'utf8')
      removedFromProject = true
    }
  }

  return {
    ok: true,
    deleted: targetCheck.path,
    removedFromProject,
    backup: fileBackup,
    projectBackup,
  }
}

/**
 * Add an existing project file to a `.uvproj` `<Group>`, creating `<Files>` if
 * the target group is currently empty.
 */
export async function addFileToGroup({
  project,
  path,
  name,
  groupName = '',
  backup = { enabled: true, dir: '' },
} = {}) {
  const ctx = await loadProjectContext(project)
  if (!ctx.ok) return ctx

  const rawTarget = path ?? name
  const targetCheck = await resolveWorkspaceTarget({ projectDir: ctx.projectDir, targetPath: rawTarget })
  if (!targetCheck.ok) return { ...targetCheck, status: 403 }

  if (isProtectedProjectPath(targetCheck.path, ctx.projectDir, ctx.project)) {
    return { ok: false, code: 'PROTECTED_FILE', status: 403, error: '不能将工程文件或工程根目录加入编译组' }
  }

  let st
  try {
    st = await stat(targetCheck.path)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: false, code: 'NOT_FOUND', status: 404, error: `文件不存在: ${targetCheck.path}` }
    }
    return { ok: false, code: error?.code || 'READ_ERROR', status: 400, error: `检查文件失败: ${error.message}` }
  }
  if (!st.isFile()) {
    return { ok: false, code: 'EISDIR', status: 400, error: `目标不是普通文件: ${targetCheck.path}` }
  }

  const normTarget = normalizeForCompare(targetCheck.path)
  const wantedGroup = String(groupName ?? '').trim()

  const targets = outerBlockRanges(ctx.xmlText, 'Target')
  let chosenGroup = null
  for (const targetRange of targets) {
    for (const groupRange of outerBlockRanges(targetRange.text, 'Group')) {
      const gName = readTagText(groupRange.text, 'GroupName')
      for (const fileRange of outerBlockRanges(groupRange.text, 'File')) {
        const declaredAbs = resolveDeclaredFileAbs(ctx.projectDir, fileRange.text)
        if (declaredAbs && normalizeForCompare(declaredAbs) === normTarget) {
          return {
            ok: false,
            code: 'ALREADY_EXISTS',
            status: 409,
            error: `文件已在工程中声明: ${basename(targetCheck.path)}`,
          }
        }
      }
      if (!chosenGroup) {
        if (!wantedGroup || gName.toLowerCase() === wantedGroup.toLowerCase()) {
          chosenGroup = {
            absStart: targetRange.start + groupRange.start,
            absEnd: targetRange.start + groupRange.end,
            text: groupRange.text,
            groupName: gName || 'Group',
          }
        }
      }
    }
  }

  if (!chosenGroup) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      status: 404,
      error: wantedGroup ? `未找到名为 "${wantedGroup}" 的 Group` : '工程文件中没有可用的 <Group>',
    }
  }

  const fileName = basename(targetCheck.path)
  const fileType = inferFileType(targetCheck.path)
  const relPath = toUvprojRelPath(ctx.projectDir, targetCheck.path)

  const filesBlocks = outerBlockRanges(chosenGroup.text, 'Files')
  let updatedGroupText
  if (filesBlocks.length > 0) {
    const filesRange = filesBlocks[0]
    const groupChildIndent = detectChildIndent(chosenGroup.text, '          ')
    const fileIndent = detectChildIndent(filesRange.text, `${groupChildIndent}  `)
    const entryXml = renderFileBlock(fileName, fileType, relPath, fileIndent)
    const insertAt = filesRange.end - '</Files>'.length
    updatedGroupText = insertBeforeCloseIndex(chosenGroup.text, insertAt, entryXml, groupChildIndent)
  } else if (/<Files\s*\/>/.test(chosenGroup.text)) {
    const groupChildIndent = detectChildIndent(chosenGroup.text, '          ')
    const fileIndent = `${groupChildIndent}  `
    const entryXml = renderFileBlock(fileName, fileType, relPath, fileIndent)
    updatedGroupText = chosenGroup.text.replace(
      /<Files\s*\/>/,
      () => `<Files>\n${entryXml}\n${groupChildIndent}</Files>`,
    )
  } else {
    const groupChildIndent = detectChildIndent(chosenGroup.text, '          ')
    const fileIndent = `${groupChildIndent}  `
    const entryXml = renderFileBlock(fileName, fileType, relPath, fileIndent)
    const filesSection = `${groupChildIndent}<Files>\n${entryXml}\n${groupChildIndent}</Files>`
    const closeGroupIdx = chosenGroup.text.lastIndexOf('</Group>')
    const groupIndent = groupChildIndent.length >= 2 ? groupChildIndent.slice(0, -2) : ''
    updatedGroupText = insertBeforeCloseIndex(chosenGroup.text, closeGroupIdx, filesSection, groupIndent)
  }

  const projectBackup = await createBackupFile(ctx.projectDir, ctx.project, ctx.xmlBuffer, backup)
  const updatedXml = `${ctx.xmlText.slice(0, chosenGroup.absStart)}${updatedGroupText}${ctx.xmlText.slice(chosenGroup.absEnd)}`
  await writeFile(ctx.project, stripLeadingBom(updatedXml), 'utf8')

  return {
    ok: true,
    project: ctx.project,
    path: targetCheck.path,
    name: fileName,
    groupName: chosenGroup.groupName,
    backup: projectBackup,
  }
}

/**
 * Remove a `<File>` declaration from `.uvproj` without deleting the file on disk.
 */
export async function removeFileFromGroup({
  project,
  path,
  name,
  groupName = '',
  backup = { enabled: true, dir: '' },
} = {}) {
  const ctx = await loadProjectContext(project)
  if (!ctx.ok) return ctx

  const rawTarget = path ?? name
  const targetCheck = await resolveWorkspaceTarget({ projectDir: ctx.projectDir, targetPath: rawTarget })
  if (!targetCheck.ok) return { ...targetCheck, status: 403 }

  const normTarget = normalizeForCompare(targetCheck.path)
  const wantedGroup = String(groupName ?? '').trim()

  let sawMatchingGroup = !wantedGroup
  const removals = []
  let removedGroupName = ''

  for (const targetRange of outerBlockRanges(ctx.xmlText, 'Target')) {
    for (const groupRange of outerBlockRanges(targetRange.text, 'Group')) {
      const gName = readTagText(groupRange.text, 'GroupName')
      if (wantedGroup && gName.toLowerCase() !== wantedGroup.toLowerCase()) {
        continue
      }
      sawMatchingGroup = true
      for (const fileRange of outerBlockRanges(groupRange.text, 'File')) {
        const declaredAbs = resolveDeclaredFileAbs(ctx.projectDir, fileRange.text)
        if (!declaredAbs || normalizeForCompare(declaredAbs) !== normTarget) continue
        if (!removedGroupName) removedGroupName = gName || 'Group'
        removals.push({
          start: targetRange.start + groupRange.start + fileRange.start,
          end: targetRange.start + groupRange.start + fileRange.end,
        })
      }
    }
  }

  if (!sawMatchingGroup) {
    return { ok: false, code: 'NOT_FOUND', status: 404, error: `未找到名为 "${wantedGroup}" 的 Group` }
  }
  if (removals.length === 0) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      status: 404,
      error: `工程中未声明该文件: ${basename(targetCheck.path)}`,
    }
  }

  const projectBackup = await createBackupFile(ctx.projectDir, ctx.project, ctx.xmlBuffer, backup)
  let updatedXml = ctx.xmlText
  for (const range of removals.sort((a, b) => b.start - a.start)) {
    updatedXml = removeSubRangeWithLineTrim(updatedXml, range.start, range.end)
  }
  await writeFile(ctx.project, stripLeadingBom(updatedXml), 'utf8')

  return {
    ok: true,
    project: ctx.project,
    removed: targetCheck.path,
    groupName: removedGroupName,
    backup: projectBackup,
  }
}

function normalizeCompilerBackend(value, fallback = 'keil') {
  const norm = String(value ?? '').trim().toLowerCase()
  return VALID_COMPILER_BACKENDS.has(norm) ? norm : fallback
}

function extractTargetOptionsFromXml(xmlText) {
  const firstTarget = outerBlocks(xmlText, 'Target')[0] ?? xmlText
  const targetOption = outerBlocks(firstTarget, 'TargetOption')[0] ?? firstTarget
  const commonOption = outerBlocks(targetOption, 'TargetCommonOption')[0] ?? targetOption
  const target51 = outerBlocks(targetOption, 'Target51')[0] ?? targetOption
  const target51Misc = outerBlocks(target51, 'Target51Misc')[0] ?? target51
  const c51 = outerBlocks(target51, 'C51')[0] ?? ''

  const targetName = readTagText(firstTarget, 'TargetName') || 'Target 1'
  const device = readTagText(commonOption, 'Device')
  const outputName = readTagText(commonOption, 'OutputName')
  const cpuText = readTagText(commonOption, 'Cpu')
  const clockMatch = /CLOCK\s*\(\s*(\d+)\s*\)/i.exec(cpuText)
  const parsedClock = clockMatch ? Number(clockMatch[1]) : NaN
  const clockHz = Number.isFinite(parsedClock) && parsedClock > 0 ? parsedClock : 24000000
  const xtalMHz = Number((clockHz / 1e6).toFixed(6))

  const memRaw = readTagText(target51Misc, 'MemoryModel')
  const memoryModel = MEMORY_MODEL_BY_CODE.get(memRaw) ?? 'small'

  const optRaw = c51 ? readTagText(c51, 'Optimize') : ''
  const optNum = optRaw === '' ? NaN : Number(optRaw)
  const optimizeLevel = Number.isInteger(optNum) && optNum >= 0 && optNum <= 9 ? optNum : 8

  const createHexFile = readTagText(commonOption, 'CreateHexFile') === '1'

  return {
    targetName,
    device,
    outputName,
    clockHz,
    xtalMHz,
    memoryModel,
    optimizeLevel,
    createHexFile,
  }
}

/**
 * Read target options from the first `<Target>` / `<TargetOption>` block of a
 * `.uvproj` file and resolve the effective compiler backend for this project.
 */
export async function readTargetOptions(
  project,
  { projectCompilers = {}, globalCompiler = 'keil' } = {},
) {
  const ctx = await loadProjectContext(project)
  if (!ctx.ok) return ctx

  const extracted = extractTargetOptionsFromXml(ctx.xmlText)
  const key = normalizeProjectKey(ctx.project)
  const override = projectCompilers && typeof projectCompilers === 'object' ? projectCompilers[key] : undefined
  const fallbackBackend = normalizeCompilerBackend(globalCompiler, 'keil')
  const compilerBackend = override !== undefined
    ? normalizeCompilerBackend(override, fallbackBackend)
    : fallbackBackend

  return {
    ok: true,
    project: ctx.project,
    ...extracted,
    compilerBackend,
  }
}

function updateClockInCpuText(cpuText, clockHz) {
  const clockToken = `CLOCK(${clockHz})`
  if (/CLOCK\s*\([^)]*\)/i.test(cpuText)) {
    return cpuText.replace(/CLOCK\s*\([^)]*\)/i, clockToken)
  }
  return cpuText.trim() ? `${cpuText.trim()} ${clockToken}` : clockToken
}

function upsertBlockInContainer(containerXml, blockTag, updater, defaultBlockBody, indent = '        ') {
  const ranges = outerBlockRanges(containerXml, blockTag)
  if (ranges.length > 0) {
    const first = ranges[0]
    const updated = updater(first.text)
    return `${containerXml.slice(0, first.start)}${updated}${containerXml.slice(first.end)}`
  }
  const created = updater(`${indent}<${blockTag}>\n${defaultBlockBody}\n${indent}</${blockTag}>`)
  const closeIdx = containerXml.lastIndexOf('</')
  if (closeIdx === -1) return `${containerXml}\n${created}`
  const parentIndent = indent.length >= 2 ? indent.slice(0, -2) : ''
  return insertBeforeCloseIndex(containerXml, closeIdx, created, parentIndent)
}

/**
 * Validate and persist target option changes to the first `<Target>` /
 * `<TargetOption>` block of a `.uvproj` file with a pre-write backup.
 */
export async function writeTargetOptions(
  project,
  patch = {},
  { backup = { enabled: true, dir: '' } } = {},
) {
  const ctx = await loadProjectContext(project)
  if (!ctx.ok) return ctx

  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, code: 'INVALID_ARGS', status: 400, error: 'patch 必须是对象' }
  }

  let nextClockHz
  if (patch.xtalMHz !== undefined) {
    if (typeof patch.xtalMHz === 'boolean' || patch.xtalMHz === null || String(patch.xtalMHz).trim() === '') {
      return { ok: false, code: 'INVALID_ARGS', status: 400, error: 'xtalMHz 必须是 0 到 200 之间的有限数字' }
    }
    const mhz = Number(patch.xtalMHz)
    if (!Number.isFinite(mhz) || mhz <= 0 || mhz > 200) {
      return { ok: false, code: 'INVALID_ARGS', status: 400, error: 'xtalMHz 必须是 0 到 200 之间的有限数字' }
    }
    nextClockHz = Math.round(mhz * 1e6)
  }

  let nextMemoryCode
  if (patch.memoryModel !== undefined) {
    const modelNorm = String(patch.memoryModel ?? '').trim().toLowerCase()
    if (!VALID_MEMORY_MODELS.has(modelNorm)) {
      return {
        ok: false,
        code: 'INVALID_ARGS',
        status: 400,
        error: 'memoryModel 必须是 small、compact 或 large',
      }
    }
    nextMemoryCode = VALID_MEMORY_MODELS.get(modelNorm)
  }

  let nextOptimize
  if (patch.optimizeLevel !== undefined) {
    if (
      typeof patch.optimizeLevel === 'boolean' ||
      patch.optimizeLevel === null ||
      String(patch.optimizeLevel).trim() === ''
    ) {
      return { ok: false, code: 'INVALID_ARGS', status: 400, error: 'optimizeLevel 必须是 0 到 9 的整数' }
    }
    const opt = Number(patch.optimizeLevel)
    if (!Number.isInteger(opt) || opt < 0 || opt > 9) {
      return { ok: false, code: 'INVALID_ARGS', status: 400, error: 'optimizeLevel 必须是 0 到 9 的整数' }
    }
    nextOptimize = String(opt)
  }

  let nextCreateHex
  if (patch.createHexFile !== undefined) {
    if (typeof patch.createHexFile !== 'boolean') {
      return { ok: false, code: 'INVALID_ARGS', status: 400, error: 'createHexFile 必须是布尔值' }
    }
    nextCreateHex = patch.createHexFile ? '1' : '0'
  }

  const targetRanges = outerBlockRanges(ctx.xmlText, 'Target')
  if (targetRanges.length === 0) {
    return { ok: false, code: 'INVALID_PROJECT', status: 400, error: '工程文件中找不到 <Target> 节点' }
  }
  const firstTarget = targetRanges[0]

  const mutateTargetOption = (targetOptionXml) => {
    let out = targetOptionXml
    const optionIndent = detectChildIndent(out, '        ')

    if (nextClockHz !== undefined || nextCreateHex !== undefined) {
      out = upsertBlockInContainer(
        out,
        'TargetCommonOption',
        (commonXml) => {
          let nextCommon = commonXml
          const commonChildIndent = detectChildIndent(nextCommon, `${optionIndent}  `)
          if (nextClockHz !== undefined) {
            const currentCpu = readTagText(nextCommon, 'Cpu')
            const updatedCpu = updateClockInCpuText(currentCpu, nextClockHz)
            nextCommon = replaceOrInsertTag(nextCommon, 'Cpu', updatedCpu, commonChildIndent)
          }
          if (nextCreateHex !== undefined) {
            nextCommon = replaceOrInsertTag(nextCommon, 'CreateHexFile', nextCreateHex, commonChildIndent)
          }
          return nextCommon
        },
        `${optionIndent}  <Device>AT89C51</Device>`,
        optionIndent,
      )
    }

    if (nextMemoryCode !== undefined || nextOptimize !== undefined) {
      out = upsertBlockInContainer(
        out,
        'Target51',
        (t51Xml) => {
          let nextT51 = t51Xml
          const t51ChildIndent = detectChildIndent(nextT51, `${optionIndent}  `)
          if (nextMemoryCode !== undefined) {
            nextT51 = upsertBlockInContainer(
              nextT51,
              'Target51Misc',
              (miscXml) =>
                replaceOrInsertTag(
                  miscXml,
                  'MemoryModel',
                  nextMemoryCode,
                  detectChildIndent(miscXml, `${t51ChildIndent}  `),
                ),
              `${t51ChildIndent}  <MemoryModel>${nextMemoryCode}</MemoryModel>`,
              t51ChildIndent,
            )
          }
          if (nextOptimize !== undefined) {
            nextT51 = upsertBlockInContainer(
              nextT51,
              'C51',
              (c51Xml) =>
                replaceOrInsertTag(
                  c51Xml,
                  'Optimize',
                  nextOptimize,
                  detectChildIndent(c51Xml, `${t51ChildIndent}  `),
                ),
              `${t51ChildIndent}  <Optimize>${nextOptimize}</Optimize>`,
              t51ChildIndent,
            )
          }
          return nextT51
        },
        `${optionIndent}  <Target51Misc>\n${optionIndent}    <MemoryModel>0</MemoryModel>\n${optionIndent}  </Target51Misc>`,
        optionIndent,
      )
    }

    return out
  }

  const targetIndent = detectChildIndent(firstTarget.text, '      ')
  const updatedFirstTarget = upsertBlockInContainer(
    firstTarget.text,
    'TargetOption',
    mutateTargetOption,
    `${targetIndent}  <TargetCommonOption>\n${targetIndent}  </TargetCommonOption>`,
    targetIndent,
  )

  const updatedXml = stripLeadingBom(
    `${ctx.xmlText.slice(0, firstTarget.start)}${updatedFirstTarget}${ctx.xmlText.slice(firstTarget.end)}`,
  )

  const backupPath = await createBackupFile(ctx.projectDir, ctx.project, ctx.xmlBuffer, backup)
  await writeFile(ctx.project, updatedXml, 'utf8')

  const extracted = extractTargetOptionsFromXml(updatedXml)
  return {
    ok: true,
    project: ctx.project,
    ...extracted,
    backup: backupPath,
  }
}
