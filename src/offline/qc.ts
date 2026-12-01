import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { copyFile, link, mkdtemp, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, delimiter, dirname, extname, isAbsolute, join } from 'node:path';
import { readWavInfo, type WavInfo } from './wav.js';

type Row = Record<string, unknown>;
export type Severity = 'fail' | 'warn' | 'info';
export interface Finding { severity: Severity; code: string; message: string }
export interface QcSpec {
  integrated_lufs?: { target: number; tolerance: number };
  /** Program-gated measurement differs from the dialogue-gated value some specs require; mismatches are then warnings. */
  loudness_is_dialogue_gated?: boolean;
  true_peak_max_dbtp?: number;
  sample_rate?: number; bit_depth?: number; channels?: number;
  expect_same_length?: boolean;
  /** Non-drop frame rate used only to print the BWF timestamp as timecode. */
  frame_rate?: keyof typeof FRAME_RATES;
}
export const QC_PRESETS: Record<string, QcSpec> = {
  ebu_r128: { integrated_lufs: { target: -23, tolerance: 0.5 }, true_peak_max_dbtp: -1 },
  atsc_a85: { integrated_lufs: { target: -24, tolerance: 2 }, true_peak_max_dbtp: -2 },
  netflix: { integrated_lufs: { target: -27, tolerance: 2 }, loudness_is_dialogue_gated: true, true_peak_max_dbtp: -2, sample_rate: 48000, bit_depth: 24 },
};
const FRAME_RATES = { '23.976': [24, 24000, 1001], '24': [24, 24, 1], '25': [25, 25, 1], '29.97': [30, 30000, 1001], '30': [30, 30, 1],
  '48': [48, 48, 1], '50': [50, 50, 1], '59.94': [60, 60000, 1001], '60': [60, 60, 1] } as const;
const AUDIO_EXTENSIONS = new Set(['.wav', '.bwf', '.aif', '.aiff', '.caf', '.flac', '.mp3', '.m4a', '.aac', '.mxf', '.mov', '.mp4']);
const SILENCE_DB = -70, SILENCE_SECONDS = 1;

export type Runner = (command: string, args: string[], timeoutMs: number, signal?: AbortSignal) => Promise<{ stdout: string; stderr: string }>;
const defaultRunner: Runner = (command, args, timeoutMs, signal) => new Promise((resolve, reject) => {
  try {
    signal?.throwIfAborted();
  } catch (error) {
    reject(error);
    return;
  }
  execFile(command, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', ...(signal ? { signal } : {}) }, (error, stdout, stderr) => {
    if (signal?.aborted) { reject(signal.reason instanceof Error ? signal.reason : error ?? new Error('Aborted')); return; }
    if (error) reject(new Error(`${command} failed: ${error.message.split('\n')[0]}`)); else resolve({ stdout, stderr });
  });
});

/** GUI-launched MCP clients rarely inherit a Homebrew PATH, so the usual install locations are checked explicitly. */
export function findTool(name: 'ffmpeg' | 'ffprobe', env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env[name === 'ffmpeg' ? 'PT_MCP_FFMPEG' : 'PT_MCP_FFPROBE'];
  const candidates = override ? [override] : [...(env.PATH ?? '').split(delimiter).filter(Boolean), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'].map(dir => join(dir, name));
  for (const candidate of candidates) {
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* try the next location */ }
  }
  return null;
}

