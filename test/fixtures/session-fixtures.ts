/**
 * Builders for synthetic Pro Tools session files. Nothing here comes from a real session: the tests construct
 * the smallest files that have the documented layouts, so the readers can be tested without shipping media.
 */
import { decodePtx } from '../../src/offline/ptx.js';

const u16 = (value: number): Buffer => { const b = Buffer.alloc(2); b.writeUInt16LE(value); return b; };
const u32 = (value: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32LE(value); return b; };
const u64 = (value: bigint | number): Buffer => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return b; };
const i64 = (value: bigint | number): Buffer => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(value)); return b; };
const f32 = (value: number): Buffer => { const b = Buffer.alloc(4); b.writeFloatLE(value); return b; };
const pad = (length: number): Buffer => Buffer.alloc(length);
const str = (value: string): Buffer => { const raw = Buffer.from(value, 'utf8'); return Buffer.concat([u32(raw.length), raw]); };
const chunk = (tag: string, version: number, payload: Buffer): Buffer => Buffer.concat([Buffer.from(tag, 'latin1'), u16(version), u32(payload.length), payload]);

const FOOTER = Buffer.concat([pad(8), Buffer.alloc(8, 0xff)]);
/** 2026-12-01T00:00:00Z as Windows FILETIME ticks. */
export const FIXTURE_FILETIME = (BigInt(Date.UTC(2026, 11, 1)) + 11_644_473_600_000n) * 10_000n;

export interface CacheEntry { filename: string; mediaId: string; fileSize: number; record: Buffer; created?: bigint; modified?: bigint }

/** A `DDZCHX` cache: one record per entry, then the `CAHIDX` index. `sharedWith` makes an entry point at an earlier record. */
export function buildCache(entries: (CacheEntry & { sharedWith?: number })[]): Buffer {
  const ROOT = 6 + 6 + 80;
  const offsets: number[] = [];
  const bodies: Buffer[] = [];
  let cursor = ROOT;
  for (const entry of entries) {
    if (entry.sharedWith !== undefined) { offsets.push(offsets[entry.sharedWith]!); continue; }
    offsets.push(cursor);
    bodies.push(entry.record);
    cursor += entry.record.length;
  }
  const rows = entries.map((entry, index) => Buffer.concat([
    Buffer.from(entry.mediaId, 'hex'), str(entry.filename),
    u64(entry.created ?? FIXTURE_FILETIME), u64(entry.modified ?? FIXTURE_FILETIME + 10_000_000n), u64(entry.fileSize), u64(0),
    u64(offsets[index]!), u32((entry.sharedWith === undefined ? entry : entries[entry.sharedWith]!).record.length), i64(-1),
  ]));
  const index = chunk('CAHIDX', 2, Buffer.concat([u32(entries.length), ...rows]));
  const body = Buffer.concat(bodies);
  return Buffer.concat([chunk('DDZCHX', 1, Buffer.concat([u64(ROOT + body.length), u64(index.length), pad(64)])), body, index]);
}

export interface FixtureWord { text: string; start: number; durationMs: number; score?: number; phrase?: number; language?: number; label?: number }

/** One speech-to-text record as Pro Tools 26.11.1 writes it. */
export function transcriptRecord(words: FixtureWord[], languages = ['zh'], labels = ['0'], languageLabel = 'zh'): Buffer {
  const tokens = [...new Set(words.map(word => word.text))];
  const dictionary = chunk('STTDict', 1, Buffer.concat([u32(tokens.length), ...tokens.map((token, id) => { const raw = Buffer.from(token, 'utf8'); return Buffer.concat([u32(id + 5), u16(raw.length), raw]); })]));
  const metadata = Buffer.concat([str('ProTools'), str('AvidML'), u32(1), u32(2), u32(languages.length), ...languages.map(str), u32(labels.length), ...labels.map(str), str(languageLabel), pad(12), u32(1)]);
  const packetIndex = chunk('PacketStreamIndx', 3, Buffer.concat([u32(32), chunk('STTIndx', 5, Buffer.concat([dictionary, metadata]))]));
  const events = Buffer.concat(words.map(word => Buffer.concat([u64(word.start), u32(tokens.indexOf(word.text) + 5), f32(word.durationMs), f32(word.score ?? 0.5),
    u16(((word.language ?? 0) << 8) | (word.label ?? 0)), u16(word.phrase ?? 1), u64(0)])));
  const header = chunk('PacketStreamIndxHdr', 4, Buffer.concat([pad(16), u32(0), u32(packetIndex.length + 22), u32(events.length), u32(0), u32(0), u32(0), u32(words.length), u32(0), u32(0)]));
  const stream = chunk('PacketStreamSetHdr', 1, Buffer.concat([u32(1), u32(1), header, packetIndex, chunk('PacketStreamData', 1, events)]));
  const outer = chunk('AnalysisSetsHdr', 4, Buffer.concat([u32(1), chunk('AnalysisSet', 2, Buffer.concat([u16(1), stream])), FOOTER.subarray(4)]));
  return Buffer.concat([outer, chunk('AnalysisSetsHdr', 4, FOOTER), pad(4)]);
}

