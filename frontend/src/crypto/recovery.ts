/**
 * Account recovery key.
 *
 * A recovery key is 160 random bits the user writes down. It never reaches the server.
 * Two independent values are derived from it with HKDF-SHA256:
 *
 * - a wrapping key (AES-GCM, wrapKey/unwrapKey) that wraps the user's RSA private key.
 *   It has the same shape as the password KEK, so `wrapPrivateKey` / `unwrapPrivateKey`
 *   from `./keychain` take it as their key argument;
 * - a verifier (64 lowercase hex chars) the server stores a bcrypt hash of, so it can
 *   check that someone holds the key without being able to unwrap anything.
 *
 * The private key opens every album key the user holds, because each album key is also
 * kept wrapped with the user's own public key (`rewrapDEKForPublicKey`). The key pair does
 * not change on recovery, so co-members never need to re-share anything.
 *
 * The input is high entropy, so a fast KDF is enough: there is nothing to brute-force.
 */

/** Crockford base32: no I, L, O or U, so the key survives being read aloud or handwritten. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** 20 bytes = 160 bits = exactly 32 base32 characters. */
const RECOVERY_KEY_BYTES = 20
const RECOVERY_KEY_CHARS = 32
const GROUP_SIZE = 4

const HKDF_SALT = new TextEncoder().encode('avapeek-recovery-v1')
const WRAP_INFO = new TextEncoder().encode('avapeek-recovery-wrap-v1')
const VERIFIER_INFO = new TextEncoder().encode('avapeek-recovery-verifier-v1')

/** Thrown when typed text can't be a recovery key (wrong length or characters). */
export class InvalidRecoveryKeyError extends Error {
  constructor() {
    super('That doesn’t look like a recovery key. Check it and try again.')
    this.name = 'InvalidRecoveryKeyError'
  }
}

function encodeBase32(bytes: Uint8Array): string {
  let bits = 0
  let value = 0
  let output = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      output += ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) {
    output += ALPHABET[(value << (5 - bits)) & 31]
  }
  return output
}

function decodeBase32(text: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(Math.floor((text.length * 5) / 8))
  let bits = 0
  let value = 0
  let index = 0
  for (const char of text) {
    const digit = ALPHABET.indexOf(char)
    if (digit === -1) {
      throw new InvalidRecoveryKeyError()
    }
    value = (value << 5) | digit
    bits += 5
    if (bits >= 8) {
      bytes[index++] = (value >>> (bits - 8)) & 255
      bits -= 8
    }
  }
  return bytes
}

/** Groups a 32-character key as XXXX-XXXX-…, the form shown to the user. */
function formatRecoveryKey(compact: string): string {
  return compact.match(new RegExp(`.{1,${GROUP_SIZE}}`, 'g'))!.join('-')
}

/**
 * Normalizes typed input: case, spaces and dashes don't matter, and the letters people
 * confuse with digits (O, I, L) are read as 0 and 1, as Crockford base32 specifies.
 *
 * @throws InvalidRecoveryKeyError when the result is not 32 valid characters
 */
export function normalizeRecoveryKey(input: string): string {
  const compact = input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')

  if (compact.length !== RECOVERY_KEY_CHARS || [...compact].some((c) => !ALPHABET.includes(c))) {
    throw new InvalidRecoveryKeyError()
  }

  return formatRecoveryKey(compact)
}

/** Generates a new recovery key, formatted for display (8 groups of 4 characters). */
export function generateRecoveryKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(RECOVERY_KEY_BYTES))
  try {
    return formatRecoveryKey(encodeBase32(bytes))
  } finally {
    bytes.fill(0)
  }
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Derives the wrapping key and the server verifier from a recovery key.
 *
 * @param recoveryKey - The key as shown or typed; it is normalized first.
 * @throws InvalidRecoveryKeyError when the input can't be a recovery key
 */
export async function deriveRecoveryKeys(
  recoveryKey: string,
): Promise<{ wrappingKey: CryptoKey; verifier: string }> {
  const raw = decodeBase32(normalizeRecoveryKey(recoveryKey).replace(/-/g, ''))

  try {
    const material = await crypto.subtle.importKey('raw', raw, 'HKDF', false, [
      'deriveKey',
      'deriveBits',
    ])

    const wrappingKey = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: WRAP_INFO },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['wrapKey', 'unwrapKey'],
    )

    const verifierBits = await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: VERIFIER_INFO },
      material,
      256,
    )

    return { wrappingKey, verifier: bytesToHex(new Uint8Array(verifierBits)) }
  } finally {
    raw.fill(0)
  }
}
