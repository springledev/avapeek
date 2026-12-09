/**
 * Minimal reader for the store-only zips written by client-zip (see `@/lib/export/zip`).
 * Works on a Blob/File through `slice()`, so a multi-gigabyte archive is never loaded
 * into memory: entry data comes back as lazy Blob slices. Zip64 is supported because
 * client-zip switches to it for archives or entries over 4 GB.
 */

export class ZipFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ZipFormatError'
  }
}

interface CentralEntry {
  localHeaderOffset: number
  size: number
}

export interface ZipReader {
  names(): string[]
  has(name: string): boolean
  /** Byte length of a stored entry, or null when it does not exist. */
  size(name: string): number | null
  /** The entry's bytes as a lazy Blob slice. */
  blob(name: string): Promise<Blob>
  text(name: string): Promise<string>
}

const EOCD_SIGNATURE = 0x06054b50
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50
const ZIP64_EOCD_SIGNATURE = 0x06064b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
const EOCD_MIN = 22
const MAX_COMMENT = 0xffff
const U32_MAX = 0xffffffff
const U16_MAX = 0xffff

async function readView(blob: Blob, start: number, end: number): Promise<DataView> {
  const buffer = await blob.slice(start, end).arrayBuffer()
  return new DataView(buffer)
}

function u64(view: DataView, offset: number): number {
  const value = view.getBigUint64(offset, true)
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipFormatError('Zip offset out of range')
  return Number(value)
}

async function findEndOfCentralDirectory(blob: Blob): Promise<{ view: DataView; offset: number }> {
  if (blob.size < EOCD_MIN) throw new ZipFormatError('Not a zip file')
  const tailStart = Math.max(0, blob.size - EOCD_MIN - MAX_COMMENT)
  const view = await readView(blob, tailStart, blob.size)
  for (let i = view.byteLength - EOCD_MIN; i >= 0; i--) {
    if (view.getUint32(i, true) === EOCD_SIGNATURE) return { view, offset: i + tailStart }
  }
  throw new ZipFormatError('Not a zip file')
}

async function centralDirectoryBounds(
  blob: Blob,
): Promise<{ count: number; start: number; size: number }> {
  const { view, offset } = await findEndOfCentralDirectory(blob)
  const local = offset - (blob.size - view.byteLength)
  let count = view.getUint16(local + 10, true)
  let size = view.getUint32(local + 12, true)
  let start = view.getUint32(local + 16, true)

  if (count === U16_MAX || size === U32_MAX || start === U32_MAX) {
    if (offset < 20) throw new ZipFormatError('Broken zip64 archive')
    const locator = await readView(blob, offset - 20, offset)
    if (locator.getUint32(0, true) !== ZIP64_LOCATOR_SIGNATURE) {
      throw new ZipFormatError('Broken zip64 archive')
    }
    const zip64Offset = u64(locator, 8)
    const zip64 = await readView(blob, zip64Offset, zip64Offset + 56)
    if (zip64.getUint32(0, true) !== ZIP64_EOCD_SIGNATURE) {
      throw new ZipFormatError('Broken zip64 archive')
    }
    count = u64(zip64, 32)
    size = u64(zip64, 40)
    start = u64(zip64, 48)
  }

  if (start + size > blob.size) throw new ZipFormatError('Truncated zip file')
  return { count, start, size }
}

function parseCentralDirectory(view: DataView, count: number): Map<string, CentralEntry> {
  const entries = new Map<string, CentralEntry>()
  const decoder = new TextDecoder()
  let offset = 0

  for (let i = 0; i < count; i++) {
    if (offset + 46 > view.byteLength || view.getUint32(offset, true) !== CENTRAL_SIGNATURE) {
      throw new ZipFormatError('Broken zip directory')
    }
    const method = view.getUint16(offset + 10, true)
    let compressedSize = view.getUint32(offset + 20, true)
    let uncompressedSize = view.getUint32(offset + 24, true)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    let localHeaderOffset = view.getUint32(offset + 42, true)
    const name = decoder.decode(
      new Uint8Array(view.buffer, view.byteOffset + offset + 46, nameLength),
    )

    // Zip64 extended information: only the fields saturated in the record are present, in order.
    let extra = offset + 46 + nameLength
    const extraEnd = extra + extraLength
    while (extra + 4 <= extraEnd) {
      const id = view.getUint16(extra, true)
      const length = view.getUint16(extra + 2, true)
      if (id === 0x0001) {
        let field = extra + 4
        if (uncompressedSize === U32_MAX) {
          uncompressedSize = u64(view, field)
          field += 8
        }
        if (compressedSize === U32_MAX) {
          compressedSize = u64(view, field)
          field += 8
        }
        if (localHeaderOffset === U32_MAX) {
          localHeaderOffset = u64(view, field)
        }
      }
      extra += 4 + length
    }

    if (method !== 0 || compressedSize !== uncompressedSize) {
      throw new ZipFormatError('Compressed entries are not supported')
    }
    entries.set(name, { localHeaderOffset, size: compressedSize })
    offset = extraEnd + commentLength
  }

  return entries
}

/** Reads the central directory of a store-only zip. Rejects anything else. */
export async function openZip(blob: Blob): Promise<ZipReader> {
  const { count, start, size } = await centralDirectoryBounds(blob)
  const entries = parseCentralDirectory(await readView(blob, start, start + size), count)

  async function blobOf(name: string): Promise<Blob> {
    const entry = entries.get(name)
    if (!entry) throw new ZipFormatError('Missing zip entry')
    const header = await readView(blob, entry.localHeaderOffset, entry.localHeaderOffset + 30)
    if (header.getUint32(0, true) !== LOCAL_SIGNATURE) throw new ZipFormatError('Broken zip entry')
    const dataStart =
      entry.localHeaderOffset + 30 + header.getUint16(26, true) + header.getUint16(28, true)
    if (dataStart + entry.size > blob.size) throw new ZipFormatError('Truncated zip entry')
    return blob.slice(dataStart, dataStart + entry.size)
  }

  return {
    names: () => [...entries.keys()],
    has: (name) => entries.has(name),
    size: (name) => entries.get(name)?.size ?? null,
    blob: blobOf,
    async text(name) {
      return await (await blobOf(name)).text()
    },
  }
}
