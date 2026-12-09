import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import type { AxiosResponse } from 'axios'
import { nextTick } from 'vue'

vi.mock('@/services/api', () => ({
  api: {
    get: vi.fn<(url: string, config?: unknown) => Promise<unknown>>(),
    post: vi.fn<(url: string, data?: unknown) => Promise<unknown>>(),
    delete: vi.fn<(url: string) => Promise<unknown>>(),
  },
  default: {
    setAuthToken: vi.fn<(token: string) => void>(),
    clearAuthToken: vi.fn<() => void>(),
  },
}))

vi.mock('@/crypto/encrypt', () => ({
  encryptString:
    vi.fn<(text: string, dek: CryptoKey) => Promise<{ encrypted: string; iv: string }>>(),
  decryptBlob: vi.fn<(buffer: ArrayBuffer, dek: CryptoKey, iv: string) => Promise<ArrayBuffer>>(),
}))

vi.mock('@/services/storage', () => ({
  getPEKForPhoto: vi.fn<(children: PhotoChild[]) => Promise<CryptoKey | null>>(
    async () => ({}) as unknown as CryptoKey,
  ),
  fetchThumbnail: vi.fn<(id: number) => Promise<string>>(async () => 'blob:thumb'),
  fetchOriginal: vi.fn<() => Promise<string>>(async () => 'blob:original'),
  cleanupComponent: vi.fn<() => void>(),
  fetchAndDecrypt: vi.fn<() => Promise<ArrayBuffer>>(),
  preloadOriginal: vi.fn<() => Promise<void>>(),
}))

import PhotoViewer from '@/components/PhotoViewer.vue'
import { api } from '@/services/api'
import { decryptBlob } from '@/crypto/encrypt'
import { fetchThumbnail } from '@/services/storage'
import { useChildStore } from '@/stores/child'
import { useCommentsStore } from '@/stores/comments'
import type { Child } from '@/types/child'
import type {
  CommentListResponse,
  DecryptedComment,
  Photo,
  PhotoChild,
  PhotoComment,
} from '@/types/photo'

const HEX_IV = '00112233445566778899aabbccddeeff'

function ok<T>(data: T): AxiosResponse<T> {
  return {
    data,
    status: 200,
    statusText: 'OK',
    headers: {},
    config: { headers: {} },
  } as unknown as AxiosResponse<T>
}

function makePhotoComment(id: number, createdAt: string): PhotoComment {
  return {
    id,
    user_id: 7,
    author_name: `Ana ${id}`,
    body_encrypted: btoa('ciphertext'),
    iv_body: HEX_IV,
    created_at: createdAt,
  }
}

function makeListResponse(items: PhotoComment[]): CommentListResponse {
  return {
    data: items,
    meta: { current_page: 1, last_page: 1, per_page: 50, total: items.length },
  }
}

function encoded(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer
}

function makePhoto(overrides: Partial<Photo> = {}): Photo {
  return {
    id: 5,
    uuid: 'photo-5',
    uploaded_by: 1,
    original_path: 'originals/5.jpg',
    thumbnail_path: 'thumbs/5.webp',
    thumbnail_url: 'https://example.test/thumb',
    iv_original: 'iv-orig',
    iv_thumbnail: 'iv-thumb',
    original_mime: 'image/jpeg',
    size_bytes: 1024,
    width: 800,
    height: 600,
    exif_encrypted: null,
    iv_exif: null,
    taken_at: null,
    created_at: '2026-09-01T00:00:00.000Z',
    tags: [],
    children: [{ id: 1, avatar_color: null, encrypted_pek: 'pek', iv_pek: 'iv' }],
    comment_count: 3,
    ...overrides,
  }
}

function makeChild(): Child {
  return {
    id: 1,
    slug: 'mia',
    name_enc: 'enc',
    iv_name: 'iv',
    birth_date_enc: null,
    iv_birth_date: null,
    name: 'Mia',
    birth_date: null,
    avatar_color: null,
    age: '4',
    role: 'owner',
    relationship: 'parent',
    storage_used: 0,
    storage_limit_bytes: 100,
    storage_percentage: 0,
    created_at: '2026-01-01T00:00:00.000Z',
  }
}

function makeDecrypted(id: number, text: string): DecryptedComment {
  return {
    id,
    user_id: 7,
    author_name: `Ana ${id}`,
    text,
    created_at: `2026-09-17T1${id}:00:00.000Z`,
  }
}

function mountViewer(photo: Photo, options: { attach?: boolean } = {}) {
  const pinia: Pinia = createPinia()
  setActivePinia(pinia)
  useChildStore().children = [makeChild()]

  const wrapper = mount(PhotoViewer, {
    props: {
      photo,
      hasPrev: false,
      hasNext: true,
      canDelete: true,
      canEdit: true,
      childBirthDate: null,
    },
    global: {
      plugins: [pinia],
      stubs: { teleport: true },
    },
    attachTo: options.attach ? document.body : undefined,
  })
  return { wrapper, pinia }
}

