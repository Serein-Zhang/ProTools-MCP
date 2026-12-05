import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { executeOfflineTool } from '../src/offline/index.js';
import { filetimeToIso } from '../src/offline/avid-cache.js';
import { findInTranscript, parseTranscriptRecord, transcriptText } from '../src/offline/transcripts.js';
import { parseWaveformRecord } from '../src/offline/waveform-cache.js';
import { decodePtx, parsePtxContainer, readPtxModel } from '../src/offline/ptx.js';
import { compareSessionModels } from '../src/offline/session-file.js';
import { FIXTURE_FILETIME, buildCache, buildSession, trackId, transcriptRecord, waveformRecord, type FixtureSession } from './fixtures/session-fixtures.js';

type Row = Record<string, unknown>;
const dir = mkdtempSync(join(tmpdir(), 'pt-session-data-test-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const put = (name: string, bytes: Buffer): string => { const path = join(dir, name); writeFileSync(path, bytes); return path; };
const sha = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
const ID_A = '000000000000002a0000000000000001', ID_B = '000000000000002a0000000000000002', ID_C = '000000000000002a0000000000000003';

const dialogue = transcriptRecord([
  { text: '你', start: 48000, durationMs: 200, score: 0.9 }, { text: '过来', start: 57600, durationMs: 400, score: 0.8 },
  { text: '[...]', start: 76800, durationMs: 1000, score: 0, phrase: 0 },
  { text: 'What\'s', start: 124800, durationMs: 300, score: 0.7, phrase: 2, language: 1, label: 1 }, { text: 'that?', start: 139200, durationMs: 250, score: 0.6, phrase: 2, language: 1, label: 1 },
], ['zh', 'en'], ['0', '1'], 'multilingual');
const transcripts = put('AnalysisData.ptadb', buildCache([
  { filename: 'Scene 1.wav', mediaId: ID_A, fileSize: 1000, record: dialogue },
  { filename: 'Scene 2.wav', mediaId: ID_B, fileSize: 2000, record: transcriptRecord([{ text: '过来', start: 0, durationMs: 300 }, { text: '吧', start: 14400, durationMs: 100 }]) },
  { filename: 'Silent.wav', mediaId: ID_C, fileSize: 3000, record: transcriptRecord([], [], [], '') },
]));

test('a transcription record decodes words, units, language and label, and joins text by script', () => {
  const transcript = parseTranscriptRecord(dialogue, 0);
  assert.deepEqual([transcript.producer, transcript.languages, transcript.labels, transcript.language_label], [['ProTools', 'AvidML'], ['zh', 'en'], ['0', '1'], 'multilingual']);
  assert.deepEqual(transcript.words[1], { text: '过来', start_sample: 57600, duration_ms: 400, score: transcript.words[1]!.score, phrase: 1, language: 'zh', label: '0' });
  assert.ok(Math.abs(transcript.words[1]!.score - 0.8) < 1e-6);
  assert.deepEqual([transcript.words[3]!.language, transcript.words[3]!.label, transcript.words[3]!.phrase], ['en', '1', 2]);
  // Han text joins without spaces, Latin with spaces, and a new phrase starts a new line; the gap token is not text.
  assert.equal(transcriptText(transcript.words).text, '你过来\nWhat\'s that?');
});

test('transcript search matches across word boundaries, folds case and width, and reports media positions', () => {
  const words = parseTranscriptRecord(dialogue, 0).words;
  const [hit] = findInTranscript(words, '你过来', 2) as Row[];
  assert.deepEqual([hit!.text, hit!.start_sample, hit!.last_word_start_sample, hit!.last_word_duration_ms, hit!.word_index, hit!.word_count], ['你过来', 48000, 57600, 400, 0, 2]);
  assert.equal(hit!.context, '你过来 / What\'s that?');
  assert.deepEqual((findInTranscript(words, 'WHAT\'S　THAT', 0) as Row[]).map(row => [row.text, row.start_sample, row.language, row.label]), [['What\'s that?', 124800, 'en', '1']]);
  assert.deepEqual(findInTranscript(words, '没有', 2), []);
});

test('read_transcripts lists media, pages, filters and searches without altering the file', async () => {
  const before = sha(transcripts);
  const all = await executeOfflineTool('read_transcripts', { file_path: transcripts });
  assert.deepEqual([all.source, all.media_count, all.transcribed_media_count, all.word_count, all.matched_media_count], ['saved_cache', 3, 2, 6, 3]);
  assert.deepEqual(all.languages, { zh: 2, en: 1 });
  const [first] = all.transcripts as Row[];
  assert.deepEqual([first!.filename, first!.media_id, first!.media_file_size_bytes, first!.word_count, first!.phrase_count, first!.text], ['Scene 1.wav', ID_A, 1000, 4, 2, '你过来\nWhat\'s that?']);
  assert.deepEqual([first!.media_created_utc, first!.media_modified_utc], ['2026-12-01T00:00:00.000Z', '2026-12-01T00:00:01.000Z']);
  assert.equal(first!.words, undefined);

  const found = await executeOfflineTool('read_transcripts', { file_path: transcripts, query: '过来' });
  assert.deepEqual([found.match_count, found.matched_media_count, (found.transcripts as Row[]).map(row => row.filename)], [2, 2, ['Scene 1.wav', 'Scene 2.wav']]);
  assert.equal((found.transcripts as Row[])[0]!.text, undefined);
  const narrowed = await executeOfflineTool('read_transcripts', { file_path: transcripts, query: '过来', media: 'scene 2', include_words: true });
  assert.deepEqual([(narrowed.transcripts as Row[]).length, ((narrowed.transcripts as Row[])[0]!.words as Row[]).length], [1, 2]);
  // Traditional and Simplified forms do not match each other; a miss on Han text says so.
  const missed = await executeOfflineTool('read_transcripts', { file_path: transcripts, query: '過來' });
  assert.deepEqual([missed.match_count, (missed.notes as string[]).some(note => /Traditional and Simplified/.test(note)), (all.notes as string[]).some(note => /Traditional and Simplified/.test(note))], [0, true, false]);
  const page = await executeOfflineTool('read_transcripts', { file_path: transcripts, offset: 1, limit: 1 });
  assert.deepEqual([(page.transcripts as Row[])[0]!.filename, page.has_more, page.next_offset], ['Scene 2.wav', true, 2]);
  assert.equal(sha(transcripts), before);
});

test('read_transcripts rejects wrong paths, foreign files and damaged caches instead of returning partial text', async () => {
  await assert.rejects(executeOfflineTool('read_transcripts', { file_path: 'AnalysisData.ptadb' }), /absolute file path/);
  await assert.rejects(executeOfflineTool('read_transcripts', { file_path: put('notes.txt', Buffer.from('x')) }), /must end in \.ptadb/);
  await assert.rejects(executeOfflineTool('read_transcripts', { file_path: put('sqlite.ptadb', Buffer.from('SQLite format 3\0' + 'x'.repeat(200))) }), /Expected a DDZCHX chunk/);
  const good = readFileSync(transcripts);
  await assert.rejects(executeOfflineTool('read_transcripts', { file_path: put('cut.ptadb', good.subarray(0, good.length - 40)) }), /index location does not match the file length/);
  const badVersion = Buffer.from(good); badVersion.writeUInt16LE(2, 6);
  await assert.rejects(executeOfflineTool('read_transcripts', { file_path: put('v2.ptadb', badVersion) }), /Unsupported DDZCHX version 2/);
  // A word that points at a missing dictionary entry must fail the whole read.
  const broken = Buffer.from(good), at = broken.indexOf(Buffer.from('PacketStreamData', 'latin1'));
  broken.writeUInt32LE(999, at + 22 + 8);
  await assert.rejects(executeOfflineTool('read_transcripts', { file_path: put('token.ptadb', broken) }), /dictionary entry 999/);
  await assert.rejects(executeOfflineTool('read_transcripts', { file_path: transcripts, limit: 0 }), /limit 1–200/);
  await assert.rejects(executeOfflineTool('read_transcripts', { file_path: transcripts, bogus: 1 }), /Unknown argument: bogus/);
});

const ramp = (count: number, scale: number): [number, number][] => Array.from({ length: count }, (_, i) => [i * scale, -i * scale - 1]);
const stereo = waveformRecord([
  // 128 fine bins = two coarse bins. Bins 40-47 are silent on the left channel.
  { fine: ramp(128, 100).map(([max, min], i) => (i >= 40 && i < 48 ? [3, -3] : [max, min]) as [number, number]), coarse: [[6300, -6301], [12700, -12701]] },
  { fine: ramp(128, 10), coarse: [[630, -631], [1270, -1271]] },
]);
const waveforms = put('WaveCache.wfm', buildCache([
  { filename: 'Stereo.wav', mediaId: ID_A, fileSize: 5000, record: stereo },
  { filename: 'Take.wav', mediaId: ID_B, fileSize: 6000, record: waveformRecord([{ fine: [[10, -10]], coarse: [[10, -10]] }]) },
  { filename: 'Take.wav', mediaId: ID_C, fileSize: 7000, record: waveformRecord([{ fine: [[20, -20]], coarse: [[20, -20]] }]) },
]));

test('a waveform record decodes both resolutions for every channel and validates channel numbering', () => {
  const record = parseWaveformRecord(stereo, 0);
  assert.deepEqual([...record.channels.keys()], [1, 2]);
  const [fine, coarse] = record.channels.get(2)!;
  assert.deepEqual([fine!.samples_per_bin, fine!.bin_count, fine!.max[127], fine!.min[127], coarse!.samples_per_bin, coarse!.bin_count, coarse!.max[1]], [256, 128, 1270, -1271, 16384, 2, 1270]);
  assert.deepEqual(parseWaveformRecord(stereo, 0, new Set([2])).channels.get(1)![0]!.max.length, 0);
  const twice = Buffer.from(stereo), second = twice.indexOf(Buffer.from('AnalysisSet\x02', 'latin1'), twice.indexOf(Buffer.from('AnalysisSet\x02', 'latin1')) + 1);
  twice.writeUInt16LE(1, second + 17);
  assert.throws(() => parseWaveformRecord(twice, 0), /repeated channel number 1/);
});

test('read_waveform_cache lists entries and returns reduced peaks, windows and active ranges', async () => {
  const before = sha(waveforms);
  const list = await executeOfflineTool('read_waveform_cache', { file_path: waveforms, query: 'take' });
  assert.deepEqual([list.media_count, list.matched_count, (list.media as Row[]).map(row => [row.index, row.media_id, row.media_file_size_bytes])], [3, 2, [[1, ID_B, 6000], [2, ID_C, 7000]]]);
  assert.equal((list.media as Row[])[0]!.media_created_utc, filetimeToIso(FIXTURE_FILETIME));

  const whole = await executeOfflineTool('read_waveform_cache', { file_path: waveforms, filename: 'Stereo.wav', max_bins: 4 });
  assert.deepEqual([whole.channel_count, whole.cached_samples_upper_bound, whole.window], [2, 32768, { start_sample: 0, end_sample: 32768, cached_samples_per_bin: 256, samples_per_value: 8192, value_count: 4 }]);
  const [left, right] = whole.channels as Row[];
  assert.deepEqual([left!.max, left!.min, left!.peak_max, left!.peak_min], [[3100, 6300, 9500, 12700], [-3101, -6301, -9501, -12701], 12700, -12701]);
  assert.deepEqual([right!.channel, right!.peak_dbfs], [2, Math.round(20 * Math.log10(1271 / 32768) * 100) / 100]);

  // Asking for fewer values than the coarse stream holds switches to it.
  const coarse = await executeOfflineTool('read_waveform_cache', { file_path: waveforms, index: 0, max_bins: 2, channels: [2] });
  assert.deepEqual([(coarse.window as Row).cached_samples_per_bin, (coarse.channels as Row[]).length, (coarse.channels as Row[])[0]!.max], [16384, 1, [630, 1270]]);
  const window = await executeOfflineTool('read_waveform_cache', { file_path: waveforms, media_id: ID_A.toUpperCase(), start_sample: 512, end_sample: 1024 });
  assert.deepEqual([(window.window as Row).start_sample, (window.window as Row).end_sample, (window.channels as Row[])[0]!.max], [512, 1024, [200, 300]]);

  const active = await executeOfflineTool('read_waveform_cache', { file_path: waveforms, index: 0, channels: [1], active_above_dbfs: -60 });
  // -60 dBFS is 32.768 on the 16-bit scale: bin 0 (peak 1) and the silent bins 40-47 fall below it.
  assert.deepEqual((active.channels as Row[])[0]!.active_ranges, [{ start_sample: 256, end_sample: 10240 }, { start_sample: 12288, end_sample: 32768 }]);
  const joined = await executeOfflineTool('read_waveform_cache', { file_path: waveforms, index: 0, channels: [1], active_above_dbfs: -60, min_gap_samples: 2048 });
  assert.deepEqual([(joined.channels as Row[])[0]!.active_range_count, joined.activity_resolution_samples], [1, 256]);
  assert.equal(sha(waveforms), before);
});

test('read_waveform_cache never picks one of several media that share a name and validates its arguments', async () => {
  await assert.rejects(executeOfflineTool('read_waveform_cache', { file_path: waveforms, filename: 'Take.wav' }), /2 entries share that name.*index 1 media_id .*0002.*index 2/s);
  await assert.rejects(executeOfflineTool('read_waveform_cache', { file_path: waveforms, filename: 'Missing.wav' }), /No waveform cache entry matches/);
  await assert.rejects(executeOfflineTool('read_waveform_cache', { file_path: waveforms, index: 0, media_id: ID_A }), /only one of index, media_id or filename/);
  await assert.rejects(executeOfflineTool('read_waveform_cache', { file_path: waveforms, max_bins: 10 }), /max_bins needs one media file/);
  await assert.rejects(executeOfflineTool('read_waveform_cache', { file_path: waveforms, index: 0, channels: [3] }), /Channel 3 does not exist; this file has 2 channel/);
  await assert.rejects(executeOfflineTool('read_waveform_cache', { file_path: waveforms, index: 0, start_sample: 40000 }), /past the cached audio/);
  await assert.rejects(executeOfflineTool('read_waveform_cache', { file_path: waveforms, index: 0, min_gap_samples: 10 }), /needs active_above_dbfs/);
  // A transcription cache has the same container but a different record layout.
  await assert.rejects(executeOfflineTool('read_waveform_cache', { file_path: put('speech.wfm', readFileSync(transcripts)), index: 0 }), /not a waveform record|Expected a/);
});

const base: FixtureSession = {
  sampleRate: 48000, bitDepth: 24,
  tracks: [
    { name: 'DX', kind: 'routing_folder', id: 1 }, { name: 'DX_Boom', kind: 'audio', id: 2, parent: 1 }, { name: 'DX_Lav', kind: 'audio', id: 3, parent: 1 },
    { name: 'Reverb', kind: 'aux', id: 4, stereo: true }, { name: 'Notes', kind: 'basic_folder', id: 5 }, { name: 'Master 1', kind: 'master', id: 6, stereo: true },
  ],
  media: [{ name: 'Boom_01.wav', length: 480000 }, { name: 'Lav_01.wav', length: 960000 }],
  clips: [{ name: 'Boom_01-01', file: 0, sourceOffset: 1000, duration: 48000 }, { name: 'Lav_01-01', file: 1, sourceOffset: 0, duration: 96000 }, { name: 'Unused', file: 1, sourceOffset: 5, duration: 10 }],
  placements: [{ track: 'DX_Boom', clip: 0, position: 144000 }, { track: 'DX_Boom', clip: 0, position: 480000 }, { track: 'DX_Boom', clip: 0, position: 192000, fade: true }, { track: 'DX_Lav', clip: 1, position: 96000 }],
  markers: [{ number: 1, name: 'Scene 1', start: 48000 }, { number: 2, name: '第二场', start: 96000, end: 144000 }],
  ioPaths: ['Bus 1', 'Monitor'], plugins: ['EQ3 7-Band'],
};
const sessionFile = put('Show.ptx', buildSession(base));

test('a session file decodes its tracks, folders, clips, placements and markers', () => {
  const raw = readFileSync(sessionFile);
  const container = parsePtxContainer(raw);
  assert.deepEqual([container.version, container.littleEndian, container.xorType, container.tailIndexOffset !== null, container.indexOffsets.length > 20], [12, true, 5, true, true]);
  const model = readPtxModel(container);
  assert.deepEqual([model.sample_rate, model.bit_depth, model.unmatched_playlists, model.marker_count_declared], [48000, 24, 0, 2]);
  assert.deepEqual(model.tracks.map(track => [track.index, track.name, track.type, track.channels, track.parent_name]), [
    [1, 'DX', 'TType_RoutingFolder', 1, null], [2, 'DX_Boom', 'TType_Audio', 1, 'DX'], [3, 'DX_Lav', 'TType_Audio', 1, 'DX'],
    [4, 'Reverb', 'TType_Aux', 2, null], [5, 'Notes', 'TType_BasicFolder', null, null], [6, 'Master 1', 'TType_Master', 2, null]]);
  assert.equal(model.tracks[1]!.id, trackId(2));
  assert.match(model.tracks[1]!.id, /^\{[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}\}$/);
  assert.deepEqual(model.media, [{ index: 0, name: 'Boom_01.wav', format: 'WAVE', sample_rate: 48000, length_samples: 480000 }, { index: 1, name: 'Lav_01.wav', format: 'WAVE', sample_rate: 48000, length_samples: 960000 }]);
  assert.deepEqual(model.clips[0], { kind: 'audio', index: 0, name: 'Boom_01-01', source_offset: 1000, duration: 48000, region_start: 0, audio_file_index: 0, audio_file: 'Boom_01.wav' });
  assert.deepEqual(model.placements[0], { kind: 'audio', playlist_name: 'DX_Boom', track_index: 2, track_name: 'DX_Boom', clip_index: 0, clip_name: 'Boom_01-01',
    position: 144000, duration: 48000, end: 192000, source_offset: 1000, is_fade: false });
  assert.deepEqual(model.placements.map(placement => [placement.track_name, placement.position, placement.is_fade]), [['DX_Boom', 144000, false], ['DX_Boom', 480000, false], ['DX_Boom', 192000, true], ['DX_Lav', 96000, false]]);
  assert.deepEqual(model.markers, [{ number: 1, name: 'Scene 1', start_sample: 48000, end_sample: 48000, flags: 3 }, { number: 2, name: '第二场', start_sample: 96000, end_sample: 144000, flags: 3 }]);
  assert.deepEqual([model.io_paths, model.plugins], [['Bus 1', 'Monitor'], ['EQ3 7-Band']]);
});

test('the session encoding is reversible and covers every 4 KiB page, and foreign or damaged files are refused', () => {
  // Enough markers to span several pages, so the per-page key is exercised.
  const large = buildSession({ ...base, markers: Array.from({ length: 300 }, (_, i) => ({ number: i + 1, name: `Marker ${i + 1}`, start: i * 1000 })) });
  assert.ok(large.length > 3 * 4096);
  const decoded = decodePtx(large);
  assert.notDeepEqual(decoded.subarray(4096, 4196), large.subarray(4096, 4196));
  assert.deepEqual(decodePtx(decoded), large);
  assert.equal(readPtxModel(parsePtxContainer(large)).markers.length, 300);
  assert.equal(readPtxModel(parsePtxContainer(large)).markers[299]!.name, 'Marker 300');
  assert.throws(() => parsePtxContainer(Buffer.from('RIFF....WAVEfmt this is not a session file at all')), /Unsupported session encoding|Not a Pro Tools session/);
  assert.throws(() => parsePtxContainer(large.subarray(0, large.length - 100)), /damaged or incomplete/);
  assert.throws(() => parsePtxContainer(Buffer.alloc(10)), /shorter than a session header/);
});

test('inspect_session_file reports a summary and pages each section without altering the file', async () => {
  const before = sha(sessionFile);
  const summary = await executeOfflineTool('inspect_session_file', { file_path: sessionFile });
  assert.deepEqual([summary.source, summary.format_version, summary.sample_rate, summary.bit_depth, (summary.file as Row).sha256], ['saved_file', 12, 48000, 24, before]);
  assert.deepEqual(summary.counts, { tracks: 6, tracks_by_type: { TType_RoutingFolder: 1, TType_Audio: 2, TType_Aux: 1, TType_BasicFolder: 1, TType_Master: 1 },
    clips: 3, audio_clips: 3, midi_clips: 0, media_files: 2, placements: 3, fades: 1, markers: 2, first_placement_sample: 96000, last_placement_end_sample: 528000 });
  assert.deepEqual(summary.folders, [{ name: 'DX', members: 2 }, { name: 'Notes', members: 0 }]);

  const placements = await executeOfflineTool('inspect_session_file', { file_path: sessionFile, section: 'placements' });
  assert.deepEqual((placements.placements as Row[]).map(row => [row.track_name, row.clip_name, row.position, row.end]), [['DX_Boom', 'Boom_01-01', 144000, 192000], ['DX_Boom', 'Boom_01-01', 480000, 528000], ['DX_Lav', 'Lav_01-01', 96000, 192000]]);
  const window = await executeOfflineTool('inspect_session_file', { file_path: sessionFile, section: 'placements', track: 'DX_Boom', start_sample: 190000, end_sample: 480001, include_fades: true });
  assert.deepEqual((window.placements as Row[]).map(row => [row.position, row.is_fade]), [[144000, false], [192000, true], [480000, false]]);
  const tracks = await executeOfflineTool('inspect_session_file', { file_path: sessionFile, section: 'tracks', query: 'dx_', limit: 1 });
  assert.deepEqual([tracks.total, (tracks.tracks as Row[])[0]!.name, tracks.has_more, tracks.next_offset], [2, 'DX_Boom', true, 1]);
  const markers = await executeOfflineTool('inspect_session_file', { file_path: sessionFile, section: 'markers', query: '第二' });
  assert.deepEqual([markers.declared_count, (markers.markers as Row[]).map(row => row.number)], [2, [2]]);
  const io = await executeOfflineTool('inspect_session_file', { file_path: sessionFile, section: 'io' });
  assert.deepEqual(io.names, [{ kind: 'io_paths', name: 'Bus 1' }, { kind: 'io_paths', name: 'Monitor' }, { kind: 'plugins', name: 'EQ3 7-Band' }]);
  assert.equal(sha(sessionFile), before);

  await assert.rejects(executeOfflineTool('inspect_session_file', { file_path: sessionFile, section: 'tracks', track: 'DX' }), /track only applies to section "placements"/);
  await assert.rejects(executeOfflineTool('inspect_session_file', { file_path: sessionFile, section: 'placements', track: 'Nope' }), /No saved track or playlist has that exact name/);
  await assert.rejects(executeOfflineTool('inspect_session_file', { file_path: sessionFile, query: 'x' }), /does not apply to the summary/);
  await assert.rejects(executeOfflineTool('inspect_session_file', { file_path: put('Show.wav', Buffer.alloc(64)) }), /ending in \.ptx/);
  await assert.rejects(executeOfflineTool('inspect_session_file', { file_path: put('Empty.ptx', Buffer.alloc(64)) }), /Unsupported session encoding|Not a Pro Tools session/);
});

const edited: FixtureSession = {
  ...base,
  tracks: [
    { name: 'DX', kind: 'routing_folder', id: 1 }, { name: 'DX_Lav', kind: 'audio', id: 3, parent: 1 }, { name: 'DX_Boom_Main', kind: 'audio', id: 2, parent: 1 },
    { name: 'Reverb', kind: 'aux', id: 4, stereo: true }, { name: 'Notes', kind: 'basic_folder', id: 5 }, { name: 'FX_01', kind: 'audio', id: 7, parent: 5 },
  ],
  media: [...base.media!, { name: 'Door.wav', length: 24000 }],
  clips: [...base.clips!.slice(0, 2), { name: 'Door-01', file: 2, sourceOffset: 0, duration: 24000 }],
  placements: [{ track: 'DX_Boom_Main', clip: 0, position: 150000 }, { track: 'DX_Boom_Main', clip: 0, position: 480000 }, { track: 'DX_Lav', clip: 1, position: 96000 }, { track: 'FX_01', clip: 2, position: 200000 }],
  markers: [{ number: 1, name: 'Scene 1A', start: 48000 }, { number: 3, name: 'New', start: 1 }],
  plugins: ['EQ3 7-Band', 'Pro-Q 4'],
};

test('compare_session_files matches tracks by id and reports moves, additions and removals per section', async () => {
  const editedFile = put('Show v2.ptx', buildSession(edited));
  const result = await executeOfflineTool('compare_session_files', { old_path: sessionFile, new_path: editedFile });
  assert.deepEqual([result.files_identical, result.unchanged_sections, result.source], [false, [], 'saved_files']);
  const tracks = result.tracks as Row;
  assert.deepEqual((tracks.added as Row).items, [{ name: 'FX_01', type: 'TType_Audio', id: trackId(7), index: 6, parent_name: 'Notes' }]);
  assert.deepEqual(((tracks.removed as Row).items as Row[]).map(row => row.name), ['Master 1']);
  assert.deepEqual((tracks.changed as Row).items, [{ id: trackId(2), name: 'DX_Boom_Main', changes: { name: { old: 'DX_Boom', new: 'DX_Boom_Main' } } }]);
  assert.equal(tracks.reordered, true);
  const markers = result.markers as Row;
  assert.deepEqual([((markers.added as Row).items as Row[]).map(row => row.number), ((markers.removed as Row).items as Row[]).map(row => row.number), (markers.changed as Row).items],
    [[3], [2], [{ number: 1, name: 'Scene 1A', changes: { name: { old: 'Scene 1', new: 'Scene 1A' } } }]]);
  assert.deepEqual([((result.media as Row).added as Row).items, (result.media as Row).removed], [[{ name: 'Door.wav', format: 'WAVE', sample_rate: 48000, length_samples: 24000 }], undefined]);
  assert.deepEqual([(((result.clips as Row).added as Row).items as Row[]).map(row => row.name), (((result.clips as Row).removed as Row).items as Row[]).map(row => row.name)], [['Door-01'], ['Unused']]);
  assert.deepEqual(((result.io as Row).plugins as Row).added, { total: 1, items: ['Pro-Q 4'] });
  assert.equal((result.io as Row).io_paths, undefined);
  assert.ok((result.change_count as number) > 8);
});

test('placement comparison pairs a clip with its nearest former position and counts fades separately', () => {
  const model = (session: FixtureSession) => readPtxModel(parsePtxContainer(buildSession(session)));
  const before = model(base);
  const moved = model({ ...base, placements: [{ track: 'DX_Boom', clip: 0, position: 150000 }, { track: 'DX_Boom', clip: 0, position: 480000 }, { track: 'DX_Lav', clip: 1, position: 96000 }, { track: 'DX_Lav', clip: 0, position: 1000 }] });
  const diff = compareSessionModels(before, moved, ['placements'], 100);
  const placements = diff.placements as Row;
  assert.deepEqual((placements.moved as Row).items, [{ track: 'DX_Boom', clip_name: 'Boom_01-01', old_position: 144000, new_position: 150000, offset: 6000, duration: 48000 }]);
  assert.deepEqual((placements.added as Row).items, [{ track: 'DX_Lav', clip_name: 'Boom_01-01', position: 1000, duration: 48000, source_offset: 1000 }]);
  assert.deepEqual([placements.removed, placements.fades, placements.changes_by_track], [undefined, { removed: 1 }, { DX_Lav: 1, DX_Boom: 1 }]);
  assert.equal(diff.change_count, 3);
  assert.deepEqual(compareSessionModels(before, model(base), ['tracks', 'placements', 'clips', 'media', 'markers', 'io'], 100),
    { change_count: 0, unchanged_sections: ['tracks', 'placements', 'clips', 'media', 'markers', 'io'] });
  // Totals stay exact when the lists are capped.
  const many = model({ ...base, markers: Array.from({ length: 12 }, (_, i) => ({ number: i + 10, name: `M${i}`, start: i })) });
  const capped = (compareSessionModels(before, many, ['markers'], 5).markers as Row).added as Row;
  assert.deepEqual([capped.total, (capped.items as Row[]).length, capped.truncated], [12, 5, true]);
});

test('compare_session_files explains byte differences that lie outside what it decodes', async () => {
  // Same decoded content, different bytes: one extra block of a kind the comparison does not read.
  const same = put('Show copy.ptx', buildSession({ ...base, ioPaths: base.ioPaths }));
  const identical = await executeOfflineTool('compare_session_files', { old_path: sessionFile, new_path: same });
  assert.deepEqual([identical.files_identical, identical.change_count, (identical.notes as string[]).length], [true, 0, 3]);
  const depth = put('Show 32.ptx', buildSession({ ...base, bitDepth: 32 }));
  const settings = await executeOfflineTool('compare_session_files', { old_path: sessionFile, new_path: depth, sections: ['tracks'] });
  assert.deepEqual([settings.settings, settings.change_count, settings.unchanged_sections], [[{ setting: 'bit_depth', old: 24, new: 32 }], 1, ['tracks']]);
  await assert.rejects(executeOfflineTool('compare_session_files', { old_path: sessionFile, new_path: depth, sections: ['automation'] }), /sections must list one or more of/);
});

test('list_session_backups orders by time, summarizes each file and places the session file in the history', async () => {
  const folder = join(dir, 'Project'), backups = join(folder, 'Session File Backups');
  mkdirSync(backups, { recursive: true });
  const write = (path: string, session: FixtureSession, minute: number): string => { writeFileSync(path, buildSession(session)); const at = new Date(Date.UTC(2026, 11, 1, 10, minute)); utimesSync(path, at, at); return path; };
  const main = write(join(folder, 'Show.ptx'), base, 10);
  write(join(backups, 'Show.bak.000.ptx'), { ...base, markers: [] }, 0);
  write(join(backups, 'Show.bak.001.ptx'), base, 5);
  write(join(backups, 'Show.bak.002.ptx'), edited, 20);
  write(join(backups, 'Other.bak.000.ptx'), base, 1);
  writeFileSync(join(backups, 'Show.bak.003.ptx'), 'not a session');
  utimesSync(join(backups, 'Show.bak.003.ptx'), new Date(Date.UTC(2026, 11, 1, 9, 0)), new Date(Date.UTC(2026, 11, 1, 9, 0)));
  writeFileSync(join(backups, 'readme.txt'), 'ignored');

  const plain = await executeOfflineTool('list_session_backups', { session_path: main });
  assert.deepEqual([plain.backup_count, plain.backups_newer_than_session, plain.backup_folder_found, (plain.backups as Row[]).map(row => row.name)],
    [5, 1, true, ['Show.bak.002.ptx', 'Show.bak.001.ptx', 'Other.bak.000.ptx', 'Show.bak.000.ptx', 'Show.bak.003.ptx']]);
  assert.deepEqual((plain.backups as Row[]).map(row => row.same_session_name), [true, true, false, true, true]);
  assert.equal((plain.session as Row).counts, undefined);

  const history = await executeOfflineTool('list_session_backups', { session_path: main, summarize: true });
  const rows = history.backups as Row[], session = history.session as Row;
  // The newest backup was written after the last save, so the session file compares against the backup before it.
  assert.deepEqual([rows[0]!.older_file, rows[0]!.counts_changed_from_older, session.older_file, session.same_bytes_as_older, session.counts_changed_from_older], ['Show.ptx', true, 'Show.bak.001.ptx', true, false]);
  assert.deepEqual([(rows[3]!.counts as Row).markers, (rows[1]!.counts as Row).markers, rows[2]!.older_file, rows[2]!.counts_changed_from_older], [0, 2, 'Show.bak.000.ptx', true]);
  assert.match(rows[4]!.unreadable as string, /Unsupported session encoding|Not a Pro Tools session|shorter than/);
  const limited = await executeOfflineTool('list_session_backups', { session_path: main, limit: 2 });
  assert.deepEqual([(limited.backups as Row[]).length, limited.has_more], [2, true]);

  const lone = put('Lone.ptx', buildSession(base));
  const none = await executeOfflineTool('list_session_backups', { session_path: lone });
  assert.deepEqual([none.backup_count, none.backups, none.backup_folder_found], [0, [], false]);
  await assert.rejects(executeOfflineTool('list_session_backups', { session_path: join(folder, 'Missing.ptx') }), /ENOENT/);
  await assert.rejects(executeOfflineTool('list_session_backups', { session_path: backups }), /absolute path of a \.ptx session file/);
});

test('the file readers are served as read-only MCP tools that never reach Pro Tools and report bad files as errors', async () => {
  const server = createServer({ execute: async () => assert.fail('A file reader called Pro Tools') }, loadConfig({}));
  const client = new Client({ name: 'session-data-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    const tools = (await client.listTools()).tools;
    for (const name of ['inspect_session_file', 'compare_session_files', 'list_session_backups', 'read_transcripts', 'read_waveform_cache']) {
      const tool = tools.find(candidate => candidate.name === name);
      assert.deepEqual([name, tool?.annotations?.readOnlyHint, tool?.annotations?.destructiveHint], [name, true, false]);
    }
    const summary = await client.callTool({ name: 'inspect_session_file', arguments: { file_path: sessionFile } });
    assert.equal(summary.isError, undefined);
    assert.deepEqual(((summary.structuredContent as Row).counts as Row).tracks, 6);
    const found = await client.callTool({ name: 'read_transcripts', arguments: { file_path: transcripts, query: 'that' } });
    assert.equal((found.structuredContent as Row).match_count, 1);
    // The schema rejects unknown arguments and relative paths are refused before any file is opened.
    assert.equal((await client.callTool({ name: 'inspect_session_file', arguments: { file_path: sessionFile, write: true } })).isError, true);
    const relative = await client.callTool({ name: 'read_waveform_cache', arguments: { file_path: 'WaveCache.wfm' } });
    assert.deepEqual([relative.isError, (relative.structuredContent as Row).verified], [true, false]);
    const damaged = await client.callTool({ name: 'inspect_session_file', arguments: { file_path: put('Damaged.ptx', readFileSync(sessionFile).subarray(0, 300)) } });
    assert.equal(damaged.isError, true);
    assert.match((damaged.structuredContent as Row).error as string, /damaged or incomplete/);
  } finally {
    await client.close();
    await server.close();
  }
});
