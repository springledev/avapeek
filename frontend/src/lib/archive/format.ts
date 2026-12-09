/**
 * The `.avapeek` encrypted album archive (format version 1).
 *
 * A store-only zip (one or more self-describing parts) holding only ciphertext:
 *
 *   avapeek-archive.json    header: key material sealed with the passphrase, child, tags
 *   photos/<ref>.json       per photo: ciphertext metadata, child-DEK-wrapped PEK, comments
 *   photos/<ref>.bin        original, the stored ciphertext byte for byte
 *   photos/<ref>.thumb.bin  thumbnail, the stored ciphertext byte for byte
 *
 * The child DEK is never written: the header carries it wrapped under a KEK derived from the
 * user's passphrase (PBKDF2, see `deriveKEK`). Everything else stays encrypted exactly as the
 * server stored it, so PEK wraps remain valid once the same DEK is restored on import.
 */
import { decryptBlob, encryptString } from '@/crypto/encrypt'
import { deriveKEK, generateSalt, rewrapDEK, unwrapDEK } from '@/crypto/keychain'
import { base64ToArrayBuffer } from '@/lib/util'
import type { ExportFileType } from '@/lib/export/sink'
import type { ExportComment, ExportPhoto } from '@/services/export'

export const ARCHIVE_FORMAT = 'avapeek-archive'
export const ARCHIVE_VERSION = 1
export const HEADER_ENTRY = 'avapeek-archive.json'
/** Encrypted with the archive's DEK so a wrong passphrase is reported clearly. */
export const PASSPHRASE_CHECK_TEXT = 'avapeek-archive-v1'
export const MIN_PASSPHRASE_LENGTH = 12
export const KDF_NAME = 'PBKDF2-SHA256'
/** What `deriveKEK` uses; archives asking for anything else cannot be opened. */
export const KDF_ITERATIONS = 600000

export const ARCHIVE_FILE_TYPE: ExportFileType = {
  description: 'Avapeek album archive',
  mime: 'application/octet-stream',
  extension: '.avapeek',
}

/** Refs are opaque ids from the source album; they also name zip entries, so keep them tame. */
const REF_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const PHOTO_JSON_PATTERN = /^photos\/([A-Za-z0-9_-]{1,64})\.json$/
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/
const HEX_IV_PATTERN = /^[0-9a-f]{32}$/i

export class ArchiveFormatError extends Error {
  constructor(message = "This file isn't an Avapeek album archive.") {
    super(message)
    this.name = 'ArchiveFormatError'
  }
}

export class WrongPassphraseError extends Error {
  constructor() {
    super("That passphrase doesn't open this archive.")
    this.name = 'WrongPassphraseError'
  }
}

export interface ArchiveKdf {
  name: typeof KDF_NAME
  iterations: number
  salt: string
}

/** The passphrase-protected key material of an archive. */
export interface ArchiveKeySeal {
  kdf: ArchiveKdf
  /** The child DEK wrapped with the passphrase KEK, `wrapDEK` format. */
  wrapped_dek: string
  passphrase_check: { enc: string; iv: string }
}

export interface ArchiveChild {
  name_enc: string
  iv_name: string
  birth_date_enc: string | null
  iv_birth_date: string | null
  avatar_color: string | null
}

export interface ArchiveTag {
  ref: string
  name_encrypted: string
  iv_name: string
}

export interface ArchiveHeader extends ArchiveKeySeal {
  format: typeof ARCHIVE_FORMAT
  version: typeof ARCHIVE_VERSION
  /** Shared by every part of one archive; the import resumes by it. */
  archive_id: string
  created_at: string
  source_app_version: string
  part: number
  parts: number
  /** Photos in the album when the export started (all parts together). */
  photo_count: number
  child: ArchiveChild
  tags: ArchiveTag[]
}

export interface ArchiveComment {
  ref: string
  body_encrypted: string
  iv_body: string
  created_at: string
  /** The original author's display name, encrypted with the child DEK. */
  original_author_enc: string | null
  iv_original_author: string | null
}

