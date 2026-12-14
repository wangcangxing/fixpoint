/** URL policy for links that leave the application window. */
const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

/**
 * Only ordinary web/mail links may reach the operating system. Reject file,
 * javascript, custom application protocols, malformed URLs and embedded
 * credentials before calling shell.openExternal.
 */
export function safeExternalUrl(raw) {
  try {
    const url = new URL(String(raw ?? ''))
    if (!EXTERNAL_PROTOCOLS.has(url.protocol)) return ''
    if (url.username || url.password) return ''
    return url.href
  } catch {
    return ''
  }
}
