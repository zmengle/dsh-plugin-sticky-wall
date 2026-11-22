/**
 * 便签墙 · 加密（1.10.0）
 *
 * 设计取舍：
 *   - 只做「口令模式」：密钥由用户口令经 scrypt 派生，不落盘、不上传；跨机靠同一口令解密。
 *   - AES-256-GCM：认证加密，口令错/文件被改都会在 final() 抛错，不会解出半截明文。
 *   - 每个信封带自己的 salt / iv / kdf 参数：换机、换口令、以后调参数都不用改格式。
 *   - AAD 绑定格式与版本，防止把明文头换掉（比如把整体替换成另一份数据）。
 *
 * 这里刻意不缓存密钥——缓存与「什么时候清」交给 index.js（锁定态要清干净）。
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'

export const AAD = Buffer.from('dsh-sticky-wall|2', 'utf8')

/** scrypt 参数：实测 N=32768 + maxmem 64MB 约 56ms；不写 maxmem 会被默认 32MB 顶掉。 */
export const KDF_DEFAULTS = Object.freeze({ N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })

/** 派生 32 字节密钥。口令先做 NFKC，避免同一个口令在不同输入法下派生出不同密钥。 */
export function deriveKey(passphrase, salt, params = KDF_DEFAULTS) {
  const N = Number(params?.N) || KDF_DEFAULTS.N
  const r = Number(params?.r) || KDF_DEFAULTS.r
  const p = Number(params?.p) || KDF_DEFAULTS.p
  const maxmem = Math.max(Number(params?.maxmem) || KDF_DEFAULTS.maxmem, 128 * N * r * 2)
  return scryptSync(String(passphrase).normalize('NFKC'), salt, 32, { N, r, p, maxmem })
}

/** 生成 16 字节 salt（base64）。 */
export function newSalt() {
  return randomBytes(16).toString('base64')
}

/** 生成 12 字节 GCM iv（base64）。 */
function newIv() {
  return randomBytes(12).toString('base64')
}

/** 判断一个解析后的 JSON 是不是加密信封。 */
export function isEncryptedEnvelope(value) {
  return value !== null && typeof value === 'object' && value.encrypted === true
    && typeof value.payload === 'string' && value.crypto !== null && typeof value.crypto === 'object'
}

/**
 * 加密便签数组，返回可落盘的信封。
 * `key` 可以传已派生好的密钥（同一口令连续保存时避免反复 scrypt）；不传就现场派生。
 * @param {{ notes: Array, deviceId: string, passphrase?: string, key?: Buffer,
 *           salt: string, kdfParams?: object, savedAt?: string }} input
 */
export function encryptVault(input) {
  const { notes, deviceId = '', passphrase = '', key, salt } = input
  if (typeof salt !== 'string' || salt === '') throw new Error('加密缺少 salt')
  const kdfParams = {
    N: Number(input.kdfParams?.N) || KDF_DEFAULTS.N,
    r: Number(input.kdfParams?.r) || KDF_DEFAULTS.r,
    p: Number(input.kdfParams?.p) || KDF_DEFAULTS.p,
    maxmem: Number(input.kdfParams?.maxmem) || KDF_DEFAULTS.maxmem,
  }
  const material = key ?? deriveKey(passphrase, Buffer.from(salt, 'base64'), kdfParams)
  const savedAt = typeof input.savedAt === 'string' ? input.savedAt : new Date().toISOString()
  const plaintext = JSON.stringify({ version: 2, savedAt, deviceId, notes })
  const iv = newIv()
  const cipher = createCipheriv('aes-256-gcm', material, Buffer.from(iv, 'base64'))
  cipher.setAAD(AAD)
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return {
    format: 'dsh-sticky-wall',
    version: 2,
    encrypted: true,
    savedAt,
    deviceId,
    crypto: {
      alg: 'aes-256-gcm',
      kdf: 'scrypt',
      kdfParams: { ...kdfParams, salt },
      iv,
      tag: cipher.getAuthTag().toString('base64'),
    },
    payload: ciphertext.toString('base64'),
  }
}

/**
 * 解密信封。口令错 / 文件被改会抛 `E_BAD_PASSPHRASE`，调用方据此提示，不要清数据。
 * @param {object} envelope
 * @param {string} passphrase
 * @returns {{ notes: Array, savedAt: string, deviceId: string, key: Buffer, salt: string }}
 */
export function decryptVault(envelope, passphrase) {
  if (!isEncryptedEnvelope(envelope)) {
    throw Object.assign(new Error('不是加密信封'), { code: 'E_BAD_ENVELOPE' })
  }
  const crypto = envelope.crypto
  if (crypto.alg !== 'aes-256-gcm') throw Object.assign(new Error('不支持的加密算法：' + String(crypto.alg)), { code: 'E_BAD_ENVELOPE' })
  const kdfParams = crypto.kdfParams ?? {}
  const salt = kdfParams.salt
  if (typeof salt !== 'string' || salt === '') throw Object.assign(new Error('信封缺少 salt'), { code: 'E_BAD_ENVELOPE' })
  let key
  try {
    key = deriveKey(passphrase, Buffer.from(salt, 'base64'), kdfParams)
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(String(crypto.iv || ''), 'base64'))
    decipher.setAAD(AAD)
    decipher.setAuthTag(Buffer.from(String(crypto.tag || ''), 'base64'))
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(String(envelope.payload || ''), 'base64')),
      decipher.final(),
    ]).toString('utf8')
    const body = JSON.parse(plaintext)
    if (!Array.isArray(body?.notes)) throw new Error('解密后的数据缺少 notes')
    return {
      notes: body.notes,
      savedAt: typeof body.savedAt === 'string' ? body.savedAt : envelope.savedAt,
      deviceId: typeof body.deviceId === 'string' ? body.deviceId : '',
      key,
      salt,
    }
  } catch (error) {
    if (error?.code === 'E_BAD_ENVELOPE') throw error
    throw Object.assign(new Error('口令不对，或文件已损坏'), { code: 'E_BAD_PASSPHRASE', cause: error })
  }
}
