import { z } from 'zod';
import { compareEdlFiles, parseEdlFile } from './edl.js';
import { deliveryManifest } from './manifest.js';
import { QC_PRESETS, qcAudioFiles } from './qc.js';
import { inspectAutomationCurveFile } from '../automation/automation-curve-file.js';
import { readTranscripts } from './transcripts.js';
import { readWaveformCache } from './waveform-cache.js';
import { SESSION_COMPARE_SECTIONS, SESSION_FILE_SECTIONS, compareSessionFiles, inspectSessionFile, listSessionBackups } from './session-file.js';

type Row = Record<string, unknown>;
const absolute = z.string().min(1).max(4096);
const frameRate = z.enum(['23.976', '24', '25', '29.97', '30', '48', '50', '59.94', '60']);

/** File tools. They never contact Pro Tools and need no session, permission or transport state. */
export const offlineToolDefinitions = [
  { name: 'qc_audio_files', description: 'Measure delivery audio files without Pro Tools: integrated loudness (LUFS), true peak, loudness range, sample peak, DC offset, silence at the start, end and inside, plus format and Broadcast Wave timestamp. Checks them against a preset (ebu_r128, atsc_a85, netflix) or explicit targets and returns pass/warn/fail per file with reasons. Source files are only read. Needs ffmpeg for analysis:"full"; analysis:"metadata" reads headers only and is instant. Loudness is programme-gated and measured per file.',
    schema: z.strictObject({ paths: z.array(absolute).min(1).max(100).describe('Absolute files or folders.'), recursive: z.boolean().optional(), analysis: z.enum(['full', 'metadata']).optional(), max_files: z.number().int().min(1).max(500).optional(),
      spec: z.strictObject({ preset: z.enum(Object.keys(QC_PRESETS) as [string, ...string[]]).optional(), integrated_lufs_target: z.number().optional(), integrated_lufs_tolerance: z.number().min(0).optional(),
        true_peak_max_dbtp: z.number().optional(), sample_rate: z.number().int().optional(), bit_depth: z.number().int().optional(), channels: z.number().int().optional(),
        expect_same_length: z.boolean().optional(), frame_rate: frameRate.optional() }).optional(),
      report_path: absolute.optional().describe('Absolute .md path for a report; a .json twin is written beside it. Existing files are never overwritten.') }) },
  { name: 'parse_edl', description: 'Read a CMX3600 EDL file into events with reel, track, transition, source and record timecodes, frame counts, clip name and source file. frame_rate is required because an EDL does not state it. Reads the file only.',
    schema: z.strictObject({ path: absolute, frame_rate: frameRate, offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(1000).optional() }) },
  { name: 'compare_edl', description: 'Compare an old and a new CMX3600 EDL of the same programme and return a conform change list: regions that stay, regions that move (old and new position, offset), ranges removed and new material, in frames, timecode and optionally samples. Uses picture events by default. Nothing is edited; apply the list separately and verify it.',
    schema: z.strictObject({ old_path: absolute, new_path: absolute, frame_rate: frameRate, track: z.string().max(8).optional(), sample_rate: z.number().int().optional() }) },
  { name: 'delivery_manifest', description: 'List a delivery folder with size, checksum and WAV format for every file, and check it against a file-name pattern and/or an expected list of names (missing, unexpected, duplicates). Reads files only; optionally writes a JSON manifest that never overwrites an existing file.',
    schema: z.strictObject({ folder: absolute, recursive: z.boolean().optional(), name_pattern: z.string().max(300).optional(), expected_names: z.array(z.string().min(1)).max(2000).optional(),
      checksum: z.enum(['sha256', 'md5', 'none']).optional(), manifest_path: absolute.optional(), max_files: z.number().int().min(1).max(2000).optional() }) },
  { name: 'inspect_automation_curve_file', description: 'Validate a local automation-curve.v1 JSON file and report its source, precision, track, control, point count, sample and value ranges, and segment statistics. Reads the file only; no Pro Tools connection or permission required.',
    schema: z.strictObject({ file_path: absolute.describe('Absolute path to the local .json curve file.') }) },
  { name: 'read_transcripts', description: 'Read the speech-to-text cache of a Pro Tools session (AnalysisData.ptadb in the session folder) without Pro Tools: per media file the recognised text, languages and word count, or with query every place a word or phrase is spoken with its position in the media file. A saved cache, not live state; positions are samples from the start of the media file, not the timeline. Reads the file only.',
    schema: z.strictObject({ file_path: absolute.describe('Absolute path to AnalysisData.ptadb.'), query: z.string().min(1).max(256).optional().describe('Word or phrase to find. Ignores case, full/half width and line breaks; matches across word boundaries.'),
      media: z.string().min(1).max(512).optional().describe('Only media files whose name contains this text.'), include_words: z.boolean().optional().describe('Add every word with start_sample, duration_ms, score, phrase, language and label. Large; combine with media or a small limit.'),
      context_words: z.number().int().min(0).max(50).optional().describe('Words of context around each match; default 6.'), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(200).optional().describe('Media files per call; default 20.') }) },
  { name: 'read_waveform_cache', description: 'Read the waveform overview cache of a Pro Tools session (WaveCache.wfm in the session folder) without Pro Tools. Without a selector it lists the cached media files; with index, media_id or filename it returns that file\'s peak envelope per channel (highest and lowest sample per value, 16-bit scale) for a sample range, reduced to max_bins values, and with active_above_dbfs the ranges that contain signal. A saved cache of peaks, not the audio and not live state. Reads the file only.',
    schema: z.strictObject({ file_path: absolute.describe('Absolute path to WaveCache.wfm.'), index: z.number().int().min(0).optional().describe('Entry index from the list.'), media_id: z.string().regex(/^[0-9a-fA-F]{32}$/).optional(), filename: z.string().min(1).max(1024).optional().describe('Exact media file name; fails if several media share it.'),
      query: z.string().max(256).optional().describe('List only: file names containing this text.'), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(500).optional().describe('List only: entries per call; default 50.'),
      channels: z.array(z.number().int().min(1).max(64)).min(1).max(64).optional().describe('Channel numbers starting at 1; default all.'), start_sample: z.number().int().min(0).optional(), end_sample: z.number().int().min(1).optional(),
      max_bins: z.number().int().min(1).max(4000).optional().describe('Most values per channel; default 400.'), active_above_dbfs: z.number().min(-90).max(0).optional().describe('Also return the sample ranges whose peak reaches this level, e.g. -50.'),
      min_gap_samples: z.number().int().min(0).optional().describe('Join active ranges separated by no more than this many samples.') }) },
  { name: 'inspect_session_file', description: 'Read a saved Pro Tools session file (.ptx, including copies in Session File Backups) without opening it in Pro Tools: summary counts, sample rate and bit depth, tracks with kind, folder nesting and the same id get_track_list reports, timeline placements (clip, track, position, length, source offset), the clip list, media files, memory locations and I/O and plug-in names. It shows the file as last saved, never unsaved edits. Automation, plug-in settings, sends, clip gain, tempo and meter are not decoded. Reads the file only.',
    schema: z.strictObject({ file_path: absolute.describe('Absolute path to a .ptx file.'), section: z.enum(SESSION_FILE_SECTIONS).optional().describe('Default summary. One section per call.'),
      query: z.string().max(256).optional().describe('Rows whose name contains this text (clip name for placements).'), track: z.string().min(1).max(512).optional().describe('placements only: exact track name.'),
      start_sample: z.number().int().min(0).optional().describe('placements only: keep those ending after this sample.'), end_sample: z.number().int().min(0).optional().describe('placements only: keep those starting before this sample.'),
      include_fades: z.boolean().optional().describe('placements only: also list fades, which are stored as separate entries.'), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(1000).optional().describe('Rows per call; default 100.') }) },
  { name: 'compare_session_files', description: 'Compare two saved Pro Tools session files (.ptx), for example a backup against the current file, without Pro Tools: tracks added, removed, renamed, re-nested or reordered (matched by track id), clips placed, removed or moved on the timeline per track, clip-list and media changes, memory locations added, removed or changed, and I/O and plug-in names. A structural comparison of saved files: it does not show unsaved edits or which action caused a difference, and it does not compare automation, plug-in settings, clip gain or tempo. Reads both files only.',
    schema: z.strictObject({ old_path: absolute, new_path: absolute, sections: z.array(z.enum(SESSION_COMPARE_SECTIONS)).min(1).max(SESSION_COMPARE_SECTIONS.length).optional().describe('Default all.'),
      limit: z.number().int().min(1).max(1000).optional().describe('Most rows per list; default 100. Totals are always exact.') }) },
  { name: 'list_session_backups', description: 'List the saved files of a Pro Tools session without Pro Tools: the session file and every copy in its Session File Backups folder with size and modification time, newest first. With summarize each file is decoded so its track, clip, placement and marker counts show where the session changed between saves. Feed two of the paths to compare_session_files. Reads files only.',
    schema: z.strictObject({ session_path: absolute.describe('Absolute path to the session .ptx file.'), summarize: z.boolean().optional().describe('Decode each listed file and add its counts; about 30 ms per file.'), limit: z.number().int().min(1).max(200).optional().describe('Most backups to list; default 30.') }) },
] as const;

export async function executeOfflineTool(name: string, args: Row, signal?: AbortSignal): Promise<Row> {
  signal?.throwIfAborted();
  switch (name) {
    case 'qc_audio_files': return qcAudioFiles(args, undefined, undefined, signal);
    case 'parse_edl': return parseEdlFile(args, signal);
    case 'compare_edl': return compareEdlFiles(args, signal);
    case 'delivery_manifest': return deliveryManifest(args, signal);
    case 'inspect_automation_curve_file': return inspectAutomationCurveFile(args.file_path as string);
    case 'read_transcripts': return readTranscripts(args, signal);
    case 'read_waveform_cache': return readWaveformCache(args, signal);
    case 'inspect_session_file': return inspectSessionFile(args, signal);
    case 'compare_session_files': return compareSessionFiles(args, signal);
    case 'list_session_backups': return listSessionBackups(args, signal);
    default: throw new Error(`Unknown offline tool: ${name}`);
  }
}
