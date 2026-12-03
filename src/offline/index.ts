import { z } from 'zod';
import { compareEdlFiles, parseEdlFile } from './edl.js';
import { deliveryManifest } from './manifest.js';
import { QC_PRESETS, qcAudioFiles } from './qc.js';
import { inspectAutomationCurveFile } from '../automation-curve-file.js';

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
] as const;

export async function executeOfflineTool(name: string, args: Row, signal?: AbortSignal): Promise<Row> {
  signal?.throwIfAborted();
  switch (name) {
    case 'qc_audio_files': return qcAudioFiles(args, undefined, undefined, signal);
    case 'parse_edl': return parseEdlFile(args, signal);
    case 'compare_edl': return compareEdlFiles(args, signal);
    case 'delivery_manifest': return deliveryManifest(args, signal);
    case 'inspect_automation_curve_file': return inspectAutomationCurveFile(args.file_path as string);
    default: throw new Error(`Unknown offline tool: ${name}`);
  }
}