const number = (value: string | undefined): number | null => {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
export function parseEbur128(stderr: string): { integrated_lufs: number | null; loudness_range_lu: number | null; true_peak_dbtp: number | null } {
  const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
  const integrated = number(/\bI:\s+(-?[\d.]+|-?inf|nan)\s+LUFS/.exec(summary)?.[1]);
  const range = number(/\bLRA:\s+(-?[\d.]+|-?inf|nan)\s+LU\b/.exec(summary)?.[1]);
  // ffmpeg prints initialized values when no blocks made it through the gate.
  const noIntegrated = integrated === -70 && /\bI:[^\r\n]*LUFS\s+Threshold:\s+0\.0\s+LUFS/.test(summary);
  const noRange = range === 0 && /\bLRA:[^\r\n]*\bLU\s+Threshold:\s+0\.0\s+LUFS\s+LRA low:\s+0\.0\s+LUFS\s+LRA high:\s+0\.0\s+LUFS/.test(summary);
  return { integrated_lufs: noIntegrated ? null : integrated,
    loudness_range_lu: noRange ? null : range,
    true_peak_dbtp: number(/\bPeak:\s+(-?[\d.]+|-?inf|nan)\s+dBFS/.exec(summary)?.[1]) };
}
const astatsField = (overall: string, label: string): string | undefined =>
  new RegExp(`\\] ${label}:\\s+(-?inf|nan|[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?)`).exec(overall)?.[1];
const astatsOverall = (stderr: string): string => {
  const start = stderr.lastIndexOf('] Overall');
  return start < 0 ? '' : stderr.slice(start);
};
export function parseAstats(stderr: string): { peak_dbfs: number | null; rms_dbfs: number | null; dc_offset: number | null; peak_count: number | null } {
  const overall = astatsOverall(stderr);
  const field = (label: string): number | null => number(astatsField(overall, label));
  // Overall has no DC offset line; take the largest per-channel magnitude instead.
  const offsets = [...stderr.matchAll(/\] DC offset:\s+(-?[\d.eE+-]+)/g)].map(m => Math.abs(Number(m[1]))).filter(Number.isFinite);
  return { peak_dbfs: field('Peak level dB'), rms_dbfs: field('RMS level dB'), dc_offset: offsets.length ? Math.max(...offsets) : null, peak_count: field('Peak count') };
}
export function parseSilence(stderr: string, duration: number | null): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let start: number | null = null;
  for (const m of stderr.matchAll(/silence_(start|end):\s+(-?[\d.]+)/g)) {
    if (m[1] === 'start') start = Math.max(0, Number(m[2]));
    else if (start !== null) { ranges.push({ start, end: Number(m[2]) }); start = null; }
  }
  // A file that ends in silence reports a start with no matching end.
  if (start !== null && duration !== null && duration >= start) ranges.push({ start, end: duration });
  return ranges;
}
export function samplesToTimecode(samples: bigint, sampleRate: number, rate: keyof typeof FRAME_RATES): string {
  const [nominal, numerator, denominator] = FRAME_RATES[rate];
  const frames = samples * BigInt(numerator) / (BigInt(sampleRate) * BigInt(denominator));
  const part = (value: bigint): string => value.toString().padStart(2, '0');
  const n = BigInt(nominal);
  return `${part(frames / (n * 3600n))}:${part(frames / (n * 60n) % 60n)}:${part(frames / n % 60n)}:${part(frames % n)}`;
}

