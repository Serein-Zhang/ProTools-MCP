/**
 * Read-only decoder for saved Pro Tools session files (`.ptx`), including the copies in `Session File Backups`.
 *
 * A session file is a 20-byte clear header followed by XOR-obscured blocks: `0x5a, u16 block type, u32 length,
 * u16 content type, payload`. Modern files end with an offset index that anchors the nested blocks.
 * Field layouts below were checked against Pro Tools 26.11.1 sessions (format version 12, little-endian):
 * track order, names, kinds and folder nesting, memory locations and the clip and media lists matched what
 * Pro Tools itself reported for the same file. Anything not listed here is deliberately left undecoded.
 *
 * Nothing in this module writes, and nothing here reflects edits that were not saved.
 */
export class PtxFormatError extends Error {}

export interface PtxBlock {
  offset: number; blockType: number; length: number; contentType: number;
  /** Offset of the content-type word; `length` counts from here. */
  dataOffset: number; end: number;
  children: PtxBlock[]; indexed: boolean; heuristic: boolean;
}

export interface PtxContainer {
  data: Buffer; littleEndian: boolean; blocks: PtxBlock[];
  version: number; xorType: number; xorValue: number; tailIndexOffset: number | null; indexOffsets: number[];
}

const HEADER_SIZE = 0x14, BLOCK_MARK = 0x5a, MAX_DEPTH = 64;
const BITCODE = Buffer.from('0010111100101011', 'latin1');
/** Positions at or above this value carry this bias; it is the start of the session timeline in the file's own scale. */
const ZERO_TICKS = 0xe8d4a51000;

function xorDelta(xorType: number, xorValue: number): number {
  const [multiplier, negative] = xorType === 0x01 ? [53, false] : xorType === 0x05 ? [11, true] : [0, false];
  if (!multiplier) throw new PtxFormatError(`Unsupported session encoding type 0x${xorType.toString(16).padStart(2, '0')}`);
  for (let candidate = 0; candidate < 256; candidate++) {
    if (((candidate * multiplier) & 0xff) === xorValue) return (negative ? -candidate : candidate) & 0xff;
  }
  throw new PtxFormatError(`Invalid session encoding value 0x${xorValue.toString(16).padStart(2, '0')}`);
}

/** Undo (or apply; the operation is its own inverse) the XOR layer. The first 20 bytes are stored in the clear. */
export function decodePtx(raw: Buffer): Buffer {
  if (raw.length < HEADER_SIZE) throw new PtxFormatError('The file is shorter than a session header');
  const xorType = raw[0x12]!, delta = xorDelta(xorType, raw[0x13]!);
  const data = Buffer.from(raw);
  if (xorType === 0x01) {
    for (let offset = HEADER_SIZE; offset < data.length; offset++) data[offset] = data[offset]! ^ ((offset * delta) & 0xff);
  } else {
    // One key byte per 4 KiB page.
    for (let offset = HEADER_SIZE; offset < data.length;) {
      const mask = (((offset >> 12) & 0xff) * delta) & 0xff, end = Math.min(data.length, ((offset >> 12) + 1) << 12);
      if (mask) for (let i = offset; i < end; i++) data[i] = data[i]! ^ mask;
      offset = end;
    }
  }
  return data;
}

function uintAt(data: Buffer, littleEndian: boolean, offset: number, size: number, limit: number): number | undefined {
  if (size < 1 || size > 8 || offset < 0 || offset + size > limit || limit > data.length) return undefined;
  if (size <= 6) return littleEndian ? data.readUIntLE(offset, size) : data.readUIntBE(offset, size);
  let value = 0n;
  for (let i = 0; i < size; i++) value |= BigInt(data[offset + (littleEndian ? i : size - 1 - i)]!) << BigInt(8 * i);
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined;
}

function readBlock(data: Buffer, littleEndian: boolean, offset: number, limit: number): PtxBlock | undefined {
  if (offset < 0 || limit > data.length || offset + 9 > limit || data[offset] !== BLOCK_MARK) return undefined;
  const blockType = littleEndian ? data.readUInt16LE(offset + 1) : data.readUInt16BE(offset + 1);
  const length = littleEndian ? data.readUInt32LE(offset + 3) : data.readUInt32BE(offset + 3);
  const dataOffset = offset + 7, end = dataOffset + length;
  if (blockType & 0xff00 || length < 2 || end > limit) return undefined;
  const contentType = littleEndian ? data.readUInt16LE(dataOffset) : data.readUInt16BE(dataOffset);
  return { offset, blockType, length, contentType, dataOffset, end, children: [], indexed: false, heuristic: false };
}

