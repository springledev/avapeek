/**
 * Unauthenticated share-link API. Uses its own HTTP client: no bearer token, no cookies,
 * and none of the app's 401/redirect handling, so a viewer is never sent to a login page.
 * Responses hold ciphertext, link-key PEK wraps and presigned storage URLs only.
 */
import axios from 'axios'

export interface PublicSharePhoto {
  /** The photo uuid. */
  id: string
  encrypted_pek: string
  iv_pek: string
  iv_thumbnail: string
  iv_original: string
  lqip: string | null
  iv_lqip: string | null
  original_mime: string
  size_bytes: number
  width: number | null
  height: number | null
  name_encrypted: string | null
  iv_name: string | null
  taken_at: string | null
  thumbnail_url: string
}

export interface PublicSharePage {
  data: PublicSharePhoto[]
  link: { expires_at: string | null }
  meta: { current_page: number; last_page: number; per_page: number; total: number }
}

const client = axios.create({
  baseURL: import.meta.env.VITE_API_URL || '/api',
  headers: { Accept: 'application/json' },
  withCredentials: false,
  timeout: 30000,
})

export async function fetchSharePage(token: string, page = 1): Promise<PublicSharePage> {
  const response = await client.get<PublicSharePage>(
    `/public/shares/${encodeURIComponent(token)}`,
    { params: { page } },
  )
  return response.data
}

export async function fetchOriginalUrl(token: string, photoId: string): Promise<string> {
  const response = await client.get<{ data: { presigned_url: string } }>(
    `/public/shares/${encodeURIComponent(token)}/photos/${encodeURIComponent(photoId)}/original`,
  )
  return response.data.data.presigned_url
}

/** Downloads a ciphertext blob from storage without credentials or a Referer. */
export async function fetchCiphertext(url: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  const response = await fetch(url, {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal,
  })
  if (!response.ok) throw new Error(`Storage request failed (${response.status})`)
  return await response.arrayBuffer()
}

export function isNotFound(error: unknown): boolean {
  return (error as { response?: { status?: number } } | null)?.response?.status === 404
}