function resolveSpec(input: unknown): QcSpec {
  if (input === undefined) return {};
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('spec must be an object');
  const raw = input as Row;
  const known = ['preset', 'integrated_lufs_target', 'integrated_lufs_tolerance', 'true_peak_max_dbtp', 'sample_rate', 'bit_depth', 'channels', 'expect_same_length', 'frame_rate'];
  const unknown = Object.keys(raw).filter(key => !known.includes(key));
  if (unknown.length) throw new Error(`Unknown spec field: ${unknown.join(', ')}`);
  if (raw.preset !== undefined && (typeof raw.preset !== 'string' || !Object.hasOwn(QC_PRESETS, raw.preset))) throw new Error(`Unknown preset; use one of ${Object.keys(QC_PRESETS).join(', ')}`);
  const spec: QcSpec = { ...(raw.preset ? QC_PRESETS[raw.preset as string] : {}) };
  const finite = (key: string): number | undefined => {
    if (raw[key] === undefined) return undefined;
    if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key])) throw new Error(`spec.${key} must be a number`);
    return raw[key] as number;
  };
  const target = finite('integrated_lufs_target'), tolerance = finite('integrated_lufs_tolerance');
  if (target !== undefined || tolerance !== undefined) {
    const merged = { target: target ?? spec.integrated_lufs?.target, tolerance: tolerance ?? spec.integrated_lufs?.tolerance ?? 1 };
    if (merged.target === undefined) throw new Error('spec.integrated_lufs_tolerance needs integrated_lufs_target or a preset');
    if (merged.tolerance < 0) throw new Error('spec.integrated_lufs_tolerance must not be negative');
    // An explicit target is the caller's own program-gated requirement.
    spec.integrated_lufs = { target: merged.target, tolerance: merged.tolerance };
    if (target !== undefined) spec.loudness_is_dialogue_gated = false;
  }
  for (const key of ['true_peak_max_dbtp', 'sample_rate', 'bit_depth', 'channels'] as const) { const value = finite(key); if (value !== undefined) spec[key] = value; }
  if (raw.expect_same_length !== undefined) { if (typeof raw.expect_same_length !== 'boolean') throw new Error('spec.expect_same_length must be boolean'); spec.expect_same_length = raw.expect_same_length; }
  if (raw.frame_rate !== undefined) {
    if (typeof raw.frame_rate !== 'string' || !Object.hasOwn(FRAME_RATES, raw.frame_rate)) throw new Error(`spec.frame_rate must be one of ${Object.keys(FRAME_RATES).join(', ')}`);
    spec.frame_rate = raw.frame_rate as keyof typeof FRAME_RATES;
  }
  return spec;
}

async function expand(paths: string[], recursive: boolean, maxFiles: number, signal?: AbortSignal): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [];
  const visit = async (path: string, top: boolean, visited: Set<string>): Promise<void> => {
    signal?.throwIfAborted();
    const info = await stat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (!top && (error.code === 'ELOOP' || error.code === 'ENOENT')) return null;
      throw error;
    });
    if (!info) return;
    if (info.isFile()) { if (top || AUDIO_EXTENSIONS.has(extname(path).toLowerCase())) files.push(path); return; }
    if (!info.isDirectory() || (!top && !recursive)) return;
    const identity = `${info.dev}:${info.ino}`;
    if (visited.has(identity)) return;
    visited.add(identity);
    for (const name of (await readdir(path)).sort((a, b) => a.localeCompare(b))) {
      if (name.startsWith('.')) continue;
      if (files.length > maxFiles) return;
      await visit(join(path, name), false, visited);
    }
  };
  for (const path of paths) {
    if (files.length > maxFiles) break;
    await visit(path, true, new Set());
  }
  return { files: files.slice(0, maxFiles), truncated: files.length > maxFiles };
}

