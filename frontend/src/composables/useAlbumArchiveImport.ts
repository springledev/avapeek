import { computed, ref, shallowRef, watch } from 'vue'
import { useAuthStore } from '@/stores/auth'
import { useChildStore } from '@/stores/child'
import { useFeedStore } from '@/stores/feed'
import { uploadEncryptedBlobs } from '@/services/storage'
import {
  completeImportedPhoto,
  createImport,
  importComments,
  importPhotoFields,
  uploadImportedPhoto,
  type ImportState,
} from '@/services/archive'
import {
  ArchiveFormatError,
  HEADER_ENTRY,
  WrongPassphraseError,
  openArchiveKey,
  parseArchiveHeader,
  parseArchivePhoto,
  photoEntryNames,
  photoRefsIn,
  wrapArchiveKeyForUser,
  type ArchiveHeader,
  type ArchivePhoto,
} from '@/lib/archive/format'
import { openZip, type ZipReader } from '@/lib/archive/zip-reader'
import { apiErrorMessage } from '@/lib/util'
import { tryDecryptText } from '@/utils/childDetails'

export type ImportArchiveState =
  | 'idle'
  | 'reading'
  | 'locked'
  | 'unlocking'
  | 'ready'
  | 'importing'
  | 'done'
  | 'cancelled'
  | 'error'

export interface ImportFailure {
  ref: string
  message: string
}

export interface UseAlbumArchiveImportOptions {
  /**
   * Minimum time between two photo uploads, to stay under the server's upload limit
   * (30 per minute) instead of running into it.
   */
  minIntervalMs?: number
}

interface ArchivePart {
  file: File
  reader: ZipReader
  header: ArchiveHeader
  refs: string[]
}

const DEFAULT_MIN_INTERVAL_MS = 2100

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof DOMException && error.name === 'AbortError')
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(signal.reason)
      },
      { once: true },
    )
  })
}

/** A message safe to show and keep: never archive contents, only what went wrong. */
function failureMessage(error: unknown): string {
  if (error instanceof ArchiveFormatError) return 'This photo is damaged in the archive.'
  const status = (error as { response?: { status?: number } }).response?.status
  if (status === 413) return 'Not enough storage left.'
  return apiErrorMessage(error, "Couldn't upload this photo.")
}

/**
 * Work left for one archived photo given what the server already has: upload it, send
 * (some of) its comments, or nothing. Comments are re-sent whole; the server skips
 * the ones it already has.
 */
export function pendingWork(
  photo: Pick<ArchivePhoto, 'ref' | 'comments'>,
  imported: Map<string, number>,
): { upload: boolean; comments: boolean } {
  const commentCount = imported.get(photo.ref)
  if (commentCount === undefined) return { upload: true, comments: photo.comments.length > 0 }
  return { upload: false, comments: commentCount < photo.comments.length }
}

/**
 * "Import album": reads `.avapeek` parts locally, unlocks them with the passphrase, then
 * recreates the album through the normal upload path. Only the archive's ciphertext is sent;
 * the child DEK goes up re-wrapped with the user's own KEK. Safe to re-run: the server keeps
 * each photo's archive ref, so an interrupted import continues where it stopped.
 */
