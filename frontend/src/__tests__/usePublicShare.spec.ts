import { describe, it, expect, vi, beforeEach } from 'vitest'
import { effectScope } from 'vue'

const api = vi.hoisted(() => ({
  fetchSharePage: vi.fn<(token: string, page?: number) => Promise<unknown>>(),
  fetchOriginalUrl: vi.fn<(token: string, id: string) => Promise<string>>(),
  fetchCiphertext: vi.fn<(url: string) => Promise<ArrayBuffer>>(),
}))

vi.mock('@/services/publicShare', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/publicShare')>()),
  ...api,
}))

vi.mock('@/services/storage', () => ({
  decryptedToBlob: vi.fn<(bytes: ArrayBuffer, mime: string) => Promise<Blob>>(
    async (bytes, mime) => new Blob([bytes], { type: mime }),
  ),
}))

import { usePublicShare } from '@/composables/usePublicShare'
import { generateDEK, generatePEK, wrapPEKWithDEK } from '@/crypto/keychain'
import { encryptBuffer, encryptString } from '@/crypto/encrypt'
import { exportKeyToFragment } from '@/utils/fragmentKey'
import type { PublicSharePhoto } from '@/services/publicShare'

const TOKEN = 'a'.repeat(43)
const createdUrls: Blob[] = []

interface Fixture {
  fragment: string
  photo: PublicSharePhoto
  thumbnail: ArrayBuffer
  original: ArrayBuffer
}

async function fixture(name: string | null = 'beach.jpg'): Promise<Fixture> {
  const linkKey = await generateDEK()
  const pek = await generatePEK()
  const wrap = await wrapPEKWithDEK(pek, linkKey)
  const thumb = await encryptBuffer(new Uint8Array([9, 9]).buffer, pek)
  const original = await encryptBuffer(new Uint8Array([1, 2, 3, 4]).buffer, pek)
  const encName = name ? await encryptString(name, pek) : null
  return {
    fragment: `#k=${await exportKeyToFragment(linkKey)}`,
    thumbnail: thumb.encrypted,
    original: original.encrypted,
    photo: {
      id: '00000000-0000-4000-8000-000000000001',
      encrypted_pek: wrap.encrypted_pek,
      iv_pek: wrap.iv_pek,
      iv_thumbnail: thumb.iv,
      iv_original: original.iv,
      lqip: null,
      iv_lqip: null,
      original_mime: 'image/jpeg',
      size_bytes: 4,
      width: 10,
      height: 10,
      name_encrypted: encName?.encrypted ?? null,
      iv_name: encName?.iv ?? null,
      taken_at: '2026-05-01T10:00:00.000Z',
      thumbnail_url: 'https://storage.test/thumb',
    },
  }
}

function page(photos: PublicSharePhoto[], current = 1, last = 1) {
  return {
    data: photos,
    link: { expires_at: null },
    meta: { current_page: current, last_page: last, per_page: 60, total: photos.length },
  }
}

function setup(fragment: string) {
  const scope = effectScope()
  const share = scope.run(() => usePublicShare(TOKEN, fragment))!
  return { scope, share }
}

beforeEach(() => {
  vi.clearAllMocks()
  createdUrls.length = 0
  let n = 0
  vi.stubGlobal('URL', Object.assign(URL, {
    createObjectURL: vi.fn<(blob: Blob) => string>((blob) => {
      createdUrls.push(blob)
      return `blob:test/${++n}`
    }),
    revokeObjectURL: vi.fn<(url: string) => void>(),
  }))
})

