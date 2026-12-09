import { describe, it, expect } from 'vitest'
import { exportKeyToFragment, importKeyFromFragment } from '@/utils/fragmentKey'
import { generateDEK } from '@/crypto/keychain'

async function roundTrip(key: CryptoKey, imported: CryptoKey): Promise<boolean> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new Uint8Array([1, 2, 3]))
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, imported, ciphertext))
  return plain.join() === '1,2,3'
}

describe('fragmentKey share-link api', () => {
  it('exports a 32-byte key as unpadded base64url', async () => {
    const encoded = await exportKeyToFragment(await generateDEK())
    expect(encoded).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('imports `#k=` back into a non-extractable decrypt-only key that opens the same data', async () => {
    const key = await generateDEK()
    const imported = await importKeyFromFragment(`#k=${await exportKeyToFragment(key)}`)

    expect(imported).not.toBeNull()
    expect(imported!.extractable).toBe(false)
    expect(imported!.usages).toEqual(['decrypt'])
    expect(imported!.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 })
    expect(await roundTrip(key, imported!)).toBe(true)
  })

  it('accepts the fragment without a leading # and next to other parameters', async () => {
    const encoded = await exportKeyToFragment(await generateDEK())
    expect(await importKeyFromFragment(`k=${encoded}`)).not.toBeNull()
    expect(await importKeyFromFragment(`#x=1&k=${encoded}`)).not.toBeNull()
  })

  it('rejects missing, malformed and wrong-length keys', async () => {
    const encoded = await exportKeyToFragment(await generateDEK())
    for (const hash of ['', '#', '#k=', '#key=abc', `#k=${encoded.slice(0, 20)}`, `#k=${encoded}AA`, '#k=***', `#k=${encoded.replace(/./, '+')}`]) {
      expect(await importKeyFromFragment(hash)).toBeNull()
    }
  })
})
