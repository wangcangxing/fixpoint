/**
 * Offline Ed25519 license verification & machine-ID binding for Fixpoint.
 * Zero external dependencies — uses Node's built-in `node:crypto` Ed25519.
 *
 * Token format: `FP1.<base64url(payloadJSON)>.<base64url(ed25519Signature)>`
 */
import { createHash, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, networkInterfaces } from 'node:os'
import { dirname } from 'node:path'

export const PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA/F20nsglM0hATQF7MQGIZWH6aWXt/Sjg4rBxKAzk/Cg=
-----END PUBLIC KEY-----`

let cachedMachineId = ''

function execFileText(cmd, args, timeoutMs = 2000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      resolve(err ? '' : String(stdout || ''))
    })
  })
}

/**
 * Derive a stable, human-readable machine code (`FP-XXXX-XXXX-XXXX-XXXX`).
 * On Windows, reads `MachineGuid` from HKLM Cryptography; falls back to
 * hostname + non-internal MAC addresses when registry is unavailable.
 */
export async function getMachineId() {
  if (cachedMachineId) return cachedMachineId
  let raw = ''
  if (process.platform === 'win32') {
    const out = await execFileText('reg.exe', [
      'query',
      'HKLM\\SOFTWARE\\Microsoft\\Cryptography',
      '/v',
      'MachineGuid',
    ])
    const m = out.match(/MachineGuid\s+REG_SZ\s+([^\r\n]+)/i)
    if (m) raw = m[1].trim()
  }
  if (!raw) {
    const macs = Object.values(networkInterfaces())
      .flat()
      .filter((iface) => iface && !iface.internal && iface.mac && iface.mac !== '00:00:00:00:00:00')
      .map((iface) => iface.mac)
      .sort()
      .join(',')
    raw = `${hostname()}|${process.arch}|${macs || 'fallback'}`
  }
  const hex = createHash('sha256').update(`fixpoint-v1:${raw}`).digest('hex').toUpperCase()
  cachedMachineId = `FP-${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`
  return cachedMachineId
}

/** Sign a license payload with an Ed25519 private key PEM. */
export function signLicense(payload, privateKeyPem) {
  const clean = {
    v: 1,
    machineId: String(payload?.machineId ?? '').trim() || '*',
    licensee: String(payload?.licensee ?? '').trim() || 'Licensed User',
    plan: String(payload?.plan ?? 'pro').trim() || 'pro',
    issuedAt: String(payload?.issuedAt ?? new Date().toISOString()),
    expiresAt: String(payload?.expiresAt ?? '').trim(),
  }
  const body = Buffer.from(JSON.stringify(clean), 'utf8').toString('base64url')
  const sig = cryptoSign(null, Buffer.from(`FP1.${body}`, 'utf8'), privateKeyPem).toString('base64url')
  return `FP1.${body}.${sig}`
}

/** Verify an offline license token against Ed25519 public key, machineId & expiry. */
export function verifyLicense(token, { machineId = '', publicKeyPem = process.env.FIXPOINT_LICENSE_PUBKEY || PUBLIC_KEY_PEM, now = Date.now() } = {}) {
  const raw = String(token ?? '').trim()
  if (!raw) return { valid: false, status: 'unlicensed', error: '' }

  const parts = raw.split('.')
  if (parts.length !== 3 || parts[0] !== 'FP1' || !parts[1] || !parts[2]) {
    return { valid: false, status: 'invalid', error: '授权码格式无效' }
  }

  let payload
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch {
    return { valid: false, status: 'invalid', error: '授权载荷损坏' }
  }
  if (!payload || typeof payload !== 'object' || payload.v !== 1) {
    return { valid: false, status: 'invalid', error: '不支持的授权版本' }
  }

  let sigOk = false
  try {
    const sigBuf = Buffer.from(parts[2], 'base64url')
    sigOk = cryptoVerify(null, Buffer.from(`FP1.${parts[1]}`, 'utf8'), publicKeyPem, sigBuf)
  } catch {
    sigOk = false
  }
  if (!sigOk) {
    return { valid: false, status: 'invalid', error: '授权签名校验失败' }
  }

  const bound = String(payload.machineId ?? '').trim()
  if (bound !== '*' && machineId && bound.toUpperCase() !== String(machineId).trim().toUpperCase()) {
    return {
      valid: false,
      status: 'mismatch',
      machineId: bound,
      licensee: String(payload.licensee ?? ''),
      plan: String(payload.plan ?? ''),
      expiresAt: String(payload.expiresAt ?? ''),
      error: '授权码与当前设备码不匹配',
    }
  }

  const expiresAt = String(payload.expiresAt ?? '').trim()
  if (expiresAt) {
    const expMs = Date.parse(expiresAt)
    if (!Number.isFinite(expMs) || expMs < now) {
      return {
        valid: false,
        status: 'expired',
        machineId: bound,
        licensee: String(payload.licensee ?? ''),
        plan: String(payload.plan ?? ''),
        expiresAt,
        error: '授权已过期',
      }
    }
  }

  return {
    valid: true,
    status: 'valid',
    machineId: bound,
    licensee: String(payload.licensee ?? ''),
    plan: String(payload.plan ?? 'pro'),
    issuedAt: String(payload.issuedAt ?? ''),
    expiresAt,
    error: '',
  }
}

export async function readLicenseFile(filePath) {
  try {
    return (await readFile(filePath, 'utf8')).trim()
  } catch {
    return ''
  }
}

export async function writeLicenseFile(filePath, token) {
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, `${String(token ?? '').trim()}\n`, 'utf8')
}

export async function clearLicenseFile(filePath) {
  await rm(filePath, { force: true }).catch(() => {})
}