export interface ArchivePhoto {
  ref: string
  original_mime: string
  size_bytes: number
  width: number | null
  height: number | null
  taken_at: string | null
  created_at: string
  iv_original: string
  iv_thumbnail: string
  name_encrypted: string | null
  iv_name: string | null
  exif_encrypted: string | null
  iv_exif: string | null
  lqip_encrypted: string | null
  iv_lqip: string | null
  /** The photo's PEK wrapped with the child DEK, unchanged from the source album. */
  encrypted_pek: string
  iv_pek: string
  tag_refs: string[]
  comments: ArchiveComment[]
}

export function photoEntryNames(ref: string): { json: string; original: string; thumbnail: string } {
  return {
    json: `photos/${ref}.json`,
    original: `photos/${ref}.bin`,
    thumbnail: `photos/${ref}.thumb.bin`,
  }
}

/** Photo refs present in a part, from its zip entry names. */
export function photoRefsIn(names: string[]): string[] {
  const refs: string[] = []
  for (const name of names) {
    const match = PHOTO_JSON_PATTERN.exec(name)
    if (match) refs.push(match[1]!)
  }
  return refs
}

// ---------------------------------------------------------------------------
// Passphrase
// ---------------------------------------------------------------------------

/** Why a passphrase is not acceptable for a new archive, or null when it is. */
export function passphraseError(passphrase: string, confirmation: string): string | null {
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    return `Use at least ${MIN_PASSPHRASE_LENGTH} characters.`
  }
  if (passphrase !== confirmation) return "The passphrases don't match."
  return null
}

export type PassphraseStrength = 'too-short' | 'weak' | 'fair' | 'strong'

/** A rough hint only: length counts most, then mixing kinds of characters or words. */
export function passphraseStrength(passphrase: string): PassphraseStrength {
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) return 'too-short'
  const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(passphrase))
    .length
  const words = passphrase.trim().split(/\s+/).length
  if (passphrase.length >= 20 && (kinds >= 2 || words >= 4)) return 'strong'
  if (passphrase.length >= 16 || kinds >= 3) return 'fair'
  return 'weak'
}

/**
 * Seals a child DEK for an archive: re-wraps the user's KEK-wrapped DEK under a KEK derived
 * from the passphrase with a fresh salt. The DEK itself never leaves Web Crypto.
 */
export async function sealArchiveKey(input: {
  userWrappedDek: string
  userKek: CryptoKey
  dek: CryptoKey
  passphrase: string
}): Promise<ArchiveKeySeal> {
  const salt = generateSalt()
  const archiveKek = await deriveKEK(input.passphrase, salt)
  const check = await encryptString(PASSPHRASE_CHECK_TEXT, input.dek)
  return {
    kdf: { name: KDF_NAME, iterations: KDF_ITERATIONS, salt },
    wrapped_dek: await rewrapDEK(input.userWrappedDek, input.userKek, archiveKek),
    passphrase_check: { enc: check.encrypted, iv: check.iv },
  }
}

/**
 * Opens an archive's key with a passphrase. Returns the child DEK and the archive KEK
 * (to re-wrap the DEK for the importing user). Throws WrongPassphraseError otherwise.
 */
export async function openArchiveKey(
  seal: ArchiveKeySeal,
  passphrase: string,
): Promise<{ dek: CryptoKey; archiveKek: CryptoKey }> {
  const archiveKek = await deriveKEK(passphrase, seal.kdf.salt)
  let dek: CryptoKey
  try {
    dek = await unwrapDEK(seal.wrapped_dek, archiveKek)
  } catch {
    throw new WrongPassphraseError()
  }

  let check: string | null = null
  try {
    const bytes = await decryptBlob(
      base64ToArrayBuffer(seal.passphrase_check.enc),
      dek,
      seal.passphrase_check.iv,
    )
    check = new TextDecoder().decode(bytes)
  } catch {
    check = null
  }
  if (check !== PASSPHRASE_CHECK_TEXT) throw new WrongPassphraseError()

  return { dek, archiveKek }
}

