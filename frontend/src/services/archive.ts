/**
 * API side of the encrypted album archive. Only ciphertext and opaque refs are sent:
 * the archive's encrypted fields go up exactly as they were exported.
 */
import { api } from '@/services/api'
import { withRateLimitRetry } from '@/services/export'
import type { ArchiveHeader, ArchivePhoto } from '@/lib/archive/format'
import type { ApiChild } from '@/types/child'

export interface ChildTagCiphertext {
  id: number
  name_encrypted: string
  iv_name: string
}

export interface ImportState {
  child: Pick<
    ApiChild,
    'id' | 'slug' | 'name_enc' | 'iv_name' | 'birth_date_enc' | 'iv_birth_date' | 'avatar_color'
  > & { role: 'owner'; archive_id: string }
  tags: Array<{ ref: string; id: number }>
  photos: Array<{ ref: string; photo_id: number; comment_count: number }>
}

/** The child's tags as ciphertext (any member may list them). */
export async function listChildTags(
  childId: number,
  signal?: AbortSignal,
): Promise<ChildTagCiphertext[]> {
  return withRateLimitRetry(
    async () =>
      (await api.get<{ data: ChildTagCiphertext[] }>(`/children/${childId}/tags`, { signal })).data
        .data,
    signal,
  )
}

/**
 * Creates the imported album (or resumes the one created from this archive before) and
 * returns what is already in it.
 */
export async function createImport(
  header: ArchiveHeader,
  userWrappedDek: string,
  totalBytes: number,
  signal?: AbortSignal,
): Promise<ImportState> {
  return withRateLimitRetry(
    async () =>
      (
        await api.post<{ data: ImportState }>(
          '/imports',
          {
            archive_id: header.archive_id,
            ...header.child,
            wrapped_dek: userWrappedDek,
            total_bytes: totalBytes,
            tags: header.tags,
          },
          { signal },
        )
      ).data.data,
    signal,
  )
}

/** Request fields for one archived photo; empty values are left out. */
export function importPhotoFields(
  photo: ArchivePhoto,
  tagIds: number[],
): Record<string, string | number | number[]> {
  const fields: Record<string, string | number | number[] | null> = {
    import_ref: photo.ref,
    iv: photo.iv_original,
    iv_thumbnail: photo.iv_thumbnail,
    original_mime: photo.original_mime,
    size_bytes: photo.size_bytes,
    width: photo.width,
    height: photo.height,
    name_encrypted: photo.name_encrypted,
    iv_name: photo.iv_name,
    exif_encrypted: photo.exif_encrypted,
    iv_exif: photo.iv_exif,
    lqip_encrypted: photo.lqip_encrypted,
    iv_lqip: photo.iv_lqip,
    encrypted_pek: photo.encrypted_pek,
    iv_pek: photo.iv_pek,
    taken_at: photo.taken_at,
    created_at: photo.created_at,
    tag_ids: tagIds,
  }
  const out: Record<string, string | number | number[]> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (value !== null && !(Array.isArray(value) && value.length === 0)) out[key] = value
  }
  return out
}

/** Finishes a direct upload of an archived photo into the imported album. */
export async function completeImportedPhoto(
  childId: number,
  uuid: string,
  fields: Record<string, string | number | number[]>,
  signal?: AbortSignal,
): Promise<void> {
  await withRateLimitRetry(
    () => api.post(`/imports/${childId}/photos/${uuid}/complete`, fields, { signal }),
    signal,
  )
}

/** Proxy upload of an archived photo (when direct uploads are disabled). */
export async function uploadImportedPhoto(
  childId: number,
  fields: Record<string, string | number | number[]>,
  original: Blob,
  thumbnail: Blob,
  signal?: AbortSignal,
): Promise<void> {
  const form = new FormData()
  for (const [key, value] of Object.entries(fields)) {
    if (Array.isArray(value)) {
      for (const item of value) form.append(`${key}[]`, String(item))
    } else {
      form.append(key, String(value))
    }
  }
  form.append('file', original, 'original.enc')
  form.append('thumbnail', thumbnail, 'thumb.webp')
  await withRateLimitRetry(
    () =>
      api.post(`/imports/${childId}/photos`, form, {
        headers: { 'Content-Type': 'multipart/form-data' },
        signal,
      }),
    signal,
  )
}

export const COMMENTS_PER_REQUEST = 200

/** Sends a photo's archived comments; the server skips ones already imported. */
export async function importComments(
  childId: number,
  photo: ArchivePhoto,
  signal?: AbortSignal,
): Promise<void> {
  for (let i = 0; i < photo.comments.length; i += COMMENTS_PER_REQUEST) {
    const batch = photo.comments.slice(i, i + COMMENTS_PER_REQUEST).map((comment) => ({
      photo_ref: photo.ref,
      ref: comment.ref,
      body_encrypted: comment.body_encrypted,
      iv_body: comment.iv_body,
      created_at: comment.created_at,
      original_author_enc: comment.original_author_enc,
      iv_original_author: comment.iv_original_author,
    }))
    await withRateLimitRetry(
      () => api.post(`/imports/${childId}/comments`, { comments: batch }, { signal }),
      signal,
    )
  }
}