/** The trailing offset index. Returns undefined when it does not have the one layout that has been observed. */
function tailIndex(data: Buffer, le: boolean, tail: PtxBlock): number[] | undefined {
  const limit = tail.end;
  const u = (offset: number, size: number): number => {
    const value = uintAt(data, le, offset, size, limit);
    if (value === undefined) throw new PtxFormatError('index');
    return value;
  };
  try {
    let pos = tail.dataOffset;
    if (tail.contentType !== 0x0002 || tail.length < 6 || u(pos, 2) !== 0x0002) return undefined;
    const groups = u(pos + 2, 4);
    pos += 6;
    if (groups > Math.floor((limit - pos) / 19)) return undefined;
    const offsets = new Set<number>();
    for (let group = 0; group < groups; group++) {
      const levels = u(pos, 4);
      if (levels < 1) return undefined;
      const headerSize = 19 + 11 * (levels - 1);
      if (pos + headerSize > limit) return undefined;
      const records = u(pos + headerSize - 4, 4);
      pos += headerSize;
      if (records > Math.floor((limit - pos) / 11)) return undefined;
      for (let record = 0; record < records; record++) {
        const flag = u(pos, 1), offsetsLength = u(pos + 1, 2), count = u(pos + 3, 2), size = 11 + 4 * count;
        if (flag !== 1 || offsetsLength !== 4 * count || pos + size > limit) return undefined;
        for (let i = 0; i < count; i++) offsets.add(u(pos + 5 + 4 * i, 4));
        pos += size;
      }
    }
    return pos === limit ? [...offsets].sort((a, b) => a - b) : undefined;
  } catch (error) {
    if (error instanceof PtxFormatError) return undefined;
    throw error;
  }
}

/** Range query over a fixed list in O(1) after O(n log n) preparation; `pick` is Math.max or Math.min. */
function rangeQuery(values: number[], pick: (a: number, b: number) => number): (from: number, to: number) => number {
  const levels: Int32Array[] = [Int32Array.from(values)];
  for (let width = 1; width * 2 <= values.length; width *= 2) {
    const previous = levels.at(-1)!, next = new Int32Array(values.length - width * 2 + 1);
    for (let i = 0; i < next.length; i++) next[i] = pick(previous[i]!, previous[i + width]!);
    levels.push(next);
  }
  return (from, to) => { const level = 31 - Math.clz32(to - from); return pick(levels[level]![from]!, levels[level]![to - (1 << level)]!); };
}
/** First position whose value is greater than (`strict`) or at least the target. */
function bound(sorted: number[], target: number, strict: boolean): number {
  let low = 0, high = sorted.length;
  while (low < high) { const mid = (low + high) >> 1; if (sorted[mid]! < target || (strict && sorted[mid] === target)) low = mid + 1; else high = mid; }
  return low;
}
/**
 * Whether the span [start, end) partly overlaps any anchored block, i.e. overlaps one without either containing the other.
 * Large sessions hold over a million scan candidates, so this must not walk the anchored list for each of them.
 */
function crossingTest(indexed: PtxBlock[]): (start: number, end: number) => boolean {
  if (!indexed.length) return () => false;
  const byStart = [...indexed].sort((a, b) => a.offset - b.offset), starts = byStart.map(block => block.offset);
  const furthestEnd = rangeQuery(byStart.map(block => block.end), Math.max);
  const byEnd = [...indexed].sort((a, b) => a.end - b.end), ends = byEnd.map(block => block.end);
  const earliestStart = rangeQuery(byEnd.map(block => block.offset), Math.min);
  return (start, end) => {
    // An anchored block that begins inside the span and runs past its end.
    const from = bound(starts, start, true), to = bound(starts, end, false);
    if (from < to && furthestEnd(from, to) > end) return true;
    // An anchored block that began before the span and stops inside it.
    const first = bound(ends, start, true), last = bound(ends, end, false);
    return first < last && earliestStart(first, last) < start;
  };
}