describe('usePublicShare', () => {
  it('reports a missing key without calling the server', async () => {
    const { share } = setup('')
    await share.load()
    expect(share.status.value).toBe('missing-key')
    expect(api.fetchSharePage).not.toHaveBeenCalled()
  })

  it('maps a 404 to not-found and other failures to error', async () => {
    const { fragment } = await fixture()
    api.fetchSharePage.mockRejectedValueOnce({ response: { status: 404 } })
    const first = setup(fragment).share
    await first.load()
    expect(first.status.value).toBe('not-found')

    api.fetchSharePage.mockRejectedValueOnce(new Error('network'))
    const second = setup(fragment).share
    await second.load()
    expect(second.status.value).toBe('error')
  })

  it('detects a key that does not open the photos', async () => {
    const { photo } = await fixture()
    const other = await fixture()
    api.fetchSharePage.mockResolvedValue(page([photo]))
    const { share } = setup(other.fragment)
    await share.load()
    expect(share.status.value).toBe('bad-key')
  })

  it('lists photos and decrypts thumbnails with the link-wrapped PEK', async () => {
    const f = await fixture()
    api.fetchSharePage.mockResolvedValue(page([f.photo]))
    api.fetchCiphertext.mockResolvedValue(f.thumbnail)
    const { share } = setup(f.fragment)

    await share.load()
    expect(share.status.value).toBe('ready')
    expect(api.fetchSharePage).toHaveBeenCalledWith(TOKEN, 1)

    const url = await share.thumbnailUrl(f.photo)
    expect(url).toMatch(/^blob:/)
    expect(api.fetchCiphertext).toHaveBeenCalledWith('https://storage.test/thumb')
    const blob = createdUrls[0]!
    expect(blob.type).toBe('image/webp')
    expect(new Uint8Array(await blob.arrayBuffer()).join()).toBe('9,9')

    // Memoised: a second call neither refetches nor decrypts again.
    await share.thumbnailUrl(f.photo)
    expect(api.fetchCiphertext).toHaveBeenCalledTimes(1)
  })

  it('downloads the original under its decrypted name, or a position-based fallback', async () => {
    const named = await fixture('beach.jpg')
    api.fetchSharePage.mockResolvedValue(page([named.photo]))
    api.fetchOriginalUrl.mockResolvedValue('https://storage.test/original')
    api.fetchCiphertext.mockResolvedValue(named.original)
    const { share } = setup(named.fragment)
    await share.load()

    const { blob, filename } = await share.prepareDownload(named.photo)
    expect(api.fetchOriginalUrl).toHaveBeenCalledWith(TOKEN, named.photo.id)
    expect(filename).toBe('beach.jpg')
    expect(blob.type).toBe('image/jpeg')
    expect(new Uint8Array(await blob.arrayBuffer()).join()).toBe('1,2,3,4')

    const unnamed = await fixture(null)
    api.fetchSharePage.mockResolvedValue(page([unnamed.photo]))
    api.fetchCiphertext.mockResolvedValue(unnamed.original)
    const second = setup(unnamed.fragment).share
    await second.load()
    expect((await second.prepareDownload(unnamed.photo)).filename).toBe('avapeek-20260501-1.jpg')
  })

  it('pages through large links', async () => {
    const f = await fixture()
    const second = { ...f.photo, id: '00000000-0000-4000-8000-000000000002' }
    api.fetchSharePage
      .mockResolvedValueOnce(page([f.photo], 1, 2))
      .mockResolvedValueOnce(page([second], 2, 2))
    const { share } = setup(f.fragment)
    await share.load()
    expect(share.hasMore.value).toBe(true)

    await share.loadMore()
    expect(api.fetchSharePage).toHaveBeenLastCalledWith(TOKEN, 2)
    expect(share.photos.value.map((p) => p.id)).toEqual([f.photo.id, second.id])
    expect(share.hasMore.value).toBe(false)
  })

  it('revokes every object URL when the scope ends', async () => {
    const f = await fixture()
    api.fetchSharePage.mockResolvedValue(page([f.photo]))
    api.fetchCiphertext.mockResolvedValue(f.thumbnail)
    const { scope, share } = setup(f.fragment)
    await share.load()
    const url = await share.thumbnailUrl(f.photo)

    scope.stop()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(url)
  })
})