async function mockThreeComments() {
  vi.mocked(api.get).mockResolvedValue(
    ok(
      makeListResponse([
        makePhotoComment(1, '2026-09-17T10:00:00.000Z'),
        makePhotoComment(2, '2026-09-17T11:00:00.000Z'),
        makePhotoComment(3, '2026-09-17T12:00:00.000Z'),
      ]),
    ),
  )
  vi.mocked(decryptBlob).mockResolvedValue(encoded('Nice one!'))
}

describe('PhotoViewer', () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset()
    vi.mocked(decryptBlob).mockReset()
    setActivePinia(createPinia())
  })

  it('shows "View all N comments" in the collapsed preview when more than two comments', async () => {
    await mockThreeComments()
    const { wrapper } = mountViewer(makePhoto())

    await vi.waitFor(() => {
      expect(wrapper.findAll('.viewer__preview-item')).toHaveLength(2)
    })
    expect(wrapper.text()).toContain('View all 3 comments')
    expect(wrapper.text()).toContain('Ana 3')
    wrapper.unmount()
  })

  it('does not render a favorite button', async () => {
    vi.mocked(api.get).mockResolvedValue(ok(makeListResponse([])))
    const { wrapper } = mountViewer(makePhoto())
    await flushPromises()

    expect(wrapper.find('[aria-label="Favorite"]').exists()).toBe(false)
    wrapper.unmount()
  })

  describe('info details', () => {
    async function openInfo(photo: Photo) {
      vi.mocked(api.get).mockResolvedValue(ok(makeListResponse([])))
      const view = mountViewer(photo)
      await flushPromises()
      await view.wrapper.find('[aria-label="More actions"]').trigger('click')
      const info = view.wrapper.findAll('[role="menuitem"]').find((el) => el.text() === 'Info')
      await info?.trigger('click')
      return view.wrapper
    }

    it('shows date taken, uploader and decrypted filename', async () => {
      vi.mocked(decryptBlob).mockResolvedValue(encoded('beach.jpg'))
      const wrapper = await openInfo(
        makePhoto({
          taken_at: '2026-07-04T12:00:00.000Z',
          uploader_name: 'Ana',
          name_encrypted: btoa('cipher'),
          iv_name: HEX_IV,
        }),
      )
      await vi.waitFor(() => {
        expect(wrapper.find('[data-test="info-filename"]').text()).toBe('beach.jpg')
      })
      expect(wrapper.find('[data-test="info-taken"]').text()).toContain('2026')
      expect(wrapper.find('[data-test="info-uploader"]').text()).toBe('Ana')
      wrapper.unmount()
    })

    it('falls back to Unknown for older photos without these values', async () => {
      const wrapper = await openInfo(makePhoto())
      for (const key of ['taken', 'uploader', 'filename']) {
        expect(wrapper.find(`[data-test="info-${key}"]`).text()).toBe('Unknown')
      }
      wrapper.unmount()
    })

    it('falls back to Unknown when the filename cannot be decrypted', async () => {
      vi.mocked(decryptBlob).mockRejectedValue(new Error('bad key'))
      const wrapper = await openInfo(makePhoto({ name_encrypted: btoa('x'), iv_name: HEX_IV }))
      expect(wrapper.find('[data-test="info-filename"]').text()).toBe('Unknown')
      wrapper.unmount()
    })
  })

  it('condensed action row exposes a MessageSquare button with the count and a ⋮ menu', async () => {
    await mockThreeComments()
    const { wrapper } = mountViewer(makePhoto())

    await vi.waitFor(() => {
      expect(wrapper.findAll('.viewer__preview-item')).toHaveLength(2)
    })

    const commentsBtn = wrapper.find('[aria-label="Show comments"]')
    expect(commentsBtn.exists()).toBe(true)
    expect(commentsBtn.text()).toContain('3')
    expect(wrapper.find('[aria-label="More actions"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('tapping ⋮ reveals the overflow menu with Download and Edit items', async () => {
    await mockThreeComments()
    const { wrapper } = mountViewer(makePhoto())

    await vi.waitFor(() => {
      expect(wrapper.findAll('.viewer__preview-item')).toHaveLength(2)
    })

    await wrapper.find('[aria-label="More actions"]').trigger('click')
    await nextTick()

    const menu = wrapper.find('[role="menu"]')
    expect(menu.exists()).toBe(true)
    expect(menu.text()).toContain('Download')
    expect(menu.text()).toContain('Edit')
    wrapper.unmount()
  })

  describe('tags', () => {
    const taggedPhoto = () =>
      makePhoto({
        tags: [
          { id: 11, child_id: 1, name_encrypted: 'x', iv_name: 'y', name: 'park' },
          {
            id: 12,
            child_id: 1,
            name_encrypted: 'x',
            iv_name: 'y',
            name: 'first day at the big school',
          },
        ],
      })

    beforeEach(() => {
      vi.mocked(api.get).mockResolvedValue(ok(makeListResponse([])))
    })

    it('shows a read-only tag strip that opens the tags sheet', async () => {
      const { wrapper } = mountViewer(taggedPhoto())

      const strip = wrapper.find('.viewer__tags')
      expect(strip.text()).toContain('park')
      expect(strip.text()).toContain('2')
      expect(strip.find('.tag-chip__remove').exists()).toBe(false)
      expect(wrapper.find('.info-sheet').exists()).toBe(false)

      await strip.trigger('click')

      const sheet = wrapper.find('.info-sheet')
      expect(sheet.exists()).toBe(true)
      expect(sheet.findAll('.tag-chip__remove')).toHaveLength(2)
      wrapper.unmount()
    })

    it('emits tagRemoved from the sheet and hides the strip when a photo has no tags', async () => {
      const { wrapper } = mountViewer(taggedPhoto())
      await wrapper.find('.viewer__tags').trigger('click')

      await wrapper.find('[aria-label="Remove tag park"]').trigger('click')
      expect(wrapper.emitted('tagRemoved')?.[0]).toEqual([5, 11])
      wrapper.unmount()

      const empty = mountViewer(makePhoto())
      expect(empty.wrapper.find('.viewer__tags').exists()).toBe(false)
      await empty.wrapper.find('[aria-label="More actions"]').trigger('click')
      const info = empty.wrapper.findAll('[role="menuitem"]').find((el) => el.text() === 'Info')
      await info?.trigger('click')
      expect(empty.wrapper.find('.info-sheet').text()).toContain('No tags yet')
      empty.wrapper.unmount()
    })

    it('Escape inside the open sheet closes the sheet but not the viewer', async () => {
      const { wrapper } = mountViewer(taggedPhoto(), { attach: true })
      await wrapper.find('.viewer__tags').trigger('click')
      expect(wrapper.find('.info-sheet').exists()).toBe(true)

      await wrapper.find('[role="dialog"]').trigger('keydown', { key: 'Escape' })
      await nextTick()

      expect(wrapper.find('.info-sheet').exists()).toBe(false)
      expect(wrapper.emitted('close')).toBeUndefined()
      wrapper.unmount()
    })
  })

  it('renders cached comments instantly with no loading flash', () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    useChildStore().children = [makeChild()]

    const commentsStore = useCommentsStore()
    commentsStore.comments.set(5, [makeDecrypted(1, 'Nice one!'), makeDecrypted(2, 'So cute')])
    commentsStore.status.set(5, 'ready')

    const wrapper = mount(PhotoViewer, {
      props: {
        photo: makePhoto({ comment_count: 2 }),
        hasPrev: false,
        hasNext: true,
        canDelete: true,
        canEdit: true,
        childBirthDate: null,
      },
      global: { plugins: [pinia], stubs: { teleport: true } },
    })

    expect(wrapper.text()).not.toContain('Loading')
    expect(wrapper.findAll('.viewer__preview-item')).toHaveLength(2)
    expect(wrapper.text()).toContain('Nice one!')
    expect(wrapper.text()).not.toContain('View all')
    wrapper.unmount()
  })

  it('shows skeleton lines (never "Loading comments" text) while fetching an uncached photo', async () => {
    let resolveGet: ((value: AxiosResponse<CommentListResponse>) => void) | undefined
    vi.mocked(api.get).mockReturnValue(
      new Promise<AxiosResponse<CommentListResponse>>((resolve) => {
        resolveGet = resolve
      }),
    )

    const { wrapper } = mountViewer(makePhoto())
    await flushPromises()

    expect(wrapper.find('.viewer__skeleton').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('Loading comments')

    resolveGet!(ok(makeListResponse([makePhotoComment(1, '2026-09-17T10:00:00.000Z')])))
    vi.mocked(decryptBlob).mockResolvedValue(encoded('Late'))
    await vi.waitFor(() => {
      expect(wrapper.find('.viewer__skeleton').exists()).toBe(false)
    })
    wrapper.unmount()
  })

  it('keeps the previous thumbnail visible while the next photo loads (no black flash)', async () => {
    vi.mocked(api.get).mockResolvedValue(ok(makeListResponse([])))
    vi.mocked(fetchThumbnail).mockImplementation(async (id: number) => `blob:thumb-${id}`)

    const { wrapper } = mountViewer(makePhoto({ id: 5 }))
    await vi.waitFor(() => {
      expect(wrapper.find('.viewer__img--thumb').attributes('src')).toBe('blob:thumb-5')
    })

    await wrapper.setProps({ photo: makePhoto({ id: 6 }) })

    const heldThumb = wrapper.find('.viewer__img--thumb')
    expect(heldThumb.exists()).toBe(true)
    expect(heldThumb.attributes('src')).toBe('blob:thumb-5')
    expect(wrapper.find('.viewer__loading').exists()).toBe(true)

    await vi.waitFor(() => {
      expect(wrapper.find('.viewer__img--thumb').attributes('src')).toBe('blob:thumb-6')
    })
    expect(wrapper.find('.viewer__loading').exists()).toBe(false)

    vi.mocked(fetchThumbnail).mockReset()
    vi.mocked(fetchThumbnail).mockImplementation(async () => 'blob:thumb')
    wrapper.unmount()
  })
})