function assemble(data: Buffer, le: boolean, roots: PtxBlock[], tail: PtxBlock | undefined, offsets: number[]): number[] {
  const rootOffsets = roots.map(root => root.offset), rootSet = new Set(rootOffsets), references = new Set(offsets);
  const valid = new Set<number>();
  const indexedBy = new Map<number, PtxBlock[]>(roots.map(root => [root.offset, []]));
  for (const offset of offsets) {
    // Last root starting at or before the offset.
    let low = 0, high = roots.length;
    while (low < high) { const mid = (low + high) >> 1; if (rootOffsets[mid]! <= offset) low = mid + 1; else high = mid; }
    const root = roots[low - 1];
    if (!root || offset >= root.end) continue;
    if (offset === root.offset) { valid.add(offset); continue; }
    if (offset < root.dataOffset + 2) continue;
    const block = readBlock(data, le, offset, root.end);
    if (!block) continue;
    block.indexed = true;
    indexedBy.get(root.offset)!.push(block);
    valid.add(offset);
  }
  for (const root of roots) {
    const indexed = indexedBy.get(root.offset)!;
    const candidates: PtxBlock[] = [...indexed];
    const crosses = crossingTest(indexed);
    if (!tail || root.offset !== tail.offset) {
      // Blocks the index does not anchor are found by scanning for the marker byte; they are kept only
      // where they nest cleanly with the anchored ones.
      const searchEnd = root.end - 8;
      for (let cursor = root.dataOffset + 2; cursor < searchEnd;) {
        const marker = data.indexOf(BLOCK_MARK, cursor);
        if (marker < 0 || marker >= searchEnd) break;
        cursor = marker + 1;
        if (references.has(marker) || rootSet.has(marker)) continue;
        const candidate = readBlock(data, le, marker, root.end);
        if (!candidate || candidate.blockType === 0 || candidate.contentType === 0) continue;
        if (crosses(candidate.offset, candidate.end)) continue;
        candidate.heuristic = true;
        candidates.push(candidate);
      }
    }
    candidates.sort((a, b) => a.offset - b.offset || b.end - a.end || Number(!a.indexed) - Number(!b.indexed));
    let stack: PtxBlock[] = [root];
    for (const candidate of candidates) {
      while (stack.length > 1 && candidate.offset >= stack.at(-1)!.end) stack.pop();
      let parent = stack.at(-1)!;
      if (candidate.offset < root.dataOffset + 2) continue;
      if (candidate.offset < parent.dataOffset + 2 || candidate.end > parent.end) {
        if (!candidate.indexed) continue;
        // Keep every anchored block even when two anchors make a unique parent impossible.
        parent = root; stack = [root];
      }
      if (stack.length > MAX_DEPTH) {
        if (!candidate.indexed) continue;
        parent = root; stack = [root];
      }
      parent.children.push(candidate);
      stack.push(candidate);
    }
    const order = (block: PtxBlock): void => { block.children.sort((a, b) => a.offset - b.offset); block.children.forEach(order); };
    order(root);
  }
  return [...valid].sort((a, b) => a - b);
}

/** Decode a session file and build its block tree. Throws {@link PtxFormatError} for anything that is not a well-formed session. */
export function parsePtxContainer(raw: Buffer): PtxContainer {
  const data = decodePtx(raw);
  if (data[0] !== 0x03 && data.indexOf(BITCODE) !== 1) throw new PtxFormatError('Not a Pro Tools session file');
  const le = !data[0x11];
  const roots: PtxBlock[] = [];
  for (let offset = HEADER_SIZE; offset < data.length;) {
    const block = readBlock(data, le, offset, data.length);
    if (!block) throw new PtxFormatError(`The session file is damaged or incomplete (invalid block at byte ${offset})`);
    roots.push(block);
    offset = block.end;
  }
  if (!roots.length) throw new PtxFormatError('The session file contains no blocks');
  let version: number | undefined;
  const header = roots.find(block => block.offset === 0x1f);
  if (header?.contentType === 0x2067) {
    const stored = uintAt(data, le, header.dataOffset + 20, 4, header.end);
    if (stored === undefined) throw new PtxFormatError('The session version field is truncated');
    version = stored + 2;
  } else {
    version = data[0x40] || data[0x3d] || (data[0x3a] ? data[0x3a]! + 2 : undefined);
  }
  if (version === undefined) throw new PtxFormatError('Could not identify the session format version');
  let tail: PtxBlock | undefined, offsets: number[] = [];
  const first = roots[0]!;
  if (first.blockType === 1 && first.length === 4) {
    const pointer = uintAt(data, le, first.dataOffset, 4, first.end);
    const candidate = roots.find(block => block.offset === pointer);
    if (candidate && candidate.blockType === 2 && candidate.contentType === 0x0002 && candidate.end === data.length) {
      tail = candidate;
      offsets = tailIndex(data, le, candidate) ?? [];
    }
  }
  const indexOffsets = assemble(data, le, roots, tail, offsets);
  return { data, littleEndian: le, blocks: roots, version, xorType: data[0x12]!, xorValue: data[0x13]!, tailIndexOffset: tail?.offset ?? null, indexOffsets };
}

