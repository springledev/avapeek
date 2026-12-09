import { toast } from 'vue-sonner'
import { api } from '@/services/api'
import { useAuthStore } from '@/stores/auth'
import {
  importPublicKey,
  rewrapDEKForPublicKey,
  rewrapSharedDEK,
  unwrapDEK,
  unwrapPrivateKey,
} from '@/crypto/keychain'
import { useChildStore } from '@/stores/child'
import { tryDecryptText } from '@/utils/childDetails'
import type { EncryptionKey } from '@/types/auth'

let inFlight: Promise<void> | null = null

/**
 * Re-wraps keys another member shared to this user's public key with the
 * user's KEK, so the album opens like any other.
 *
 * Then makes sure every own album key has a recovery copy: the same key wrapped
 * with the user's OWN public key, which a recovery key can open later.
 *
 * This never shares a key with anyone else: that takes an admin's click on
 * Approve (see `usePendingGrants`).
 *
 * Safe to call often: runs one sync at a time and never throws.
 */
export function syncEncryptionKeys(): Promise<void> {
  inFlight ??= runSync().finally(() => {
    inFlight = null
  })
  return inFlight
}

async function runSync(): Promise<void> {
  const authStore = useAuthStore()
  if (!authStore.kek || !authStore.user) return

  let keys: EncryptionKey[]
  try {
    keys = await acceptSharedKeys()
  } catch (err) {
    console.error('Failed to accept shared album keys:', err)
    return
  }

  try {
    await backfillRecoveryCopies(keys)
  } catch (err) {
    console.error('Failed to save recovery copies of album keys:', err)
  }
}

/** Accepts shared keys and returns the fresh key list from the server. */
async function acceptSharedKeys(): Promise<EncryptionKey[]> {
  const authStore = useAuthStore()
  const { data } = await api.get<{ data: EncryptionKey[] }>('/encryption-keys')
  const keys = data.data
  const shared = keys.filter((key) => key.wrap_type === 'public_key')
  const wrappedPrivateKey = authStore.user?.encrypted_private_key

  if (shared.length === 0 || !wrappedPrivateKey || !authStore.kek) {
    authStore.setEncryptionKeys(keys)
    return keys
  }

  const kek = authStore.kek
  const privateKey = await unwrapPrivateKey(wrappedPrivateKey, kek)
  const unlocked: string[] = []

  for (const key of shared) {
    try {
      const wrappedDek = await rewrapSharedDEK(key.encrypted_dek, privateKey, kek)
      await api.post('/encryption-keys', { child_id: key.child_id, wrapped_dek: wrappedDek })
      key.encrypted_dek = wrappedDek
      key.wrap_type = 'kek'
      const dek = await unwrapDEK(wrappedDek, kek)
      unlocked.push((await tryDecryptText(key.name_enc, key.iv_name, dek)) ?? 'a new album')
    } catch (err) {
      console.error(`Failed to unlock shared key for child ${key.child_id}:`, err)
    }
  }

  authStore.setEncryptionKeys(keys)

  if (unlocked.length > 0) {
    void useChildStore().refreshChildNames()
    toast.success(`You can now see photos of ${unlocked.join(', ')}.`, {
      action: { label: 'Refresh', onClick: () => window.location.reload() },
    })
  }

  return keys
}

/**
 * True when `publicKeyJwk` is the public half of `privateKey`. The public key comes from
 * the server, so it is checked before anything is wrapped with it.
 */
async function isOwnPublicKey(publicKeyJwk: string, privateKey: CryptoKey): Promise<boolean> {
  try {
    const publicJwk = JSON.parse(publicKeyJwk) as JsonWebKey
    const privateJwk = await crypto.subtle.exportKey('jwk', privateKey)
    return (
      typeof publicJwk.n === 'string' &&
      publicJwk.n === privateJwk.n &&
      publicJwk.e === privateJwk.e
    )
  } catch {
    return false
  }
}

/**
 * Wraps each own album key that has no recovery copy yet with the user's own public key,
 * and saves the copies in one request. The server never overwrites an existing copy.
 *
 * Keys from an old cache (`has_recovery_copy` undefined) are skipped until refreshed.
 */
async function backfillRecoveryCopies(keys: EncryptionKey[]): Promise<void> {
  const authStore = useAuthStore()
  const kek = authStore.kek
  const publicKeyJwk = authStore.user?.public_key
  const wrappedPrivateKey = authStore.user?.encrypted_private_key
  const missing = keys.filter(
    (key) => (key.wrap_type ?? 'kek') === 'kek' && key.has_recovery_copy === false,
  )
  if (missing.length === 0 || !kek || !publicKeyJwk || !wrappedPrivateKey) return

  const privateKey = await unwrapPrivateKey(wrappedPrivateKey, kek)
  if (!(await isOwnPublicKey(publicKeyJwk, privateKey))) {
    console.error('Skipped recovery copies: the public key does not match this account.')
    return
  }
  const ownPublicKey = await importPublicKey(publicKeyJwk)

  const copies: Array<{ key: EncryptionKey; recovery_dek: string }> = []
  for (const key of missing) {
    try {
      copies.push({
        key,
        recovery_dek: await rewrapDEKForPublicKey(key.encrypted_dek, kek, ownPublicKey),
      })
    } catch (err) {
      console.error(`Failed to make a recovery copy for child ${key.child_id}:`, err)
    }
  }
  if (copies.length === 0) return

  await api.put('/encryption-keys/recovery-copies', {
    keys: copies.map(({ key, recovery_dek }) => ({
      child_id: key.child_id,
      key_version: key.key_version,
      recovery_dek,
    })),
  })

  for (const { key } of copies) {
    key.has_recovery_copy = true
  }
  authStore.setEncryptionKeys(keys)
}