const STREAM_TYPES = ['01140e5a0ef5ac464935af34f2a42a9100', '01140e5a3ef5ac464935af34f2a42a9100'];

/** One waveform record. Each channel gives its fine (256 samples per bin) and coarse (16,384) peaks as `[max, min]` pairs. */
export function waveformRecord(channels: { fine: [number, number][]; coarse: [number, number][] }[]): Buffer {
  const sets = channels.map((channel, number) => {
    const data = [channel.fine, channel.coarse].map(peaks => { const b = Buffer.alloc(peaks.length * 4); peaks.forEach(([max, min], i) => { b.writeInt16LE(max, i * 4); b.writeInt16LE(min, i * 4 + 2); }); return b; });
    const indexes = [256, 16384].map(samples => chunk('PacketStreamIndx', 3, Buffer.concat([u32(4), u32(samples), u64(0)])));
    // Each header stores where its data starts, relative to the start of the matching index chunk.
    const dataChunks = data.map(bytes => chunk('PacketStreamData', 1, bytes));
    const relative = [indexes[0]!.length + indexes[1]!.length + 22, indexes[1]!.length + dataChunks[0]!.length + 22];
    const headers = data.map((bytes, i) => chunk('PacketStreamIndxHdr', 4, Buffer.concat([Buffer.from(STREAM_TYPES[i]!, 'hex'), pad(3), u32(relative[i]!), u32(bytes.length), pad(12), u32(bytes.length / 4), pad(8)])));
    return chunk('AnalysisSet', 2, Buffer.concat([u16(number + 1), chunk('PacketStreamSetHdr', 1, Buffer.concat([u32(1), u32(2), ...headers, ...indexes, ...dataChunks]))]));
  });
  const outer = chunk('AnalysisSetsHdr', 4, Buffer.concat([u32(channels.length), ...sets, FOOTER.subarray(4)]));
  return Buffer.concat([outer, chunk('AnalysisSetsHdr', 4, FOOTER), pad(channels.length * 4)]);
}

interface Node { type: number; blockType?: number; parts: (Buffer | Node)[] }
const node = (type: number, ...parts: (Buffer | Node)[]): Node => ({ type, parts });

export interface FixtureTrack { name: string; kind: 'audio' | 'aux' | 'routing_folder' | 'basic_folder' | 'master' | 'video'; id: number; parent?: number; stereo?: boolean }
export interface FixtureClip { name: string; file: number; sourceOffset: number; duration: number }
export interface FixturePlacement { track: string; clip: number; position: number; fade?: boolean }
export interface FixtureSession {
  sampleRate?: number; bitDepth?: number;
  tracks: FixtureTrack[]; media?: { name: string; length: number }[]; clips?: FixtureClip[]; placements?: FixturePlacement[];
  markers?: { number: number; name: string; start: number; end?: number }[];
  ioPaths?: string[]; plugins?: string[];
}

/** 16-byte track identifier derived from a small number; avoids the block marker byte. */
export const trackGuid = (id: number): Buffer => Buffer.concat([pad(4), Buffer.from('2a000000', 'hex'), u32(0x01020304 + id), u32(0x0a0b0c0d)]);
export const trackId = (id: number): string => { const hex = trackGuid(id).toString('hex'); return `{${hex.slice(0, 8)}-${hex.slice(8, 16)}-${hex.slice(16, 24)}-${hex.slice(24)}}`; };

const TYPE_CODES = { audio: 0, aux: 2, routing_folder: 2, basic_folder: 11, master: 5, video: 8 } as const;

