// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const authStore = {
  kek: { kek: 'user' } as unknown,
  isAuthenticated: true,
  encryptionKeys: [] as unknown[],
  setEncryptionKeys: vi.fn<(keys: unknown[]) => void>((keys) => {
    authStore.encryptionKeys = keys
  }),
}
const childStore = {
  setDEK: vi.fn<(id: number, dek: unknown) => void>(),
  fetchChildren: vi.fn<() => Promise<void>>(async () => {}),
}

vi.mock('@/stores/auth', () => ({ useAuthStore: () => authStore }))
vi.mock('@/stores/child', () => ({ useChildStore: () => childStore }))
vi.mock('@/stores/feed', () => ({ useFeedStore: () => ({ fetchPhotos: vi.fn<() => void>() }) }))

vi.mock('@/services/storage', () => ({
  uploadEncryptedBlobs: vi.fn<(mime: string, original: Blob, thumbnail: Blob) => Promise<string | null>>(),
}))

vi.mock('@/services/archive', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/archive')>()),
  createImport: vi.fn<() => Promise<unknown>>(),
  completeImportedPhoto: vi.fn<() => Promise<void>>(async () => {}),
  uploadImportedPhoto: vi.fn<() => Promise<void>>(async () => {}),
  importComments: vi.fn<() => Promise<void>>(async () => {}),
}))

// The passphrase check itself is covered in archive-format.spec; here "secret passphrase" opens.
vi.mock('@/lib/archive/format', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/archive/format')>()
  return {
    ...actual,
    openArchiveKey: vi.fn<(seal: unknown, passphrase: string) => Promise<unknown>>(
      async (_seal, passphrase) => {
        if (passphrase !== 'secret passphrase') throw new actual.WrongPassphraseError()
        return { dek: { dek: 'child' }, archiveKek: { kek: 'archive' } }
      },
    ),
    wrapArchiveKeyForUser: vi.fn<() => Promise<string>>(async () => 'user-wrapped-dek'),
  }
})

vi.mock('@/utils/childDetails', () => ({
  tryDecryptText: vi.fn<() => Promise<string>>(async () => 'Ava'),
}))

import { useAlbumArchiveImport, pendingWork } from '@/composables/useAlbumArchiveImport'
import { uploadEncryptedBlobs } from '@/services/storage'
import {
  completeImportedPhoto,
  createImport,
  importComments,
  uploadImportedPhoto,
  type ImportState,
} from '@/services/archive'
import {
  HEADER_ENTRY,
  buildArchiveHeader,
  photoEntryNames,
  type ArchiveComment,
  type ArchivePhoto,
} from '@/lib/archive/format'
import { createZipStream, type ZipEntry } from '@/lib/export/zip'

const ARCHIVE_ID = '0b6d4a5e-1f37-4a1b-9c1e-2f5a6b7c8d9e'

function comment(ref: string): ArchiveComment {
  return {
    ref,
    body_encrypted: 'Ym9keQ==',
    iv_body: '6'.repeat(32),
    created_at: '2024-06-03T08:00:00+00:00',
    original_author_enc: 'YXV0aG9y',
    iv_original_author: '7'.repeat(32),
  }
}

function photo(ref: string, overrides: Partial<ArchivePhoto> = {}): ArchivePhoto {
  return {
    ref,
    original_mime: 'image/jpeg',
    size_bytes: 10,
    width: 4,
    height: 3,
    taken_at: '2024-06-01T12:00:00.000Z',
    created_at: '2024-06-02T12:00:00.000Z',
    iv_original: '2'.repeat(32),
    iv_thumbnail: '3'.repeat(32),
    name_encrypted: null,
    iv_name: null,
    exif_encrypted: null,
    iv_exif: null,
    lqip_encrypted: null,
    iv_lqip: null,
    encrypted_pek: 'cGVr',
    iv_pek: 'aXZwZWs=',
    tag_refs: [],
    comments: [],
    ...overrides,
  }
}

async function archivePart(
  part: number,
  parts: number,
  photos: ArchivePhoto[],
  archiveId = ARCHIVE_ID,
): Promise<File> {
  const header = buildArchiveHeader({
    archiveId,
    createdAt: new Date('2026-12-01T10:00:00Z'),
    appVersion: '0.1.3',
    part,
    parts,
    photoCount: 3,
    seal: {
      kdf: { name: 'PBKDF2-SHA256', iterations: 600000, salt: 'c'.repeat(64) },
      wrapped_dek: 'd3JhcHBlZA==',
      passphrase_check: { enc: 'Y2hlY2s=', iv: 'e'.repeat(32) },
    },
    child: {
      name_enc: 'bmFtZQ==',
      iv_name: 'f'.repeat(32),
      birth_date_enc: null,
      iv_birth_date: null,
      avatar_color: '#4ECDC4',
    },
    tags: [{ ref: '7', name_encrypted: 'dGFn', iv_name: '1'.repeat(32) }],
  })
  async function* entries(): AsyncGenerator<ZipEntry> {
    yield { name: HEADER_ENTRY, input: JSON.stringify(header) }
    for (const record of photos) {
      const names = photoEntryNames(record.ref)
      yield { name: names.original, input: new TextEncoder().encode(`cipher-original-${record.ref}`) }
      yield { name: names.thumbnail, input: new TextEncoder().encode(`cipher-thumb-${record.ref}`) }
      yield { name: names.json, input: JSON.stringify(record) }
    }
  }
  const bytes = await new Response(createZipStream(entries())).arrayBuffer()
  return new File([bytes], `part-${part}.avapeek`)
}

