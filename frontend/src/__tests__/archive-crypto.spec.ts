// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { deriveKEK, generateDEK, generateSalt, wrapDEK } from '@/crypto/keychain'
import { encryptBuffer, decryptBlob } from '@/crypto/encrypt'
import {
  WrongPassphraseError,
  openArchiveKey,
  sealArchiveKey,
  wrapArchiveKeyForUser,
} from '@/lib/archive/format'
import { unwrapDEK } from '@/crypto/keychain'

/** Real Web Crypto end to end: the same child DEK survives export under a passphrase and import. */
describe('archive key with real Web Crypto', () => {
  it('restores the same DEK for another user and rejects a wrong passphrase', async () => {
    const dek = await generateDEK()
    const exporterKek = await deriveKEK('exporter password', generateSalt())
    const importerKek = await deriveKEK('importer password', generateSalt())
    const photo = await encryptBuffer(new TextEncoder().encode('pixels').buffer as ArrayBuffer, dek)

    const seal = await sealArchiveKey({
      userWrappedDek: await wrapDEK(dek, exporterKek),
      userKek: exporterKek,
      dek,
      passphrase: 'a long archive passphrase',
    })
    await expect(openArchiveKey(seal, 'not the passphrase')).rejects.toBeInstanceOf(
      WrongPassphraseError,
    )

    const opened = await openArchiveKey(seal, 'a long archive passphrase')
    const importerWrapped = await wrapArchiveKeyForUser(seal, opened.archiveKek, importerKek)
    const restored = await unwrapDEK(importerWrapped, importerKek)

    const plain = await decryptBlob(photo.encrypted, restored, photo.iv)
    expect(new TextDecoder().decode(plain)).toBe('pixels')
  }, 20_000)
})
