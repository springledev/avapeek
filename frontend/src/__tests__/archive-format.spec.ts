// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'

// Readable fake crypto: a "wrap" records which key wrapped what, so the round trip is visible.
vi.mock('@/crypto/keychain', () => ({
  generateSalt: vi.fn<() => string>(() => 'a'.repeat(64)),
  deriveKEK: vi.fn<(passphrase: string, salt: string) => Promise<unknown>>(
    async (passphrase, salt) => ({ kek: `${passphrase}|${salt}` }),
  ),
  rewrapDEK: vi.fn<(wrapped: string, oldKek: { kek: string }, newKek: { kek: string }) => Promise<string>>(
    async (wrapped, oldKek, newKek) => {
      const [dek, by] = atob(wrapped).split('@')
      if (by !== oldKek.kek) throw new DOMException('bad key', 'OperationError')
      return btoa(`${dek}@${newKek.kek}`)
    },
  ),
  unwrapDEK: vi.fn<(wrapped: string, kek: { kek: string }) => Promise<unknown>>(async (wrapped, kek) => {
    const [dek, by] = atob(wrapped).split('@')
    if (by !== kek.kek) throw new DOMException('bad key', 'OperationError')
    return { dek }
  }),
}))

vi.mock('@/crypto/encrypt', () => ({
  encryptString: vi.fn<(text: string, key: { dek: string }) => Promise<unknown>>(async (text, key) => ({
    encrypted: btoa(`${key.dek}:${text}`),
    iv: 'b'.repeat(32),
  })),
  decryptBlob: vi.fn<(buffer: ArrayBuffer, key: { dek: string }) => Promise<ArrayBuffer>>(
    async (buffer, key) => {
      const text = new TextDecoder().decode(buffer)
      const prefix = `${key.dek}:`
      if (!text.startsWith(prefix)) throw new DOMException('bad key', 'OperationError')
      return new TextEncoder().encode(text.slice(prefix.length)).buffer as ArrayBuffer
    },
  ),
}))

import {
  ArchiveFormatError,
  PASSPHRASE_CHECK_TEXT,
  WrongPassphraseError,
  buildArchiveComment,
  buildArchiveHeader,
  buildArchivePhoto,
  openArchiveKey,
  parseArchiveHeader,
  parseArchivePhoto,
  passphraseError,
  passphraseStrength,
  photoEntryNames,
  photoRefsIn,
  sealArchiveKey,
  wrapArchiveKeyForUser,
} from '@/lib/archive/format'
import type { ExportComment, ExportPhoto } from '@/services/export'

const userKek = { kek: 'user-kek' } as unknown as CryptoKey
const dek = { dek: 'child-dek' } as unknown as CryptoKey
const userWrappedDek = btoa('child-dek@user-kek')

const seal = {
  kdf: { name: 'PBKDF2-SHA256' as const, iterations: 600000, salt: 'c'.repeat(64) },
  wrapped_dek: 'd3JhcHBlZA==',
  passphrase_check: { enc: 'Y2hlY2s=', iv: 'e'.repeat(32) },
}

function header(overrides: Record<string, unknown> = {}) {
  return {
    ...buildArchiveHeader({
      archiveId: '0b6d4a5e-1f37-4a1b-9c1e-2f5a6b7c8d9e',
      createdAt: new Date('2026-12-01T10:00:00Z'),
      appVersion: '0.1.3',
      part: 1,
      parts: 2,
      photoCount: 3,
      seal,
      child: {
        name_enc: 'bmFtZQ==',
        iv_name: 'f'.repeat(32),
        birth_date_enc: null,
        iv_birth_date: null,
        avatar_color: '#4ECDC4',
      },
      tags: [{ ref: '7', name_encrypted: 'dGFn', iv_name: '1'.repeat(32) }],
    }),
    ...overrides,
  }
}

