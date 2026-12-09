import { describe, it, expect, vi, beforeEach } from 'vitest'

const post = vi.hoisted(() => vi.fn<(url: string, body: unknown) => Promise<unknown>>())
const get = vi.hoisted(() => vi.fn<(url: string) => Promise<unknown>>())
vi.mock('@/services/api', () => ({ api: { post, get, delete: vi.fn<() => Promise<unknown>>() } }))

const childDek = vi.hoisted(() => ({ key: null as CryptoKey | null }))
vi.mock('@/stores/child', () => ({
  useChildStore: () => ({
    ensureDEK: async () => childDek.key!,
    tryGetChildDEK: async () => childDek.key,
  }),
}))

import {
  buildShareUrl,
  createShareLink,
  listShareLinks,
  shareLinkTargets,
} from '@/services/shareLinks'
import { generateDEK, generatePEK, unwrapPEK, wrapPEKWithDEK } from '@/crypto/keychain'
import { encryptString } from '@/crypto/encrypt'
import { importKeyFromFragment } from '@/utils/fragmentKey'
import type { Child } from '@/types/child'
import type { Photo } from '@/types/photo'

function child(id: number, role: string, canUpload = true): Child {
  return { id, name: `kid${id}`, role, can_upload: canUpload } as Child
}

function photo(id: number, childIds: number[], uploadedBy = 1): Photo {
  return {
    id,
    uploaded_by: uploadedBy,
    children: childIds.map((c) => ({ id: c, name: '', avatar_color: null, encrypted_pek: '', iv_pek: '' })),
  } as unknown as Photo
}

beforeEach(async () => {
  vi.clearAllMocks()
  childDek.key = await generateDEK()
})

describe('shareLinkTargets', () => {
  const hasKey = () => true

  it('offers kids that hold every photo and that the user manages', () => {
    const kids = [child(1, 'owner'), child(2, 'admin'), child(3, 'owner')]
    const photos = [photo(10, [1, 2]), photo(11, [1, 2, 3])]
    expect(shareLinkTargets(photos, kids, 5, hasKey).map((c) => c.id)).toEqual([1, 2])
  })

  it('lets members share only their own uploads, and only with upload permission', () => {
    const kids = [child(1, 'member'), child(2, 'member', false)]
    expect(shareLinkTargets([photo(10, [1, 2], 5)], kids, 5, hasKey).map((c) => c.id)).toEqual([1])
    expect(shareLinkTargets([photo(10, [1], 5), photo(11, [1], 6)], kids, 5, hasKey)).toEqual([])
  })

  it('skips kids whose key the user does not hold', () => {
    expect(shareLinkTargets([photo(10, [1])], [child(1, 'owner')], 5, () => false)).toEqual([])
  })
})

describe('createShareLink', () => {
  it('sends only link-key wraps and an encrypted label, and puts the key in the fragment', async () => {
    const pek = await generatePEK()
    const wrap = await wrapPEKWithDEK(pek, childDek.key!)
    const p = photo(10, [])
    p.children = [{ id: 3, name: 'x', avatar_color: null, ...wrap }]
    post.mockResolvedValue({
      data: { data: { id: 7, token: 'T'.repeat(43), photo_count: 1, label_enc: 'x', iv_label: 'y' } },
    })

    const { url, link } = await createShareLink([p], 3, { expiresInDays: 7, label: '  Grandma  ' })

    const [endpoint, body] = post.mock.calls[0] as [string, Record<string, unknown>]
    expect(endpoint).toBe('/children/3/share-links')
    expect(body.expires_in_days).toBe(7)
    expect(body.label_enc).toEqual(expect.any(String))
    expect(body.iv_label).toMatch(/^[0-9a-f]{32}$/)
    expect(JSON.stringify(body)).not.toContain('Grandma')

    const [entry] = body.photos as Array<{ photo_id: number; encrypted_pek: string; iv_pek: string }>
    expect(entry!.photo_id).toBe(10)
    expect(entry!.encrypted_pek).not.toBe(wrap.encrypted_pek)

    expect(url.startsWith(`${window.location.origin}/s/${'T'.repeat(43)}#k=`)).toBe(true)
    expect(link).not.toHaveProperty('token')

    // The fragment key opens the new wrap, and the server body never carried it.
    const fragment = url.slice(url.indexOf('#'))
    expect(JSON.stringify(body)).not.toContain(fragment.slice(3))
    const linkKey = await importKeyFromFragment(fragment)
    await expect(unwrapPEK(entry!.encrypted_pek, entry!.iv_pek, linkKey!)).resolves.toBeDefined()
  })

  it('refuses photos outside the chosen kid before calling the server', async () => {
    await expect(createShareLink([photo(10, [1])], 3, { expiresInDays: null, label: '' })).rejects.toThrow('not in this album')
    expect(post).not.toHaveBeenCalled()
  })
})

describe('listShareLinks', () => {
  it('decrypts labels with the kid key and never shows ciphertext', async () => {
    const label = await encryptString('For grandma', childDek.key!)
    get.mockResolvedValue({
      data: {
        data: [
          { id: 1, label_enc: label.encrypted, iv_label: label.iv, photo_count: 2 },
          { id: 2, label_enc: 'garbage', iv_label: '0'.repeat(32), photo_count: 1 },
          { id: 3, label_enc: null, iv_label: null, photo_count: 1 },
        ],
      },
    })

    const links = await listShareLinks(4)
    expect(get).toHaveBeenCalledWith('/children/4/share-links')
    expect(links.map((l) => l.label)).toEqual(['For grandma', null, null])
    expect(links[0]).not.toHaveProperty('label_enc')
  })
})

describe('buildShareUrl', () => {
  it('keeps the key in the fragment', () => {
    expect(buildShareUrl('https://a.test', 'abc', 'KEY')).toBe('https://a.test/s/abc#k=KEY')
  })
})