/** The archive's DEK re-wrapped with the importing user's KEK (what the server stores). */
export async function wrapArchiveKeyForUser(
  seal: ArchiveKeySeal,
  archiveKek: CryptoKey,
  userKek: CryptoKey,
): Promise<string> {
  return await rewrapDEK(seal.wrapped_dek, archiveKek, userKek)
}

// ---------------------------------------------------------------------------
// Building
// ---------------------------------------------------------------------------

export function buildArchiveHeader(input: {
  archiveId: string
  createdAt: Date
  appVersion: string
  part: number
  parts: number
  photoCount: number
  seal: ArchiveKeySeal
  child: ArchiveChild
  tags: ArchiveTag[]
}): ArchiveHeader {
  return {
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    archive_id: input.archiveId,
    created_at: input.createdAt.toISOString(),
    source_app_version: input.appVersion,
    part: input.part,
    parts: input.parts,
    photo_count: input.photoCount,
    kdf: input.seal.kdf,
    wrapped_dek: input.seal.wrapped_dek,
    passphrase_check: input.seal.passphrase_check,
    child: input.child,
    tags: input.tags,
  }
}

/** A photo record as stored ciphertext; the ref is the source photo's uuid. */
export function buildArchivePhoto(photo: ExportPhoto, comments: ArchiveComment[]): ArchivePhoto {
  return {
    ref: photo.uuid,
    original_mime: photo.original_mime,
    size_bytes: photo.size_bytes,
    width: photo.width,
    height: photo.height,
    taken_at: photo.taken_at,
    created_at: photo.created_at,
    iv_original: photo.iv_original,
    iv_thumbnail: photo.iv_thumbnail,
    name_encrypted: photo.name_encrypted,
    iv_name: photo.iv_name,
    exif_encrypted: photo.exif_encrypted,
    iv_exif: photo.iv_exif,
    lqip_encrypted: photo.lqip_encrypted,
    iv_lqip: photo.iv_lqip,
    encrypted_pek: photo.encrypted_pek,
    iv_pek: photo.iv_pek,
    tag_refs: photo.tags.map((tag) => String(tag.id)),
    comments,
  }
}

/**
 * A comment for the archive. The author's display name is sealed with the child DEK; a comment
 * that was itself imported keeps its already sealed original author.
 */
export async function buildArchiveComment(
  comment: ExportComment,
  dek: CryptoKey,
): Promise<ArchiveComment> {
  let author: { enc: string; iv: string } | null = null
  if (comment.original_author_enc && comment.iv_original_author) {
    author = { enc: comment.original_author_enc, iv: comment.iv_original_author }
  } else if (comment.author_name) {
    const sealed = await encryptString(comment.author_name, dek)
    author = { enc: sealed.encrypted, iv: sealed.iv }
  }
  return {
    ref: String(comment.id),
    body_encrypted: comment.body_encrypted,
    iv_body: comment.iv_body,
    created_at: comment.created_at,
    original_author_enc: author?.enc ?? null,
    iv_original_author: author?.iv ?? null,
  }
}

// ---------------------------------------------------------------------------
// Parsing (archives are untrusted input)
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>

function parseJson(text: string): Json {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new ArchiveFormatError()
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ArchiveFormatError()
  }
  return value as Json
}

function str(value: unknown, pattern?: RegExp): string {
  if (typeof value !== 'string' || value === '' || (pattern && !pattern.test(value))) {
    throw new ArchiveFormatError()
  }
  return value
}

function optStr(value: unknown, pattern?: RegExp): string | null {
  return value === null || value === undefined ? null : str(value, pattern)
}

function int(value: unknown, min = 0): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new ArchiveFormatError()
  }
  return value
}

function optInt(value: unknown): number | null {
  return value === null || value === undefined ? null : int(value, 1)
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new ArchiveFormatError()
  return value
}

function obj(value: unknown): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ArchiveFormatError()
  }
  return value as Json
}