function serverState(photos: ImportState['photos'] = []): ImportState {
  return {
    child: {
      id: 77,
      slug: 'abc',
      name_enc: 'bmFtZQ==',
      iv_name: 'f'.repeat(32),
      birth_date_enc: null,
      iv_birth_date: null,
      avatar_color: '#4ECDC4',
      role: 'owner',
      archive_id: ARCHIVE_ID,
    },
    tags: [{ ref: '7', id: 501 }],
    photos,
  }
}

const uploads = new Map<string, { original: string; thumbnail: string }>()

beforeEach(() => {
  vi.clearAllMocks()
  authStore.encryptionKeys = []
  uploads.clear()
  let counter = 0
  vi.mocked(uploadEncryptedBlobs).mockImplementation(async (_mime, original, thumbnail) => {
    const uuid = `uuid-${++counter}`
    uploads.set(uuid, { original: await original.text(), thumbnail: await thumbnail.text() })
    return uuid
  })
  vi.mocked(createImport).mockResolvedValue(serverState())
})

async function unlocked(files: File[]) {
  const importer = useAlbumArchiveImport({ minIntervalMs: 0 })
  await importer.load(files)
  expect(await importer.unlock('secret passphrase')).toBe(true)
  return importer
}

describe('pendingWork', () => {
  const record = { ref: 'p', comments: [comment('a'), comment('b')] }

  it('uploads new photos and their comments', () => {
    expect(pendingWork(record, new Map())).toEqual({ upload: true, comments: true })
    expect(pendingWork({ ref: 'p', comments: [] }, new Map())).toEqual({ upload: true, comments: false })
  })

  it('only re-sends comments for a photo whose comments did not all arrive', () => {
    expect(pendingWork(record, new Map([['p', 1]]))).toEqual({ upload: false, comments: true })
  })

  it('skips a photo that is fully imported', () => {
    expect(pendingWork(record, new Map([['p', 2]]))).toEqual({ upload: false, comments: false })
  })
})

