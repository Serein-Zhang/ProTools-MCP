import { createHash } from 'node:crypto';
import { CacheFormatError, chunkIn, fail, filetimeToIso, footerIn, openCacheFile, readCacheIndex, type CacheChunk, type CacheIndexEntry } from './avid-cache.js';

type Row = Record<string, unknown>;

/** One recognised word (or a `[...]` gap token) of a speech-to-text analysis. */
export interface TranscriptWord {
  text: string;
  /** Offset from the start of the media file, in samples at that file's sample rate. */
  start_sample: number;
  duration_ms: number;
  /** Recogniser score between 0 and 1; gap tokens carry 0. */
  score: number;
  /** Phrase number inside the file; 0 on gap tokens. */
  phrase: number;
  language: string | null;
  label: string | null;
}

export interface Transcript {
  producer: string[];
  languages: string[];
  labels: string[];
  language_label: string;
  words: TranscriptWord[];
}

const MAX_BYTES = 512 * 1024 * 1024;
const EVENT_BYTES = 32;
const GAP = '[...]';

function strings(buffer: Buffer, base: number, cursor: number, limit: number, what: string): [string[], number] {
  if (cursor + 4 > limit) fail(`${what} is truncated`, cursor);
  const count = buffer.readUInt32LE(cursor - base);
  cursor += 4;
  if (count > (limit - cursor) / 4) fail(`${what} count exceeds its chunk`, cursor - 4);
  const values: string[] = [];
  for (let i = 0; i < count; i++) {
    const [value, next] = string(buffer, base, cursor, limit, what);
    values.push(value);
    cursor = next;
  }
  return [values, cursor];
}

function string(buffer: Buffer, base: number, cursor: number, limit: number, what: string): [string, number] {
  if (cursor + 4 > limit) fail(`${what} is truncated`, cursor);
  const length = buffer.readUInt32LE(cursor - base), start = cursor + 4, end = start + length;
  if (end > limit) fail(`${what} extends beyond its chunk`, cursor);
  return [utf8(buffer.subarray(start - base, end - base), what, start), end];
}

function utf8(bytes: Buffer, what: string, offset: number): string {
  const value = bytes.toString('utf8');
  if (!Buffer.from(value, 'utf8').equals(bytes)) fail(`${what} is not valid UTF-8`, offset);
  return value;
}

/**
 * Decode one per-media record (`AnalysisSetsHdr` v4 holding a single speech-to-text `AnalysisSet`).
 * `record` holds the bytes of the record; `base` is its offset in the file.
 */
