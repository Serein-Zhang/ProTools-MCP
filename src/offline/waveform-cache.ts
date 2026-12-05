import { chunkIn, fail, filetimeToIso, footerIn, openCacheFile, readCacheIndex, type CacheIndexEntry } from './avid-cache.js';

type Row = Record<string, unknown>;

/** Peak envelope of one channel at one cached resolution: per bin the highest and lowest sample, scaled to 16 bits. */
export interface PeakStream { samples_per_bin: number; bin_count: number; max: Int16Array; min: Int16Array }
export interface WaveformRecord { channels: Map<number, PeakStream[]> }

const MAX_RECORD_BYTES = 256 * 1024 * 1024;
const RESOLUTIONS = [256, 16384] as const;
// First 17 bytes of the two stream headers as written by Pro Tools 26.11.1: fine (256 samples per bin), then coarse (16,384).
const STREAM_TYPES = [Buffer.from('01140e5a0ef5ac464935af34f2a42a9100', 'hex'), Buffer.from('01140e5a3ef5ac464935af34f2a42a9100', 'hex')];

/**
 * Decode one per-media record of `WaveCache.wfm`. `record` holds the record's bytes; `base` is its file offset.
 * `wanted` limits which channels (1-based) are copied out; the structure of every channel is still validated.
 */
export function parseWaveformRecord(record: Buffer, base: number, wanted?: Set<number>): WaveformRecord {
  const limit = base + record.length;
  const outer = chunkIn(record, base, base, limit, 'AnalysisSetsHdr', 4);
  if (outer.size < 4) fail('The record has no channel count', outer.payload);
  const channelCount = record.readUInt32LE(outer.payload - base);
  if (channelCount < 1 || channelCount > 64) fail(`A record with ${channelCount} channels is not a known waveform layout`, outer.payload);
  const channels = new Map<number, PeakStream[]>();
  let cursor = outer.payload + 4;
  for (let n = 0; n < channelCount; n++) {
    const set = chunkIn(record, base, cursor, outer.end, 'AnalysisSet', 2);
    if (set.size < 2) fail('An analysis set has no channel number', set.payload);
    const channel = record.readUInt16LE(set.payload - base);
    if (channel < 1 || channel > channelCount || channels.has(channel)) fail(`Unexpected or repeated channel number ${channel}`, set.payload);
    const stream = chunkIn(record, base, set.payload + 2, set.end, 'PacketStreamSetHdr', 1);
    if (stream.end !== set.end || stream.size < 8) fail('PacketStreamSetHdr does not fill its analysis set', stream.offset);
    if (record.readUInt32LE(stream.payload - base) !== 1 || record.readUInt32LE(stream.payload + 4 - base) !== 2) {
      fail('Unsupported stream layout; this is not a waveform record', stream.payload);
    }
    let at = stream.payload + 8;
    const headers: { relative: number; bytes: number; bins: number }[] = [];
    for (let i = 0; i < 2; i++) {
      const header = chunkIn(record, base, at, stream.end, 'PacketStreamIndxHdr', 4);
      if (header.size !== 52) fail('PacketStreamIndxHdr has an unexpected length', header.payload);
      if (!record.subarray(header.payload - base, header.payload - base + 17).equals(STREAM_TYPES[i]!)) fail('Unsupported waveform stream type', header.payload);
      headers.push({ relative: record.readUInt32LE(header.payload + 20 - base), bytes: record.readUInt32LE(header.payload + 24 - base), bins: record.readUInt32LE(header.payload + 40 - base) });
      at = header.end;
    }
    const indexOffsets: number[] = [];
    for (let i = 0; i < 2; i++) {
      const index = chunkIn(record, base, at, stream.end, 'PacketStreamIndx', 3);
      if (index.size !== 16 || record.readUInt32LE(index.payload - base) !== 4 || record.readUInt32LE(index.payload + 4 - base) !== RESOLUTIONS[i]
        || record.readBigUInt64LE(index.payload + 8 - base) !== 0n) fail('Unsupported waveform index contents', index.payload);
      indexOffsets.push(index.offset);
      at = index.end;
    }
    const streams: PeakStream[] = [];
    for (let i = 0; i < 2; i++) {
      const data = chunkIn(record, base, at, stream.end, 'PacketStreamData', 1);
      const header = headers[i]!;
      if (indexOffsets[i]! + header.relative !== data.payload || header.bytes !== data.size || data.size % 4 !== 0 || header.bins !== data.size / 4) {
        fail('The waveform data does not match its index header', data.offset);
      }
      if (!wanted || wanted.has(channel)) {
        const max = new Int16Array(header.bins), min = new Int16Array(header.bins);
        for (let bin = 0, p = data.payload - base; bin < header.bins; bin++, p += 4) { max[bin] = record.readInt16LE(p); min[bin] = record.readInt16LE(p + 2); }
        streams.push({ samples_per_bin: RESOLUTIONS[i]!, bin_count: header.bins, max, min });
      } else {
        streams.push({ samples_per_bin: RESOLUTIONS[i]!, bin_count: header.bins, max: new Int16Array(0), min: new Int16Array(0) });
      }
      at = data.end;
    }
    if (at !== stream.end) fail('Waveform data does not fill its stream set', at);
    channels.set(channel, streams);
    cursor = set.end;
  }
  if (outer.end - cursor !== 12 || record.readUInt32LE(cursor - base) !== 0 || record.readBigInt64LE(cursor + 4 - base) !== -1n) fail('Unexpected bytes after the last channel', cursor);
  if (limit - footerIn(record, base, outer.end, limit) !== channelCount * 4) fail('Unexpected record tail length', outer.end);
  return { channels };
}

