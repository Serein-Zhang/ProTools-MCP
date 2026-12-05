import type { PtslGateway } from '../ptsl.js';
import { parseTimelineExport, type TimelineExport } from '../lib/timeline.js';
import { indexSources, matchExportedTracks, sessionReportSections, sessionReportSummary, sessionTextRequest, sourceForClip } from './session-report.js';

type Row = Record<string, unknown>;
type CommandName = Parameters<PtslGateway['request']>[0];
export interface InspectionPage { rows: Row[]; complete: boolean; total: number | null }

export interface InspectionContext {
  readonly sessionName: string;
  request(command: CommandName, body?: Row): Promise<Row>;
  collect(command: 'GetTrackList' | 'GetMemoryLocations' | 'GetClipList', key: string): Promise<InspectionPage>;
  timeBase(): Promise<{ timecode(samples: unknown): string | null; note?: string }>;
  paginate(page: InspectionPage, args: Row, key: string, decorate?: (row: Row) => Row): Row;
}

const rec = (v: unknown): Row => typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Row : {};
function str(v: unknown, label: string, allowEmpty = false): string {
  if (typeof v !== 'string' || (!allowEmpty && !v.trim()) || v.includes('\0')) throw new Error(`Invalid ${label}`);
  return v;
}

export function fieldList(fields: unknown): string[] | undefined {
  if (fields !== undefined && (!Array.isArray(fields) || !fields.length || fields.length > 32 || fields.some(f => typeof f !== 'string' || !f || f.length > 64))) {
    throw new Error('fields must be 1–32 field names');
  }
  return fields as string[] | undefined;
}

/** A field is a top-level key, a dotted path ("track_attributes.is_muted", "host_counts.audio_tracks"),
 * or a bare track attribute name ("is_muted") looked up inside track_attributes. */
export function pickField(row: Row, field: string): { found: boolean; value?: unknown } {
  if (Object.hasOwn(row, field)) return { found: true, value: row[field] };
  if (field.includes('.')) {
    let value: unknown = row;
    for (const part of field.split('.')) {
      if (value === null || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, part)) return { found: false };
      value = (value as Row)[part];
    }
    return { found: true, value };
  }
  const attributes = rec(row.track_attributes);
  return Object.hasOwn(attributes, field) ? { found: true, value: attributes[field] } : { found: false };
}

export class InspectionTools {
  constructor(private readonly context: InspectionContext) {}

  async sessionText(withLists: boolean): Promise<TimelineExport> {
    const body = await this.context.request('ExportSessionInfoAsText', sessionTextRequest(withLists));
    const parsed = parseTimelineExport(str(body.session_info, 'session text export'));
    if (parsed.session_name !== this.context.sessionName) throw new Error('Timeline export belongs to a different session');
    return parsed;
  }

  sampleBound(value: unknown, label: string): bigint | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)$/.test(value) || value.length > 19) throw new Error(`Invalid ${label}; use a non-negative integer sample string`);
    return BigInt(value);
  }

  /** Public substitute for the private playlist-element query: placements parsed from a fresh text export. */
  async timelineClips(args: Row): Promise<Row> {
    const withSources = args.include_sources === true;
    const parsed = await this.sessionText(withSources);
    const live = matchExportedTracks(parsed.tracks.map(t => t.name), (await this.context.collect('GetTrackList', 'track_list')).rows);
    const trackName = args.track_name === undefined ? undefined : str(args.track_name, 'track_name');
    if (args.track_id !== undefined && args.track_ids !== undefined) throw new Error('Give either track_id or track_ids, not both');
    if (args.track_ids !== undefined && (!Array.isArray(args.track_ids) || !args.track_ids.length || args.track_ids.length > 256)) throw new Error('track_ids must list 1–256 track IDs');
    const trackIds = args.track_ids !== undefined ? new Set((args.track_ids as unknown[]).map(v => str(v, 'track_ids')))
      : args.track_id === undefined ? undefined : new Set([str(args.track_id, 'track_id')]);
    const from = this.sampleBound(args.range_start_sample, 'range_start_sample'), to = this.sampleBound(args.range_end_sample, 'range_end_sample');
    if (from !== undefined && to !== undefined && to <= from) throw new Error('range_end_sample must be greater than range_start_sample');
    const index = withSources ? indexSources(parsed) : undefined;
    const rows = parsed.clips.filter(c => {
      const track = live.get(c.track_name);
      return (trackName === undefined || c.track_name === trackName || track?.name === trackName) &&
        (trackIds === undefined || trackIds.has(String(track?.id))) &&
        (args.include_fades !== false || c.kind === 'clip') &&
        (to === undefined || BigInt(c.start_sample) < to) && (from === undefined || BigInt(c.end_sample) > from);
    }).map(c => {
      const track = live.get(c.track_name);
      return { ...c, track_id: track?.id ?? null, ...(index ? sourceForClip(c, index) : {}) };
    });
    const time = await this.context.timeBase();
    return { ...this.context.paginate({ rows, total: rows.length, complete: true }, args, 'clips',
      row => ({ ...row, start_timecode: time.timecode(row.start_sample), end_timecode: time.timecode(row.end_sample) })),
      ...(time.note ? { timecode_note: time.note } : {}),
      time_unit: 'samples_from_session_start', sample_rate: parsed.sample_rate, session_start_time: parsed.session_start_time,
      timecode_format: parsed.timecode_format, exported_track_count: parsed.track_count, export_language: parsed.locale,
      unresolved_track_labels: [...live].filter(([, track]) => track === null).map(([label]) => label),
      includes_fade_events: args.include_fades !== false,
      scope: 'audio-track playlists in a fresh session text export; multichannel tracks list one row per channel; excludes unused clip-list media, MIDI and clip gain' };
  }

  /** Session data that PTSL exposes through no public query: per-track inserts, clip-to-file mapping and offline media. */
  async sessionReport(args: Row): Promise<Row> {
    const section = args.section === undefined ? 'summary' : str(args.section, 'section');
    if (!(sessionReportSections as readonly string[]).includes(section)) throw new Error(`Unknown session report section: ${section}`);
    const parsed = await this.sessionText(true);
    const base = { section, export_language: parsed.locale, scope: 'fresh session text export; audio tracks only' };
    if (section === 'summary') {
      const summary = sessionReportSummary(parsed), fields = fieldList(args.fields);
      if (!fields) return { ...base, ...summary };
      const unknown = fields.filter(field => !pickField(summary, field).found);
      return { ...base, ...Object.fromEntries(fields.flatMap(field => { const hit = pickField(summary, field); return hit.found ? [[field, hit.value]] : []; })),
        ...(unknown.length ? { unknown_fields: unknown } : {}) };
    }
    let rows: Row[];
    if (section === 'tracks') {
      const live = matchExportedTracks(parsed.tracks.map(t => t.name), (await this.context.collect('GetTrackList', 'track_list')).rows);
      rows = parsed.tracks.map(t => ({ ...t, track_id: live.get(t.name)?.id ?? null, track_type: live.get(t.name)?.type ?? null, track_format: live.get(t.name)?.format ?? null }));
    } else rows = (section === 'plugins' ? parsed.plugins : section === 'files' ? parsed.files : parsed.clip_sources).map(row => ({ ...row }));
    return { ...base, ...this.context.paginate({ rows, total: rows.length, complete: true }, args, section) };
  }
}
