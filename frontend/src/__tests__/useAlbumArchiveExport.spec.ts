// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/services/api', () => ({
  api: {
    get: vi.fn<(url: string, config?: { params?: Record<string, number> }) => Promise<unknown>>(),
  },
}))

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    isAuthenticated: true,
    kek: { kek: 'user' },
    encryptionKeys: [{ child_id: 1, encrypted_dek: 'user-wrapped', wrap_type: 'kek', key_version: 1 }],
  }),
}))

vi.mock('@/stores/child', () => ({
  useChildStore: () => ({
    ensureDEK: async () => ({ dek: 'child' }),
    children: [
      {
        id: 1,
        name: 'Ava',
        name_enc: 'bmFtZQ==',
        iv_name: 'f'.repeat(32),
        birth_date_enc: null,
        iv_birth_date: null,
        avatar_color: '#4ECDC4',
      },
    ],
  }),
}))

vi.mock('@/crypto/keychain', () => ({
  generateSalt: () => 'a'.repeat(64),
  deriveKEK: vi.fn<(passphrase: string) => Promise<unknown>>(async (passphrase) => ({ kek: passphrase })),
  rewrapDEK: vi.fn<(wrapped: string, oldKek: unknown, newKek: { kek: string }) => Promise<string>>(
    async (_wrapped, _old, newKek) => btoa(`dek@${newKek.kek}`),
  ),
  unwrapDEK: vi.fn<() => Promise<unknown>>(),
  unwrapPEK: vi.fn<() => Promise<unknown>>(),
}))

vi.mock('@/crypto/encrypt', () => ({
  encryptString: vi.fn<(text: string) => Promise<unknown>>(async (text) => ({
    encrypted: btoa(`sealed:${text}`),
    iv: 'b'.repeat(32),
  })),
  decryptBlob: vi.fn<() => Promise<ArrayBuffer>>(),
}))

import { api } from '@/services/api'
import { decryptBlob } from '@/crypto/encrypt'
import { useAlbumArchiveExport } from '@/composables/useAlbumArchiveExport'
import { openZip } from '@/lib/archive/zip-reader'
import { HEADER_ENTRY, parseArchiveHeader, parseArchivePhoto } from '@/lib/archive/format'
import type { ExportSink } from '@/lib/export/sink'
import type { ExportComment, ExportPhoto } from '@/services/export'

function makePhoto(id: number): ExportPhoto {
  return {
    id,
    uuid: `00000000-0000-4000-8000-00000000000${id}`,
    original_mime: 'image/jpeg',
    size_bytes: 100,
    width: 10,
    height: 10,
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
    presigned_url: `https://s3.test/original/${id}`,
    thumbnail_url: `https://s3.test/thumb/${id}`,
  }
}

let photos: ExportPhoto[]
let comments: ExportComment[]

function makeSink() {
  const saved: Array<{ filename: string; bytes: Uint8Array }> = []
  const sink: ExportSink = {
    streaming: false,
    async open(filename) {
      return {
        async write(stream) {
          saved.push({ filename, bytes: new Uint8Array(await new Response(stream).arrayBuffer()) })
        },
        async discard() {},
      }
    },
  }
  return { sink, saved }
}

beforeEach(() => {
  photos = [makePhoto(1), makePhoto(2)]
  comments = [
    {
      id: 9,
      photo_id: 1,
      user_id: 3,
      author_name: 'Grandma',
      body_encrypted: 'Ym9keQ==',
      iv_body: '6'.repeat(32),
      created_at: '2024-06-03T08:00:00+00:00',
    },
  ]
  vi.stubGlobal(
    'fetch',
    vi.fn<(url: string) => Promise<Response>>(async (url) => {
      const [, kind, id] = /s3\.test\/(\w+)\/(\d+)/.exec(url)!
      return new Response(new TextEncoder().encode(`${kind}-ciphertext-${id}`), { status: 200 })
    }),
  )
  vi.mocked(api.get).mockReset()
  vi.mocked(api.get).mockImplementation(async (url) => {
    if (url.endsWith('/export/photos')) {
      return { data: { data: photos, meta: { next_after_id: null, total: photos.length } } }
    }
    if (url.endsWith('/export/comments')) {
      return { data: { data: comments, meta: { next_after_id: null } } }
    }
    if (url.endsWith('/tags')) {
      return { data: { data: [{ id: 7, name_encrypted: 'dGFn', iv_name: '1'.repeat(32), photo_count: 2 }] } }
    }
    throw new Error(`unexpected GET ${url}`)
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useAlbumArchiveExport', () => {
  it('writes a ciphertext-only .avapeek archive with stored bytes verbatim', async () => {
    const { sink, saved } = makeSink()
    const exporter = useAlbumArchiveExport({ createSink: () => sink })
    await exporter.prepare({ id: 1, name: 'Ava' })

    await exporter.start('family photos 2026')

    expect(exporter.state.value).toBe('done')
    expect(saved).toHaveLength(1)
    expect(saved[0]!.filename).toBe('Ava-album-part-01-of-01.avapeek')
    // Nothing was decrypted on the way.
    expect(decryptBlob).not.toHaveBeenCalled()

    const zip = await openZip(new Blob([saved[0]!.bytes as Uint8Array<ArrayBuffer>]))
    const header = parseArchiveHeader(await zip.text(HEADER_ENTRY))
    expect(header.wrapped_dek).toBe(btoa('dek@family photos 2026'))
    expect(header.child.name_enc).toBe('bmFtZQ==')
    expect(header.tags).toEqual([{ ref: '7', name_encrypted: 'dGFn', iv_name: '1'.repeat(32) }])
    expect(header.photo_count).toBe(2)

    const raw = await zip.text(HEADER_ENTRY)
    expect(raw).not.toContain('user-wrapped')
    expect(raw).not.toContain('Ava"')

    const ref = photos[0]!.uuid
    expect(await zip.text(`photos/${ref}.bin`)).toBe('original-ciphertext-1')
    expect(await zip.text(`photos/${ref}.thumb.bin`)).toBe('thumb-ciphertext-1')
    const record = parseArchivePhoto(await zip.text(`photos/${ref}.json`))
    expect(record.encrypted_pek).toBe('cGVr')
    expect(record.tag_refs).toEqual(['7'])
    expect(record.comments).toEqual([
      expect.objectContaining({ ref: '9', original_author_enc: btoa('sealed:Grandma') }),
    ])
    expect(await zip.text(`photos/${ref}.json`)).not.toContain('Grandma')
    expect(await zip.text(`photos/${ref}.json`)).not.toContain('Ana')
  })

  it('keeps the same archive id and sealed key across parts', async () => {
    const { sink, saved } = makeSink()
    const exporter = useAlbumArchiveExport({ createSink: () => sink, partBytes: 100 })
    await exporter.prepare({ id: 1, name: 'Ava' })

    await exporter.start('family photos 2026')

    expect(saved.map((file) => file.filename)).toEqual([
      'Ava-album-part-01-of-02.avapeek',
      'Ava-album-part-02-of-02.avapeek',
    ])
    const headers = await Promise.all(
      saved.map(async (file) =>
        parseArchiveHeader(await (await openZip(new Blob([file.bytes as Uint8Array<ArrayBuffer>]))).text(HEADER_ENTRY)),
      ),
    )
    expect(headers.map((h) => h.part)).toEqual([1, 2])
    expect(headers[0]!.archive_id).toBe(headers[1]!.archive_id)
    expect(headers[0]!.kdf.salt).toBe(headers[1]!.kdf.salt)
    expect(headers[0]!.wrapped_dek).toBe(headers[1]!.wrapped_dek)
  })
})
