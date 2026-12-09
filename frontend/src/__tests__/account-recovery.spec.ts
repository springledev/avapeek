import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AxiosResponse } from 'axios'

vi.mock('@/services/api', () => ({
  api: {
    post: vi.fn<(url: string, data?: unknown) => Promise<unknown>>(),
  },
}))

// PBKDF2 at 600k iterations is slow; a random AES key stands in for the password KEK.
const derived = vi.hoisted(() => ({ kek: null as CryptoKey | null }))
vi.mock('@/crypto/auth-hash', () => ({
  deriveKekAndAuthHash: vi.fn<
    (password: string, salt: string) => Promise<{ kek: CryptoKey; authHash: string }>
  >(async (password: string) => ({ kek: derived.kek!, authHash: `auth-hash-of-${password}` })),
}))

import { api } from '@/services/api'
import {
  AccountRecoveryError,
  completeAdminReset,
  previewReset,
  recoverWithKey,
} from '@/services/account-recovery'
import { deriveRecoveryKeys, generateRecoveryKey, InvalidRecoveryKeyError } from '@/crypto/recovery'
import {
  generateDEK,
  generateKeyPair,
  unwrapDEK,
  unwrapPrivateKey,
  wrapDEKWithPublicKey,
  wrapPrivateKey,
} from '@/crypto/keychain'

function ok<T>(data: T): AxiosResponse<T> {
  return { data, status: 200, statusText: 'OK', headers: {}, config: {} as never }
}

function httpError(status: number, data: unknown = {}) {
  return { response: { status, data } }
}

async function newKek(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['wrapKey', 'unwrapKey'])
}

/** An account with a recovery key and two album keys wrapped with its public key. */
async function makeAccount() {
  const keyPair = await generateKeyPair()
  const recoveryKey = generateRecoveryKey()
  const { wrappingKey, verifier } = await deriveRecoveryKeys(recoveryKey)
  const dekA = await generateDEK()
  const dekB = await generateDEK()
  const start = {
    data: {
      public_key: 'pub',
      recovery_wrapped_private_key: await wrapPrivateKey(keyPair.privateKey, wrappingKey),
      keys: [
        {
          child_id: 1,
          key_version: 1,
          wrapped_dek: await wrapDEKWithPublicKey(dekA, keyPair.publicKey),
          source: 'recovery_copy',
        },
        {
          child_id: 2,
          key_version: 3,
          wrapped_dek: await wrapDEKWithPublicKey(dekB, keyPair.publicKey),
          source: 'shared',
        },
      ],
      missing_child_ids: [7],
    },
  }
  return { keyPair, recoveryKey, verifier, start, dekA, dekB }
}

