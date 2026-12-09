import { useAuthStore } from '@/stores/auth'
import { useChildStore } from '@/stores/child'
import {
  pad,
  usePartedExport,
  type PartContext,
  type UseChildExportOptions,
} from '@/composables/useChildExport'
import {
  downloadPhotoCiphertext,
  listAllExportComments,
  type ExportComment,
} from '@/services/export'
import { listChildTags } from '@/services/archive'
import {
  ARCHIVE_FILE_TYPE,
  HEADER_ENTRY,
  buildArchiveComment,
  buildArchiveHeader,
  buildArchivePhoto,
  photoEntryNames,
  sealArchiveKey,
  type ArchiveChild,
  type ArchiveComment,
  type ArchiveKeySeal,
  type ArchiveTag,
} from '@/lib/archive/format'
import { sanitizeFilename } from '@/lib/export/filename'
import { createExportSink } from '@/lib/export/sink'
import type { ZipEntry } from '@/lib/export/zip'

/**
 * "Move / back up album": streams a child's album into `.avapeek` parts that hold only
 * ciphertext. Photos are never decrypted: originals and thumbnails are copied byte for byte
 * from storage, PEK wraps and encrypted metadata are carried unchanged, and the child DEK
 * travels wrapped with a KEK derived from the user's passphrase.
 */
export function useAlbumArchiveExport(options: UseChildExportOptions = {}) {
  const authStore = useAuthStore()
  const childStore = useChildStore()

  let passphrase: string | null = null
  let seal: ArchiveKeySeal | null = null
  let archiveId = ''
  let createdAt = new Date()
  let childFields: ArchiveChild | null = null
  let tags: ArchiveTag[] = []
  let comments = new Map<number, ExportComment[]>()

  const exporter = usePartedExport(
    (runner) => {
      const root = () => `${sanitizeFilename(runner.child().name) || 'album'}-album`

      /** Seals the key once per archive, so every part (also after resume) carries the same seal. */
      async function ensureSeal(): Promise<ArchiveKeySeal> {
        if (seal) return seal
        const childId = runner.child().id
        const kek = authStore.kek
        const ownKey = authStore.encryptionKeys.find(
          (key) => key.child_id === childId && (key.wrap_type ?? 'kek') === 'kek',
        )
        if (!kek || !ownKey || !passphrase) throw new Error('Album key unavailable')
        seal = await sealArchiveKey({
          userWrappedDek: ownKey.encrypted_dek,
          userKek: kek,
          dek: await childStore.ensureDEK(childId),
          passphrase,
        })
        passphrase = null
        return seal
      }

      async function archiveComments(photoId: number, dek: CryptoKey): Promise<ArchiveComment[]> {
        const sealed: ArchiveComment[] = []
        for (const comment of comments.get(photoId) ?? []) {
          sealed.push(await buildArchiveComment(comment, dek))
        }
        return sealed
      }

      async function* entriesForPart({
        part,
        partNumber,
        totalParts,
        signal,
      }: PartContext): AsyncGenerator<ZipEntry> {
        const dek = await childStore.ensureDEK(runner.child().id)
        const header = buildArchiveHeader({
          archiveId,
          createdAt,
          appVersion: __APP_VERSION__,
          part: partNumber,
          parts: totalParts,
          photoCount: exporter.total.value,
          seal: seal!,
          child: childFields!,
          tags,
        })
        yield { name: HEADER_ENTRY, input: JSON.stringify(header, null, 2), lastModified: createdAt }

        for await (const photo of runner.photosInPart(part, signal)) {
          signal.throwIfAborted()
          try {
            const blobs = await runner.withRetry(
              () => downloadPhotoCiphertext(photo, { signal }),
              signal,
            )
            const record = buildArchivePhoto(photo, await archiveComments(photo.id, dek))
            const names = photoEntryNames(record.ref)
            const lastModified = new Date(photo.created_at)
            runner.photoDone(blobs.original.byteLength + blobs.thumbnail.byteLength)

            yield { name: names.original, input: new Uint8Array(blobs.original), lastModified }
            yield { name: names.thumbnail, input: new Uint8Array(blobs.thumbnail), lastModified }
            yield { name: names.json, input: JSON.stringify(record), lastModified }
          } catch (error: unknown) {
            if (signal.aborted) throw error
            runner.photoFailed(photo.id, error)
          }
        }
      }

      return {
        filename: (part) =>
          part === null
            ? `${root()}.avapeek`
            : `${root()}-part-${pad(part.number)}-of-${pad(part.of)}.avapeek`,
        async beforeParts(signal) {
          const childId = runner.child().id
          const child = childStore.children.find((c) => c.id === childId)
          if (!child) throw new Error('Album not found')
          childFields = {
            name_enc: child.name_enc,
            iv_name: child.iv_name,
            birth_date_enc: child.birth_date_enc ?? null,
            iv_birth_date: child.iv_birth_date ?? null,
            avatar_color: child.avatar_color ?? null,
          }
          await ensureSeal()
          tags = (await listChildTags(childId, signal)).map((tag) => ({
            ref: String(tag.id),
            name_encrypted: tag.name_encrypted,
            iv_name: tag.iv_name,
          }))
          comments = await listAllExportComments(childId, signal)
        },
        entriesForPart,
        reset() {
          seal = null
          archiveId = crypto.randomUUID()
          createdAt = new Date()
        },
      }
    },
    { ...options, createSink: options.createSink ?? (() => createExportSink(ARCHIVE_FILE_TYPE)) },
  )

  /** Starts a new archive protected by `secret`. Call from the click handler. */
  async function start(secret: string): Promise<void> {
    passphrase = secret
    try {
      await exporter.start()
    } finally {
      // The sealed key is kept for resume; the passphrase itself is not.
      if (seal) passphrase = null
    }
  }

  return { ...exporter, start }
}