function exportPhoto(overrides: Partial<ExportPhoto> = {}): ExportPhoto {
  return {
    id: 42,
    uuid: '5f0c1e2d-3b4a-4c5d-8e9f-0a1b2c3d4e5f',
    original_mime: 'image/heic',
    size_bytes: 1234,
    width: 4000,
    height: 3000,
    iv_original: '2'.repeat(32),
    iv_thumbnail: '3'.repeat(32),
    lqip_encrypted: 'bHFpcA==',
    iv_lqip: '4'.repeat(32),
    name_encrypted: 'bmFtZQ==',
    iv_name: '5'.repeat(32),
    exif_encrypted: null,
    iv_exif: null,
    taken_at: '2024-06-01T12:00:00.000Z',
    created_at: '2024-06-02T12:00:00.000Z',
    uploader_name: 'Ana',
    tags: [{ id: 7, child_id: 1, name_encrypted: 'dGFn', iv_name: '1'.repeat(32) }],
    encrypted_pek: 'cGVr',
    iv_pek: 'aXZwZWs=',
    presigned_url: 'https://s3.test/42',
    thumbnail_url: 'https://s3.test/42/thumb',
    ...overrides,
  }
}

describe('archive header', () => {
  it('round-trips through JSON and never contains the user-wrapped key or plaintext', () => {
    const built = header()
    const parsed = parseArchiveHeader(JSON.stringify(built))

    expect(parsed).toEqual(built)
    expect(parsed.format).toBe('avapeek-archive')
    expect(parsed.version).toBe(1)
    expect(JSON.stringify(built)).not.toContain(userWrappedDek)
  })

  it('rejects other files, newer versions and unknown key derivations', () => {
    expect(() => parseArchiveHeader('not json')).toThrow(ArchiveFormatError)
    expect(() => parseArchiveHeader(JSON.stringify({ format: 'zip' }))).toThrow(ArchiveFormatError)
    expect(() => parseArchiveHeader(JSON.stringify(header({ version: 2 })))).toThrow(/newer version/)
    expect(() =>
      parseArchiveHeader(JSON.stringify(header({ kdf: { ...seal.kdf, iterations: 1000 } }))),
    ).toThrow(/key format/)
    expect(() => parseArchiveHeader(JSON.stringify(header({ part: 3, parts: 2 })))).toThrow(
      ArchiveFormatError,
    )
  })

  it('rejects plaintext where ciphertext belongs', () => {
    const plain = header({ child: { ...header().child, name_enc: 'Ava Smith' } })
    expect(() => parseArchiveHeader(JSON.stringify(plain))).toThrow(ArchiveFormatError)
  })
})

describe('archive photo records', () => {
  it('carries the stored ciphertext fields and PEK wrap unchanged, with tag refs', async () => {
    const photo = exportPhoto()
    const comment: ExportComment = {
      id: 9,
      photo_id: 42,
      user_id: 3,
      author_name: 'Grandma',
      body_encrypted: 'Ym9keQ==',
      iv_body: '6'.repeat(32),
      created_at: '2024-06-03T08:00:00+00:00',
    }
    const record = buildArchivePhoto(photo, [await buildArchiveComment(comment, dek)])

    expect(record).toMatchObject({
      ref: photo.uuid,
      iv_original: photo.iv_original,
      iv_thumbnail: photo.iv_thumbnail,
      lqip_encrypted: photo.lqip_encrypted,
      name_encrypted: photo.name_encrypted,
      encrypted_pek: photo.encrypted_pek,
      iv_pek: photo.iv_pek,
      tag_refs: ['7'],
    })
    expect(record).not.toHaveProperty('uploader_name')
    expect(record).not.toHaveProperty('presigned_url')
    expect(record.comments[0]).toMatchObject({ ref: '9', body_encrypted: 'Ym9keQ==' })
    // The author's name is sealed with the child DEK, never written as text.
    expect(JSON.stringify(record)).not.toContain('Grandma')
    expect(atob(record.comments[0]!.original_author_enc!)).toBe('child-dek:Grandma')

    expect(parseArchivePhoto(JSON.stringify(record))).toEqual(record)
  })

  it('keeps an already imported comment author as it is', async () => {
    const sealed = await buildArchiveComment(
      {
        id: 1,
        photo_id: 42,
        user_id: 3,
        author_name: 'Importer',
        body_encrypted: 'Ym9keQ==',
        iv_body: '6'.repeat(32),
        original_author_enc: 'b3JpZ2luYWw=',
        iv_original_author: '7'.repeat(32),
        created_at: '2024-06-03T08:00:00+00:00',
      },
      dek,
    )
    expect(sealed.original_author_enc).toBe('b3JpZ2luYWw=')
    expect(sealed.iv_original_author).toBe('7'.repeat(32))
  })

  it('rejects refs that could escape the photos folder', () => {
    const record = buildArchivePhoto(exportPhoto(), [])
    expect(() => parseArchivePhoto(JSON.stringify({ ...record, ref: '../evil' }))).toThrow(
      ArchiveFormatError,
    )
    expect(photoRefsIn(['photos/a.json', 'photos/../b.json', 'photos/c.bin', 'avapeek-archive.json'])).toEqual([
      'a',
    ])
    expect(photoEntryNames('a')).toEqual({
      json: 'photos/a.json',
      original: 'photos/a.bin',
      thumbnail: 'photos/a.thumb.bin',
    })
  })
})