function evaluate(file: Row, spec: QcSpec, analysis: 'metadata' | 'full', zeroSignal: boolean): Finding[] {
  const findings: Finding[] = [];
  const add = (severity: Severity, code: string, message: string): void => { findings.push({ severity, code, message }); };
  const format = file.format as Row | undefined, loudness = file.loudness as Row | undefined, levels = file.levels as Row | undefined;
  for (const [key, label] of [['sample_rate', 'Sample rate'], ['bit_depth', 'Bit depth'], ['channels', 'Channel count']] as const) {
    const value = format?.[key];
    const expected = spec[key];
    if (typeof value !== 'number' || value <= 0) {
      if (expected !== undefined) add('warn', `${key.toUpperCase()}_UNAVAILABLE`, `${label} could not be verified against ${expected}.`);
      else if (format && key !== 'bit_depth') add('warn', `${key.toUpperCase()}_UNAVAILABLE`, `${label} was not reported.`);
    } else if (expected !== undefined && value !== expected) {
      add('fail', `${key.toUpperCase()}_MISMATCH`, `${label} is ${value}, expected ${expected}.`);
    }
  }
  if ((format || spec.expect_same_length) && typeof format?.duration_seconds !== 'number') {
    add('warn', 'DURATION_UNAVAILABLE', spec.expect_same_length ? 'Duration is unavailable for the same-length check.' : 'Duration could not be verified.');
  }

  const integrated = loudness?.integrated_lufs as number | null | undefined;
  const truePeak = loudness?.true_peak_dbtp as number | null | undefined;
  const peak = levels?.peak_dbfs as number | null | undefined;
  if (zeroSignal || (peak != null && peak < -90)) add('fail', 'SILENT_FILE', 'The file contains no signal above -90 dBFS.');
  if (analysis === 'full' && levels && !zeroSignal && peak == null) add('warn', 'SAMPLE_PEAK_UNAVAILABLE', 'A sample peak was not reported.');
  if (!zeroSignal) {
    if (integrated == null && (spec.integrated_lufs || loudness)) add('warn', 'LOUDNESS_UNMEASURABLE', 'Integrated loudness is unavailable for this file.');
    if (integrated != null && spec.integrated_lufs) {
      const { target, tolerance } = spec.integrated_lufs;
      if (Math.abs(integrated - target) > tolerance + 1e-9) {
        add(spec.loudness_is_dialogue_gated ? 'warn' : 'fail', 'LOUDNESS_OUT_OF_RANGE',
          `Integrated loudness ${integrated.toFixed(1)} LUFS is outside ${target} ±${tolerance}.${spec.loudness_is_dialogue_gated ? ' The specification is dialogue-gated; this is a programme-gated measurement.' : ''}`);
      } else if (spec.loudness_is_dialogue_gated) {
        add('warn', 'DIALOGUE_LOUDNESS_UNAVAILABLE', 'A programme-gated measurement cannot verify the required dialogue-gated loudness.');
      }
    }
    if (truePeak == null && (spec.true_peak_max_dbtp !== undefined || loudness)) add('warn', 'TRUE_PEAK_UNAVAILABLE', 'True peak is unavailable for this file.');
    if (truePeak != null && spec.true_peak_max_dbtp !== undefined && truePeak > spec.true_peak_max_dbtp + 1e-9) {
      add('fail', 'TRUE_PEAK_OVER', `True peak ${truePeak.toFixed(1)} dBTP exceeds ${spec.true_peak_max_dbtp} dBTP.`);
    }
    if (loudness && loudness.loudness_range_lu == null) add('warn', 'LOUDNESS_RANGE_UNAVAILABLE', 'Loudness range is unavailable for this file.');
    if (levels && (levels.rms_dbfs == null || levels.dc_offset == null || levels.peak_count == null)) {
      add('warn', 'SAMPLE_LEVEL_METRICS_UNAVAILABLE', 'One or more sample-level measurements (RMS, DC offset or peak count) are unavailable.');
    }
    if (levels && peak != null && peak >= -90) {
      if (peak > 0.0001) add('warn', 'OVER_FULL_SCALE', `Sample peak is ${peak.toFixed(2)} dBFS; a float file above 0 dBFS clips when converted to fixed point.`);
      else if (peak >= -0.01 && (levels.peak_count as number | null ?? 0) >= 4) add('warn', 'POSSIBLE_CLIPPING', `${levels.peak_count} samples sit at full scale.`);
      if ((levels.dc_offset as number | null ?? 0) > 0.005) add('warn', 'DC_OFFSET', `DC offset is ${(levels.dc_offset as number).toFixed(4)} of full scale.`);
      const silence = file.silence as Row | undefined;
      if (silence) {
        if ((silence.leading_seconds as number) > 0) add('info', 'LEADING_SILENCE', `${(silence.leading_seconds as number).toFixed(2)} s of silence at the start.`);
        if ((silence.trailing_seconds as number) > 0) add('info', 'TRAILING_SILENCE', `${(silence.trailing_seconds as number).toFixed(2)} s of silence at the end.`);
        if ((silence.internal_ranges as unknown[]).length) add('info', 'INTERNAL_SILENCE', `${(silence.internal_ranges as unknown[]).length} silent stretch(es) of ${SILENCE_SECONDS} s or longer inside the file.`);
      }
    }
  }
  const wav = file.wav as WavInfo | undefined;
  if (wav) {
    for (const note of wav.structure_notes) add('info', 'WAV_HEADER_IRREGULAR', note);
    if (!wav.bext) add('info', 'NO_BEXT', 'No Broadcast Wave (bext) chunk; the file carries no timestamp.');
    else if (wav.bext.time_reference_samples === '0') add('info', 'ZERO_TIMESTAMP', 'The Broadcast Wave timestamp is zero.');
  }
  return findings;
}

