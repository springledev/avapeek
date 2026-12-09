/**
 * Share-link key <-> URL fragment. The fragment (`#k=...`) is never sent to the server,
 * so the link key stays in the browser. Lives outside `@/crypto` (read-only) and only
 * wraps Web Crypto raw import/export.
 */

const KEY_BYTES = 32
const FRAGMENT_PARAM = 'k'

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/')
  try {
    const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4))
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return bytes
  } catch {
    return null
  }
}

/** base64url (no padding) of the raw AES key. The key must be extractable. */
export async function exportKeyToFragment(key: CryptoKey): Promise<string> {
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key))
  try {
    return toBase64Url(raw)
  } finally {
    raw.fill(0)
  }
}

/**
 * Parses `#k=<base64url>` (a leading `#` is optional) into a non-extractable AES-GCM
 * key usable only for decryption. Returns null for a missing or malformed key.
 */
export async function importKeyFromFragment(hash: string): Promise<CryptoKey | null> {
  const encoded = new URLSearchParams(hash.replace(/^#/, '')).get(FRAGMENT_PARAM)
  if (!encoded) return null
  const raw = fromBase64Url(encoded)
  if (!raw || raw.length !== KEY_BYTES) return null
  try {
    return await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['decrypt'])
  } catch {
    return null
  } finally {
    raw.fill(0)
  }
}