export function useAlbumArchiveImport(options: UseAlbumArchiveImportOptions = {}) {
  const authStore = useAuthStore()
  const childStore = useChildStore()
  const feedStore = useFeedStore()
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS

  const state = ref<ImportArchiveState>('idle')
  const errorMessage = ref<string | null>(null)
  const parts = shallowRef<ArchivePart[]>([])
  const missingParts = ref<number[]>([])
  const childName = ref<string | null>(null)
  const total = ref(0)
  const totalBytes = ref(0)
  const processed = ref(0)
  const imported = ref(0)
  const skipped = ref(0)
  const failures = ref<ImportFailure[]>([])
  const currentProgress = ref(0)
  const importedChildId = ref<number | null>(null)

  const header = computed(() => parts.value[0]?.header ?? null)
  const canRetry = computed(
    () =>
      (state.value === 'done' && failures.value.length > 0) ||
      state.value === 'cancelled' ||
      state.value === 'error',
  )

  let dek: CryptoKey | null = null
  let archiveKek: CryptoKey | null = null
  let controller: AbortController | null = null

  function resetProgress(): void {
    processed.value = 0
    imported.value = 0
    skipped.value = 0
    failures.value = []
    currentProgress.value = 0
  }

  /** Reads the header and photo list of each picked part. Nothing is uploaded yet. */
  async function load(files: File[]): Promise<void> {
    state.value = 'reading'
    errorMessage.value = null
    dek = null
    archiveKek = null
    childName.value = null
    importedChildId.value = null
    resetProgress()

    try {
      const loaded: ArchivePart[] = []
      for (const file of files) {
        let reader: ZipReader
        try {
          reader = await openZip(file)
        } catch {
          throw new ArchiveFormatError()
        }
        if (!reader.has(HEADER_ENTRY)) throw new ArchiveFormatError()
        const partHeader = parseArchiveHeader(await reader.text(HEADER_ENTRY))
        loaded.push({ file, reader, header: partHeader, refs: photoRefsIn(reader.names()) })
      }
      if (loaded.length === 0) throw new ArchiveFormatError()

      const archiveId = loaded[0]!.header.archive_id
      if (loaded.some((part) => part.header.archive_id !== archiveId)) {
        throw new ArchiveFormatError('These files belong to different archives. Pick the parts of one archive.')
      }

      // The same part picked twice counts once.
      const byPart = new Map<number, ArchivePart>()
      for (const part of loaded) byPart.set(part.header.part, part)
      const unique = [...byPart.values()].sort((a, b) => a.header.part - b.header.part)

      const partTotal = unique[0]!.header.parts
      missingParts.value = Array.from({ length: partTotal }, (_, i) => i + 1).filter(
        (n) => !byPart.has(n),
      )
      parts.value = unique
      total.value = unique.reduce((sum, part) => sum + part.refs.length, 0)
      totalBytes.value = unique.reduce(
        (sum, part) =>
          sum +
          part.refs.reduce((bytes, ref) => {
            const names = photoEntryNames(ref)
            return bytes + (part.reader.size(names.original) ?? 0) + (part.reader.size(names.thumbnail) ?? 0)
          }, 0),
        0,
      )
      state.value = 'locked'
    } catch (error: unknown) {
      parts.value = []
      errorMessage.value =
        error instanceof ArchiveFormatError ? error.message : "Couldn't read these files."
      state.value = 'error'
    }
  }

  /** Checks the passphrase against the archive and shows whose album it is. */
  async function unlock(passphrase: string): Promise<boolean> {
    const seal = header.value
    if (!seal) return false
    state.value = 'unlocking'
    errorMessage.value = null
    try {
      const opened = await openArchiveKey(seal, passphrase)
      dek = opened.dek
      archiveKek = opened.archiveKek
      childName.value = await tryDecryptText(seal.child.name_enc, seal.child.iv_name, dek)
      state.value = 'ready'
      return true
    } catch (error: unknown) {
      errorMessage.value =
        error instanceof WrongPassphraseError ? error.message : "Couldn't open this archive."
      state.value = 'locked'
      return false
    }
  }

  /** Makes the restored album key usable in this session right away. */
  function registerKey(importState: ImportState, userWrappedDek: string): void {
    const childId = importState.child.id
    if (!authStore.encryptionKeys.some((k) => k.child_id === childId && (k.wrap_type ?? 'kek') === 'kek')) {
      authStore.setEncryptionKeys([
        ...authStore.encryptionKeys,
        {
          child_id: childId,
          name_enc: importState.child.name_enc,
          iv_name: importState.child.iv_name,
          encrypted_dek: userWrappedDek,
          wrap_type: 'kek',
          key_version: 1,
        },
      ])
    }
    childStore.setDEK(childId, dek!)
  }

  async function importPhoto(
    childId: number,
    part: ArchivePart,
    photo: ArchivePhoto,
    tagIds: Map<string, number>,
    signal: AbortSignal,
  ): Promise<void> {
    const names = photoEntryNames(photo.ref)
    const original = await part.reader.blob(names.original)
    const thumbnail = await part.reader.blob(names.thumbnail)
    if (original.size === 0 || thumbnail.size === 0) throw new ArchiveFormatError()

    const fields = importPhotoFields(
      photo,
      photo.tag_refs.map((ref) => tagIds.get(ref)).filter((id): id is number => id !== undefined),
    )
    // The stored ciphertext goes up unchanged: same bytes, same IVs, same PEK wrap.
    const uuid = await uploadEncryptedBlobs(photo.original_mime, original, thumbnail, {
      onProgress: (fraction) => {
        currentProgress.value = fraction
      },
    })
    signal.throwIfAborted()
    if (uuid !== null) {
      await completeImportedPhoto(childId, uuid, fields, signal)
    } else {
      await uploadImportedPhoto(childId, fields, original, thumbnail, signal)
    }
  }

  async function run(signal: AbortSignal): Promise<void> {
    const seal = header.value
    if (!seal || !dek || !archiveKek) return
    if (!authStore.kek) throw new Error('Session expired. Please log in again.')

    const userWrappedDek = await wrapArchiveKeyForUser(seal, archiveKek, authStore.kek)
    const importState = await createImport(seal, userWrappedDek, totalBytes.value, signal)
    const childId = importState.child.id
    importedChildId.value = childId
    registerKey(importState, userWrappedDek)
    childStore.fetchChildren({ force: true }).catch(() => {})

    const tagIds = new Map(importState.tags.map((tag) => [tag.ref, tag.id]))
    const done = new Map(importState.photos.map((photo) => [photo.ref, photo.comment_count]))
    let lastUpload = 0

    for (const part of parts.value) {
      for (const ref of part.refs) {
        signal.throwIfAborted()
        currentProgress.value = 0
        try {
          const photo = parseArchivePhoto(await part.reader.text(photoEntryNames(ref).json))
          if (photo.ref !== ref) throw new ArchiveFormatError()
          const work = pendingWork(photo, done)

          if (work.upload) {
            const wait = lastUpload + minIntervalMs - Date.now()
            if (wait > 0) await delay(wait, signal)
            lastUpload = Date.now()
            await importPhoto(childId, part, photo, tagIds, signal)
            done.set(photo.ref, 0)
          }
          if (work.comments) {
            await importComments(childId, photo, signal)
            done.set(photo.ref, photo.comments.length)
          }
          if (work.upload || work.comments) imported.value++
          else skipped.value++
        } catch (error: unknown) {
          if (isAbort(error, signal)) throw error
          failures.value = [...failures.value, { ref, message: failureMessage(error) }]
        }
        processed.value++
      }
    }
  }

  /** Imports everything not imported yet. Also the way to retry failed photos or resume. */
  async function start(): Promise<void> {
    if (!dek || state.value === 'importing') return
    controller = new AbortController()
    const signal = controller.signal
    const stopWatching = watch(
      () => authStore.isAuthenticated,
      (authenticated) => {
        if (!authenticated) controller?.abort()
      },
    )
    resetProgress()
    errorMessage.value = null
    state.value = 'importing'

    try {
      await run(signal)
      state.value = 'done'
    } catch (error: unknown) {
      if (isAbort(error, signal)) {
        state.value = 'cancelled'
      } else {
        errorMessage.value = apiErrorMessage(error, 'The import stopped before it finished. You can try again.')
        state.value = 'error'
      }
    } finally {
      stopWatching()
      if (imported.value > 0) {
        feedStore.fetchPhotos()
        childStore.fetchChildren({ force: true }).catch(() => {})
      }
    }
  }

  function cancel(): void {
    controller?.abort()
  }

  /** Drops the picked files and the unlocked key. */
  function reset(): void {
    controller?.abort()
    dek = null
    archiveKek = null
    parts.value = []
    missingParts.value = []
    childName.value = null
    importedChildId.value = null
    total.value = 0
    totalBytes.value = 0
    errorMessage.value = null
    resetProgress()
    state.value = 'idle'
  }

  return {
    state,
    errorMessage,
    header,
    missingParts,
    childName,
    total,
    totalBytes,
    processed,
    imported,
    skipped,
    failures,
    currentProgress,
    importedChildId,
    canRetry,
    load,
    unlock,
    start,
    cancel,
    reset,
  }
}
