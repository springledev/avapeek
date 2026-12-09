import { decryptBlob, encryptString } from '@/crypto/encrypt'
import { base64ToArrayBuffer } from '@/lib/util'
import { importKeyFromBase64Url, recallKeyFragment } from '@/utils/fragmentKey'

export interface EncryptedField {
  enc: string
  iv: string
}

/** Decrypts a base64 ciphertext + hex IV into text. */
export async function decryptText(enc: string, iv: string, key: CryptoKey): Promise<string> {
  const bytes = await decryptBlob(base64ToArrayBuffer(enc), key, iv)
  return new TextDecoder().decode(bytes)
}

/** Decrypts one field, or null when it is absent or cannot be decrypted. Never throws. */
export async function tryDecryptText(
  enc: string | null | undefined,
  iv: string | null | undefined,
  key: CryptoKey | null | undefined,
): Promise<string | null> {
  if (!enc || !iv || !key) return null
  try {
    return await decryptText(enc, iv, key)
  } catch {
    return null
  }
}

/** The request fields for a child's name and optional birth date, sealed with the child DEK. */
export async function encryptChildDetails(
  name: string,
  birthDate: string | null,
  dek: CryptoKey,
): Promise<{
  name_enc: string
  iv_name: string
  birth_date_enc: string | null
  iv_birth_date: string | null
}> {
  const encName = await encryptString(name, dek)
  const encBirth = birthDate ? await encryptString(birthDate, dek) : null
  return {
    name_enc: encName.encrypted,
    iv_name: encName.iv,
    birth_date_enc: encBirth?.encrypted ?? null,
    iv_birth_date: encBirth?.iv ?? null,
  }
}

/**
 * The child's name from an invite, opened with the key in the link's `#k=` fragment (or the one
 * remembered for this token). Null when the key or ciphertext is missing or wrong, so the
 * caller can fall back to "an album".
 */
export async function decryptInviteChildName(
  token: string,
  hash: string,
  enc: string | null | undefined,
  iv: string | null | undefined,
): Promise<string | null> {
  const raw = recallKeyFragment(token, hash)
  if (!raw || !enc || !iv) return null
  const key = await importKeyFromBase64Url(raw)
  return tryDecryptText(enc, iv, key)
}
