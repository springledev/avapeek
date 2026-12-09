import { api } from '@/services/api'
import { apiErrorMessage, firstValidationError } from '@/lib/util'
import { newPasswordError } from '@/lib/password-rules'
import { deriveKekAndAuthHash } from '@/crypto/auth-hash'
import {
  exportPublicKey,
  generateKeyPair,
  generateSalt,
  rewrapSharedDEK,
  unwrapPrivateKey,
  wrapPrivateKey,
} from '@/crypto/keychain'
import { deriveRecoveryKeys } from '@/crypto/recovery'

/** A recovery or reset step failed; the message is safe to show as is. */
export class AccountRecoveryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AccountRecoveryError'
  }
}

const WRONG_KEY_MESSAGE = "That recovery key doesn't match this account."
const KEYS_CHANGED_MESSAGE = 'Your album keys changed while you were doing this. Try again.'
const INVALID_LINK_MESSAGE = 'This reset link is invalid or has expired.'

/** One album key as `/auth/recovery/start` returns it, wrapped with the user's public key. */
interface RecoverableKey {
  child_id: number
  key_version: number
  wrapped_dek: string
  source: 'recovery_copy' | 'shared'
}

interface RecoveryStartResponse {
  data: {
    public_key: string
    recovery_wrapped_private_key: string
    keys: RecoverableKey[]
    missing_child_ids: number[]
  }
}

/** Who a reset link belongs to. */
export interface ResetPreview {
  email: string
  display_name: string
  has_recovery_key: boolean
}

function statusOf(err: unknown): number | undefined {
  return (err as { response?: { status?: number } } | null)?.response?.status
}

/**
 * Turns a failed public recovery request into a message the user can act on.
 * A 422 from the recovery-key endpoints always means the key doesn't match.
 */
function recoveryRequestError(err: unknown, { wrongKeyOn422 = false } = {}): Error {
  switch (statusOf(err)) {
    case 422:
      return new AccountRecoveryError(
        wrongKeyOn422
          ? WRONG_KEY_MESSAGE
          : (firstValidationError(err) ?? apiErrorMessage(err, 'Something went wrong. Try again.')),
      )
    case 429:
      return new AccountRecoveryError('Too many tries. Wait a minute, then try again.')
    case 409:
      return new AccountRecoveryError(KEYS_CHANGED_MESSAGE)
    case 404:
      return new AccountRecoveryError(INVALID_LINK_MESSAGE)
    default:
      return new AccountRecoveryError(apiErrorMessage(err, 'Something went wrong. Try again.'))
  }
}

function assertPasswordAllowed(newPassword: string): void {
  // The confirmation is checked by the form; this guards the length rule.
  const ruleError = newPasswordError(newPassword, newPassword)
  if (ruleError) {
    throw new AccountRecoveryError(ruleError)
  }
}

/**
 * Sets a new password with a recovery key and keeps every album key that has a recovery copy.
 *
 * The key pair stays the same, so nobody else has to re-share anything. Every key is
 * re-wrapped before anything is sent: if one fails, nothing changes on the server.
 *
 * @returns how many albums had no recovery copy and are now gone from this account
 * @throws InvalidRecoveryKeyError when the typed key can't be a recovery key
 * @throws AccountRecoveryError for anything the user can fix or retry
 */
export async function recoverWithKey({
  email,
  recoveryKey,
  newPassword,
}: {
  email: string
  recoveryKey: string
  newPassword: string
}): Promise<{ lostAlbumCount: number }> {
  assertPasswordAllowed(newPassword)

  const { wrappingKey, verifier } = await deriveRecoveryKeys(recoveryKey)

  let start: RecoveryStartResponse['data']
  try {
    const { data } = await api.post<RecoveryStartResponse>('/auth/recovery/start', {
      email,
      recovery_verifier: verifier,
    })
    start = data.data
  } catch (err) {
    throw recoveryRequestError(err, { wrongKeyOn422: true })
  }

  let privateKey: CryptoKey
  try {
    privateKey = await unwrapPrivateKey(start.recovery_wrapped_private_key, wrappingKey)
  } catch {
    throw new AccountRecoveryError(WRONG_KEY_MESSAGE)
  }

  const salt = generateSalt()
  const { kek, authHash } = await deriveKekAndAuthHash(newPassword, salt)

  let encryptionKeys: Array<{ child_id: number; key_version: number; encrypted_dek: string }>
  let encryptedPrivateKey: string
  try {
    encryptionKeys = await Promise.all(
      start.keys.map(async (key) => ({
        child_id: key.child_id,
        key_version: key.key_version,
        encrypted_dek: await rewrapSharedDEK(key.wrapped_dek, privateKey, kek),
      })),
    )
    encryptedPrivateKey = await wrapPrivateKey(privateKey, kek)
  } catch {
    // Never send a partial set: the server would delete the keys left out.
    throw new AccountRecoveryError(
      "Some of your album keys couldn't be unlocked, so nothing was changed. Try again.",
    )
  }

  try {
    await api.post('/auth/recovery/complete', {
      email,
      recovery_verifier: verifier,
      master_key_salt: salt,
      auth_hash: authHash,
      encrypted_private_key: encryptedPrivateKey,
      encryption_keys: encryptionKeys,
    })
  } catch (err) {
    throw recoveryRequestError(err, { wrongKeyOn422: true })
  }

  return { lostAlbumCount: start.missing_child_ids.length }
}

/** Reads who a reset link is for. Throws AccountRecoveryError when the link doesn't work. */
export async function previewReset(token: string): Promise<ResetPreview> {
  try {
    const { data } = await api.post<{ data: ResetPreview }>('/auth/password-reset/preview', {
      token,
    })
    return data.data
  } catch (err) {
    throw recoveryRequestError(err)
  }
}

/**
 * Sets a new password from an admin reset link. This creates a brand new key pair,
 * the same as signing up: every old album key is gone and must be re-shared.
 */
export async function completeAdminReset({
  token,
  newPassword,
}: {
  token: string
  newPassword: string
}): Promise<void> {
  assertPasswordAllowed(newPassword)

  const salt = generateSalt()
  const keyPair = await generateKeyPair()
  const { kek, authHash } = await deriveKekAndAuthHash(newPassword, salt)

  try {
    await api.post('/auth/password-reset/complete', {
      token,
      master_key_salt: salt,
      auth_hash: authHash,
      public_key: await exportPublicKey(keyPair.publicKey),
      encrypted_private_key: await wrapPrivateKey(keyPair.privateKey, kek),
    })
  } catch (err) {
    throw recoveryRequestError(err)
  }
}
