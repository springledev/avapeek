import { computed, ref, watch } from 'vue'
import { useAuthStore } from '@/stores/auth'
import { useChildStore } from '@/stores/child'
import { unwrapPEK } from '@/crypto/keychain'
import {
  buildManifest,
  buildManifestEntry,
  decryptExif,
  decryptPhotoName,
  decryptTagNames,
  decryptText,
  downloadOriginalBytes,
  listAllExportComments,
  listExportPage,
  type ExportComment,
  type ExportPhoto,
  type ManifestComment,
  type ManifestEntry,
  type ManifestFailure,
} from '@/services/export'
import { resolveFilename, sanitizeFilename, uniquePath, yearFolder } from '@/lib/export/filename'
import {
  createZipStream,
  defaultPartBytes,
  planParts,
  type PartPlan,
  type PlanItem,
  type ZipEntry,
} from '@/lib/export/zip'
import { createExportSink, type ExportSink } from '@/lib/export/sink'

export type ExportState =
  | 'idle'
  | 'listing'
  | 'exporting'
  | 'paused'
  | 'done'
  | 'error'
  | 'cancelled'

export interface UseChildExportOptions {
  /** Max bytes per zip part when the browser cannot stream to disk. */
  partBytes?: number
  /** Base delay for per-photo retries (doubles each attempt). */
  backoffMs?: number
  maxAttempts?: number
  /** Overrides sink detection (tests). */
  createSink?: () => ExportSink
}

const DEFAULT_BACKOFF_MS = 500
const DEFAULT_ATTEMPTS = 3

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