export function parseTranscriptRecord(record: Buffer, base: number): Transcript {
  const limit = base + record.length;
  const outer = chunkIn(record, base, base, limit, 'AnalysisSetsHdr', 4);
  if (outer.size < 4) fail('The record has no analysis count', outer.payload);
  const count = record.readUInt32LE(outer.payload - base);
  if (count !== 1) fail(`A record with ${count} analysis sets is not a known transcription layout`, outer.payload);
  const set = chunkIn(record, base, outer.payload + 4, outer.end, 'AnalysisSet', 2);
  if (outer.end - set.end !== 12 || record.readUInt32LE(set.end - base) !== 0 || record.readBigInt64LE(set.end + 4 - base) !== -1n) {
    fail('Unexpected bytes after the analysis set', set.end);
  }
  if (limit - footerIn(record, base, outer.end, limit) !== 4) fail('Unexpected record tail length', outer.end);

  const stream = chunkIn(record, base, set.payload + 2, set.end, 'PacketStreamSetHdr', 1);
  if (stream.end !== set.end || stream.size < 8) fail('PacketStreamSetHdr does not fill its analysis set', stream.offset);
  const streams = record.readUInt32LE(stream.payload - base), indexes = record.readUInt32LE(stream.payload + 4 - base);
  if (streams !== 1 || indexes !== 1) fail(`Unsupported stream layout ${streams}/${indexes}; this is not a transcription record`, stream.payload);
  const header = chunkIn(record, base, stream.payload + 8, set.end, 'PacketStreamIndxHdr', 4);
  if (header.size !== 52) fail('PacketStreamIndxHdr has an unexpected length', header.payload);
  const dataRelative = record.readUInt32LE(header.payload + 20 - base), dataLength = record.readUInt32LE(header.payload + 24 - base);
  const eventCount = record.readUInt32LE(header.payload + 40 - base);
  const index = chunkIn(record, base, header.end, set.end, 'PacketStreamIndx', 3);
  if (index.size < 4 || record.readUInt32LE(index.payload - base) !== EVENT_BYTES) fail('Unexpected word record size', index.payload);
  const stt = chunkIn(record, base, index.payload + 4, index.end, 'STTIndx', 5);
  if (stt.end !== index.end) fail('STTIndx does not fill its index chunk', stt.offset);
  const dictionary = chunkIn(record, base, stt.payload, index.end, 'STTDict', 1);
  const tokens = dictionaryOf(record, base, dictionary);

  let cursor = dictionary.end;
  const producer: string[] = [];
  for (const what of ['producer name', 'producer model']) {
    const [value, next] = string(record, base, cursor, index.end, what);
    producer.push(value);
    cursor = next;
  }
  if (cursor + 8 > index.end) fail('Transcription metadata is truncated', cursor);
  cursor += 8;
  let languages: string[], labels: string[], languageLabel: string;
  [languages, cursor] = strings(record, base, cursor, index.end, 'language list');
  [labels, cursor] = strings(record, base, cursor, index.end, 'label list');
  [languageLabel, cursor] = string(record, base, cursor, index.end, 'language label');
  if (index.end - cursor !== 16) fail('Unexpected transcription metadata tail', cursor);

  const packet = chunkIn(record, base, index.end, set.end, 'PacketStreamData', 1);
  if (packet.end !== set.end || header.end + dataRelative !== packet.payload || dataLength !== packet.size || eventCount * EVENT_BYTES !== dataLength) {
    fail('The word data does not match its index header', packet.offset);
  }
  const words: TranscriptWord[] = [];
  for (let at = packet.payload - base, end = packet.end - base; at < end; at += EVENT_BYTES) {
    const start = record.readBigUInt64LE(at), tokenId = record.readUInt32LE(at + 8);
    const duration = record.readFloatLE(at + 12), score = record.readFloatLE(at + 16);
    const flags = record.readUInt16LE(at + 20), phrase = record.readUInt16LE(at + 22);
    const text = tokens.get(tokenId);
    if (text === undefined) fail(`A word refers to dictionary entry ${tokenId}, which does not exist`, base + at + 8);
    if (start > BigInt(Number.MAX_SAFE_INTEGER) || !Number.isFinite(duration) || duration < 0 || !Number.isFinite(score)) fail('A word has an invalid position, duration or score', base + at);
    words.push({ text: text!, start_sample: Number(start), duration_ms: duration, score, phrase,
      // High byte indexes the language list, low byte the label list; both stayed in range on every observed word.
      language: languages[flags >> 8] ?? null, label: labels[flags & 0xff] ?? null });
  }
  return { producer, languages, labels, language_label: languageLabel, words };
}

function dictionaryOf(record: Buffer, base: number, chunk: CacheChunk): Map<number, string> {
  if (chunk.size < 4) fail('The dictionary has no entry count', chunk.payload);
  const count = record.readUInt32LE(chunk.payload - base);
  let cursor = chunk.payload + 4;
  if (count > (chunk.end - cursor) / 6) fail('Dictionary entry count exceeds its chunk', chunk.payload);
  const tokens = new Map<number, string>();
  for (let i = 0; i < count; i++) {
    if (cursor + 6 > chunk.end) fail('A dictionary entry is truncated', cursor);
    const id = record.readUInt32LE(cursor - base), length = record.readUInt16LE(cursor + 4 - base);
    cursor += 6;
    if (cursor + length > chunk.end || tokens.has(id)) fail('A dictionary entry is truncated or duplicated', cursor);
    tokens.set(id, utf8(record.subarray(cursor - base, cursor + length - base), 'dictionary entry', cursor));
    cursor += length;
  }
  if (cursor !== chunk.end) fail('Dictionary entries do not fill their chunk', cursor);
  return tokens;
}

/** Whether a blank belongs between two adjacent words: scripts written without spaces (Han, kana) join directly. */
const unspaced = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const joiner = (previous: string, next: string): string =>
  unspaced.test(previous.at(-1) ?? '') || unspaced.test(next[0] ?? '') ? '' : ' ';

