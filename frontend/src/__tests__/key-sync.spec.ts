import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { AxiosResponse } from 'axios'

vi.mock('@/services/api', () => ({
  api: {
    get: vi.fn<(url: string) => Promise<unknown>>(),
    post: vi.fn<(url: string, data?: unknown) => Promise<unknown>>(),
    put: vi.fn<(url: string, data?: unknown) => Promise<unknown>>(),
  },
  default: {
    setAuthToken: vi.fn<(token: string) => void>(),
    clearAuthToken: vi.fn<() => void>(),
  },
}))

vi.mock('@/lib/auth-storage', () => ({
  getSessionItem: vi.fn<(key: string) => string | null>(() => null),
  setSessionItem: vi.fn<(key: string, value: string) => void>(),
  removeSessionItem: vi.fn<(key: string) => void>(),
  clearSession: vi.fn<() => void>(),
  removePendingInviteToken: vi.fn<() => void>(),
  setStaySignedIn: vi.fn<(value: boolean) => void>(),
}))

const sharedDek = vi.hoisted(() => ({ key: null as CryptoKey | null }))

vi.mock('@/crypto/keychain', () => ({
  unwrapDEK: vi.fn<(wrapped: string, kek: CryptoKey) => Promise<CryptoKey>>(
    async () => sharedDek.key!,
  ),
  unwrapPrivateKey: vi.fn<(wrapped: string, kek: CryptoKey) => Promise<CryptoKey>>(
    async () => ({ type: 'private' }) as unknown as CryptoKey,
  ),
  rewrapSharedDEK: vi.fn<
    (shared: string, privateKey: CryptoKey, kek: CryptoKey) => Promise<string>
  >(async (shared: string) => `kek(${shared})`),
  importPublicKey: vi.fn<(jwk: string) => Promise<CryptoKey>>(
    async () => ({ type: 'public' }) as unknown as CryptoKey,
  ),
  rewrapDEKForPublicKey: vi.fn<
    (wrapped: string, kek: CryptoKey, publicKey: CryptoKey) => Promise<string>
  >(async (wrapped: string) => `rsa(${wrapped})`),
}))

vi.mock('@/lib/cache/decrypted-cache', () => ({
  clearDecryptedCache: vi.fn<() => void>(),
  setDecryptedCacheUser: vi.fn<(userId: number | null) => void>(),
}))

vi.mock('vue-sonner', () => ({
  toast: { success: vi.fn<(message: string) => void>(), error: vi.fn<(message: string) => void>() },
}))

import { api } from '@/services/api'
import { toast } from 'vue-sonner'
import { useAuthStore } from '@/stores/auth'
import { syncEncryptionKeys } from '@/services/key-sync'
import { invalidatePendingGrants } from '@/services/pending-grants'
import { importPublicKey, rewrapDEKForPublicKey, unwrapPrivateKey } from '@/crypto/keychain'
import { encryptString } from '@/crypto/encrypt'
import type { EncryptionKey } from '@/types/auth'

function ok<T>(data: T): AxiosResponse<T> {
  return { data, status: 200, statusText: 'OK', headers: {}, config: {} as never }
}

function respondWith(keys: EncryptionKey[], grants: unknown[] = []) {
  vi.mocked(api.get).mockImplementation(async (url: string) => {
    if (url === '/encryption-keys') return ok({ data: keys })
    if (url === '/encryption-keys/pending-grants') return ok({ data: grants })
    throw new Error(`unexpected GET ${url}`)
  })
}

function signIn() {
  const store = useAuthStore()
  store.user = {
    id: 1,
    email: 'ana@example.com',
    display_name: 'Ana',
    master_key_salt: 'salt',
    public_key: 'jwk',
    encrypted_private_key: 'wrapped-private',
  }
  store.kek = { type: 'secret' } as unknown as CryptoKey
  return store
}