const dbfs = (peak: number): number | null => peak <= 0 ? null : Math.round(20 * Math.log10(Math.min(peak, 32768) / 32768) * 100) / 100;

function pick(entries: CacheIndexEntry[], args: Row): CacheIndexEntry | undefined {
  const selectors = ['index', 'media_id', 'filename'].filter(key => args[key] !== undefined);
  if (!selectors.length) return undefined;
  if (selectors.length > 1) throw new Error('Give only one of index, media_id or filename');
  let matches: CacheIndexEntry[];
  if (args.index !== undefined) {
    if (!Number.isInteger(args.index) || (args.index as number) < 0) throw new Error('index must be a non-negative integer from the entry list');
    matches = entries.filter(entry => entry.index === args.index);
  } else if (args.media_id !== undefined) {
    if (typeof args.media_id !== 'string' || !/^[0-9a-fA-F]{32}$/.test(args.media_id)) throw new Error('media_id must be 32 hexadecimal characters from the entry list');
    matches = entries.filter(entry => entry.media_id === (args.media_id as string).toLowerCase());
  } else {
    if (typeof args.filename !== 'string' || !args.filename) throw new Error('filename must be an exact media file name from the entry list');
    matches = entries.filter(entry => entry.filename === args.filename);
  }
  if (matches.length === 1) return matches[0];
  if (!matches.length) throw new Error('No waveform cache entry matches. List the entries first (call without index, media_id or filename).');
  // The same file name can exist for different media; never choose one silently.
  throw new Error(`${matches.length} entries share that name. Use index or media_id: ${matches.slice(0, 20).map(entry => `index ${entry.index} media_id ${entry.media_id} (${entry.file_size} bytes)`).join('; ')}`);
}

const describe = (entry: CacheIndexEntry): Row => ({
  index: entry.index, filename: entry.filename, media_id: entry.media_id, media_file_size_bytes: entry.file_size,
  media_created_utc: filetimeToIso(entry.time_1), media_modified_utc: filetimeToIso(entry.time_2), cache_record_bytes: entry.span,
});

const NOTES = [
  'This is the waveform overview cache Pro Tools draws from, not the audio itself. Values are the highest and lowest sample of each bin scaled to 16 bits, so a bin shows that a peak occurred, not where inside the bin.',
  'Positions are samples from the start of the media file. To relate them to the timeline add the clip position and subtract the clip offset into the file.',
  'The cache is rewritten by Pro Tools shortly after media is imported or recorded and is rebuilt when missing. A file changed outside Pro Tools may still have an old entry here; media_created_utc, media_modified_utc and media_file_size_bytes are the file facts recorded when the entry was written.',
];