function markdown(report: Row): string {
  const files = report.files as Row[], summary = report.summary as Row;
  const cell = (value: unknown): string => value === null || value === undefined ? '—' : String(value).replace(/\|/g, '\\|');
  const fixed = (value: unknown): string => typeof value === 'number' ? value.toFixed(1) : '—';
  const lines = ['# Audio QC report', '', `Generated ${report.generated_at}. ${summary.files} file(s): ${summary.pass} pass, ${summary.warn} with warnings, ${summary.fail} fail.`, '',
    `Specification: \`${JSON.stringify(report.spec)}\``, '', '| File | Verdict | LUFS-I | dBTP | LRA | Rate | Bits | Ch | Duration (s) | Findings |', '|---|---|---|---|---|---|---|---|---|---|'];
  for (const file of files) {
    const format = (file.format ?? {}) as Row, loudness = (file.loudness ?? {}) as Row;
    lines.push(`| ${cell(file.name)} | ${cell(file.verdict)} | ${fixed(loudness.integrated_lufs)} | ${fixed(loudness.true_peak_dbtp)} | ${fixed(loudness.loudness_range_lu)} | ${cell(format.sample_rate)} | ${cell(format.bit_depth)} | ${cell(format.channels)} | ${typeof format.duration_seconds === 'number' ? format.duration_seconds.toFixed(2) : '—'} | ${cell((file.findings as Finding[]).map(f => `${f.severity}: ${f.code}`).join('; '))} |`);
  }
  lines.push('', '## Limits', '', ...(report.limitations as string[]).map(text => `- ${text}`), '');
  return lines.join('\n');
}

async function writeReports(paths: [string, string], report: Row): Promise<void> {
  const [markdownPath, jsonPath] = paths;
  const staging = await mkdtemp(join(dirname(markdownPath), '.pt-qc-'));
  const markdownDraft = join(staging, 'report.md'), jsonDraft = join(staging, 'report.json');
  const publish = async (draft: string, output: string): Promise<void> => {
    try {
      await link(draft, output);
    } catch (error) {
      // exFAT and some network shares do not support hard links.
      if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EXDEV'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      await copyFile(draft, output, constants.COPYFILE_EXCL);
    }
  };
  try {
    await writeFile(markdownDraft, markdown(report));
    await writeFile(jsonDraft, JSON.stringify(report, null, 2));
    await publish(jsonDraft, jsonPath);
    try {
      await publish(markdownDraft, markdownPath);
    } catch (error) {
      await unlink(jsonPath);
      throw error;
    }
  } finally {
    await rm(staging, { recursive: true });
  }
}

