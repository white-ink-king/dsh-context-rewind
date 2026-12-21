import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { atomicWriteJson, readJsonFile } from './util.js'

export const DEFAULT_KEY_ENV = 'DSH_CONTEXT_REWIND_KEY'
export const BLOB_MAGIC = Buffer.from('DSHRENC1', 'ascii')
const IV_BYTES = 12
const TAG_BYTES = 16
const SALT_BYTES = 16

function cryptoError(code, message, details = {}) {
  const error = new Error(message)
  error.code = code
  error.details = details
  return error
}

/**
 * Encrypts content-addressed blobs with AES-256-GCM when a passphrase is
 * present in the configured environment variable. The passphrase itself is
 * never persisted, logged, or included in errors; only a random per-store salt
 * and the encrypted bytes touch disk.
 */
export class BlobCipher {
  constructor({ keyEnv = DEFAULT_KEY_ENV, saltFile } = {}) {
    this.keyEnv = keyEnv
    this.saltFile = saltFile
    this.key = null
    this.passphrase = null
    this.warnMissingKey = false
  }

  get enabled() {
    return this.key !== null
  }

  async init() {
    const value = process.env[this.keyEnv]
    if (typeof value !== 'string' || value.length === 0) {
      this.key = null
      this.passphrase = null
      this.warnMissingKey = true
      return
    }
    this.passphrase = value
    let meta
    try {
      meta = await readJsonFile(this.saltFile, null)
    } catch {
      meta = null
    }
    let salt
    if (meta && typeof meta.salt === 'string') {
      salt = Buffer.from(meta.salt, 'base64')
    }
    if (!salt || salt.length < SALT_BYTES) {
      salt = randomBytes(SALT_BYTES)
      await fs.mkdir(path.dirname(this.saltFile), { recursive: true })
      await atomicWriteJson(this.saltFile, {
        version: 1,
        algorithm: 'aes-256-gcm',
        kdf: 'scrypt',
        salt: salt.toString('base64'),
      })
    }
    try {
      this.key = scryptSync(value, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
    } catch (error) {
      throw cryptoError('KEY_DERIVATION_FAILED', `could not derive the context-rewind encryption key from ${this.keyEnv}: ${error?.message ?? error}`)
    }
  }

  static isEncrypted(buffer) {
    return Buffer.isBuffer(buffer) && buffer.length >= BLOB_MAGIC.length && buffer.subarray(0, BLOB_MAGIC.length).equals(BLOB_MAGIC)
  }

  encrypt(buffer, sha256) {
    if (!this.enabled) return buffer
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    cipher.setAAD(Buffer.from(`dsh-context-rewind:blob:${sha256}`, 'utf8'))
    const ciphertext = Buffer.concat([cipher.update(buffer), cipher.final()])
    const tag = cipher.getAuthTag()
    return Buffer.concat([BLOB_MAGIC, iv, tag, ciphertext])
  }

  decrypt(buffer, sha256) {
    if (!BlobCipher.isEncrypted(buffer)) return buffer
    if (!this.enabled) {
      throw cryptoError(
        'ENCRYPTED_BLOB_KEY_MISSING',
        `this store contains encrypted blobs; set the ${this.keyEnv} environment variable to read them`,
        { keyEnv: this.keyEnv },
      )
    }
    const minimum = BLOB_MAGIC.length + IV_BYTES + TAG_BYTES
    if (buffer.length < minimum) {
      throw cryptoError('BLOB_DECRYPT_FAILED', 'encrypted blob is truncated', { blob: sha256 })
    }
    try {
      const iv = buffer.subarray(BLOB_MAGIC.length, BLOB_MAGIC.length + IV_BYTES)
      const tag = buffer.subarray(BLOB_MAGIC.length + IV_BYTES, minimum)
      const ciphertext = buffer.subarray(minimum)
      const decipher = createDecipheriv('aes-256-gcm', this.key, iv)
      decipher.setAAD(Buffer.from(`dsh-context-rewind:blob:${sha256}`, 'utf8'))
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(ciphertext), decipher.final()])
    } catch {
      throw cryptoError(
        'BLOB_DECRYPT_FAILED',
        `could not decrypt blob ${sha256}; the ${this.keyEnv} key may be wrong or the store may be damaged`,
        { blob: sha256, keyEnv: this.keyEnv },
      )
    }
  }
}
