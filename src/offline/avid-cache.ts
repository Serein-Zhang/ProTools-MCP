import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

/**
 * Shared container of Pro Tools session caches (`WaveCache.wfm`, `AnalysisData.ptadb`):
 * a `DDZCHX` v1 root, one analysis record per media file, and a `CAHIDX` v2 index at the end of the file.
 * Every chunk is `ASCII tag, u16 version, u32 payload size`, little-endian.
 * Only layouts confirmed on Pro Tools 26.11.1 files are accepted; anything else throws instead of guessing.
 */
export class CacheFormatError extends Error {}

export interface CacheReader {
  readonly size: number;
  read(offset: number, length: number, limit?: number, what?: string): Promise<Buffer>;
  close(): Promise<void>;
}

export interface CacheChunk { offset: number; payload: number; size: number; end: number }

export interface CacheIndexEntry {
  index: number;
  filename: string;
  /** 16-byte media identifier as stored; in WAV media it equals the first 16 bytes of the `umid` chunk payload. */
  media_id: string;
  /** Windows FILETIME ticks. Observed to be the media file's creation time. */
  time_1: bigint;
  /** Windows FILETIME ticks. Observed to be the media file's modification time. */
  time_2: bigint;
  /** Observed to be the media file's size in bytes. */
  file_size: number;
  /** Offset of this media file's `AnalysisSetsHdr` record. */
  offset: number;
  span: number;
}

export interface CacheIndex { rootEnd: number; indexOffset: number; entries: CacheIndexEntry[] }

const MAX_INDEX_BYTES = 256 * 1024 * 1024;
const FILETIME_EPOCH_MS = 11_644_473_600_000n;
const ANALYSIS_FOOTER = Buffer.concat([Buffer.alloc(8, 0), Buffer.alloc(8, 0xff)]);

export const fail = (message: string, offset: number): never => { throw new CacheFormatError(`${message} (byte offset ${offset})`); };

/** Validate a caller-supplied path and open it read-only. The file is never written, locked or replaced. */
export async function openCacheFile(path: unknown, label: string, extension: string): Promise<CacheReader> {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new Error(`${label} must be an absolute file path`);
  if (!path.toLowerCase().endsWith(extension)) throw new Error(`${label} must end in ${extension}`);
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error(`${label} is not a regular file`);
    const size = info.size;
    return {
      size,
      async read(offset, length, limit = size, what = 'record') {
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset > limit - length || limit > size) {
          fail(`${what} crosses its container boundary`, offset);
        }
        const buffer = Buffer.alloc(length);
        for (let done = 0; done < length;) {
          const { bytesRead } = await file.read(buffer, done, length - done, offset + done);
          // A cache that shrinks while it is read is being rewritten by Pro Tools; report it instead of returning zeros.
          if (bytesRead === 0) fail(`${what} is truncated; the file may have changed while it was read`, offset + done);
          done += bytesRead;
        }
        return buffer;
      },
      close: () => file.close(),
    };
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function readChunk(reader: CacheReader, offset: number, limit: number, tag: string, version: number): Promise<CacheChunk> {
  const header = await reader.read(offset, tag.length + 6, limit, `${tag} header`);
  if (header.toString('latin1', 0, tag.length) !== tag) fail(`Expected a ${tag} chunk`, offset);
  const found = header.readUInt16LE(tag.length);
  if (found !== version) fail(`Unsupported ${tag} version ${found}; only version ${version} is known`, offset);
  const payload = offset + tag.length + 6, size = header.readUInt32LE(tag.length + 2), end = payload + size;
  if (end > limit) fail(`${tag} extends beyond its container`, offset);
  return { offset, payload, size, end };
}

/** Same check on bytes that are already in memory. `base` is the file offset of `buffer[0]`. */
export function chunkIn(buffer: Buffer, base: number, offset: number, limit: number, tag: string, version: number): CacheChunk {
  const at = offset - base, headerEnd = offset + tag.length + 6;
  if (at < 0 || headerEnd > limit || at + tag.length + 6 > buffer.length) fail(`${tag} header is truncated`, offset);
  if (buffer.toString('latin1', at, at + tag.length) !== tag) fail(`Expected a ${tag} chunk`, offset);
  const found = buffer.readUInt16LE(at + tag.length);
  if (found !== version) fail(`Unsupported ${tag} version ${found}; only version ${version} is known`, offset);
  const size = buffer.readUInt32LE(at + tag.length + 2), end = headerEnd + size;
  if (end > limit) fail(`${tag} extends beyond its container`, offset);
  return { offset, payload: headerEnd, size, end };
}

const safe = (value: bigint, what: string, offset: number): number => {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) fail(`${what} is implausibly large`, offset);
  return Number(value);
};