describe('account recovery', () => {
  beforeEach(async () => {
    vi.mocked(api.post).mockReset()
    derived.kek = await newKek()
  })

  it('re-wraps every key with the new password and reports lost albums', async () => {
    const account = await makeAccount()
    vi.mocked(api.post).mockImplementation(async (url: string) => {
      if (url === '/auth/recovery/start') return ok(account.start)
      return ok({ message: 'done' })
    })

    const result = await recoverWithKey({
      email: 'ana@example.com',
      recoveryKey: account.recoveryKey.toLowerCase().replace(/-/g, ' '),
      newPassword: 'new-password',
    })

    expect(result).toEqual({ lostAlbumCount: 1 })
    expect(api.post).toHaveBeenCalledWith('/auth/recovery/start', {
      email: 'ana@example.com',
      recovery_verifier: account.verifier,
    })
    const calls = vi.mocked(api.post).mock.calls as Array<[string, Record<string, unknown>]>
    const body = calls.find(([url]) => url === '/auth/recovery/complete')![1]
    expect(body).toMatchObject({
      email: 'ana@example.com',
      recovery_verifier: account.verifier,
      auth_hash: 'auth-hash-of-new-password',
    })
    expect(body.master_key_salt).toMatch(/^[0-9a-f]{64}$/)

    const keys = body.encryption_keys as Array<{
      child_id: number
      key_version: number
      encrypted_dek: string
    }>
    expect(keys.map((k) => [k.child_id, k.key_version])).toEqual([
      [1, 1],
      [2, 3],
    ])
    // The new KEK opens the album keys and the private key.
    const dek = await unwrapDEK(keys[0]!.encrypted_dek, derived.kek!)
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const sealed = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      account.dekA,
      new TextEncoder().encode('photo'),
    )
    const opened = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, dek, sealed)
    expect(new TextDecoder().decode(opened)).toBe('photo')
    await expect(
      unwrapPrivateKey(body.encrypted_private_key as string, derived.kek!),
    ).resolves.toBeDefined()

    expect(JSON.stringify(vi.mocked(api.post).mock.calls)).not.toContain('"new-password"')
    expect(JSON.stringify(vi.mocked(api.post).mock.calls)).not.toContain(account.recoveryKey)
  })

  it('sends nothing when one album key fails to unwrap', async () => {
    const account = await makeAccount()
    account.start.data.keys[1]!.wrapped_dek = 'AAAA' + account.start.data.keys[1]!.wrapped_dek.slice(4)
    vi.mocked(api.post).mockImplementation(async () => ok(account.start))

    await expect(
      recoverWithKey({
        email: 'ana@example.com',
        recoveryKey: account.recoveryKey,
        newPassword: 'new-password',
      }),
    ).rejects.toThrow("Some of your album keys couldn't be unlocked")
    expect(api.post).toHaveBeenCalledTimes(1)
  })

  it('maps a 422 to a friendly wrong-key message', async () => {
    vi.mocked(api.post).mockRejectedValue(
      httpError(422, { errors: { recovery_verifier: ['nope'] } }),
    )

    const attempt = recoverWithKey({
      email: 'ana@example.com',
      recoveryKey: generateRecoveryKey(),
      newPassword: 'new-password',
    })
    await expect(attempt).rejects.toBeInstanceOf(AccountRecoveryError)
    await expect(attempt).rejects.toThrow("That recovery key doesn't match this account.")
  })

  it('stops with the wrong-key message when the private key does not unwrap', async () => {
    const account = await makeAccount()
    vi.mocked(api.post).mockResolvedValue(ok(account.start))

    await expect(
      recoverWithKey({
        email: 'ana@example.com',
        recoveryKey: generateRecoveryKey(),
        newPassword: 'new-password',
      }),
    ).rejects.toThrow("That recovery key doesn't match this account.")
    expect(api.post).toHaveBeenCalledTimes(1)
  })

  it('asks to retry when the keys changed meanwhile (409)', async () => {
    const account = await makeAccount()
    vi.mocked(api.post).mockImplementation(async (url: string) => {
      if (url === '/auth/recovery/start') return ok(account.start)
      throw httpError(409)
    })

    await expect(
      recoverWithKey({
        email: 'ana@example.com',
        recoveryKey: account.recoveryKey,
        newPassword: 'new-password',
      }),
    ).rejects.toThrow('Your album keys changed while you were doing this. Try again.')
  })

  it('rejects malformed keys and short passwords before any request', async () => {
    await expect(
      recoverWithKey({ email: 'a@b.c', recoveryKey: 'not a key', newPassword: 'new-password' }),
    ).rejects.toBeInstanceOf(InvalidRecoveryKeyError)
    await expect(
      recoverWithKey({ email: 'a@b.c', recoveryKey: generateRecoveryKey(), newPassword: 'short' }),
    ).rejects.toBeInstanceOf(AccountRecoveryError)
    expect(api.post).not.toHaveBeenCalled()
  })

  it('previews a reset link and maps 404 to the invalid-link message', async () => {
    vi.mocked(api.post).mockResolvedValueOnce(
      ok({ data: { email: 'ana@example.com', display_name: 'Ana', has_recovery_key: true } }),
    )
    await expect(previewReset('t'.repeat(64))).resolves.toEqual({
      email: 'ana@example.com',
      display_name: 'Ana',
      has_recovery_key: true,
    })
    expect(api.post).toHaveBeenCalledWith('/auth/password-reset/preview', { token: 't'.repeat(64) })

    vi.mocked(api.post).mockRejectedValueOnce(httpError(404))
    await expect(previewReset('x'.repeat(64))).rejects.toThrow(
      'This reset link is invalid or has expired.',
    )
  })

  it('completes an admin reset with a brand new key pair wrapped by the new KEK', async () => {
    vi.mocked(api.post).mockResolvedValue(ok({ message: 'done' }))

    await completeAdminReset({ token: 'a'.repeat(64), newPassword: 'new-password' })

    const [url, body] = vi.mocked(api.post).mock.calls[0]! as [string, Record<string, string>]
    expect(url).toBe('/auth/password-reset/complete')
    expect(body.token).toBe('a'.repeat(64))
    expect(body.auth_hash).toBe('auth-hash-of-new-password')
    expect(body.master_key_salt).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.parse(body.public_key!).kty).toBe('RSA')
    await expect(unwrapPrivateKey(body.encrypted_private_key!, derived.kek!)).resolves.toBeDefined()
  })
})
