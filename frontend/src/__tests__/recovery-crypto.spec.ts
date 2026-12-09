// @vitest-environment node
import { createHmac, hkdfSync } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import {
  deriveRecoveryKeys,
  generateRecoveryKey,
  InvalidRecoveryKeyError,
  normalizeRecoveryKey,
} from '@/crypto/recovery'
import {
  deriveKEK,
  generateDEK,
  generateKeyPair,
  generateSalt,
  rewrapDEKForPublicKey,
  rewrapSharedDEK,
  unwrapDEK,
  unwrapPrivateKey,
  wrapDEK,
  wrapPrivateKey,
} from '@/crypto/keychain'

const KEY_FORMAT = /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){7}$/

describe('recovery key', () => {
  it('is 8 groups of 4 Crockford base32 characters', () => {
    expect(generateRecoveryKey()).toMatch(KEY_FORMAT)
  })

  it('is different every time', () => {
    const keys = new Set(Array.from({ length: 50 }, () => generateRecoveryKey()))
    expect(keys.size).toBe(50)
  })

  it('normalizes case, spacing and confusable letters', () => {
    const key = generateRecoveryKey()
    const sloppy = ` ${key.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o').replace(/1/g, 'l')} `

    expect(normalizeRecoveryKey(sloppy)).toBe(key)
  })

  it('rejects input of the wrong length or with invalid characters', () => {
    const key = generateRecoveryKey()

    expect(() => normalizeRecoveryKey(key.slice(0, -1))).toThrow(InvalidRecoveryKeyError)
    expect(() => normalizeRecoveryKey(`${key}A`)).toThrow(InvalidRecoveryKeyError)
    expect(() => normalizeRecoveryKey(key.replace(/^./, 'U'))).toThrow(InvalidRecoveryKeyError)
    expect(() => normalizeRecoveryKey('')).toThrow(InvalidRecoveryKeyError)
  })
})

describe('deriveRecoveryKeys', () => {
  it('gives the same verifier for the same key however it is typed', async () => {
    const key = generateRecoveryKey()
    const a = await deriveRecoveryKeys(key)
    const b = await deriveRecoveryKeys(key.toLowerCase().replace(/-/g, ''))

    expect(a.verifier).toMatch(/^[0-9a-f]{64}$/)
    expect(b.verifier).toBe(a.verifier)
  })

  it('gives different verifiers for different keys', async () => {
    const a = await deriveRecoveryKeys(generateRecoveryKey())
    const b = await deriveRecoveryKeys(generateRecoveryKey())

    expect(a.verifier).not.toBe(b.verifier)
  })

  it('derives the verifier with HKDF-SHA256 and its own label', async () => {
    const key = generateRecoveryKey()
    const { verifier } = await deriveRecoveryKeys(key)

    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
    let bits = ''
    for (const char of key.replace(/-/g, '')) {
      bits += alphabet.indexOf(char).toString(2).padStart(5, '0')
    }
    const raw = Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)))
    const expected = Buffer.from(
      hkdfSync('sha256', raw, 'avapeek-recovery-v1', 'avapeek-recovery-verifier-v1', 32),
    ).toString('hex')

    expect(raw.length).toBe(20)
    expect(verifier).toBe(expected)
    // Not the auth-hash construction, so a verifier can never pass as an auth hash.
    expect(verifier).not.toBe(createHmac('sha256', raw).update('avapeek-auth-v1').digest('hex'))
  })

  it('keeps the wrapping key non-extractable', async () => {
    const { wrappingKey } = await deriveRecoveryKeys(generateRecoveryKey())

    expect(wrappingKey.extractable).toBe(false)
    expect(wrappingKey.usages.sort()).toEqual(['unwrapKey', 'wrapKey'])
  })

  it('rejects an invalid key', async () => {
    await expect(deriveRecoveryKeys('not a key')).rejects.toThrow(InvalidRecoveryKeyError)
  })
})

describe('full recovery round trip with existing keychain helpers', () => {
  it('recovers album keys under a new password without the old one', async () => {
    const oldKek = await deriveKEK('old password here', generateSalt())
    const keyPair = await generateKeyPair()
    const dek = await generateDEK()
    const wrappedDek = await wrapDEK(dek, oldKek)
    const wrappedPrivateKey = await wrapPrivateKey(keyPair.privateKey, oldKek)

    // Setup, while signed in: wrap the private key with the recovery key, and keep a
    // copy of the album key wrapped with the user's own public key.
    const recoveryKey = generateRecoveryKey()
    const setup = await deriveRecoveryKeys(recoveryKey)
    const ownPrivateKey = await unwrapPrivateKey(wrappedPrivateKey, oldKek)
    const recoveryWrappedPrivateKey = await wrapPrivateKey(ownPrivateKey, setup.wrappingKey)
    const recoveryDek = await rewrapDEKForPublicKey(wrappedDek, oldKek, keyPair.publicKey)

    // Recovery: only the recovery key and a new password.
    const later = await deriveRecoveryKeys(recoveryKey)
    expect(later.verifier).toBe(setup.verifier)
    const privateKey = await unwrapPrivateKey(recoveryWrappedPrivateKey, later.wrappingKey)
    const newKek = await deriveKEK('brand new password', generateSalt())
    const newWrappedDek = await rewrapSharedDEK(recoveryDek, privateKey, newKek)
    await wrapPrivateKey(privateKey, newKek)

    const recovered = await unwrapDEK(newWrappedDek, newKek)
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      dek,
      new TextEncoder().encode('photo'),
    )
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, recovered, ciphertext)
    expect(new TextDecoder().decode(plaintext)).toBe('photo')
  })

  it('cannot unwrap the private key with a different recovery key', async () => {
    const keyPair = await generateKeyPair()
    const setup = await deriveRecoveryKeys(generateRecoveryKey())
    const wrapped = await wrapPrivateKey(keyPair.privateKey, setup.wrappingKey)
    const other = await deriveRecoveryKeys(generateRecoveryKey())

    await expect(unwrapPrivateKey(wrapped, other.wrappingKey)).rejects.toThrow(DOMException)
  })
})
