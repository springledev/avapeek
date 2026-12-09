/**
 * Sharing a key through a URL `#fragment`. Browsers never send the fragment to the
 * server, so the key stays between the person who made the link and the one who opens it.
 *
 * Format: `#k=<base64url of the raw AES key>`. Reusable by any link that carries a key.
 */

const FRAGMENT_PARAM = 'k'
const REMEMBERED_PREFIX = 'fragment_key:'

/** URL-safe base64 without padding. */
export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Throws on input that is not base64url. */
export function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid base64url')
  const padded = value
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(value.length / 4) * 4, '=')
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** The raw key bytes as base64url, for putting in a link. The key must be extractable. */
export async function exportKeyToBase64Url(key: CryptoKey): Promise<string> {
  const raw = await crypto.subtle.exportKey('raw', key)
  return bytesToBase64Url(new Uint8Array(raw))
}

/** An AES-GCM key from its base64url raw bytes, or null when they are not a valid key. */
export async function importKeyFromBase64Url(value: string): Promise<CryptoKey | null> {
  try {
    const bytes = base64UrlToBytes(value)
    if (bytes.length !== 32) return null
    return await crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, ['decrypt'])
  } catch {
    return null
  }
}

/** `#k=<key>` ready to append to a URL. */
export function buildKeyFragment(base64UrlKey: string): string {
  return `#${FRAGMENT_PARAM}=${base64UrlKey}`
}

/** The base64url key from a hash such as `#k=abc`, or null when it is missing or malformed. */
export function parseKeyFragment(hash: string): string | null {
  const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash)
  const value = params.get(FRAGMENT_PARAM)
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) return null
  return value
}

/**
 * Keeps a link's key for the rest of this tab, so it survives a detour through sign-in or
 * registration that drops the fragment. Does nothing when the hash has no key.
 */
export function rememberKeyFragment(id: string, hash: string): void {
  const value = parseKeyFragment(hash)
  if (!value) return
  try {
    sessionStorage.setItem(REMEMBERED_PREFIX + id, value)
  } catch {
    // Storage unavailable: the key is only usable while the fragment is in the URL.
  }
}

/** The key for a link: from the current hash when present, else the one remembered for `id`. */
export function recallKeyFragment(id: string, hash = ''): string | null {
  const fromHash = parseKeyFragment(hash)
  if (fromHash) return fromHash
  try {
    return sessionStorage.getItem(REMEMBERED_PREFIX + id)
  } catch {
    return null
  }
}

export function forgetKeyFragment(id: string): void {
  try {
    sessionStorage.removeItem(REMEMBERED_PREFIX + id)
  } catch {
    // Nothing to forget.
  }
}

const CREATED_PREFIX = 'created_fragment_key:'

/**
 * Keeps the key of a link this browser created, so the link can be copied again later with
 * its fragment. The server never has the key; a link copied from another device has none.
 */
export function storeCreatedKey(id: string, base64UrlKey: string): void {
  try {
    localStorage.setItem(CREATED_PREFIX + id, base64UrlKey)
  } catch {
    // Storage unavailable: copied links will have no key.
  }
}

export function recallCreatedKey(id: string): string | null {
  try {
    return localStorage.getItem(CREATED_PREFIX + id)
  } catch {
    return null
  }
}

/** base64url (no padding) of the raw AES key, zeroing the raw bytes after. The key must be extractable. */
export async function exportKeyToFragment(key: CryptoKey): Promise<string> {
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key))
  try {
    return bytesToBase64Url(raw)
  } finally {
    raw.fill(0)
  }
}

/**
 * Parses `#k=<base64url>` (a leading `#` is optional) into a non-extractable AES-GCM
 * key usable only for decryption. Returns null for a missing or malformed key.
 */
export async function importKeyFromFragment(hash: string): Promise<CryptoKey | null> {
  const encoded = parseKeyFragment(hash)
  if (!encoded) return null
  let raw: Uint8Array<ArrayBuffer>
  try {
    raw = base64UrlToBytes(encoded)
  } catch {
    return null
  }
  try {
    if (raw.length !== 32) return null
    return await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['decrypt'])
  } catch {
    return null
  } finally {
    raw.fill(0)
  }
}
