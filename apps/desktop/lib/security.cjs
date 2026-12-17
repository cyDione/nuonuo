// Security helpers for the thin Electron desktop client.
// Kept pure & side-effect free (no Electron import) so unit tests can import and verify directly.
const { existsSync, realpathSync, statSync } = require('node:fs')
const path = require('node:path')

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['https:', 'http:', 'mailto:'])
const EXECUTABLE_BUNDLE_RE = /\.(app|pkg|bundle|prefpane|framework|action|workflow|command|tool)$/i

function isSafeExternalUrl(raw) {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)
  } catch {
    return false
  }
}

function isSafeRevealDir(target) {
  if (typeof target !== 'string' || !target || !path.isAbsolute(target)) return false
  if (EXECUTABLE_BUNDLE_RE.test(target.replace(/[\\/]+$/, ''))) return false
  if (!existsSync(target)) return false
  try {
    const real = realpathSync(target)
    if (EXECUTABLE_BUNDLE_RE.test(real.replace(/[\\/]+$/, ''))) return false
    return statSync(real).isDirectory()
  } catch {
    return false
  }
}

module.exports = { isSafeExternalUrl, isSafeRevealDir }
