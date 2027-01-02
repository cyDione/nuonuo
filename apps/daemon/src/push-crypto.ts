/**
 * Push token cryptography and redaction helpers:
 * - HMAC-SHA256(pepper, token) is the only searchable index stored for a token.
 * - The token itself is stored as AES-256-GCM ciphertext with a fresh random 12-byte nonce and auth tag.
 * - Anything derived from Huawei responses or user-supplied notification text passes through redaction before it
 *   can reach logs, errors or SQLite.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'

export interface EncryptedPushToken {
  ciphertext: string
  nonce: string
  tag: string
}

export function tokenDigest(pepper: Buffer, token: string): string {
  return createHmac('sha256', pepper).update(token, 'utf8').digest('hex')
}

export function encryptPushToken(key: Buffer, token: string): EncryptedPushToken {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  const body = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
  return {
    ciphertext: body.toString('base64'),
    nonce: nonce.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  }
}

export function decryptPushToken(key: Buffer, encrypted: EncryptedPushToken): string {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(encrypted.nonce, 'base64'))
  decipher.setAuthTag(Buffer.from(encrypted.tag, 'base64'))
  const body = Buffer.concat([
    decipher.update(Buffer.from(encrypted.ciphertext, 'base64')),
    decipher.final(),
  ])
  return body.toString('utf8')
}

const SECRET_PATTERNS: readonly RegExp[] = [
  // nuonuo access / refresh / resource-ticket tokens
  /\b(?:nna|nnr|nnrt)_[A-Za-z0-9._~-]+/g,
  // JWT compact serialization (Huawei assertions or any bearer JWT)
  /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g,
  // PEM private keys (including escaped-newline forms)
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  // Well-known API key / token prefixes
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{10,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{10,}/g,
  /\bxox[a-z]-[A-Za-z0-9-]{10,}/gi,
  /\bAKIA[0-9A-Z]{12,}/g,
  // key=value / key: value / "key is value" assignments
  /\b(?:access_token|refresh_token|push_token|token|authorization|password|passwd|passcode|secret|api[_-]?key|private[_-]?key)\s*(?:[=:]|\bis\b)\s*[^\s&,;"']+/gi,
  // Chinese natural-language credentials: 密码是…, 口令：…, 密钥为…, 私钥=…, 令牌…, 验证码…
  /((?:密码|口令|密钥|私钥|令牌|验证码)\s*(?:是|为|叫|[:：=])?\s*)(?:"[^"]*"|'[^']*'|[^\s，。；;,]+)/g,
]

/** Removes known secret values (raw and URL-encoded) and common credential shapes from a text fragment. */
export function stripKnownSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue
    const variants = new Set<string>()
    try { variants.add(encodeURIComponent(secret)) } catch { /* lone surrogates */ }
    try { variants.add(encodeURI(secret)) } catch { /* lone surrogates */ }
    variants.add(secret)
    for (const variant of variants) {
      if (variant.length >= 4) out = out.split(variant).join('[REDACTED]')
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, group1) => (typeof group1 === 'string' ? `${group1}[REDACTED]` : '[REDACTED]'))
  }
  return out
}

/** Title/body text for a push notification: token/credential fragments removed, whitespace collapsed and bounded. */
export function sanitizePushText(text: string | undefined, secrets: readonly string[] = [], maxLength = 200): string {
  if (typeof text !== 'string') return ''
  const clean = stripKnownSecrets(text, secrets).replace(/\s+/g, ' ').trim()
  return clean.slice(0, maxLength)
}

/** A safe reason key (letters, digits, `_`, `-`, `.`, `:`) that never carries a token or raw Huawei message. */
export function sanitizeReasonKey(raw: unknown, secrets: readonly string[] = []): string | undefined {
  if (typeof raw !== 'string') return undefined
  const stripped = stripKnownSecrets(raw, secrets).trim()
  if (!stripped || stripped.includes('[REDACTED]')) return undefined
  const match = /^[A-Za-z0-9_.:-]{1,64}$/.exec(stripped)
  return match ? match[0] : undefined
}
