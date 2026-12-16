#!/usr/bin/env node
/**
 * Developer CLI to issue / inspect Fixpoint offline Ed25519 licenses.
 *
 * Examples:
 *   node tools/license-cli.mjs machine
 *   node tools/license-cli.mjs issue --machine FP-XXXX-XXXX-XXXX-XXXX --licensee "张三" --days 365
 *   node tools/license-cli.mjs verify --token FP1....
 */
import { createCipheriv, createDecipheriv, generateKeyPairSync, randomBytes, scryptSync } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { getMachineId, signLicense, verifyLicense } from '../keil-license.mjs'

const args = process.argv.slice(2)
const cmd = args[0] ?? 'help'

function flag(name, fallback = '') {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}

if (cmd === 'machine') {
  console.log(await getMachineId())
} else if (cmd === 'gen-keys') {
  const outPriv = resolve(flag('out', '.license-private.pem'))
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  writeFileSync(outPriv, privateKey, 'utf8')
  console.log(`Private key saved to: ${outPriv} (keep secret, never commit)\n`)
  console.log('Public key PEM (embed into keil-license.mjs):\n' + publicKey)
} else if (cmd === 'issue') {
  const keyPath = resolve(flag('key', '.license-private.pem'))
  const priv = readFileSync(keyPath, 'utf8')
  const machineId = flag('machine', '*')
  const licensee = flag('licensee', 'Licensed User')
  const plan = flag('plan', 'pro')
  const days = Number(flag('days', '0'))
  const expires = flag('expires', '')
  const expiresAt = expires || (days > 0 ? new Date(Date.now() + days * 86400_000).toISOString() : '')
  const token = signLicense({ machineId, licensee, plan, expiresAt }, priv)
  console.log(token)
} else if (cmd === 'verify') {
  const token = flag('token', '')
  const machineId = flag('machine', await getMachineId())
  console.log(JSON.stringify(verifyLicense(token, { machineId }), null, 2))
} else if (cmd === 'encrypt') {
  const src = resolve(flag('in', '.license-private.pem'))
  const dst = resolve(flag('out', `${src}.enc`))
  const pass = process.env.FP_PASSPHRASE || flag('pass', '')
  if (!pass) { console.error('Missing passphrase (FP_PASSPHRASE or --pass)'); process.exit(1) }
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = scryptSync(pass, salt, 32)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const plain = readFileSync(src)
  const enc = Buffer.concat([cipher.update(plain), cipher.final()])
  const payload = { v: 1, kdf: 'scrypt', alg: 'aes-256-gcm', salt: salt.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: enc.toString('base64') }
  writeFileSync(dst, JSON.stringify(payload, null, 2) + '\n', 'utf8')
  console.log(`Encrypted -> ${dst}`)
} else if (cmd === 'decrypt') {
  const src = resolve(flag('in', '.license-private.pem.enc'))
  const dst = resolve(flag('out', '.license-private.pem'))
  const pass = process.env.FP_PASSPHRASE || flag('pass', '')
  if (!pass) { console.error('Missing passphrase (FP_PASSPHRASE or --pass)'); process.exit(1) }
  const p = JSON.parse(readFileSync(src, 'utf8'))
  const key = scryptSync(pass, Buffer.from(p.salt, 'base64'), 32)
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(p.iv, 'base64'))
  decipher.setAuthTag(Buffer.from(p.tag, 'base64'))
  const plain = Buffer.concat([decipher.update(Buffer.from(p.data, 'base64')), decipher.final()])
  writeFileSync(dst, plain)
  console.log(`Decrypted -> ${dst}`)
} else {
  console.log('Usage: node tools/license-cli.mjs <machine|gen-keys|issue|verify|encrypt|decrypt> [options]')
}