describe('useAlbumArchiveImport', () => {
  it('reads every part, counts photos and bytes and notices missing parts', async () => {
    const importer = useAlbumArchiveImport({ minIntervalMs: 0 })
    await importer.load([await archivePart(1, 3, [photo('p1'), photo('p2')]), await archivePart(3, 3, [photo('p3')])])

    expect(importer.state.value).toBe('locked')
    expect(importer.total.value).toBe(3)
    expect(importer.totalBytes.value).toBeGreaterThan(0)
    expect(importer.missingParts.value).toEqual([2])
  })

  it('refuses files from different archives and files that are not archives', async () => {
    const importer = useAlbumArchiveImport({ minIntervalMs: 0 })
    await importer.load([
      await archivePart(1, 2, [photo('p1')]),
      await archivePart(2, 2, [photo('p2')], '11111111-2222-4333-8444-555555555555'),
    ])
    expect(importer.state.value).toBe('error')
    expect(importer.errorMessage.value).toMatch(/different archives/)

    await importer.load([new File(['hello'], 'notes.avapeek')])
    expect(importer.state.value).toBe('error')
    expect(importer.errorMessage.value).toMatch(/isn't an Avapeek album archive/)
  })

  it('stays locked with a clear message on a wrong passphrase', async () => {
    const importer = useAlbumArchiveImport({ minIntervalMs: 0 })
    await importer.load([await archivePart(1, 1, [photo('p1')])])

    expect(await importer.unlock('nope')).toBe(false)
    expect(importer.state.value).toBe('locked')
    expect(importer.errorMessage.value).toMatch(/passphrase/)

    expect(await importer.unlock('secret passphrase')).toBe(true)
    expect(importer.state.value).toBe('ready')
    expect(importer.childName.value).toBe('Ava')
  })

  it('uploads stored ciphertext verbatim with mapped tags, then comments, and registers the key', async () => {
    const importer = await unlocked([
      await archivePart(1, 1, [photo('p1', { tag_refs: ['7'], comments: [comment('c1')] })]),
    ])

    await importer.start()

    expect(importer.state.value).toBe('done')
    expect(importer.imported.value).toBe(1)
    expect(createImport).toHaveBeenCalledWith(
      expect.objectContaining({ archive_id: ARCHIVE_ID }),
      'user-wrapped-dek',
      expect.any(Number),
      expect.any(AbortSignal),
    )
    expect(uploads.get('uuid-1')).toEqual({ original: 'cipher-original-p1', thumbnail: 'cipher-thumb-p1' })
    expect(completeImportedPhoto).toHaveBeenCalledWith(
      77,
      'uuid-1',
      expect.objectContaining({ import_ref: 'p1', tag_ids: [501], encrypted_pek: 'cGVr' }),
      expect.any(AbortSignal),
    )
    expect(importComments).toHaveBeenCalledWith(77, expect.objectContaining({ ref: 'p1' }), expect.any(AbortSignal))
    expect(authStore.encryptionKeys).toEqual([
      expect.objectContaining({ child_id: 77, encrypted_dek: 'user-wrapped-dek', wrap_type: 'kek' }),
    ])
    expect(childStore.setDEK).toHaveBeenCalledWith(77, { dek: 'child' })
  })

  it('resumes: skips imported photos, only re-sends missing comments, uploads the rest', async () => {
    vi.mocked(createImport).mockResolvedValue(
      serverState([
        { ref: 'p1', photo_id: 1, comment_count: 1 },
        { ref: 'p2', photo_id: 2, comment_count: 0 },
      ]),
    )
    const importer = await unlocked([
      await archivePart(1, 2, [photo('p1', { comments: [comment('c1')] }), photo('p2', { comments: [comment('c2')] })]),
      await archivePart(2, 2, [photo('p3')]),
    ])

    await importer.start()

    expect(importer.skipped.value).toBe(1)
    expect(importer.imported.value).toBe(2)
    expect(uploadEncryptedBlobs).toHaveBeenCalledTimes(1)
    expect(completeImportedPhoto).toHaveBeenCalledWith(77, 'uuid-1', expect.objectContaining({ import_ref: 'p3' }), expect.any(AbortSignal))
    expect(vi.mocked(importComments).mock.calls.map((call) => call[1].ref)).toEqual(['p2'])
  })

  it('records a failing photo, carries on, and retries only what is missing', async () => {
    vi.mocked(completeImportedPhoto).mockImplementation(async (_child, uuid) => {
      if (uuid === 'uuid-1') throw { response: { status: 413, data: { message: 'Storage quota exceeded.' } } }
    })
    const importer = await unlocked([await archivePart(1, 1, [photo('p1'), photo('p2')])])

    await importer.start()

    expect(importer.state.value).toBe('done')
    expect(importer.failures.value).toEqual([{ ref: 'p1', message: 'Not enough storage left.' }])
    expect(importer.imported.value).toBe(1)
    expect(importer.canRetry.value).toBe(true)

    // The server now has p2; the retry uploads p1 only.
    vi.mocked(completeImportedPhoto).mockResolvedValue(undefined)
    vi.mocked(createImport).mockResolvedValue(serverState([{ ref: 'p2', photo_id: 2, comment_count: 0 }]))
    await importer.start()

    expect(importer.failures.value).toEqual([])
    expect(importer.imported.value).toBe(1)
    expect(importer.skipped.value).toBe(1)
    expect(vi.mocked(completeImportedPhoto).mock.calls.at(-1)?.[2]).toMatchObject({ import_ref: 'p1' })
  })

  it('falls back to the proxy upload when direct uploads are off', async () => {
    vi.mocked(uploadEncryptedBlobs).mockResolvedValue(null)
    const importer = await unlocked([await archivePart(1, 1, [photo('p1')])])

    await importer.start()

    expect(completeImportedPhoto).not.toHaveBeenCalled()
    const [childId, fields, original, thumbnail] = vi.mocked(uploadImportedPhoto).mock.calls[0]!
    expect(childId).toBe(77)
    expect(fields).toMatchObject({ import_ref: 'p1' })
    expect(await original.text()).toBe('cipher-original-p1')
    expect(await thumbnail.text()).toBe('cipher-thumb-p1')
  })

  it('stops on cancel and can continue later', async () => {
    const importer = await unlocked([await archivePart(1, 1, [photo('p1'), photo('p2')])])
    vi.mocked(uploadEncryptedBlobs).mockImplementationOnce(async () => {
      importer.cancel()
      return 'uuid-x'
    })

    await importer.start()

    expect(importer.state.value).toBe('cancelled')
    expect(importer.canRetry.value).toBe(true)
    expect(completeImportedPhoto).not.toHaveBeenCalled()
  })
})