export function parseArchiveHeader(text: string): ArchiveHeader {
  const raw = parseJson(text)
  if (raw.format !== ARCHIVE_FORMAT) throw new ArchiveFormatError()
  if (raw.version !== ARCHIVE_VERSION) {
    throw new ArchiveFormatError('This archive was made by a newer version of Avapeek.')
  }

  const kdf = obj(raw.kdf)
  if (kdf.name !== KDF_NAME || kdf.iterations !== KDF_ITERATIONS) {
    throw new ArchiveFormatError('This archive uses a key format this version cannot open.')
  }
  const check = obj(raw.passphrase_check)
  const child = obj(raw.child)
  const part = int(raw.part, 1)
  const parts = int(raw.parts, 1)
  if (part > parts) throw new ArchiveFormatError()

  return {
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    archive_id: str(raw.archive_id, /^[0-9a-f-]{36}$/i),
    created_at: str(raw.created_at),
    source_app_version: typeof raw.source_app_version === 'string' ? raw.source_app_version : '',
    part,
    parts,
    photo_count: int(raw.photo_count),
    kdf: { name: KDF_NAME, iterations: KDF_ITERATIONS, salt: str(kdf.salt, /^[0-9a-f]{64}$/i) },
    wrapped_dek: str(raw.wrapped_dek, BASE64_PATTERN),
    passphrase_check: { enc: str(check.enc, BASE64_PATTERN), iv: str(check.iv, HEX_IV_PATTERN) },
    child: {
      name_enc: str(child.name_enc, BASE64_PATTERN),
      iv_name: str(child.iv_name, HEX_IV_PATTERN),
      birth_date_enc: optStr(child.birth_date_enc, BASE64_PATTERN),
      iv_birth_date: optStr(child.iv_birth_date, HEX_IV_PATTERN),
      avatar_color: optStr(child.avatar_color, /^#[0-9A-Fa-f]{6}$/),
    },
    tags: list(raw.tags).map((value) => {
      const tag = obj(value)
      return {
        ref: str(tag.ref, REF_PATTERN),
        name_encrypted: str(tag.name_encrypted, BASE64_PATTERN),
        iv_name: str(tag.iv_name, HEX_IV_PATTERN),
      }
    }),
  }
}

export function parseArchivePhoto(text: string): ArchivePhoto {
  const raw = parseJson(text)
  return {
    ref: str(raw.ref, REF_PATTERN),
    original_mime: str(raw.original_mime),
    size_bytes: int(raw.size_bytes, 1),
    width: optInt(raw.width),
    height: optInt(raw.height),
    taken_at: optStr(raw.taken_at),
    created_at: str(raw.created_at),
    iv_original: str(raw.iv_original, HEX_IV_PATTERN),
    iv_thumbnail: str(raw.iv_thumbnail, HEX_IV_PATTERN),
    name_encrypted: optStr(raw.name_encrypted, BASE64_PATTERN),
    iv_name: optStr(raw.iv_name, HEX_IV_PATTERN),
    exif_encrypted: optStr(raw.exif_encrypted, BASE64_PATTERN),
    iv_exif: optStr(raw.iv_exif, HEX_IV_PATTERN),
    lqip_encrypted: optStr(raw.lqip_encrypted, BASE64_PATTERN),
    iv_lqip: optStr(raw.iv_lqip, HEX_IV_PATTERN),
    encrypted_pek: str(raw.encrypted_pek, BASE64_PATTERN),
    iv_pek: str(raw.iv_pek, BASE64_PATTERN),
    tag_refs: list(raw.tag_refs).map((ref) => str(ref, REF_PATTERN)),
    comments: list(raw.comments).map((value) => {
      const comment = obj(value)
      return {
        ref: str(comment.ref, REF_PATTERN),
        body_encrypted: str(comment.body_encrypted, BASE64_PATTERN),
        iv_body: str(comment.iv_body, HEX_IV_PATTERN),
        created_at: str(comment.created_at),
        original_author_enc: optStr(comment.original_author_enc, BASE64_PATTERN),
        iv_original_author: optStr(comment.iv_original_author, HEX_IV_PATTERN),
      }
    }),
  }
}
