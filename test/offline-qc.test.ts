import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTool, parseAstats, parseEbur128, parseSilence, qcAudioFiles, samplesToTimecode } from '../src/offline/qc.js';
import { readWavInfo } from '../src/offline/wav.js';

type Row = Record<string, unknown>;
const ffmpeg = findTool('ffmpeg');
const live = { skip: ffmpeg ? false : 'ffmpeg is not installed' };
const dir = mkdtempSync(join(tmpdir(), 'pt-qc-test-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
function make(name: string, source: string, ...options: string[]): string {
  const path = join(dir, name);
  execFileSync(ffmpeg!, ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', source, ...options, path]);
  return path;
}
const tone = (amplitude: number, seconds: number): string => `aevalsrc=${amplitude}*sin(2*PI*1000*t):s=48000:d=${seconds}`;
const finding = (file: Row, code: string): Row | undefined => (file.findings as Row[]).find(f => f.code === code);
const noFfprobe = { PT_MCP_FFPROBE: join(dir, 'no-ffprobe') };

function waveChunk(id: string, body: Buffer, declaredSize = body.length): Buffer {
  const header = Buffer.alloc(8);
  header.write(id, 0, 4, 'latin1'); header.writeUInt32LE(declaredSize, 4);
  return Buffer.concat([header, body, Buffer.alloc(body.length % 2)]);
}
function waveFormat({ tag = 1, channels = 1, blockAlign = 2, bits = 16, length = 16 } = {}): Buffer {
  const fmt = Buffer.alloc(length);
  fmt.writeUInt16LE(tag, 0); fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(48000, 4); fmt.writeUInt32LE(48000 * blockAlign, 8);
  fmt.writeUInt16LE(blockAlign, 12); fmt.writeUInt16LE(bits, 14);
  return waveChunk('fmt ', fmt);
}
function writeWave(name: string, chunks: Buffer[], riffSize?: number): string {
  const head = Buffer.alloc(12);
  head.write('RIFF', 0); head.write('WAVE', 8);
  head.writeUInt32LE(riffSize ?? chunks.reduce((size, chunk) => size + chunk.length, 4), 4);
  const path = join(dir, name);
  writeFileSync(path, Buffer.concat([head, ...chunks]));
  return path;
}

test('parsers read ffmpeg summaries and tolerate -inf and unterminated silence', () => {
  const log = '[Parsed_astats_0 @ 0x1] Channel: 1\n[Parsed_astats_0 @ 0x1] DC offset: -0.012000\n[Parsed_astats_0 @ 0x1] Peak level dB: -1.5\n' +
    '[Parsed_astats_0 @ 0x1] Overall\n[Parsed_astats_0 @ 0x1] Peak level dB: -0.000000\n[Parsed_astats_0 @ 0x1] RMS level dB: -inf\n[Parsed_astats_0 @ 0x1] Peak count: 12.000000\n' +
    '[silencedetect @ 0x2] silence_start: -0.002\n[silencedetect @ 0x2] silence_end: 1.5 | silence_duration: 1.5\n[silencedetect @ 0x2] silence_start: 8\n' +
    '[Parsed_ebur128_2 @ 0x3] Summary:\n\n  Integrated loudness:\n    I:         -23.1 LUFS\n    Threshold: -33.1 LUFS\n\n  Loudness range:\n    LRA:         0.0 LU\n\n  True peak:\n    Peak:       -inf dBFS\n';
  assert.deepEqual(parseEbur128(log), { integrated_lufs: -23.1, loudness_range_lu: 0, true_peak_dbtp: null });
  assert.deepEqual(parseAstats(log), { peak_dbfs: -0, rms_dbfs: null, dc_offset: 0.012, peak_count: 12 });
  assert.deepEqual(parseSilence(log, 10), [{ start: 0, end: 1.5 }, { start: 8, end: 10 }]);
  assert.equal(samplesToTimecode(172800000n, 48000, '24'), '01:00:00:00');
  assert.equal(samplesToTimecode(172800000n + 2002n, 48000, '23.976'), '00:59:56:10');
});

test('argument and specification errors are reported before any file is read', async () => {
  await assert.rejects(qcAudioFiles({ paths: ['relative.wav'] }), /absolute/);
  await assert.rejects(qcAudioFiles({ paths: [dir], analysis: 'deep' }), /analysis/);
  await assert.rejects(qcAudioFiles({ paths: [dir], spec: { preset: 'cinema' } }), /Unknown preset/);
  await assert.rejects(qcAudioFiles({ paths: [dir], spec: { loudness: -23 } }), /Unknown spec field/);
  await assert.rejects(qcAudioFiles({ paths: [dir], spec: { integrated_lufs_tolerance: 1 } }), /needs integrated_lufs_target/);
  await assert.rejects(qcAudioFiles({ paths: [dir], report_path: join(dir, 'report.txt') }), /\.md/);
  await assert.rejects(qcAudioFiles({ paths: [dir], overwrite: true }), /Unknown argument/);
  await assert.rejects(qcAudioFiles({ paths: [dir] }, undefined, { PT_MCP_FFMPEG: join(dir, 'no-ffmpeg') }), /ffmpeg was not found/);
  await assert.rejects(qcAudioFiles({ paths: [join(dir, 'empty-nothing')], analysis: 'metadata' }), /ENOENT/);
});

test('WAVE structure rejects truncated RIFF, chunk payloads, metadata and PCM sample frames', async () => {
  const fmt = waveFormat(), data = waveChunk('data', Buffer.alloc(4));
  await assert.rejects(readWavInfo(writeWave('truncated-riff.wav', [fmt, data], 100)), /RIFF size extends/);
  await assert.rejects(readWavInfo(writeWave('truncated-data.wav', [fmt, waveChunk('data', Buffer.alloc(4), 400)])), /Truncated WAVE data chunk/);
  await assert.rejects(readWavInfo(writeWave('truncated-fmt.wav', [waveChunk('fmt ', fmt.subarray(8), 0xFFFF_FFFE), data])), /Truncated WAVE fmt chunk/);
  await assert.rejects(readWavInfo(writeWave('truncated-unknown.wav', [fmt, data, waveChunk('JUNK', Buffer.alloc(2), 100)])), /Truncated WAVE JUNK chunk/);
  await assert.rejects(readWavInfo(writeWave('partial-pcm.wav', [fmt, waveChunk('data', Buffer.alloc(3))])), /partial PCM/);
  const report = await qcAudioFiles({ paths: [join(dir, 'truncated-data.wav')], analysis: 'metadata' }, undefined, noFfprobe);
  const [bad] = report.files as Row[];
  assert.equal(bad!.verdict, 'fail');
  assert.ok(finding(bad!, 'WAV_STRUCTURE_ERROR'));
});

test('a RIFF size one byte past the end is tolerated only when every chunk still fits the file', async () => {
  const fmt = waveFormat({ bits: 24, blockAlign: 3 }), data = waveChunk('data', Buffer.alloc(6)), tail = waveChunk('LIST', Buffer.alloc(4));
  const exact = 4 + fmt.length + data.length + tail.length;
  const offByOne = writeWave('riff-off-by-one.wav', [fmt, data, tail], exact + 1);
  const info = await readWavInfo(offByOne);
  assert.deepEqual([info.sample_frames, info.chunks, info.structure_notes.length], ['2', ['fmt ', 'data', 'LIST'], 1]);
  assert.deepEqual((await readWavInfo(writeWave('riff-exact.wav', [fmt, data, tail]))).structure_notes, []);
  const report = await qcAudioFiles({ paths: [offByOne], analysis: 'metadata' }, undefined, noFfprobe);
  const [file] = report.files as Row[];
  assert.equal(finding(file!, 'WAV_STRUCTURE_ERROR'), undefined);
  assert.equal(finding(file!, 'WAV_HEADER_IRREGULAR')?.severity, 'info');
  // The same one-byte excess on a file whose last chunk is really cut short still fails.
  const cut = writeWave('riff-off-by-one-cut.wav', [fmt, data, waveChunk('LIST', Buffer.alloc(4), 6)], exact + 1);
  await assert.rejects(readWavInfo(cut), /Truncated WAVE LIST chunk/);
  await assert.rejects(readWavInfo(writeWave('riff-two-over.wav', [fmt, data, tail], exact + 2)), /RIFF size extends/);
});

test('WAVE reads only the format prefix and gets compressed lengths from decoded frame counts', async t => {
  const largeFmt = writeWave('large-fmt.wav', [waveFormat({ length: 64 * 1024 }), waveChunk('data', Buffer.alloc(4))]);
  const alloc = Buffer.alloc;
  t.mock.method(Buffer, 'alloc', (length: number) => {
    assert.ok(length <= 40, `allocated ${length} bytes while reading the fmt prefix`);
    return alloc(length);
  });
  assert.equal((await readWavInfo(largeFmt)).sample_frames, '2');
  t.mock.restoreAll();

  const fmt = waveFormat({ tag: 17, channels: 2, blockAlign: 256, bits: 4, length: 20 });
  const data = waveChunk('data', Buffer.alloc(512));
  const fact = Buffer.alloc(4);
  fact.writeUInt32LE(48000);
  const compressed = await readWavInfo(writeWave('adpcm-fact.wav', [fmt, waveChunk('fact', fact), data]));
  assert.deepEqual([compressed.format, compressed.channels, compressed.sample_frames, compressed.duration_seconds], ['other', 2, '48000', 1]);
  const unknown = writeWave('adpcm-no-fact.wav', [fmt, data]);
  assert.deepEqual([...(await readWavInfo(unknown)).chunks], ['fmt ', 'data']);
  assert.equal((await readWavInfo(unknown)).sample_frames, null);
  const result = await qcAudioFiles({ paths: [unknown], analysis: 'metadata', spec: { expect_same_length: true } }, undefined, noFfprobe);
  const [file] = result.files as Row[];
  assert.deepEqual([(file!.format as Row).duration_seconds, file!.verdict, finding(file!, 'DURATION_UNAVAILABLE')?.severity], [null, 'warn', 'warn']);
  assert.equal(finding(file!, 'LENGTH_MISMATCH'), undefined);
});

test('RF64 uses ds64 sizes and a 64-bit decoded sample count, including overflow-sized auxiliary chunks', async () => {
  const head = Buffer.alloc(12);
  head.write('RF64', 0); head.writeUInt32LE(0xFFFF_FFFF, 4); head.write('WAVE', 8);
  const ds64 = Buffer.alloc(40);
  const data = waveChunk('data', Buffer.alloc(6), 0xFFFF_FFFF);
  const aux = waveChunk('JUNK', Buffer.alloc(2), 0xFFFF_FFFF);
  const fmt = waveFormat({ tag: 17, blockAlign: 3, bits: 4, length: 20 });
  ds64.writeBigUInt64LE(BigInt(12 + 8 + ds64.length + fmt.length + aux.length + data.length - 8));
  ds64.writeBigUInt64LE(6n, 8); ds64.writeBigUInt64LE(0x1_0000_0001n, 16);
  ds64.writeUInt32LE(1, 24); ds64.write('JUNK', 28); ds64.writeBigUInt64LE(2n, 32);
  const path = join(dir, 'compressed-rf64.wav');
  const whole = Buffer.concat([head, waveChunk('ds64', ds64), fmt, aux, data]);
  writeFileSync(path, whole);
  const info = await readWavInfo(path);
  assert.deepEqual([info.container, info.data_bytes, info.sample_frames, info.chunks], ['RF64', '6', '4294967297', ['ds64', 'fmt ', 'JUNK', 'data']]);
  writeFileSync(path, whole.subarray(0, -1));
  await assert.rejects(readWavInfo(path), /RIFF size extends/);
});

test('QC does not pass missing metadata, unmet analysis requirements or absent ffmpeg measurements', async () => {
  const wav = writeWave('metadata-mode.wav', [waveFormat({ bits: 24, blockAlign: 3 }), waveChunk('data', Buffer.alloc(6))]);
  const unavailable = join(dir, 'unprobed.flac');
  writeFileSync(unavailable, 'placeholder');
  const meta = await qcAudioFiles({ paths: [unavailable, wav], analysis: 'metadata', spec: { preset: 'netflix' } }, undefined, noFfprobe);
  const [unprobed, measured] = meta.files as Row[];
  assert.deepEqual([unprobed!.verdict, measured!.verdict], ['warn', 'warn']);
  assert.ok(finding(unprobed!, 'METADATA_UNAVAILABLE'));
  assert.ok(finding(unprobed!, 'SAMPLE_RATE_UNAVAILABLE'));
  assert.ok(finding(measured!, 'LOUDNESS_UNMEASURABLE'));
  assert.ok(finding(measured!, 'TRUE_PEAK_UNAVAILABLE'));
  assert.equal(finding(measured!, 'BIT_DEPTH_UNAVAILABLE'), undefined);

  const execEnv = { ...noFfprobe, PT_MCP_FFMPEG: process.execPath };
  const empty = await qcAudioFiles({ paths: [wav], spec: { true_peak_max_dbtp: -2 } }, async () => ({ stdout: '', stderr: '' }), execEnv);
  const [noMetrics] = empty.files as Row[];
  assert.equal(noMetrics!.verdict, 'warn');
  assert.ok(finding(noMetrics!, 'TRUE_PEAK_UNAVAILABLE'));
  assert.ok(finding(noMetrics!, 'SAMPLE_PEAK_UNAVAILABLE'));
  assert.equal(finding(noMetrics!, 'SILENT_FILE'), undefined);
  const log = '[Parsed_astats_0 @ 0x1] DC offset: 0\n[Parsed_astats_0 @ 0x1] Overall\n' +
    '[Parsed_astats_0 @ 0x1] Peak level dB: -20\n[Parsed_astats_0 @ 0x1] RMS level dB: -24\n[Parsed_astats_0 @ 0x1] Peak count: 2\n' +
    '[Parsed_ebur128_2 @ 0x3] Summary:\n I: -27.0 LUFS\n LRA: 0.0 LU\n Peak: -20.0 dBFS\n';
  const netflix = await qcAudioFiles({ paths: [wav], spec: { preset: 'netflix' } }, async () => ({ stdout: '', stderr: log }), execEnv);
  assert.equal(finding((netflix.files as Row[])[0]!, 'DIALOGUE_LOUDNESS_UNAVAILABLE')?.severity, 'warn');
});

test('QC recursive discovery skips symbolic-link cycles and leaves no new half reports after a collision', async () => {
  const root = join(dir, 'recursive');
  mkdirSync(root); mkdirSync(join(root, 'child'));
  const wav = writeWave('recursive-tone.wav', [waveFormat(), waveChunk('data', Buffer.alloc(4))]);
  symlinkSync(wav, join(root, 'child', 'tone.wav'));
  symlinkSync(root, join(root, 'child', 'parent'), 'dir');
  symlinkSync('self', join(root, 'self'));
  const result = await qcAudioFiles({ paths: [root], analysis: 'metadata', recursive: true }, undefined, noFfprobe);
  assert.deepEqual((result.files as Row[]).map(file => file.name), ['tone.wav']);

  const reportPath = join(root, 'collision.md'), jsonPath = join(root, 'collision.json');
  const args = { paths: [wav], analysis: 'metadata', report_path: reportPath };
  writeFileSync(jsonPath, 'existing JSON');
  await assert.rejects(qcAudioFiles(args, undefined, noFfprobe), /EEXIST/);
  assert.equal(existsSync(reportPath), false);
  assert.equal(readFileSync(jsonPath, 'utf8'), 'existing JSON');
  rmSync(jsonPath);
  writeFileSync(reportPath, 'existing Markdown');
  await assert.rejects(qcAudioFiles(args, undefined, noFfprobe), /EEXIST/);
  assert.equal(existsSync(jsonPath), false);
  assert.equal(readFileSync(reportPath, 'utf8'), 'existing Markdown');
  assert.deepEqual(readdirSync(root).sort(), ['child', 'collision.md', 'self']);
  rmSync(reportPath);
  const concurrent = await Promise.allSettled([qcAudioFiles(args, undefined, noFfprobe), qcAudioFiles(args, undefined, noFfprobe)]);
  assert.equal(concurrent.filter(write => write.status === 'fulfilled').length, 1);
  assert.equal(concurrent.filter(write => write.status === 'rejected' && /EEXIST/.test(String(write.reason))).length, 1);
  assert.equal(JSON.parse(readFileSync(jsonPath, 'utf8')).summary.files, 1);
  assert.match(readFileSync(reportPath, 'utf8'), /\| recursive-tone\.wav \| pass \|/);
});

test('a WAVE header is read without touching audio data and rejects non-WAVE input', live, async () => {
  const path = make('bwf.wav', tone(0.1, 2), '-c:a', 'pcm_s24le', '-write_bext', '1', '-metadata', 'time_reference=172800000', '-metadata', 'originator=QC Test', '-metadata', 'origination_date=2026-11-25');
  const info = await readWavInfo(path);
  assert.deepEqual([info.container, info.format, info.channels, info.sample_rate, info.bit_depth, info.sample_frames], ['RIFF', 'pcm', 1, 48000, 24, '96000']);
  assert.equal(info.duration_seconds, 2);
  assert.deepEqual([info.bext?.time_reference_samples, info.bext?.originator, info.bext?.origination_date], ['172800000', 'QC Test', '2026-11-25']);
  const text = join(dir, 'not-audio.wav'); writeFileSync(text, 'RIFFxxxxNOPE and more bytes');
  await assert.rejects(readWavInfo(text), /Not a RIFF/);
});

test('known tones measure at their designed loudness and peak, and the specification decides the verdict', live, async () => {
  // A full-scale 1 kHz mono sine reads -3.01 LUFS, so amplitude 0.1 (-20 dBFS) reads -23.0 LUFS.
  const good = make('good.wav', tone(0.1, 6), '-c:a', 'pcm_s24le');
  const loud = make('loud.wav', tone(0.95, 6), '-c:a', 'pcm_s24le');
  const result = await qcAudioFiles({ paths: [good, loud], spec: { preset: 'ebu_r128', sample_rate: 48000, bit_depth: 24, channels: 1 } });
  const [a, b] = result.files as Row[];
  assert.ok(Math.abs(((a!.loudness as Row).integrated_lufs as number) + 23) <= 0.2, JSON.stringify(a!.loudness));
  assert.ok(Math.abs(((a!.loudness as Row).true_peak_dbtp as number) + 20) <= 0.2, JSON.stringify(a!.loudness));
  assert.ok(Math.abs(((a!.levels as Row).peak_dbfs as number) + 20) <= 0.1);
  assert.equal(a!.verdict, 'pass');
  assert.equal(b!.verdict, 'fail');
  assert.match(String(finding(b!, 'LOUDNESS_OUT_OF_RANGE')?.message), /-3\.\d LUFS/);
  assert.equal(finding(b!, 'TRUE_PEAK_OVER')?.severity, 'fail');
  assert.deepEqual(result.summary, { files: 2, pass: 1, warn: 0, fail: 1, truncated: false });
  assert.equal(result.source_files_modified, false);
});

test('ffmpeg defaults do not count as measured integrated loudness or LRA for short clips', live, async () => {
  const path = make('too-short.wav', tone(0.1, 0.01), '-c:a', 'pcm_s16le');
  const report = await qcAudioFiles({ paths: [path], spec: { integrated_lufs_target: -70, integrated_lufs_tolerance: 0 } });
  const [file] = report.files as Row[];
  const { integrated_lufs, true_peak_dbtp, loudness_range_lu } = file!.loudness as Row;
  assert.equal(integrated_lufs, null);
  assert.equal(loudness_range_lu, null);
  assert.ok(Math.abs((true_peak_dbtp as number) + 20) <= 0.2);
  assert.equal(file!.verdict, 'warn');
  assert.ok(finding(file!, 'LOUDNESS_UNMEASURABLE'));
});

test('format, clipping, silence, timestamp and length problems each produce their own finding', live, async () => {
  const sub = join(dir, 'set'); execFileSync('mkdir', [sub]);
  const copy = (name: string, source: string, ...options: string[]): string => make(join('set', name), source, ...options);
  copy('a-16bit.wav', tone(0.1, 6), '-c:a', 'pcm_s16le');
  copy('b-clipped.wav', tone(4, 6), '-c:a', 'pcm_s24le');
  copy('c-padded.wav', `${tone(0.1, 3)},adelay=2000:all=1,apad=pad_dur=2`, '-c:a', 'pcm_s24le', '-write_bext', '1', '-metadata', 'time_reference=172800000');
  copy('d-silent.wav', 'anullsrc=r=48000:cl=mono:d=6', '-c:a', 'pcm_s24le');
  copy('e-44k.flac', 'aevalsrc=0.1*sin(2*PI*1000*t):s=44100:d=6');
  writeFileSync(join(sub, 'notes.txt'), 'ignored: not an audio extension');
  const report = join(dir, 'qc.md');
  const result = await qcAudioFiles({ paths: [sub], report_path: report, spec: { sample_rate: 48000, bit_depth: 24, expect_same_length: true, frame_rate: '24' } });
  const files = Object.fromEntries((result.files as Row[]).map(f => [f.name as string, f]));
  assert.deepEqual(Object.keys(files), ['a-16bit.wav', 'b-clipped.wav', 'c-padded.wav', 'd-silent.wav', 'e-44k.flac']);
  assert.equal(finding(files['a-16bit.wav']!, 'BIT_DEPTH_MISMATCH')?.severity, 'fail');
  assert.equal(finding(files['b-clipped.wav']!, 'POSSIBLE_CLIPPING')?.severity, 'warn');
  assert.equal(files['b-clipped.wav']!.verdict, 'warn');
  const padded = files['c-padded.wav']!;
  assert.ok(Math.abs(((padded.silence as Row).leading_seconds as number) - 2) < 0.05, JSON.stringify(padded.silence));
  assert.ok(Math.abs(((padded.silence as Row).trailing_seconds as number) - 2) < 0.05, JSON.stringify(padded.silence));
  assert.equal(padded.bext_timecode, '01:00:00:00');
  assert.match(String(finding(padded, 'LENGTH_MISMATCH')?.message), /7\.000 s differs from the most common length 6\.000 s/);
  assert.equal(finding(files['a-16bit.wav']!, 'LENGTH_MISMATCH'), undefined);
  assert.equal(finding(files['a-16bit.wav']!, 'NO_BEXT')?.severity, 'info');
  assert.equal(finding(files['d-silent.wav']!, 'SILENT_FILE')?.severity, 'fail');
  assert.equal(finding(files['d-silent.wav']!, 'LEADING_SILENCE'), undefined);
  assert.equal(finding(files['e-44k.flac']!, 'SAMPLE_RATE_MISMATCH')?.severity, 'fail');
  assert.equal(files['e-44k.flac']!.wav, undefined);
  assert.match(readFileSync(report, 'utf8'), /\| b-clipped\.wav \| warn \|/);
  assert.equal((JSON.parse(readFileSync(report.replace(/\.md$/, '.json'), 'utf8')) as Row).analysis, 'full');
  // An existing report is never overwritten.
  await assert.rejects(qcAudioFiles({ paths: [sub], analysis: 'metadata', report_path: report }), /EEXIST/);
  const quick = await qcAudioFiles({ paths: [sub], analysis: 'metadata', max_files: 2 });
  assert.equal((quick.files as Row[]).length, 2);
  assert.equal((quick.summary as Row).truncated, true);
  assert.equal((quick.files as Row[])[0]!.loudness, undefined);
  assert.equal(existsSync(join(sub, 'a-16bit.wav')), true);
});

test('cancellation aborts in-flight offline QC before remaining files or report output', async () => {
  const wavA = join(dir, 'cancel-a.wav'), wavB = join(dir, 'cancel-b.wav');
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(48000, 24); header.writeUInt32LE(96000, 28); header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(0, 40);
  writeFileSync(wavA, header); writeFileSync(wavB, header);

  const controller = new AbortController();
  const report = join(dir, 'cancelled-qc.md');
  let calls = 0;
  const fakeFfmpeg = join(dir, 'fake-ffmpeg');
  writeFileSync(fakeFfmpeg, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await assert.rejects(
    qcAudioFiles(
      { paths: [wavA, wavB], report_path: report },
      async (_cmd, _args, _timeout, signal) => {
        calls++;
        controller.abort(new Error('client cancelled QC'));
        signal?.throwIfAborted();
        return { stdout: '', stderr: '' };
      },
      { PT_MCP_FFMPEG: fakeFfmpeg, PATH: '' },
      controller.signal,
    ),
    /client cancelled QC/,
  );
  assert.equal(calls, 1);
  assert.equal(existsSync(report), false);
  assert.equal(existsSync(report.replace(/\.md$/, '.json')), false);
});