/** Readable text of a transcript plus, for each word, where it starts in that text. Gap tokens become a phrase break. */
export function transcriptText(words: TranscriptWord[]): { text: string; starts: number[] } {
  let text = '';
  const starts: number[] = [];
  let previous: TranscriptWord | undefined;
  for (const word of words) {
    if (word.text === GAP) { starts.push(text.length); continue; }
    if (previous) text += previous.phrase !== word.phrase ? '\n' : joiner(previous.text, word.text);
    starts.push(text.length);
    text += word.text;
    previous = word;
  }
  return { text, starts };
}

const fold = (value: string): string => value.normalize('NFKC').toLowerCase();

/** Find a phrase in the readable text and map each hit back to its words. Matching ignores case, full/half width and line breaks. */
export function findInTranscript(words: TranscriptWord[], query: string, contextWords: number): Row[] {
  const { text, starts } = transcriptText(words);
  // Per-character folding keeps offsets usable: every source character maps to one position in `map`.
  let haystack = '';
  const map: number[] = [];
  let position = 0;
  for (const character of text) {
    const folded = fold(character === '\n' ? ' ' : character);
    for (let unit = 0; unit < folded.length; unit++) map.push(position);
    haystack += folded;
    position += character.length;
  }
  const needle = fold(query).replace(/\s+/g, ' ').trim();
  if (!needle) return [];
  const spoken = words.map((word, index) => ({ word, index })).filter(item => item.word.text !== GAP);
  const hits: Row[] = [];
  for (let from = 0; hits.length < 200;) {
    const found = haystack.indexOf(needle, from);
    if (found < 0) break;
    from = found + needle.length;
    const startChar = map[found]!, endChar = map[found + needle.length - 1]!;
    const first = spoken.findLast(item => starts[item.index]! <= startChar), last = spoken.findLast(item => starts[item.index]! <= endChar);
    if (!first || !last) continue;
    const a = spoken.indexOf(first), b = spoken.indexOf(last);
    const context = spoken.slice(Math.max(0, a - contextWords), b + 1 + contextWords).map(item => item.word);
    hits.push({
      text: transcriptText(spoken.slice(a, b + 1).map(item => item.word)).text,
      start_sample: first.word.start_sample,
      last_word_start_sample: last.word.start_sample, last_word_duration_ms: last.word.duration_ms,
      word_index: first.index, word_count: last.index - first.index + 1,
      context: transcriptText(context).text.replace(/\n/g, ' / '),
      language: first.word.language, label: first.word.label, phrase: first.word.phrase,
      min_score: Math.min(...spoken.slice(a, b + 1).map(item => item.word.score)),
    });
  }
  return hits;
}

const UNITS = {
  start_sample: 'Samples from the start of the media file, at that file\'s sample rate. To place a word on the timeline add the clip\'s position and subtract the clip\'s offset into the file.',
  duration_ms: 'Milliseconds.',
  score: 'Recogniser score from 0 to 1 as stored; not a calibrated probability.',
};
const NOTES = [
  'This is the speech-to-text cache Pro Tools last wrote for the session. It is a saved cache, not live state: media transcribed since the cache was written, and edits to transcripts in Pro Tools, may be missing.',
  'Word positions refer to the media file, not the timeline. A clip that uses only part of a file contains only the words inside its source range.',
  'The position and duration units were established on 48 kHz media (6,464 words across 159 files, none past the end of its file). Other sample rates have not been checked.',
  'label is the speaker-style label the recogniser assigned; it is an index into a per-file list, not an identified person.',
];

/**
 * Read `AnalysisData.ptadb` (Pro Tools speech-to-text cache). The file is opened read-only and read once;
 * nothing here talks to Pro Tools.
 */