describe('passphrase', () => {
  it('requires 12 characters and a matching confirmation', () => {
    expect(passphraseError('short', 'short')).toMatch(/12 characters/)
    expect(passphraseError('long enough pass', 'long enough pasz')).toMatch(/match/)
    expect(passphraseError('long enough pass', 'long enough pass')).toBeNull()
  })

  it('grades strength roughly by length and variety', () => {
    expect(passphraseStrength('abc')).toBe('too-short')
    expect(passphraseStrength('abcdefghijkl')).toBe('weak')
    expect(passphraseStrength('Abcdefghijk1')).toBe('fair')
    expect(passphraseStrength('correct horse battery staple')).toBe('strong')
  })

  it('wraps the child key under the passphrase and opens it again (round trip)', async () => {
    const sealed = await sealArchiveKey({ userWrappedDek, userKek, dek, passphrase: 'family photos 2026' })

    expect(sealed.kdf).toEqual({ name: 'PBKDF2-SHA256', iterations: 600000, salt: 'a'.repeat(64) })
    expect(atob(sealed.wrapped_dek)).toBe(`child-dek@family photos 2026|${'a'.repeat(64)}`)
    expect(atob(sealed.passphrase_check.enc)).toBe(`child-dek:${PASSPHRASE_CHECK_TEXT}`)

    const opened = await openArchiveKey(sealed, 'family photos 2026')
    expect(opened.dek).toEqual({ dek: 'child-dek' })

    // On import the same DEK goes back under the importing user's KEK.
    const otherUserKek = { kek: 'other-user' } as unknown as CryptoKey
    expect(atob(await wrapArchiveKeyForUser(sealed, opened.archiveKek, otherUserKek))).toBe(
      'child-dek@other-user',
    )
  })

  it('reports a wrong passphrase', async () => {
    const sealed = await sealArchiveKey({ userWrappedDek, userKek, dek, passphrase: 'family photos 2026' })
    await expect(openArchiveKey(sealed, 'wrong passphrase!')).rejects.toBeInstanceOf(WrongPassphraseError)
  })

  it('reports a key that opens but fails the passphrase check', async () => {
    const sealed = await sealArchiveKey({ userWrappedDek, userKek, dek, passphrase: 'family photos 2026' })
    const tampered = { ...sealed, passphrase_check: { ...sealed.passphrase_check, enc: btoa('child-dek:other') } }
    await expect(openArchiveKey(tampered, 'family photos 2026')).rejects.toBeInstanceOf(
      WrongPassphraseError,
    )
  })
})