export interface PtxTrack {
  /** 1-based position in the saved track order. */
  index: number; name: string; type: string;
  /** The identifier Pro Tools reports for the same track (`{8-8-8-8}` hexadecimal). */
  id: string;
  channels: number | null; parent_index: number | null; parent_name: string | null;
}
export interface PtxMedia { index: number; name: string; format: string; sample_rate: number | null; length_samples: number | null }
export interface PtxClip {
  kind: 'audio' | 'midi'; index: number; name: string;
  source_offset: number | null; duration: number | null; region_start: number | null;
  audio_file_index: number | null; audio_file: string | null;
}
export interface PtxPlacement {
  kind: 'audio' | 'midi';
  /** Name of the playlist as stored. For the main playlist of a mono track this is the track name; multichannel tracks store one playlist per channel. */
  playlist_name: string | null;
  /** Saved track this playlist was matched to, when exactly one audio track claims it. */
  track_index: number | null; track_name: string | null;
  clip_index: number; clip_name: string | null;
  /** Samples from the start of the session timeline; null for layouts that do not store it. */
  position: number | null; duration: number | null; end: number | null; source_offset: number | null;
  is_fade: boolean | null;
}
export interface PtxMarker { number: number | null; name: string | null; start_sample: number | null; end_sample: number | null; flags: number | null }
export interface PtxModel {
  format_version: number; byte_order: 'little' | 'big'; block_index_entries: number;
  sample_rate: number | null; bit_depth: number | null;
  tracks: PtxTrack[]; media: PtxMedia[]; clips: PtxClip[]; placements: PtxPlacement[]; markers: PtxMarker[];
  marker_count_declared: number | null;
  io_paths: string[]; io_channels: string[]; plugins: string[];
  unmatched_playlists: number;
}

const TRACK_TYPES: Record<number, string> = { 0: 'TType_Audio', 5: 'TType_Master', 8: 'TType_Video', 11: 'TType_BasicFolder' };
const CHANNELS_BY_FORMAT: Record<number, number> = { 0: 1, 1: 2, 17: 10, 18: 4 };
const FORMAT_CODES: Record<string, string> = { WAVE: 'WAVE', EVAW: 'WAVE', AIFF: 'AIFF', FFIA: 'AIFF', MXFf: 'MXF', fFXM: 'MXF', Sd2f: 'Sound Designer II', f2dS: 'Sound Designer II' };
const EXTENSION_FORMATS: [string, string][] = [['.wav', 'WAVE'], ['.aif', 'AIFF'], ['.aiff', 'AIFF'], ['.mxf', 'MXF'], ['.sd2', 'Sound Designer II']];