/**
 * Read `WaveCache.wfm`. Without a selector it lists the cached media; with `index`, `media_id` or `filename`
 * it returns that file's peak envelope, reduced to at most `max_bins` values per channel.
 * The cache is opened read-only; Pro Tools is never contacted.
 */
export async function readWaveformCache(args: Row, signal?: AbortSignal): Promise<Row> {
  signal?.throwIfAborted();
  const allowed = ['file_path', 'index', 'media_id', 'filename', 'query', 'offset', 'limit', 'channels', 'start_sample', 'end_sample', 'max_bins', 'active_above_dbfs', 'min_gap_samples'];
  const unknown = Object.keys(args).filter(key => !allowed.includes(key));
  if (unknown.length) throw new Error(`Unknown argument: ${unknown.join(', ')}`);
  const int = (key: string, fallback: number, low: number, high: number): number => {
    const value = args[key] === undefined ? fallback : args[key] as number;
    if (!Number.isSafeInteger(value) || value < low || value > high) throw new Error(`${key} must be an integer from ${low} to ${high}`);
    return value;
  };
  const reader = await openCacheFile(args.file_path, 'file_path', '.wfm');
  try {
    const { entries } = await readCacheIndex(reader);
    const file = { path: args.file_path, byte_length: reader.size };
    const entry = pick(entries, args);
    if (!entry) {
      for (const key of ['channels', 'start_sample', 'end_sample', 'max_bins', 'active_above_dbfs', 'min_gap_samples']) {
        if (args[key] !== undefined) throw new Error(`${key} needs one media file: give index, media_id or filename`);
      }
      const offset = int('offset', 0, 0, Number.MAX_SAFE_INTEGER), limit = int('limit', 50, 1, 500);
      if (args.query !== undefined && (typeof args.query !== 'string' || args.query.length > 256)) throw new Error('query must be text of at most 256 characters');
      const query = typeof args.query === 'string' ? args.query.normalize('NFKC').toLowerCase() : '';
      const rows = entries.filter(candidate => candidate.filename.normalize('NFKC').toLowerCase().includes(query));
      return {
        file, source: 'saved_cache', media_count: entries.length, matched_count: rows.length,
        media: rows.slice(offset, offset + limit).map(describe), offset, limit, has_more: offset + limit < rows.length,
        ...(offset + limit < rows.length ? { next_offset: offset + limit } : {}), notes: NOTES,
      };
    }
    for (const key of ['query', 'offset', 'limit']) if (args[key] !== undefined) throw new Error(`${key} only applies when listing entries`);
    if (entry.span > MAX_RECORD_BYTES) throw new Error('That cache record is larger than 256 MiB and is not read');
    signal?.throwIfAborted();
    const raw = await reader.read(entry.offset, entry.span, reader.size, 'waveform record');
    let wanted: Set<number> | undefined;
    if (args.channels !== undefined) {
      if (!Array.isArray(args.channels) || !args.channels.length || args.channels.length > 64 || args.channels.some(channel => !Number.isInteger(channel) || channel < 1 || channel > 64)) {
        throw new Error('channels must list channel numbers starting at 1');
      }
      wanted = new Set(args.channels as number[]);
    }
    const record = parseWaveformRecord(raw, entry.offset, wanted);
    const missing = wanted ? [...wanted].filter(channel => !record.channels.has(channel)) : [];
    if (missing.length) throw new Error(`Channel ${missing.join(', ')} does not exist; this file has ${record.channels.size} channel(s)`);

    // The last bin is usually partial, so this is an upper bound on the file's length, at most 255 samples high.
    const cachedSamples = Math.max(...[...record.channels.values()].map(streams => streams[0]!.bin_count)) * 256;
    const start = int('start_sample', 0, 0, Number.MAX_SAFE_INTEGER), end = int('end_sample', cachedSamples, 0, Number.MAX_SAFE_INTEGER);
    if (start >= cachedSamples) throw new Error(`start_sample is past the cached audio, which ends by sample ${cachedSamples}`);
    if (end <= start) throw new Error('end_sample must be greater than start_sample');
    const maxBins = int('max_bins', 400, 1, 4000);
    const minGap = int('min_gap_samples', 0, 0, Number.MAX_SAFE_INTEGER);
    const threshold = args.active_above_dbfs;
    if (threshold !== undefined && (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold > 0 || threshold < -90)) throw new Error('active_above_dbfs must be a level from -90 to 0');
    if (minGap && threshold === undefined) throw new Error('min_gap_samples needs active_above_dbfs');
    const window = Math.min(end, cachedSamples) - start;
    // Use the fine stream unless even the coarse one already exceeds the reply budget.
    const level = window / 16384 >= maxBins ? 1 : 0;
    const perBin = RESOLUTIONS[level]!;
    const firstBin = Math.floor(start / perBin), lastBin = Math.ceil(Math.min(end, cachedSamples) / perBin);
    const group = Math.max(1, Math.ceil((lastBin - firstBin) / maxBins));

    const channels: Row[] = [];
    for (const [channel, streams] of [...record.channels].sort((a, b) => a[0] - b[0])) {
      if (wanted && !wanted.has(channel)) continue;
      const stream = streams[level]!;
      const to = Math.min(lastBin, stream.bin_count);
      const max: number[] = [], min: number[] = [];
      let high = -32768, low = 32767;
      for (let bin = firstBin; bin < to; bin += group) {
        let groupMax = -32768, groupMin = 32767;
        for (let i = bin, stop = Math.min(to, bin + group); i < stop; i++) {
          if (stream.max[i]! > groupMax) groupMax = stream.max[i]!;
          if (stream.min[i]! < groupMin) groupMin = stream.min[i]!;
        }
        max.push(groupMax); min.push(groupMin);
        if (groupMax > high) high = groupMax;
        if (groupMin < low) low = groupMin;
      }
      const row: Row = { channel, peak_max: max.length ? high : null, peak_min: max.length ? low : null, peak_dbfs: max.length ? dbfs(Math.max(Math.abs(high), Math.abs(low))) : null, max, min };
      if (typeof threshold === 'number') {
        // Activity is judged on the finest cached bins, before any reduction, so a short peak is not averaged away.
        const fineStream = streams[0]!, floor = 32768 * 10 ** (threshold / 20);
        const ranges: { start_sample: number; end_sample: number }[] = [];
        for (let bin = Math.floor(start / 256), stop = Math.min(Math.ceil(Math.min(end, cachedSamples) / 256), fineStream.bin_count); bin < stop; bin++) {
          if (Math.max(Math.abs(fineStream.max[bin]!), Math.abs(fineStream.min[bin]!)) < floor) continue;
          const from = bin * 256, until = (bin + 1) * 256, last = ranges.at(-1);
          if (last && from - last.end_sample <= minGap) last.end_sample = until;
          else ranges.push({ start_sample: from, end_sample: until });
        }
        row.active_range_count = ranges.length;
        row.active_ranges = ranges.slice(0, 500);
        if (ranges.length > 500) row.active_ranges_truncated = true;
      }
      channels.push(row);
    }
    return {
      file, source: 'saved_cache', media: describe(entry), channel_count: record.channels.size, cached_samples_upper_bound: cachedSamples,
      window: { start_sample: firstBin * perBin, end_sample: Math.min(lastBin * perBin, cachedSamples), cached_samples_per_bin: perBin, samples_per_value: perBin * group,
        value_count: (channels[0]?.max as number[] | undefined)?.length ?? 0 },
      ...(typeof threshold === 'number' ? { active_above_dbfs: threshold, min_gap_samples: minGap, activity_resolution_samples: 256 } : {}),
      channels,
      units: { max: 'Highest sample in each value, -32768 to 32767 (16-bit scale).', min: 'Lowest sample in each value, same scale.', peak_dbfs: 'Largest magnitude in the window relative to full scale.' },
      notes: NOTES,
    };
  } finally { await reader.close(); }
}