function positiveNumber(value: unknown): number | null {
  const parsed = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** Read-only delivery QC. Source files are never modified; the only write is an optional report. */
export async function qcAudioFiles(args: Row, runner: Runner = defaultRunner, env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<Row> {
  signal?.throwIfAborted();
  const unknown = Object.keys(args).filter(key => !['paths', 'recursive', 'analysis', 'max_files', 'spec', 'report_path'].includes(key));
  if (unknown.length) throw new Error(`Unknown argument: ${unknown.join(', ')}`);
  if (!Array.isArray(args.paths) || !args.paths.length || args.paths.length > 100 || args.paths.some(p => typeof p !== 'string' || !isAbsolute(p) || p.includes('\0'))) {
    throw new Error('paths must be 1–100 absolute file or folder paths');
  }
  const analysis = args.analysis ?? 'full';
  if (analysis !== 'full' && analysis !== 'metadata') throw new Error('analysis must be "full" or "metadata"');
  const maxFiles = args.max_files === undefined ? 200 : args.max_files as number;
  if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 500) throw new Error('max_files must be an integer from 1 to 500');
  const reportPath = args.report_path;
  if (reportPath !== undefined && (typeof reportPath !== 'string' || !isAbsolute(reportPath) || reportPath.includes('\0') || !reportPath.endsWith('.md'))) throw new Error('report_path must be an absolute path ending in .md');
  const spec = resolveSpec(args.spec);
  const ffmpeg = findTool('ffmpeg', env), ffprobe = findTool('ffprobe', env);
  if (analysis === 'full' && !ffmpeg) throw new Error('ffmpeg was not found; install it (for example "brew install ffmpeg"), set PT_MCP_FFMPEG, or use analysis:"metadata"');
  const { files: paths, truncated } = await expand(args.paths as string[], args.recursive === true, maxFiles, signal);
  if (!paths.length) throw new Error('No audio files were found at the given paths');

  const files: Row[] = [];
  for (const path of paths) {
    signal?.throwIfAborted();
    const file: Row = { path, name: basename(path), size_bytes: (await stat(path)).size };
    const errors: Finding[] = [];
    if (['.wav', '.bwf'].includes(extname(path).toLowerCase())) {
      try {
        const wav = await readWavInfo(path); file.wav = wav;
        file.format = { container: wav.container, sample_format: wav.format, sample_rate: wav.sample_rate, bit_depth: wav.bit_depth, channels: wav.channels, duration_seconds: wav.duration_seconds, sample_frames: wav.sample_frames };
        if (wav.bext && spec.frame_rate) file.bext_timecode = samplesToTimecode(BigInt(wav.bext.time_reference_samples), wav.sample_rate, spec.frame_rate);
      } catch (error) { errors.push({ severity: 'fail', code: 'WAV_STRUCTURE_ERROR', message: error instanceof Error ? error.message : String(error) }); }
    }
    const wavFormat = file.format as Row | undefined;
    if (!errors.length && (!wavFormat || wavFormat.duration_seconds === null) && ffprobe) {
      try {
        const probe = JSON.parse((await runner(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path], 30_000, signal)).stdout) as { streams?: Row[]; format?: Row };
        const audio = probe.streams?.find(stream => stream.codec_type === 'audio');
        if (!audio) errors.push({ severity: 'fail', code: 'NO_AUDIO_STREAM', message: 'ffprobe found no audio stream.' });
        else {
          const duration = positiveNumber(audio.duration) ?? positiveNumber(probe.format?.duration);
          if (wavFormat) wavFormat.duration_seconds = duration;
          else file.format = { container: probe.format?.format_name ?? null, sample_format: audio.codec_name ?? null, sample_rate: positiveNumber(audio.sample_rate),
            bit_depth: positiveNumber(audio.bits_per_raw_sample) ?? positiveNumber(audio.bits_per_sample), channels: positiveNumber(audio.channels),
            channel_layout: audio.channel_layout ?? null, duration_seconds: duration };
        }
      } catch (error) {
        signal?.throwIfAborted();
        errors.push({ severity: wavFormat ? 'warn' : 'fail', code: wavFormat ? 'DURATION_PROBE_FAILED' : 'UNREADABLE', message: error instanceof Error ? error.message : String(error) });
      }
    }
    if (!file.format && !errors.length) errors.push({ severity: 'warn', code: 'METADATA_UNAVAILABLE', message: 'This format requires ffprobe to verify audio metadata.' });
    let zeroSignal = false;
    if (analysis === 'full' && !errors.some(error => error.severity === 'fail')) {
      try {
        const { stderr } = await runner(ffmpeg!, ['-hide_banner', '-nostats', '-nostdin', '-v', 'info', '-xerror', '-i', path, '-map', '0:a:0',
          '-af', `astats=metadata=0:reset=0,silencedetect=noise=${SILENCE_DB}dB:d=${SILENCE_SECONDS},ebur128=peak=true:framelog=quiet`, '-f', 'null', '-'], 30 * 60_000, signal);
        const duration = ((file.format as Row | undefined)?.duration_seconds as number | null) ?? null;
        const ranges = parseSilence(stderr, duration);
        file.loudness = parseEbur128(stderr); file.levels = parseAstats(stderr);
        zeroSignal = astatsField(astatsOverall(stderr), 'Peak level dB') === '-inf';
        const leading = ranges.find(range => range.start <= 0.01);
        const trailing = duration === null ? undefined : ranges.find(range => duration > 0 && range.end >= duration - 0.01 && range !== leading);
        file.silence = { threshold_db: SILENCE_DB, minimum_seconds: SILENCE_SECONDS, leading_seconds: leading ? leading.end - leading.start : 0,
          trailing_seconds: trailing ? trailing.end - trailing.start : 0, internal_ranges: ranges.filter(range => range !== leading && range !== trailing) };
      } catch (error) {
        signal?.throwIfAborted();
        errors.push({ severity: 'fail', code: 'ANALYSIS_FAILED', message: error instanceof Error ? error.message : String(error) });
      }
    }
    file.findings = [...errors, ...evaluate(file, spec, analysis, zeroSignal)];
    files.push(file);
  }
  if (spec.expect_same_length) {
    // Exact frame counts are comparable only when every file reports them at one sample rate;
    // otherwise lengths are compared as durations to the millisecond.
    const formats = files.map(file => (file.format ?? {}) as Row);
    const exact = formats.every(format => typeof format.sample_frames === 'string') && new Set(formats.map(format => format.sample_rate)).size === 1;
    const lengthOf = (file: Row): string | null => {
      const format = (file.format ?? {}) as Row;
      return exact ? `${String(format.sample_frames)} samples` : typeof format.duration_seconds === 'number' ? `${format.duration_seconds.toFixed(3)} s` : null;
    };
    const lengths = new Map<string, number>();
    for (const file of files) {
      const known = lengthOf(file);
      if (known !== null) lengths.set(known, (lengths.get(known) ?? 0) + 1);
    }
    const common = [...lengths].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (lengths.size > 1) for (const file of files) {
      const own = lengthOf(file);
      if (own !== null && own !== common) (file.findings as Finding[]).push({ severity: 'fail', code: 'LENGTH_MISMATCH', message: `Length ${own} differs from the most common length ${common} in this set.` });
    }
  }
  for (const file of files) {
    const severities = (file.findings as Finding[]).map(finding => finding.severity);
    file.verdict = severities.includes('fail') ? 'fail' : severities.includes('warn') ? 'warn' : 'pass';
  }
  const count = (verdict: string): number => files.filter(file => file.verdict === verdict).length;
  const report: Row = {
    generated_at: new Date().toISOString(), analysis, spec, tools: { ffmpeg, ffprobe },
    summary: { files: files.length, pass: count('pass'), warn: count('warn'), fail: count('fail'), truncated },
    files,
    limitations: [
      'Loudness is programme-gated ITU-R BS.1770 as measured by ffmpeg ebur128; dialogue-gated specifications need a dialogue-aware meter.',
      'Each file is measured on its own. Mono stems of one multichannel mix are not summed into a single programme loudness.',
      'Numbers describe level and format only. Whether the audio sounds right still needs a listener.',
      ...(analysis === 'metadata' ? ['Metadata-only run: loudness, peaks and silence were not measured.'] : []),
    ],
    source_files_modified: false,
  };
  if (typeof reportPath === 'string') {
    signal?.throwIfAborted();
    const outputs: [string, string] = [reportPath, reportPath.replace(/\.md$/, '.json')];
    await writeReports(outputs, report);
    report.report_files = outputs;
  }
  return report;
}