/** Extract the parts of a session whose layout is established. Unreadable records are skipped, never guessed. */
export function readPtxModel(container: PtxContainer): PtxModel {
  const { data, littleEndian: le, blocks } = container;
  const uint = (offset: number, size: number, limit: number): number | undefined => uintAt(data, le, offset, size, limit);
  const text = (offset: number, limit: number): [string, number] | undefined => {
    const length = uint(offset, 4, limit);
    if (length === undefined || offset + 4 + length > limit) return undefined;
    const bytes = data.subarray(offset + 4, offset + 4 + length), value = bytes.toString('utf8');
    return Buffer.from(value, 'utf8').equals(bytes) ? [value, offset + 4 + length] : undefined;
  };
  const of = (list: PtxBlock[], type: number): PtxBlock[] => list.filter(block => block.contentType === type);
  const guidAt = (offset: number): string => data.toString('hex', offset, offset + 16);

  // Session sample rate (0x1028) and bit depth; the depth is trusted only for the two values seen in practice.
  const rates = new Set<number>(), depths = new Set<number>();
  for (const block of of(blocks, 0x1028)) {
    const rate = uint(block.dataOffset + 4, 4, block.end);
    if (rate !== undefined && rate >= 8000 && rate <= 768000) rates.add(rate);
    if (block.end - 6 >= block.dataOffset) depths.add(data.readUInt32LE(block.end - 6));
  }

  // Media list (0x1004): names in 0x103a, per-file facts in 0x1003 > 0x1001, in the same order.
  const media: PtxMedia[] = [];
  for (const list of of(blocks, 0x1004)) {
    const declared = uint(list.dataOffset + 2, 4, list.end);
    let best: { name: string; format: string }[] = [];
    for (const table of of(list.children, 0x103a)) {
      const entries = uint(table.dataOffset + 2, 4, table.end);
      const names: { name: string; format: string }[] = [];
      let cursor = Math.min(table.dataOffset + 11, table.end);
      const available = Math.max(0, Math.floor((table.end - cursor) / 13) + 1);
      for (let record = 0, limit = entries === undefined ? available : Math.min(entries, available); record < limit; record++) {
        const parsed = text(cursor, table.end);
        if (!parsed || parsed[1] + 9 > table.end) break;
        const [name, afterName] = parsed;
        const format = FORMAT_CODES[data.toString('latin1', afterName, afterName + 4)] ?? EXTENSION_FORMATS.find(([suffix]) => name.toLowerCase().endsWith(suffix))?.[1];
        // Records without a media format are folder entries of the same table.
        if (format && (declared === undefined || names.length < declared)) names.push({ name, format });
        cursor = afterName + 9;
      }
      if (names.length > best.length) best = names;
    }
    const facts = of(list.children, 0x1003);
    best.forEach((entry, local) => {
      const info = facts[local] ? of(facts[local]!.children, 0x1001)[0] : undefined;
      media.push({ index: media.length, name: entry.name, format: entry.format,
        sample_rate: info ? uint(info.dataOffset + 2, 4, info.end) ?? null : null,
        length_samples: info ? uint(info.dataOffset + 8, 8, info.end) ?? null : null });
    });
  }
  if (!rates.size) for (const file of media) if (file.sample_rate) rates.add(file.sample_rate);

  // Folder membership (0x210c): folder id, then the ids of its direct members.
  const parents = new Map<string, string>();
  for (const block of of(blocks, 0x210c)) {
    let cursor = block.dataOffset + 2;
    const folders = uint(cursor, 4, block.end);
    cursor += 4;
    if (folders === undefined || folders > Math.floor((block.end - cursor) / 21)) continue;
    for (let folder = 0; folder < folders && cursor + 21 <= block.end; folder++) {
      const folderId = guidAt(cursor + 1), members = uint(cursor + 17, 4, block.end);
      cursor += 21;
      if (members === undefined || members > Math.floor((block.end - cursor) / 17)) break;
      for (let member = 0; member < members; member++, cursor += 17) parents.set(guidAt(cursor + 1), folderId);
    }
  }
  // Per-channel playlist numbers of each audio track (0x1015 > 0x1014), used to tie playlists to tracks.
  const audioSlots = new Map<string, number[]>(), ambiguousSlots = new Set<string>();
  for (const list of of(blocks, 0x1015)) for (const block of of(list.children, 0x1014)) {
    const parsed = text(block.dataOffset + 2, block.end);
    if (!parsed) continue;
    const count = uint(parsed[1] + 1, 4, block.end), ids = parsed[1] + 5;
    if (count === undefined || count > Math.floor((block.end - ids) / 2)) continue;
    if (audioSlots.has(parsed[0])) ambiguousSlots.add(parsed[0]);
    else if (count) audioSlots.set(parsed[0], Array.from({ length: count }, (_, channel) => uint(ids + channel * 2, 2, block.end)!));
  }
  // Track list (0x2519 > 0x251a). A track can be listed more than once; its identifier keeps the first.
  const tracks: PtxTrack[] = [], rawIds: string[] = [], slotOwners = new Map<number, PtxTrack[]>();
  const seen = new Set<string>();
  for (const list of of(blocks, 0x2519)) for (const block of of(list.children, 0x251a)) {
    const typeCode = uint(block.dataOffset + 2, 2, block.end), parsed = text(block.dataOffset + 4, block.end);
    if (typeCode === undefined || !parsed || parsed[1] + 18 > block.end) continue;
    const [name, nameEnd] = parsed, raw = guidAt(nameEnd + 2);
    if (seen.has(raw)) continue;
    seen.add(raw);
    let type = TRACK_TYPES[typeCode] ?? `raw_0x${typeCode.toString(16).padStart(4, '0')}`;
    if (typeCode === 2) {
      const flag = uint(nameEnd + 53, 1, block.end);
      type = flag === 0 ? 'TType_Aux' : flag === 1 ? 'TType_RoutingFolder' : 'raw_0x0002';
    }
    const format = uint(nameEnd + 40, 2, block.end);
    const track: PtxTrack = { index: tracks.length + 1, name, type, id: `{${raw.slice(0, 8)}-${raw.slice(8, 16)}-${raw.slice(16, 24)}-${raw.slice(24)}}`,
      channels: format === undefined || type === 'TType_Video' || type === 'TType_BasicFolder' ? null : CHANNELS_BY_FORMAT[format] ?? null,
      parent_index: null, parent_name: null };
    tracks.push(track);
    rawIds.push(raw);
    if (typeCode === 0 && !ambiguousSlots.has(name)) for (const slot of audioSlots.get(name) ?? []) {
      const owners = slotOwners.get(slot);
      if (owners) owners.push(track); else slotOwners.set(slot, [track]);
    }
  }
  const byRaw = new Map(rawIds.map((raw, index) => [raw, tracks[index]!]));
  tracks.forEach((track, index) => {
    const parent = byRaw.get(parents.get(rawIds[index]!) ?? '');
    if (parent) { track.parent_index = parent.index; track.parent_name = parent.name; }
  });

  // Start, length and offset into the source are stored with per-value byte widths in the high nibbles of three bytes.
  const threePoint = (offset: number, limit: number): [number, number, number] | undefined => {
    if (offset < 0 || offset + 5 > limit || limit > data.length) return undefined;
    const widths = le ? [data[offset + 1]! >> 4, data[offset + 2]! >> 4, data[offset + 3]! >> 4] : [data[offset + 4]! >> 4, data[offset + 3]! >> 4, data[offset + 2]! >> 4];
    const values: number[] = [];
    let cursor = offset + 5;
    for (const width of widths) {
      if (width > 5) return undefined;
      if (!width) { values.push(0); continue; }
      const value = uint(cursor, width, limit);
      if (value === undefined) return undefined;
      values.push(value);
      cursor += width;
    }
    return values as [number, number, number];
  };
  const clips: PtxClip[] = [];
  let audioIndex = 0, midiIndex = 0;
  for (const root of blocks) {
    if (root.contentType === 0x100b || root.contentType === 0x262a) {
      for (const entry of of(root.children, root.contentType === 0x100b ? 0x1008 : 0x2629)) {
        const index = audioIndex++, payload = entry.children[0], payloadEnd = payload ? payload.end : entry.end;
        const parsed = text(entry.dataOffset + 11, payloadEnd);
        if (!parsed) continue;
        const times = threePoint(parsed[1], payloadEnd), file = payload ? uint(payload.end, 4, entry.end) ?? null : null;
        clips.push({ kind: 'audio', index, name: parsed[0], source_offset: times?.[0] ?? null, duration: times?.[1] ?? null, region_start: times?.[2] ?? null,
          audio_file_index: file, audio_file: file === null ? null : media[file]?.name ?? null });
      }
    } else if (root.contentType === 0x2002 || root.contentType === 0x2634) {
      for (const entry of of(root.children, root.contentType === 0x2002 ? 0x2001 : 0x2633)) {
        const index = midiIndex++, payload = entry.children.find(child => child.contentType === 0x1007 || child.contentType === 0x2628);
        const parsed = payload ? text(payload.dataOffset + 2, payload.end) : undefined;
        if (!payload || !parsed) continue;
        const times = threePoint(parsed[1], payload.end);
        clips.push({ kind: 'midi', index, name: parsed[0], source_offset: times?.[0] ?? null, duration: times?.[1] ?? null, region_start: times?.[2] ?? null, audio_file_index: null, audio_file: null });
      }
    }
  }
  const audioClips = new Map(clips.filter(clip => clip.kind === 'audio').map(clip => [clip.index, clip]));
  const midiClips = new Map(clips.filter(clip => clip.kind === 'midi').map(clip => [clip.index, clip]));

  const placements: PtxPlacement[] = [];
  let unmatched = 0, slot = 0;
  const place = (kind: 'audio' | 'midi', reference: PtxBlock, name: string | null, track: PtxTrack | undefined, fade: number | undefined, positioned: boolean): void => {
    const clipIndex = uint(reference.dataOffset + 4, 4, reference.end);
    if (clipIndex === undefined) return;
    const raw = positioned ? uint(reference.dataOffset + 9, 5, reference.end) : undefined;
    const position = raw === undefined ? null : kind === 'midi' ? Math.abs(raw - ZERO_TICKS) : raw >= ZERO_TICKS ? raw - ZERO_TICKS : raw;
    const clip = (kind === 'audio' ? audioClips : midiClips).get(clipIndex);
    placements.push({ kind, playlist_name: name, track_index: track?.index ?? null, track_name: track?.name ?? null, clip_index: clipIndex, clip_name: clip?.name ?? null,
      position, duration: clip?.duration ?? null, end: position === null || clip?.duration == null ? null : position + clip.duration, source_offset: clip?.source_offset ?? null,
      is_fade: kind === 'audio' && fade !== undefined ? fade === 1 : null });
  };
  for (const root of blocks) {
    const modern = root.contentType === 0x1054;
    if (!modern && root.contentType !== 0x1012) continue;
    for (const playlist of of(root.children, modern ? 0x1052 : 0x1011)) {
      const name = text(playlist.dataOffset + 2, playlist.end)?.[0] ?? null, owners = slotOwners.get(slot++);
      const track = owners?.length === 1 && owners[0]!.name === name ? owners[0] : undefined;
      if (!track) unmatched++;
      for (const entry of of(playlist.children, modern ? 0x1050 : 0x100f)) {
        const fade = modern ? uint(entry.dataOffset + 46, 1, entry.end) : undefined;
        for (const reference of of(entry.children, modern ? 0x104f : 0x100e)) place('audio', reference, name, track, fade, modern);
      }
    }
  }
  for (const root of of(blocks, 0x1058)) for (const playlist of of(root.children, 0x1057)) {
    const name = text(playlist.dataOffset + 2, playlist.end)?.[0] ?? null;
    for (const entry of of(playlist.children, 0x1056)) for (const reference of of(entry.children, 0x104f)) place('midi', reference, name, undefined, undefined, true);
  }

  // Memory locations (0x2030 > 0x2077): number, flags, name, then start and end as signed 64-bit sample positions.
  const markers: PtxMarker[] = [];
  let declaredMarkers: number | null = null;
  const lists = of(blocks, 0x2030);
  for (const list of lists) {
    if (lists.length === 1) declaredMarkers = uint(list.dataOffset + 2, 4, list.end) ?? null;
    for (const record of of(list.children, 0x2077)) {
      const parsed = text(record.dataOffset + 8, record.end);
      const timed = parsed && parsed[1] + 16 <= record.end;
      const signed = (offset: number): number | null => {
        const value = le ? data.readBigInt64LE(offset) : data.readBigInt64BE(offset);
        return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
      };
      markers.push({ number: uint(record.dataOffset + 2, 2, record.end) ?? null, name: parsed?.[0] ?? null,
        start_sample: timed ? signed(parsed[1]) : null, end_sample: timed ? signed(parsed[1] + 8) : null, flags: uint(record.dataOffset + 4, 1, record.end) ?? null });
    }
  }

  // Names only: these lists say which paths, channels and plug-ins the session knows, not how tracks use them.
  const names = (listType: number, entryType: number, nameOffset: number): string[] => {
    const found: string[] = [];
    for (const list of of(blocks, listType)) for (const entry of of(list.children, entryType)) {
      const parsed = text(entry.offset + nameOffset, entry.end);
      if (parsed && parsed[0]) found.push(parsed[0]);
    }
    return found;
  };
  return {
    format_version: container.version, byte_order: le ? 'little' : 'big', block_index_entries: container.indexOffsets.length,
    sample_rate: rates.size === 1 ? [...rates][0]! : null, bit_depth: depths.size === 1 && [24, 32].includes([...depths][0]!) ? [...depths][0]! : null,
    tracks, media, clips, placements, markers, marker_count_declared: declaredMarkers,
    io_paths: names(0x2603, 0x2602, 11), io_channels: names(0x1022, 0x1021, 11), plugins: [...new Set(names(0x1018, 0x1017, 10))],
    unmatched_playlists: unmatched,
  };
}
