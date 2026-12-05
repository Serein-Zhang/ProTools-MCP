import type { SessionClipSource, SessionFile, TimelineClip, TimelineExport } from '../lib/timeline.js';

type Row = Record<string, unknown>;
export const sessionReportSections = ['summary', 'tracks', 'plugins', 'files', 'clip_sources'] as const;
export type SessionReportSection = typeof sessionReportSections[number];

/** Request body for a string-only session text export. It writes no file and changes no session state. */
export function sessionTextRequest(withLists: boolean): Row {
  return { include_file_list: withLists, include_clip_list: withLists, include_markers: false, include_plugin_list: withLists,
    include_track_edls: true, show_sub_frames: false, include_user_timestamps: true,
    track_list_type: 'TListType_AllTracks', fade_handling_type: 'FHType_ShowCrossfades',
    output_type: 'ESIOType_String', text_as_file_format: 'TFFormat_UTF8', location_type: 'TLType_Samples' };
}

/**
 * Map exported track labels to live track rows. A multichannel track is exported as
 * "<name> (<localized format>)", so a label resolves either by exact name or by that
 * suffix form on a non-mono track. Anything not uniquely resolved maps to null.
 */
export function matchExportedTracks(labels: readonly string[], tracks: readonly Row[]): Map<string, Row | null> {
  const exact = new Map<string, Row | null>(), multichannel = new Map<string, Row | null>();
  for (const track of tracks) {
    if (typeof track.name !== 'string') continue;
    exact.set(track.name, exact.has(track.name) ? null : track);
    const format = track.format;
    const isMultichannel = typeof format === 'number' ? format > 1 && format !== 35
      : typeof format === 'string' && /^(?:TF|TFormat)_/.test(format) && !/_(?:Mono|None|Unknown)$/.test(format);
    if (isMultichannel) multichannel.set(track.name, multichannel.has(track.name) ? null : track);
  }

  const result = new Map<string, Row | null>();
  const matchedLabels = new Map<Row, string>();
  for (const label of labels) {
    let candidate = exact.get(label);
    if (label.endsWith(')')) {
      for (let suffix = label.indexOf(' ('); suffix !== -1; suffix = label.indexOf(' (', suffix + 2)) {
        const match = multichannel.get(label.slice(0, suffix));
        if (match !== undefined) candidate = candidate === undefined ? match : null;
      }
    }
    if (candidate) {
      const other = matchedLabels.get(candidate);
      if (other !== undefined) { result.set(other, null); candidate = null; }
      else matchedLabels.set(candidate, label);
    }
    result.set(label, candidate ?? null);
  }
  return result;
}

interface SourceIndex { clips: Map<string, SessionClipSource[]>; files: Map<string, SessionFile[]> }
function groupByName<T extends { name: string }>(rows: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(row.name);
    if (group) group.push(row);
    else groups.set(row.name, [row]);
  }
  return groups;
}

export function indexSources(report: Pick<TimelineExport, 'clip_sources' | 'files'>): SourceIndex {
  return { clips: groupByName(report.clip_sources), files: groupByName(report.files) };
}

/** Clip and file names are not unique keys. A name shared by several entries is reported as ambiguous, never picked. */
export function sourceForClip(clip: TimelineClip, index: SourceIndex): Row {
  if (clip.kind === 'fade') return {};
  const matches = index.clips.get(clip.name) ?? [];
  if (matches.length !== 1) return { source: null, source_match: matches.length ? 'ambiguous_clip_name' : 'not_in_clip_list' };
  const source = matches[0]!, files = index.files.get(source.source_file) ?? [];
  return { source: { file: source.source_file, channel: source.source_channel, online: source.online,
    location: files.length === 1 ? files[0]!.location : null },
    source_match: files.length === 1 ? 'unique' : files.length ? 'ambiguous_file_name' : 'file_not_listed' };
}

export function sessionReportSummary(report: TimelineExport): Row {
  const offlineFiles = report.files.filter(f => !f.online), offlineClips = report.clip_sources.filter(c => !c.online);
  const realClips = report.clips.filter(c => c.kind === 'clip');
  return {
    session_name: report.session_name, sample_rate: report.sample_rate, bit_depth: report.bit_depth,
    session_start_time: report.session_start_time, timecode_format: report.timecode_format, export_language: report.locale,
    host_counts: { audio_tracks: report.audio_track_count, audio_clips: report.audio_clip_count, audio_files: report.audio_file_count },
    parsed_counts: { exported_tracks: report.tracks.length, timeline_clip_rows: realClips.length,
      timeline_fade_rows: report.clips.length - realClips.length, muted_clip_rows: realClips.filter(c => c.muted === true).length,
      files_online: report.files.length - offlineFiles.length, files_offline: offlineFiles.length,
      clip_list_online: report.clip_sources.length - offlineClips.length, clip_list_offline: offlineClips.length,
      plugin_types: report.plugins.length },
    offline_files: offlineFiles.slice(0, 100), offline_files_truncated: offlineFiles.length > 100,
    offline_clips: offlineClips.slice(0, 100), offline_clips_truncated: offlineClips.length > 100,
    tracks_with_inserts: report.tracks.filter(t => t.plugins?.length).length,
  };
}
