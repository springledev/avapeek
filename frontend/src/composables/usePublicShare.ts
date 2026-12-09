import { computed, onScopeDispose, ref, shallowRef } from 'vue'
import { decryptBlob } from '@/crypto/encrypt'
import { unwrapPEK } from '@/crypto/keychain'
import { importKeyFromFragment } from '@/utils/fragmentKey'
import { base64ToArrayBuffer } from '@/lib/util'
import { resolveFilename } from '@/lib/export/filename'
import { decryptPhotoName } from '@/services/export'
import { decryptedToBlob } from '@/services/storage'
import {
  fetchCiphertext,
  fetchOriginalUrl,
  fetchSharePage,
  isNotFound,
  type PublicSharePhoto,
} from '@/services/publicShare'

/**
 * - loading: first page in flight
 * - ready: photos listed
 * - missing-key: the URL has no usable `#k=` key
 * - bad-key: the key does not open these photos (link copied incompletely)
 * - not-found: unknown, revoked or expired link
 * - error: network or server failure; `retry()` tries again
 */
export type PublicShareStatus = 'loading' | 'ready' | 'missing-key' | 'bad-key' | 'not-found' | 'error'

/**
 * State and decryption for the public share viewer. Everything decrypted stays in memory
 * as object URLs that are revoked when the scope ends: nothing goes to the persistent
 * decrypted cache or Cache Storage, and nothing is sent back to the server.
 */
export function usePublicShare(token: string, fragment: string) {
  const status = ref<PublicShareStatus>('loading')
  const photos = shallowRef<PublicSharePhoto[]>([])
  const total = ref(0)
  const expiresAt = ref<string | null>(null)
  const isLoadingMore = ref(false)
  const currentPage = ref(0)
  const lastPage = ref(1)
  let linkKey: CryptoKey | null = null

  const hasMore = computed(() => status.value === 'ready' && currentPage.value < lastPage.value)

  const peks = new Map<string, Promise<CryptoKey>>()
  const thumbnails = new Map<string, Promise<string>>()
  const originals = new Map<string, Promise<string>>()
  const objectUrls = new Set<string>()
  let disposed = false

  function track(blob: Blob): string {
    const url = URL.createObjectURL(blob)
    if (disposed) {
      URL.revokeObjectURL(url)
      throw new Error('Viewer closed')
    }
    objectUrls.add(url)
    return url
  }

  function pekFor(photo: PublicSharePhoto): Promise<CryptoKey> {
    let pek = peks.get(photo.id)
    if (!pek) {
      if (!linkKey) return Promise.reject(new Error('No link key'))
      pek = unwrapPEK(photo.encrypted_pek, photo.iv_pek, linkKey)
      pek.catch(() => peks.delete(photo.id))
      peks.set(photo.id, pek)
    }
    return pek
  }

  function memo(cache: Map<string, Promise<string>>, id: string, load: () => Promise<string>) {
    let pending = cache.get(id)
    if (!pending) {
      pending = load()
      pending.catch(() => cache.delete(id))
      cache.set(id, pending)
    }
    return pending
  }

  async function loadPage(page: number): Promise<void> {
    const response = await fetchSharePage(token, page)
    currentPage.value = response.meta.current_page
    lastPage.value = response.meta.last_page
    total.value = response.meta.total
    expiresAt.value = response.link.expires_at
    const known = new Set(photos.value.map((p) => p.id))
    photos.value = [...photos.value, ...response.data.filter((p) => !known.has(p.id))]
  }

  async function load(): Promise<void> {
    status.value = 'loading'
    linkKey ??= await importKeyFromFragment(fragment)
    if (!linkKey) {
      status.value = 'missing-key'
      return
    }
    try {
      photos.value = []
      currentPage.value = 0
      await loadPage(1)
    } catch (error) {
      status.value = isNotFound(error) ? 'not-found' : 'error'
      return
    }
    const first = photos.value[0]
    if (first) {
      try {
        await pekFor(first)
      } catch {
        status.value = 'bad-key'
        return
      }
    }
    status.value = 'ready'
  }

  async function loadMore(): Promise<void> {
    if (!hasMore.value || isLoadingMore.value) return
    isLoadingMore.value = true
    try {
      await loadPage(currentPage.value + 1)
    } catch (error) {
      if (isNotFound(error)) status.value = 'not-found'
    } finally {
      isLoadingMore.value = false
    }
  }

  /** Blurred low-quality preview, or null when the photo has none. */
  async function lqipUrl(photo: PublicSharePhoto): Promise<string | null> {
    if (!photo.lqip || !photo.iv_lqip) return null
    const { lqip, iv_lqip } = photo
    return await memo(thumbnails, `lqip:${photo.id}`, async () => {
      const bytes = await decryptBlob(base64ToArrayBuffer(lqip), await pekFor(photo), iv_lqip)
      return track(new Blob([bytes], { type: 'image/webp' }))
    })
  }

  function thumbnailUrl(photo: PublicSharePhoto): Promise<string> {
    return memo(thumbnails, photo.id, async () => {
      const encrypted = await fetchCiphertext(photo.thumbnail_url)
      const bytes = await decryptBlob(encrypted, await pekFor(photo), photo.iv_thumbnail)
      return track(new Blob([bytes], { type: 'image/webp' }))
    })
  }

  async function originalBytes(photo: PublicSharePhoto): Promise<ArrayBuffer> {
    const url = await fetchOriginalUrl(token, photo.id)
    return await decryptBlob(await fetchCiphertext(url), await pekFor(photo), photo.iv_original)
  }

  /** Full-size image for display (HEIC converted). */
  function originalUrl(photo: PublicSharePhoto): Promise<string> {
    return memo(originals, photo.id, async () =>
      track(await decryptedToBlob(await originalBytes(photo), photo.original_mime)),
    )
  }

  /**
   * The original file exactly as uploaded, named after its decrypted original name, or
   * `avapeek-<date>-<position>.<ext>` when it has none.
   */
  async function prepareDownload(photo: PublicSharePhoto): Promise<{ blob: Blob; filename: string }> {
    const bytes = await originalBytes(photo)
    const position = photos.value.findIndex((p) => p.id === photo.id) + 1
    const filename = resolveFilename(
      {
        id: position,
        original_mime: photo.original_mime,
        taken_at: photo.taken_at,
        created_at: photo.taken_at ?? '',
      },
      await decryptPhotoName(photo, await pekFor(photo)),
    )
    return { blob: new Blob([bytes], { type: photo.original_mime }), filename }
  }

  function dispose(): void {
    disposed = true
    for (const url of objectUrls) URL.revokeObjectURL(url)
    objectUrls.clear()
    thumbnails.clear()
    originals.clear()
    peks.clear()
    linkKey = null
  }

  onScopeDispose(dispose)

  return {
    status,
    photos,
    total,
    expiresAt,
    hasMore,
    isLoadingMore,
    load,
    loadMore,
    lqipUrl,
    thumbnailUrl,
    originalUrl,
    prepareDownload,
    dispose,
  }
}
