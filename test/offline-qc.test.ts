import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