describe('syncEncryptionKeys', () => {
  beforeEach(() => {
    invalidatePendingGrants()
    setActivePinia(createPinia())
    vi.mocked(api.get).mockReset()
    vi.mocked(api.post).mockReset()
    vi.mocked(api.post).mockResolvedValue(ok({}))
    vi.mocked(toast.success).mockReset()
    vi.mocked(rewrapDEKForPublicKey).mockClear()
    vi.mocked(importPublicKey).mockClear()
    vi.mocked(api.put).mockReset()
    vi.mocked(api.put).mockResolvedValue(ok({ data: { updated: 1 } }))
  })

  it('does nothing without a KEK', async () => {
    useAuthStore()
    await syncEncryptionKeys()
    expect(api.get).not.toHaveBeenCalled()
  })

  it('re-wraps keys shared with this user and uploads them', async () => {
    const store = signIn()
    sharedDek.key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
      'encrypt',
      'decrypt',
    ])
    const sealedName = await encryptString('Ivy', sharedDek.key)
    respondWith([
      {
        child_id: 1,
        name_enc: null,
        iv_name: null,
        encrypted_dek: 'own',
        wrap_type: 'kek',
        key_version: 1,
      },
      {
        child_id: 2,
        name_enc: sealedName.encrypted,
        iv_name: sealedName.iv,
        encrypted_dek: 'shared',
        wrap_type: 'public_key',
        key_version: 1,
      },
    ])

    await syncEncryptionKeys()

    expect(api.post).toHaveBeenCalledWith('/encryption-keys', {
      child_id: 2,
      wrapped_dek: 'kek(shared)',
    })
    expect(store.encryptionKeys.find((key) => key.child_id === 2)).toMatchObject({
      encrypted_dek: 'kek(shared)',
      wrap_type: 'kek',
    })
    expect(toast.success).toHaveBeenCalledWith('You can now see photos of Ivy.', expect.anything())
  })

  it('shares nothing with a new member while still re-wrapping own shared keys', async () => {
    const store = signIn()
    respondWith(
      [
        {
          child_id: 1,
          name_enc: null,
          iv_name: null,
          encrypted_dek: 'own',
          wrap_type: 'kek',
          key_version: 1,
        },
        {
          child_id: 2,
          name_enc: null,
          iv_name: null,
          encrypted_dek: 'shared',
          wrap_type: 'public_key',
          key_version: 1,
        },
      ],
      [{ child_id: 1, user_id: 9, display_name: 'Ben', public_key: 'member-jwk' }],
    )

    await syncEncryptionKeys()

    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.post).toHaveBeenCalledWith('/encryption-keys', {
      child_id: 2,
      wrapped_dek: 'kek(shared)',
    })
    expect(api.post).not.toHaveBeenCalledWith(
      '/encryption-keys/wrap-for-invitee',
      expect.anything(),
    )
    expect(rewrapDEKForPublicKey).not.toHaveBeenCalled()
    expect(importPublicKey).not.toHaveBeenCalled()
    expect(store.encryptionKeys.find((key) => key.child_id === 2)?.wrap_type).toBe('kek')
  })

  it('does not throw when fetching keys fails', async () => {
    signIn()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(api.get).mockRejectedValue(new Error('offline'))

    await expect(syncEncryptionKeys()).resolves.toBeUndefined()
  })

  it('runs one sync at a time', async () => {
    signIn()
    respondWith([])

    await Promise.all([syncEncryptionKeys(), syncEncryptionKeys()])

    expect(
      vi.mocked(api.get).mock.calls.filter(([url]) => url === '/encryption-keys'),
    ).toHaveLength(1)
  })

  describe('recovery copies', () => {
    function ownKey(childId: number, hasRecoveryCopy: boolean | undefined): EncryptionKey {
      return {
        child_id: childId,
        name_enc: null,
        iv_name: null,
        encrypted_dek: `own-${childId}`,
        wrap_type: 'kek',
        key_version: 1,
        has_recovery_copy: hasRecoveryCopy,
      }
    }

    /** Gives the signed-in user a real key pair, so the own-key check can pass. */
    async function signInWithKeyPair() {
      const store = signIn()
      const keyPair = await crypto.subtle.generateKey(
        {
          name: 'RSA-OAEP',
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: 'SHA-256',
        },
        true,
        ['wrapKey', 'unwrapKey'],
      )
      store.user!.public_key = JSON.stringify(
        await crypto.subtle.exportKey('jwk', keyPair.publicKey),
      )
      vi.mocked(unwrapPrivateKey).mockResolvedValue(keyPair.privateKey)
      return store
    }

    it('wraps own keys without a copy with the own public key and sends them in one request', async () => {
      const store = await signInWithKeyPair()
      respondWith([ownKey(1, false), ownKey(2, true), ownKey(3, false)])

      await syncEncryptionKeys()

      expect(importPublicKey).toHaveBeenCalledWith(store.user!.public_key)
      expect(api.put).toHaveBeenCalledTimes(1)
      expect(api.put).toHaveBeenCalledWith('/encryption-keys/recovery-copies', {
        keys: [
          { child_id: 1, key_version: 1, recovery_dek: 'rsa(own-1)' },
          { child_id: 3, key_version: 1, recovery_dek: 'rsa(own-3)' },
        ],
      })
      expect(store.encryptionKeys.map((key) => key.has_recovery_copy)).toEqual([true, true, true])
      // Nothing is shared with anyone: no other endpoint is written to.
      expect(api.post).not.toHaveBeenCalled()
    })

    it('sends nothing when every key has a copy or the cache predates copies', async () => {
      await signInWithKeyPair()
      respondWith([ownKey(1, true), ownKey(2, undefined)])

      await syncEncryptionKeys()

      expect(api.put).not.toHaveBeenCalled()
      expect(rewrapDEKForPublicKey).not.toHaveBeenCalled()
    })

    it('makes a copy of a shared key once it is accepted', async () => {
      await signInWithKeyPair()
      respondWith([
        { ...ownKey(2, false), encrypted_dek: 'shared', wrap_type: 'public_key' },
      ])

      await syncEncryptionKeys()

      expect(api.put).toHaveBeenCalledWith('/encryption-keys/recovery-copies', {
        keys: [{ child_id: 2, key_version: 1, recovery_dek: 'rsa(kek(shared))' }],
      })
    })

    it('refuses to wrap with a public key that is not the user\'s own', async () => {
      const store = await signInWithKeyPair()
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const stranger = await crypto.subtle.generateKey(
        {
          name: 'RSA-OAEP',
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: 'SHA-256',
        },
        true,
        ['wrapKey', 'unwrapKey'],
      )
      store.user!.public_key = JSON.stringify(
        await crypto.subtle.exportKey('jwk', stranger.publicKey),
      )
      respondWith([ownKey(1, false)])

      await syncEncryptionKeys()

      expect(rewrapDEKForPublicKey).not.toHaveBeenCalled()
      expect(api.put).not.toHaveBeenCalled()
    })

    it('never throws when saving copies fails', async () => {
      await signInWithKeyPair()
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      vi.mocked(api.put).mockRejectedValue(new Error('offline'))
      respondWith([ownKey(1, false)])

      await expect(syncEncryptionKeys()).resolves.toBeUndefined()
    })
  })
})