/** Windows FILETIME (100 ns ticks since 1601-01-01 UTC) as an ISO string with millisecond precision; null for zero or out-of-range values. */
export function filetimeToIso(ticks: bigint): string | null {
  if (ticks <= 0n) return null;
  const ms = ticks / 10_000n - FILETIME_EPOCH_MS;
  if (ms < -8_640_000_000_000_000n || ms > 8_640_000_000_000_000n) return null;
  return new Date(Number(ms)).toISOString();
}

/** Read and fully validate the trailing index: every entry is bounded, and the indexed records tile the file body without gaps or overlaps. */
export async function readCacheIndex(reader: CacheReader): Promise<CacheIndex> {
  const root = await readChunk(reader, 0, reader.size, 'DDZCHX', 1);
  if (root.size < 16) fail('DDZCHX header has no index location', root.payload);
  const location = await reader.read(root.payload, 16, root.end, 'index location');
  const indexOffset = safe(location.readBigUInt64LE(0), 'Index offset', root.payload);
  const indexSpan = safe(location.readBigUInt64LE(8), 'Index length', root.payload + 8);
  if (root.end > indexOffset || indexOffset + indexSpan !== reader.size) fail('The index location does not match the file length; the file may be incomplete', root.payload);
  if (indexSpan > MAX_INDEX_BYTES) fail('The index is implausibly large', indexOffset);
  const raw = await reader.read(indexOffset, indexSpan, reader.size, 'CAHIDX index');
  const index = chunkIn(raw, indexOffset, indexOffset, reader.size, 'CAHIDX', 2);
  if (index.end !== reader.size) fail('CAHIDX does not end at the end of the file', indexOffset);
  const at = (offset: number): number => offset - indexOffset;
  if (index.size < 4) fail('CAHIDX has no entry count', index.payload);
  const count = raw.readUInt32LE(at(index.payload));
  let cursor = index.payload + 4;
  // 16-byte id + name length + at least one name byte + 52-byte suffix.
  if (count > Math.floor((index.end - cursor) / 73)) fail('CAHIDX entry count exceeds the index size', index.payload);
  const entries: CacheIndexEntry[] = [];
  const spans = new Map<number, number>();
  for (let i = 0; i < count; i++) {
    if (cursor + 20 > index.end) fail(`Index entry ${i} is truncated`, cursor);
    const nameSize = raw.readUInt32LE(at(cursor + 16));
    const nameOffset = cursor + 20, suffix = nameOffset + nameSize, entryEnd = suffix + 52;
    if (nameSize === 0 || entryEnd > index.end) fail(`Index entry ${i} is truncated or has no file name`, cursor);
    const nameBytes = raw.subarray(at(nameOffset), at(suffix));
    const filename = nameBytes.toString('utf8');
    if (!Buffer.from(filename, 'utf8').equals(nameBytes) || filename.includes('\0')) fail(`Index entry ${i} has an invalid file name`, nameOffset);
    const offset = safe(raw.readBigUInt64LE(at(suffix + 32)), 'Record offset', suffix + 32);
    const span = raw.readUInt32LE(at(suffix + 40));
    if (raw.readBigInt64LE(at(suffix + 44)) !== -1n) fail(`Index entry ${i} has an unexpected end marker`, suffix + 44);
    if (!(root.end <= offset && span > 0 && offset + span <= indexOffset)) fail(`Index entry ${i} points outside the file body`, suffix + 32);
    const known = spans.get(offset);
    if (known !== undefined && known !== offset + span) fail(`Index entries disagree about the record at ${offset}`, suffix + 32);
    spans.set(offset, offset + span);
    entries.push({
      index: i, filename, media_id: raw.toString('hex', at(cursor), at(cursor + 16)),
      time_1: raw.readBigUInt64LE(at(suffix)), time_2: raw.readBigUInt64LE(at(suffix + 8)),
      file_size: safe(raw.readBigUInt64LE(at(suffix + 16)), 'Media file size', suffix + 16), offset, span,
    });
    cursor = entryEnd;
  }
  if (cursor !== index.end) fail('Index entries do not fill the CAHIDX chunk', cursor);
  let body = root.end;
  for (const [offset, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (offset !== body) fail('Indexed records leave a gap or overlap', body);
    body = end;
  }
  if (body !== indexOffset) fail('Indexed records do not reach the index', body);
  return { rootEnd: root.end, indexOffset, entries };
}

/** The 16-byte footer chunk that closes every per-media record. Returns the offset just past it. */
export function footerIn(buffer: Buffer, base: number, offset: number, limit: number): number {
  const footer = chunkIn(buffer, base, offset, limit, 'AnalysisSetsHdr', 4);
  if (footer.size !== ANALYSIS_FOOTER.length || !buffer.subarray(footer.payload - base, footer.end - base).equals(ANALYSIS_FOOTER)) {
    fail('Unexpected record footer', footer.payload);
  }
  return footer.end;
}