/** Two-digit part number for file names. */
export function pad(n: number): string {
  return String(n).padStart(2, '0')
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

/** The child an export runs for. */
export interface ExportTarget {
  id: number
  name: string
}

/** What a format builder gets from the shared runner. */
export interface ExportRunner {
  child(): ExportTarget
  /** Photos of one part, in id order, paged with keyset cursors. */
  photosInPart(part: PartPlan, signal: AbortSignal): AsyncGenerator<ExportPhoto>
  /** Retries a flaky step with exponential backoff; gives up on abort. */
  withRetry<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T>
  /** Counts a photo written to the current part. */
  photoDone(bytes: number): void
  /** Records a photo left out of the export; never pass decrypted data as the reason. */
  photoFailed(id: number, error: unknown): void
  /** Photos left out so far. */
  failures(): ManifestFailure[]
}

export interface PartContext {
  part: PartPlan
  partNumber: number
  totalParts: number
  isLast: boolean
  signal: AbortSignal
}

/** Format-specific side of a parted zip export (plaintext export, encrypted archive). */
export interface PartedExportFormat {
  /** File name of the whole output (`part` null) or of one part. */
  filename(part: { number: number; of: number } | null): string
  /** Runs once per run after listing, before the first part (e.g. load comments, derive keys). */
  beforeParts?(signal: AbortSignal): Promise<void>
  entriesForPart(context: PartContext): AsyncGenerator<ZipEntry>
  /** Clears format state for a fresh start. */
  reset?(): void
  /** Keeps format state of a fully saved part. */
  commit?(): void
  /** Drops format state of a part that was not saved. */
  rollback?(): void
}

/**
 * Shared engine of the parted zip exports: lists a child's photos in keyset pages, plans
 * parts by size, streams each part through the sink, and tracks progress, pause/cancel
 * and resume after the last fully saved part. The format decides what goes in each zip.
 */
export function usePartedExport(
  makeFormat: (runner: ExportRunner) => PartedExportFormat,
  options: UseChildExportOptions = {},
) {
  const authStore = useAuthStore()

  const partBytes =
    options.partBytes ?? defaultPartBytes(typeof navigator === 'undefined' ? '' : navigator.userAgent)
  const backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS
  const maxAttempts = options.maxAttempts ?? DEFAULT_ATTEMPTS
  const makeSink = options.createSink ?? createExportSink

  const state = ref<ExportState>('idle')
  const total = ref(0)
  const totalBytes = ref(0)
  const photosDone = ref(0)
  const bytesDone = ref(0)
  const partIndex = ref(0)
  const partCount = ref(0)
  const failed = ref<ManifestFailure[]>([])
  const errorMessage = ref<string | null>(null)
  /** Last photo id of the last part that was fully saved; resume continues after it. */
  const lastCompletedPhotoId = ref(0)
  const prepared = ref(false)
  const streaming = ref(false)

  const canResume = computed(
    () =>
      prepared.value &&
      (state.value === 'paused' || state.value === 'error' || state.value === 'cancelled') &&
      !streaming.value,
  )

  let child: ExportTarget | null = null
  let controller: AbortController | null = null
  let abortReason: 'cancel' | 'pause' | null = null
  let partsSaved = 0
  /** Progress as of the last fully saved part; a failed part is rolled back to this. */
  let committed = { failed: 0, photos: 0, bytes: 0 }

  const runner: ExportRunner = {
    child: () => child!,
    photosInPart,
    async withRetry(run, signal) {
      for (let attempt = 1; ; attempt++) {
        try {
          return await run()
        } catch (error: unknown) {
          if (signal.aborted || attempt >= maxAttempts) throw error
          await delay(backoffMs * 2 ** (attempt - 1), signal)
        }
      }
    },
    photoDone(bytes) {
      photosDone.value++
      bytesDone.value += bytes
    },
    photoFailed(id, error) {
      failed.value = [...failed.value, { id, reason: error instanceof Error ? error.name : 'Error' }]
    },
    failures: () => failed.value,
  }
  const format = makeFormat(runner)

  function rollbackToCommitted(): void {
    format.rollback?.()
    failed.value = failed.value.slice(0, committed.failed)
    photosDone.value = committed.photos
    bytesDone.value = committed.bytes
  }

  async function listPlan(afterId: number, signal: AbortSignal): Promise<PlanItem[]> {
    const items: PlanItem[] = []
    let cursor = afterId
    for (;;) {
      const page = await listExportPage(child!.id, cursor, signal)
      for (const photo of page.data) items.push({ id: photo.id, size_bytes: photo.size_bytes })
      if (page.meta.next_after_id === null) return items
      cursor = page.meta.next_after_id
    }
  }

  /** Lists the child's photos (ids and sizes only) so the UI can show count and size. */
  async function prepare(target: ExportTarget): Promise<void> {
    child = target
    prepared.value = false
    errorMessage.value = null
    state.value = 'listing'
    controller = new AbortController()
    try {
      const items = await listPlan(0, controller.signal)
      total.value = items.length
      totalBytes.value = items.reduce((sum, item) => sum + item.size_bytes, 0)
      prepared.value = true
      state.value = 'idle'
    } catch (error: unknown) {
      if (controller.signal.aborted || isAbortError(error)) {
        state.value = 'idle'
        return
      }
      errorMessage.value = "Couldn't load the photo list. Try again."
      state.value = 'error'
    }
  }

  async function* photosInPart(part: PartPlan, signal: AbortSignal): AsyncGenerator<ExportPhoto> {
    let cursor = part.startAfterId
    for (;;) {
      const page = await listExportPage(child!.id, cursor, signal)
      for (const photo of page.data) {
        if (photo.id > part.lastId) return
        yield photo
      }
      if (page.meta.next_after_id === null) return
      cursor = page.meta.next_after_id
    }
  }

  async function run(): Promise<void> {
    if (!child) return
    controller = new AbortController()
    abortReason = null
    const signal = controller.signal
    errorMessage.value = null
    rollbackToCommitted()
    const stopWatching = watch(
      () => authStore.isAuthenticated,
      (authenticated) => {
        if (!authenticated) controller?.abort()
      },
    )

    try {
      const sink = makeSink()
      streaming.value = sink.streaming

      // A streaming sink opens its save dialog now, still inside the user's click.
      let pending = sink.streaming ? await sink.open(format.filename(null)) : null

      state.value = 'listing'
      const items = await listPlan(lastCompletedPhotoId.value, signal)
      const plan = sink.streaming
        ? planParts(items, Number.POSITIVE_INFINITY, lastCompletedPhotoId.value)
        : planParts(items, partBytes, lastCompletedPhotoId.value)
      await format.beforeParts?.(signal)

      state.value = 'exporting'
      const totalParts = partsSaved + plan.length
      partCount.value = totalParts

      for (let i = 0; i < plan.length; i++) {
        const part = plan[i]!
        const partNumber = partsSaved + 1
        partIndex.value = partNumber
        const filename = sink.streaming
          ? format.filename(null)
          : format.filename({ number: partNumber, of: totalParts })
        const file = pending ?? (await sink.open(filename))
        pending = null

        try {
          await file.write(
            createZipStream(
              format.entriesForPart({
                part,
                partNumber,
                totalParts,
                isLast: i === plan.length - 1,
                signal,
              }),
            ),
            signal,
          )
        } catch (error: unknown) {
          await file.discard()
          throw error
        }

        lastCompletedPhotoId.value = part.lastId
        partsSaved++
        format.commit?.()
        committed = {
          failed: failed.value.length,
          photos: photosDone.value,
          bytes: bytesDone.value,
        }
      }

      state.value = 'done'
    } catch (error: unknown) {
      // Progress shows only what is safely saved; the unsaved part is redone on resume.
      rollbackToCommitted()
      if (signal.aborted || isAbortError(error)) {
        state.value = abortReason === 'pause' ? 'paused' : 'cancelled'
      } else {
        errorMessage.value = "The export stopped before it finished. You can try again."
        state.value = 'error'
      }
    } finally {
      stopWatching()
    }
  }

  /** Starts a fresh export of the prepared child. Call from the click handler. */
  async function start(): Promise<void> {
    if (!child || !prepared.value) return
    photosDone.value = 0
    bytesDone.value = 0
    partIndex.value = 0
    partCount.value = 0
    failed.value = []
    lastCompletedPhotoId.value = 0
    partsSaved = 0
    committed = { failed: 0, photos: 0, bytes: 0 }
    format.reset?.()
    await run()
  }

  /** Continues after a pause, cancel or error with a new zip part after the last saved one. */
  async function resume(): Promise<void> {
    if (!canResume.value) return
    await run()
  }

  function stop(reason: 'cancel' | 'pause'): void {
    abortReason = reason
    controller?.abort()
  }

  const cancel = () => stop('cancel')
  const pause = () => stop('pause')

  return {
    state,
    total,
    totalBytes,
    photosDone,
    bytesDone,
    partIndex,
    partCount,
    failed,
    errorMessage,
    lastCompletedPhotoId,
    streaming,
    canResume,
    prepared,
    prepare,
    start,
    resume,
    cancel,
    pause,
  }
}

/**
 * Client-side "export everything for one child": lists ciphertext in keyset
 * pages, downloads and decrypts originals one at a time, and streams them into
 * a store-only zip together with a manifest. Plaintext only ever lives in this
 * tab's memory and the user's chosen output; the decrypted cache is never used.
 */
export function useChildExport(options: UseChildExportOptions = {}) {
  const childStore = useChildStore()

  return usePartedExport((runner) => {
    let manifestEntries: ManifestEntry[] = []
    let usedPaths = new Set<string>()
    let committedEntries = 0
    let comments = new Map<number, ExportComment[]>()

    const root = () => sanitizeFilename(runner.child().name) || 'export'

    async function* entriesForPart({
      part,
      partNumber,
      totalParts,
      isLast,
      signal,
    }: PartContext): AsyncGenerator<ZipEntry> {
      const child = runner.child()
      const dek = await childStore.ensureDEK(child.id)
      const partFiles: Array<{ file: string; id: number }> = []

      for await (const photo of runner.photosInPart(part, signal)) {
        signal.throwIfAborted()
        try {
          const pek = await unwrapPEK(photo.encrypted_pek, photo.iv_pek, dek)
          const bytes = await runner.withRetry(
            () => downloadOriginalBytes(photo, pek, { signal }),
            signal,
          )

          const name = resolveFilename(photo, await decryptPhotoName(photo, pek))
          const path = uniquePath(`${root()}/photos/${yearFolder(photo)}`, name, usedPaths)

          const photoComments: ManifestComment[] = []
          for (const comment of comments.get(photo.id) ?? []) {
            try {
              photoComments.push({
                author: comment.author_name,
                created_at: comment.created_at,
                text: await decryptText(comment.body_encrypted, comment.iv_body, pek),
              })
            } catch {
              // Skip undecryptable comments rather than exporting ciphertext.
            }
          }

          manifestEntries.push(
            buildManifestEntry(photo, {
              file: path,
              part: partNumber,
              exif: await decryptExif(photo, pek),
              tags: await decryptTagNames(photo, dek),
              comments: photoComments,
            }),
          )
          partFiles.push({ file: path, id: photo.id })
          runner.photoDone(bytes.byteLength)

          yield {
            name: path,
            input: new Uint8Array(bytes),
            lastModified: new Date(photo.taken_at || photo.created_at),
          }
        } catch (error: unknown) {
          if (signal.aborted) throw error
          // Generic reason only: never log or store decrypted data.
          runner.photoFailed(photo.id, error)
        }
      }

      if (totalParts > 1) {
        yield {
          name: `${root()}/part-index.json`,
          input: JSON.stringify({ part: partNumber, of: totalParts, files: partFiles }, null, 2),
        }
      }
      if (isLast) {
        const manifest = buildManifest({
          childName: child.name,
          exportedAt: new Date(),
          parts: totalParts,
          entries: manifestEntries,
          failed: runner.failures(),
        })
        yield { name: `${root()}/manifest.json`, input: JSON.stringify(manifest, null, 2) }
      }
    }

    return {
      filename: (part) =>
        part === null
          ? `${root()}-export.zip`
          : `${root()}-export-part-${pad(part.number)}-of-${pad(part.of)}.zip`,
      async beforeParts(signal) {
        comments = await listAllExportComments(runner.child().id, signal)
      },
      entriesForPart,
      reset() {
        manifestEntries = []
        usedPaths = new Set()
        committedEntries = 0
      },
      commit() {
        committedEntries = manifestEntries.length
      },
      rollback() {
        manifestEntries = manifestEntries.slice(0, committedEntries)
        usedPaths = new Set(manifestEntries.map((entry) => entry.file.toLowerCase()))
      },
    }
  }, options)
}
