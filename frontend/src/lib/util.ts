import { buildKeyFragment, recallCreatedKey } from '@/utils/fragmentKey'

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes.buffer
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary)
}

/** Rough size for export and import summaries: "12 KB", "340 MB", "1.4 GB". */
export function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(0)} MB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

/**
 * Extracts a server-provided error message from an unknown throwable,
 * falling back to a friendly default.
 */
export function apiErrorMessage(err: unknown, fallback: string): string {
  const response = (err as { response?: { data?: { message?: string } } } | null)?.response
  return response?.data?.message || fallback
}

/**
 * A log-safe summary of an error. Axios errors carry the request body (which holds
 * the auth hash), so they must never be logged whole.
 */
export function safeErrorSummary(err: unknown): string {
  const e = err as { response?: { status?: number }; message?: string } | null
  const status = e?.response?.status
  const message = typeof e?.message === 'string' ? e.message : 'unknown error'
  return status ? `HTTP ${status}: ${message}` : message
}

/**
 * First field message from a Laravel 422 response, or null when the error has none.
 */
export function firstValidationError(err: unknown): string | null {
  const errors = (err as { response?: { data?: { errors?: Record<string, string[]> } } } | null)
    ?.response?.data?.errors
  if (!errors) return null
  const firstKey = Object.keys(errors)[0]
  return firstKey ? (errors[firstKey]?.[0] ?? null) : null
}

/**
 * Build the shareable invite link for a pending invite token. The `#k=` fragment (the key to
 * the child's name) is added when this browser created the invite.
 */
export function inviteLinkFromToken(token: string): string {
  const key = recallCreatedKey(token)
  return `${window.location.origin}/invite/${token}${key ? buildKeyFragment(key) : ''}`
}

/** Copy a pending invite's link to the clipboard; returns whether it worked. */
export async function copyInviteLink(token: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(inviteLinkFromToken(token))
    return true
  } catch {
    return false
  }
}