export async function readTranscripts(args: Row, signal?: AbortSignal): Promise<Row> {
  signal?.throwIfAborted();
  const unknown = Object.keys(args).filter(key => !['file_path', 'query', 'media', 'include_words', 'context_words', 'offset', 'limit'].includes(key));
  if (unknown.length) throw new Error(`Unknown argument: ${unknown.join(', ')}`);
  const offset = args.offset === undefined ? 0 : args.offset as number, limit = args.limit === undefined ? 20 : args.limit as number;
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('offset must be >= 0 and limit 1–200');
  const contextWords = args.context_words === undefined ? 6 : args.context_words as number;
  if (!Number.isInteger(contextWords) || contextWords < 0 || contextWords > 50) throw new Error('context_words must be an integer from 0 to 50');
  const query = args.query === undefined ? undefined : args.query;
  if (query !== undefined && (typeof query !== 'string' || !query.trim() || query.length > 256)) throw new Error('query must be 1–256 characters of text');
  const media = args.media;
  if (media !== undefined && (typeof media !== 'string' || !media || media.length > 512)) throw new Error('media must be a media file name or part of one');

  const reader = await openCacheFile(args.file_path, 'file_path', '.ptadb');
  let data: Buffer, entries: CacheIndexEntry[];
  try {
    if (reader.size > MAX_BYTES) throw new Error('file_path is larger than 512 MiB; that is not a plausible transcription cache');
    entries = (await readCacheIndex(reader)).entries;
    signal?.throwIfAborted();
    data = await reader.read(0, reader.size, reader.size, 'cache');
  } finally { await reader.close(); }

  const cache = new Map<number, Transcript>();
  const transcriptOf = (entry: CacheIndexEntry): Transcript => {
    let transcript = cache.get(entry.offset);
    if (!transcript) {
      transcript = parseTranscriptRecord(data.subarray(entry.offset, entry.offset + entry.span), entry.offset);
      cache.set(entry.offset, transcript);
    }
    return transcript;
  };
  const wanted = typeof media === 'string' ? fold(media) : undefined;
  const rows: Row[] = [];
  let totalWords = 0, totalHits = 0;
  const languages = new Map<string, number>();
  for (const entry of entries) {
    signal?.throwIfAborted();
    const transcript = transcriptOf(entry);
    const spoken = transcript.words.filter(word => word.text !== GAP);
    totalWords += spoken.length;
    for (const language of new Set(spoken.map(word => word.language ?? 'unknown'))) languages.set(language, (languages.get(language) ?? 0) + 1);
    if (wanted !== undefined && !fold(entry.filename).includes(wanted)) continue;
    const matches = typeof query === 'string' ? findInTranscript(transcript.words, query, contextWords) : undefined;
    if (matches && !matches.length) continue;
    totalHits += matches?.length ?? 0;
    const row: Row = {
      index: entry.index, filename: entry.filename, media_id: entry.media_id, media_file_size_bytes: entry.file_size,
      media_created_utc: filetimeToIso(entry.time_1), media_modified_utc: filetimeToIso(entry.time_2),
      languages: transcript.languages, language_label: transcript.language_label, labels: transcript.labels,
      word_count: spoken.length, phrase_count: new Set(spoken.map(word => word.phrase)).size,
      first_word_sample: spoken[0]?.start_sample ?? null, last_word_sample: spoken.at(-1)?.start_sample ?? null,
    };
    if (matches) row.matches = matches;
    else row.text = transcriptText(transcript.words).text;
    if (args.include_words === true) row.words = transcript.words;
    rows.push(row);
  }
  const page = rows.slice(offset, offset + limit);
  return {
    file: { path: args.file_path, byte_length: data.length, sha256: createHash('sha256').update(data).digest('hex') },
    source: 'saved_cache', media_count: entries.length, transcribed_media_count: [...cache.values()].filter(t => t.words.some(word => word.text !== GAP)).length,
    word_count: totalWords, languages: Object.fromEntries([...languages].sort((a, b) => b[1] - a[1])),
    ...(typeof query === 'string' ? { query, match_count: totalHits } : {}),
    matched_media_count: rows.length, transcripts: page, offset, limit, has_more: offset + limit < rows.length,
    ...(offset + limit < rows.length ? { next_offset: offset + limit } : {}),
    units: UNITS,
    // The recogniser writes Traditional and Simplified characters side by side, and the two forms do not match each other.
    notes: typeof query === 'string' && !totalHits && /\p{Script=Han}/u.test(query)
      ? [...NOTES, 'No match. Transcripts mix Traditional and Simplified Chinese (for example 來 and 来) and the search does not convert between them; try the other form, or a shorter phrase.'] : NOTES,
  };
}

export { CacheFormatError };
