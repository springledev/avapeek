/**
 * View-only share links, members side. A fresh link key is generated in the browser,
 * each photo key is re-wrapped under it (`rewrapPEK`) and the raw link key only ever
 * goes into the URL fragment. The server gets the wraps and a label encrypted with the
 * child's key; it returns a token whose hash is all it keeps.
 */
import { api } from '@/services/api'
import { generateDEK, rewrapPEK } from '@/crypto/keychain'
import { encryptString } from '@/crypto/encrypt'
import { decryptText } from '@/services/export'
import { exportKeyToFragment } from '@/utils/fragmentKey'
import { useChildStore } from '@/stores/child'
import type { Child } from '@/types/child'
import type { Photo } from '@/types/photo'

export const MAX_SHARE_LINK_PHOTOS = 500
export const MAX_SHARE_LINK_LABEL = 80

/** Allowed lifetimes in days; null never expires. */
export const SHARE_LINK_EXPIRY_OPTIONS = [1, 7, 30, null] as const
export type ShareLinkExpiry = (typeof SHARE_LINK_EXPIRY_OPTIONS)[number]

export interface ApiShareLink {
  id: number
  label_enc: string | null
  iv_label: string | null
  photo_count: number
  view_count: number
  expires_at: string | null
  created_at: string
  created_by: { id: number; display_name: string | null }
}

export interface ShareLinkSummary extends Omit<ApiShareLink, 'label_enc' | 'iv_label'> {
  /** Decrypted label; null when none was set or it cannot be decrypted. */
  label: string | null
}

export interface CreatedShareLink {
  url: string
  link: ApiShareLink
}

/** `<origin>/s/<token>#k=<key>`: the key part never reaches the server. */
export function buildShareUrl(origin: string, token: string, keyFragment: string): string {
  return `${origin}/s/${encodeURIComponent(token)}#k=${keyFragment}`
}

/**
 * Kids a link for these photos can be made in: every photo must be in the kid, the user
 * must hold the kid's key, and be owner/admin there or the uploader of every photo with
 * upload permission (the server enforces the same rule).
 */
export function shareLinkTargets(
  photos: readonly Photo[],
  children: readonly Child[],
  userId: number | null,
  hasKey: (childId: number) => boolean,
): Child[] {
  if (photos.length === 0 || userId === null) return []
  return children.filter((child) => {
    if (!hasKey(child.id)) return false
    if (!photos.every((p) => p.children.some((c) => c.id === child.id))) return false
    if (child.role === 'owner' || child.role === 'admin') return true
    return child.can_upload !== false && photos.every((p) => p.uploaded_by === userId)
  })
}

export async function createShareLink(
  photos: readonly Photo[],
  childId: number,
  options: { expiresInDays: ShareLinkExpiry; label: string },
): Promise<CreatedShareLink> {
  if (photos.length === 0 || photos.length > MAX_SHARE_LINK_PHOTOS) {
    throw new Error('Unsupported number of photos')
  }
  const childStore = useChildStore()
  const childDek = await childStore.ensureDEK(childId)
  const linkKey = await generateDEK()

  const entries = []
  for (const photo of photos) {
    const wrap = photo.children.find((c) => c.id === childId)
    if (!wrap) throw new Error('Photo is not in this album')
    entries.push({
      photo_id: photo.id,
      ...(await rewrapPEK(wrap.encrypted_pek, wrap.iv_pek, childDek, linkKey)),
    })
  }

  const label = options.label.trim().slice(0, MAX_SHARE_LINK_LABEL)
  const encryptedLabel = label ? await encryptString(label, childDek) : null

  const response = await api.post<{ data: ApiShareLink & { token: string } }>(
    `/children/${childId}/share-links`,
    {
      photos: entries,
      expires_in_days: options.expiresInDays,
      label_enc: encryptedLabel?.encrypted ?? null,
      iv_label: encryptedLabel?.iv ?? null,
    },
  )
  const { token, ...link } = response.data.data
  const url = buildShareUrl(window.location.origin, token, await exportKeyToFragment(linkKey))
  return { url, link }
}

export async function listShareLinks(childId: number): Promise<ShareLinkSummary[]> {
  const response = await api.get<{ data: ApiShareLink[] }>(`/children/${childId}/share-links`)
  const dek = await useChildStore().tryGetChildDEK(childId)
  return await Promise.all(
    response.data.data.map(async ({ label_enc, iv_label, ...rest }) => {
      let label: string | null = null
      if (dek && label_enc && iv_label) {
        try {
          label = await decryptText(label_enc, iv_label, dek)
        } catch {
          // Never show ciphertext.
        }
      }
      return { ...rest, label }
    }),
  )
}

export async function revokeShareLink(linkId: number): Promise<void> {
  await api.delete(`/share-links/${linkId}`)
}