/** A complete, encoded `.ptx` in format version 12 with a trailing offset index, as modern Pro Tools writes it. */
export function buildSession(session: FixtureSession): Buffer {
  const media = session.media ?? [], clips = session.clips ?? [], placements = session.placements ?? [], markers = session.markers ?? [];
  const audioTracks = session.tracks.filter(track => track.kind === 'audio');
  const roots: Node[] = [
    node(0x2067, pad(18), u32(10), pad(8)),
    node(0x1028, pad(2), u32(session.sampleRate ?? 48000), pad(4), u32(session.bitDepth ?? 24), pad(2)),
    node(0x1004, u32(media.length),
      node(0x103a, u32(media.length), pad(5), ...media.map(file => Buffer.concat([str(file.name), Buffer.from('EVAW', 'latin1'), pad(5)]))),
      ...media.map(file => node(0x1003, node(0x1001, u32(session.sampleRate ?? 48000), u16(0x2001), u64(file.length))))),
    node(0x2519, ...session.tracks.map(track => node(0x251a, u16(TYPE_CODES[track.kind]), str(track.name), pad(2), trackGuid(track.id), pad(22),
      u16(track.stereo ? 1 : 0), pad(11), Buffer.from([track.kind === 'routing_folder' ? 1 : 0])))),
    node(0x210c, ...(() => {
      const folders = session.tracks.filter(track => session.tracks.some(member => member.parent === track.id));
      return [u32(folders.length), ...folders.flatMap(folder => { const members = session.tracks.filter(track => track.parent === folder.id);
        return [pad(1), trackGuid(folder.id), u32(members.length), ...members.flatMap(member => [pad(1), trackGuid(member.id)])]; })];
    })()),
    // One playlist slot per audio track, numbered in track order.
    node(0x1015, ...audioTracks.map((track, slot) => node(0x1014, str(track.name), pad(1), u32(1), u16(slot)))),
    node(0x262a, ...clips.map(clip => node(0x2629, node(0x2628, str(clip.name), Buffer.from([0, 0x40, 0x40, 0x00, 0]), u32(clip.sourceOffset), u32(clip.duration)), u32(clip.file)))),
    node(0x1054, ...audioTracks.map(track => node(0x1052, str(track.name), ...placements.filter(placement => placement.track === track.name).map(placement =>
      node(0x1050, pad(44), Buffer.from([placement.fade ? 1 : 0]), node(0x104f, pad(2), u32(placement.clip), pad(1), Buffer.from([...u32(placement.position), 0]))))))),
    node(0x2030, u32(markers.length), ...markers.map(marker => node(0x2077, u16(marker.number), Buffer.from([3]), pad(3), str(marker.name), i64(marker.start), i64(marker.end ?? marker.start)))),
    node(0x2603, ...(session.ioPaths ?? []).map(name => node(0x2602, pad(2), str(name)))),
    node(0x1018, ...(session.plugins ?? []).map(name => node(0x1017, pad(1), str(name)))),
  ];
  const nested: number[] = [];
  const write = (item: Node, offset: number, top: boolean): Buffer => {
    if (!top) nested.push(offset);
    let cursor = offset + 9;
    const parts = item.parts.map(part => { const bytes = Buffer.isBuffer(part) ? part : write(part, cursor, false); cursor += bytes.length; return bytes; });
    const payload = Buffer.concat(parts);
    return Buffer.concat([Buffer.from([0x5a]), u16(item.blockType ?? 1), u32(payload.length + 2), u16(item.type), payload]);
  };
  const header = Buffer.concat([Buffer.from([0x03]), Buffer.from('0010111100101011', 'latin1'), Buffer.from([0x00, 0x05, 33])]);
  const body: Buffer[] = [];
  let cursor = header.length + 11;
  for (const root of roots) { const bytes = write(root, cursor, true); body.push(bytes); cursor += bytes.length; }
  // The index lists every nested block: one group whose records hold a bounded number of offsets each, as real files do.
  const records: Buffer[] = [];
  for (let at = 0; at < nested.length; at += 4000) {
    const part = nested.slice(at, at + 4000);
    records.push(Buffer.concat([Buffer.from([1]), u16(part.length * 4), u16(part.length), ...part.map(u32), pad(6)]));
  }
  const index = Buffer.concat([u32(1), u32(1), pad(11), u32(records.length), ...records]);
  const tail = Buffer.concat([Buffer.from([0x5a]), u16(2), u32(index.length + 2), u16(0x0002), index]);
  const pointer = Buffer.concat([Buffer.from([0x5a]), u16(1), u32(4), u32(cursor)]);
  // Encoding and decoding are the same operation.
  return decodePtx(Buffer.concat([header, pointer, ...body, tail]));
}
