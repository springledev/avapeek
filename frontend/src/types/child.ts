/** A per-child tag as returned by the API: the name is ciphertext (child DEK). */
export interface ChildTag {
  id: number
  name_encrypted: string
  iv_name: string
  photo_count: number
  created_at: string
}

/** A child tag after client-side decryption of its name. */
export interface DecryptedChildTag extends ChildTag {
  child_id: number
  name: string
  normalized: string
}

/** A child as the API returns it: name and birth date are ciphertext (child DEK). */
export interface ApiChild {
  id: number
  slug: string
  name_enc: string
  iv_name: string
  birth_date_enc: string | null
  iv_birth_date: string | null
  avatar_color: string | null
  role: string
  relationship: string | null
  /** Owners and admins always can; members only when granted. Absent means allowed. */
  can_upload?: boolean
  storage_used: number
  storage_limit_bytes: number | null
  storage_percentage: number
  member_count?: number
  photo_count?: number
  created_at: string
}

/**
 * A child after client-side decryption. `name`, `birth_date` and `age` live in memory only:
 * never sent to the server or persisted.
 */
export interface Child extends ApiChild {
  name: string
  birth_date: string | null
  age: string | null
}

export interface InviteResponse {
  id: number
  token: string
  url: string
  role: string
  relationship: string | null
  can_upload?: boolean
  expires_at: string
  created_at: string
}

export interface InvitePreview {
  token: string
  /** The child's name, encrypted with a key that only lives in the invite link's `#k=` fragment. */
  child_name_enc: string | null
  iv_child_name: string | null
  inviter_name: string
  role: string
  relationship: string | null
  can_upload?: boolean
  expires_at: string
}

export interface ChildMember {
  id: number
  display_name: string
  role: string
  relationship: string | null
  can_upload?: boolean
  joined_at: string
  last_active?: string | null
  /** The member has an encryption key for this child. */
  has_key: boolean
  /** No key yet, but they can receive one: an admin must share access. */
  awaiting_key: boolean
  /** Owner only: when this member's unused password reset link expires, or null. */
  reset_link_expires_at?: string | null
}

export interface ChildDetail extends Child {
  created_by: number
  members: ChildMember[]
  role: string
}
