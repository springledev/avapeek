import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { AxiosResponse } from 'axios'

vi.mock('@/services/api', () => ({
  api: {
    put: vi.fn<(url: string, data?: unknown) => Promise<unknown>>(),
    delete: vi.fn<(url: string, config?: unknown) => Promise<unknown>>(),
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

vi.mock('@/lib/cache/decrypted-cache', () => ({
  clearDecryptedCache: vi.fn<() => void>(),
  setDecryptedCacheUser: vi.fn<(userId: number | null) => void>(),
}))

vi.mock('@/services/key-sync', () => ({
  syncEncryptionKeys: vi.fn<() => Promise<void>>(async () => undefined),
}))

// A random AES key stands in for the slow PBKDF2 derivation; one key per password.
const keks = vi.hoisted(() => new Map<string, CryptoKey>())
vi.mock('@/crypto/auth-hash', () => ({
  deriveKekAndAuthHash: vi.fn<
    (password: string, salt: string) => Promise<{ kek: CryptoKey; authHash: string }>
  >(async (password: string) => ({ kek: keks.get(password)!, authHash: `auth-hash-of-${password}` })),
}))

import { api } from '@/services/api'
import { syncEncryptionKeys } from '@/services/key-sync'
import { useAuthStore, WrongPasswordError } from '@/stores/auth'
import { generateKeyPair, unwrapPrivateKey, wrapPrivateKey } from '@/crypto/keychain'
import { deriveRecoveryKeys } from '@/crypto/recovery'
import type { User } from '@/types/auth'

function ok<T>(data: T): AxiosResponse<T> {
  return { data, status: 200, statusText: 'OK', headers: {}, config: {} as never }
}

async function aesKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['wrapKey', 'unwrapKey'])
}

async function signIn(): Promise<User> {
  keks.set('right', await aesKey())
  keks.set('wrong', await aesKey())
  const keyPair = await generateKeyPair()
  const user: User = {
    id: 1,
    email: 'ana@example.com',
    display_name: 'Ana',
    master_key_salt: 'salt',
    public_key: 'pub',
    encrypted_private_key: await wrapPrivateKey(keyPair.privateKey, keks.get('right')!),
    has_recovery_key: false,
  }
  useAuthStore().user = user
  return user
}

describe('recovery key store actions', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.mocked(api.put).mockReset()
    vi.mocked(api.delete).mockReset()
    vi.mocked(syncEncryptionKeys).mockClear()
  })

  it('creates a key that opens the private key, saves it and returns it', async () => {
    const user = await signIn()
    vi.mocked(api.put).mockResolvedValue(ok({ user: { ...user, has_recovery_key: true } }))
    const store = useAuthStore()

    const recoveryKey = await store.createRecoveryKey('right')

    expect(recoveryKey).toMatch(/^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/)
    const [url, body] = vi.mocked(api.put).mock.calls[0]! as [string, Record<string, string>]
    expect(url).toBe('/user/recovery-key')
    const { wrappingKey, verifier } = await deriveRecoveryKeys(recoveryKey)
    expect(body.current_auth_hash).toBe('auth-hash-of-right')
    expect(body.recovery_verifier).toBe(verifier)
    await expect(
      unwrapPrivateKey(body.recovery_wrapped_private_key!, wrappingKey),
    ).resolves.toBeDefined()
    expect(JSON.stringify(body)).not.toContain(recoveryKey)
    expect(store.user?.has_recovery_key).toBe(true)
    expect(syncEncryptionKeys).toHaveBeenCalled()
  })

  it('stops with WrongPasswordError before sending anything', async () => {
    await signIn()

    await expect(useAuthStore().createRecoveryKey('wrong')).rejects.toBeInstanceOf(
      WrongPasswordError,
    )
    expect(api.put).not.toHaveBeenCalled()
  })

  it('removes the key with a password proof', async () => {
    const user = await signIn()
    vi.mocked(api.delete).mockResolvedValue(ok({ user: { ...user, has_recovery_key: false } }))

    await useAuthStore().removeRecoveryKey('right')

    expect(api.delete).toHaveBeenCalledWith('/user/recovery-key', {
      data: { current_auth_hash: 'auth-hash-of-right' },
    })
  })
})
