import path from 'node:path';
import { readdir, stat } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { normalizeTaskStatus, PtslCommandError, type PtslGateway, type PtslResult } from './ptsl.js';
import { COMMANDS } from './commands.js';
import type { PtslCatalog } from './catalog.js';
import { commandPolicy, type Permission } from './policy.js';
import { parseTimelineExport, type TimelineExport } from './timeline.js';
import { indexSources, matchExportedTracks, sessionReportSections, sessionReportSummary, sessionTextRequest, sourceForClip } from './session-report.js';
import { frameRate, parseTimecode, sampleRate, samplesToTimecode, timecodeToSamples } from './timecode.js';
import { TrackTools } from './track-tools.js';
import { SettingsTools, settingsToolNames } from './settings-tools.js';
import { EditTools, explicit } from './edit-tools.js';
import { CAPABILITY_FAMILIES, getCapabilityForCommand } from './capabilities.js';
import { workflowCommand } from './workflows.js';
import { readWavInfo } from './offline/wav.js';
import { paceActivationRunning, sessionFiles, sessionWrites, systemHost, type HostProbe } from './host-probe.js';
import { importAudioNotes, importAudioProblems, importSessionProblems, trackDataPresets, TRACK_DATA_PRESET_HELP } from './import-preflight.js';
import { uiToolNames, type UiTools } from './ui-tools.js';
import { huiToolNames, type HuiTools } from './hui-tools.js';

export type { Permission } from './policy.js';
export type CatalogAccess = Pick<PtslCatalog, 'search' | 'describe' | 'describeType' | 'validateRequest' | 'getCommand'>;
export interface ServiceOptions { permissions?: Permission[]; expectedSessionPath?: string; catalog?: CatalogAccess; ui?: UiTools; hui?: HuiTools; host?: HostProbe }
type Row = Record<string, unknown>;
type CommandName = Parameters<PtslGateway['request']>[0];
interface Identity { name: string; path: string }
interface Page { rows: Row[]; complete: boolean; total: number | null }
const permissionFor: Record<string, Permission> = {
  set_timeline_selection: 'navigation', create_marker: 'markers', edit_marker: 'markers',
  delete_marker: 'markers', play: 'transport', stop: 'transport',
  rename_track: 'tracks',
  create_tracks: 'tracks', delete_tracks: 'tracks', set_track_outputs: 'routing', clear_track_outputs: 'routing',
  set_editor_settings: 'navigation', set_session_settings: 'session',
  select_tracks: 'navigation', set_timeline_range: 'navigation', rename_clip: 'editing', edit_timeline: 'editing', spot_clips: 'editing',
};
const trackStates = {
  mute: { command: 'SetTrackMuteState', attribute: 'is_muted', permission: 'mix' },
  hidden: { command: 'SetTrackHiddenState', attribute: 'is_hidden', permission: 'navigation' },
  inactive: { command: 'SetTrackInactiveState', attribute: 'is_inactive', permission: 'tracks' },
  solo: { command: 'SetTrackSoloState', attribute: 'is_soloed', permission: 'mix' },
  solo_safe: { command: 'SetTrackSoloSafeState', attribute: 'is_soloed_safe', permission: 'mix' },
  record_enabled: { command: 'SetTrackRecordEnableState', attribute: 'is_record_enabled', permission: 'recording' },
  record_safe: { command: 'SetTrackRecordSafeEnableState', attribute: 'is_record_enabled_safe', permission: 'recording' },
  input_monitor: { command: 'SetTrackInputMonitorState', attribute: 'is_input_monitoring_on', permission: 'recording' },
  smart_dsp: { command: 'SetTrackSmartDspState', attribute: 'is_smart_dsp_on', permission: 'tracks' },
  dsp_safe: { command: 'SetTrackDSPModeSafeState', attribute: 'is_smart_dsp_on_safe', permission: 'tracks' },
  frozen: { command: 'SetTrackFrozenState', attribute: 'is_frozen', permission: 'tracks' },
  online: { command: 'SetTrackOnlineState', attribute: 'is_online', permission: 'tracks' },
  open: { command: 'SetTrackOpenState', attribute: 'is_open', permission: 'navigation' },
} as const;
const MAIN_MARKER_RULER_NAMES = new Set(['Markers', '标记点']);
const timeTypes = { samples: 'TLType_Samples', ticks: 'TLType_Ticks', frames: 'TLType_Frames', min_secs: 'TLType_MinSecs',
  timecode: 'TLType_TimeCode', bars_beats: 'TLType_BarsBeats', feet_frames: 'TLType_FeetFrames', seconds: 'TLType_Seconds' } as const;
const tools = new Set(['get_session_info', 'get_track_list', 'get_timeline_clips', 'get_session_report', 'get_timeline_selection',
  'get_markers', 'get_transport_state', 'get_clip_list', 'convert_time', 'get_task_status', 'set_track_state',
  'get_capabilities', 'get_track_outputs', 'get_signal_paths', 'set_track_properties', 'get_edit_selection',
  'session_command', 'media_command', 'history_command', ...settingsToolNames,
  'list_commands', 'describe_command', 'execute_command', ...uiToolNames, ...huiToolNames, ...Object.keys(permissionFor)]);
const rec = (v: unknown): Row => typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Row : {};
/** Lists files an export or bounce wrote: names starting with file_name in location_info.directory,
 * modified since the command started, with WAV format and duration when the header is readable. */
async function exportedFiles(params: Row, startedAt: number): Promise<Row> {
  const directory = rec(params.location_info).directory, prefix = params.file_name;
  if (typeof directory !== 'string' || !directory || typeof prefix !== 'string' || !prefix) {
    return { checked: false, reason: 'params.location_info.directory and params.file_name are needed to find the output; inspect the destination yourself.' };
  }
  let names: string[];
  try { names = await readdir(directory); }
  catch (error) { return { checked: false, directory, reason: `Destination folder could not be listed: ${error instanceof Error ? error.message : String(error)}` }; }
  const files: Row[] = [];
  for (const name of names.filter(n => n.startsWith(prefix)).sort()) {
    const file = path.join(directory, name), info = await stat(file).catch(() => null);
    if (!info?.isFile() || info.mtimeMs < startedAt - 5000) continue;
    let audio: Row | null = null;
    if (/\.(wav|bwf)$/i.test(name)) {
      try { const wav = await readWavInfo(file); audio = { channels: wav.channels, sample_rate: wav.sample_rate, bit_depth: wav.bit_depth, duration_seconds: wav.duration_seconds }; }
      catch (error) { audio = { error: error instanceof Error ? error.message : String(error) }; }
    }
    files.push({ name, bytes: info.size, ...(audio ? { audio } : {}) });
  }
  return { checked: true, directory, file_name_prefix: prefix, files,
    note: files.length ? 'Files written since the command started. Compare channels and duration with what you exported; nothing was listened to.' : 'No new file starting with file_name was found in the destination folder.' };
}
function fieldList(fields: unknown): string[] | undefined {
  if (fields !== undefined && (!Array.isArray(fields) || !fields.length || fields.length > 32 || fields.some(f => typeof f !== 'string' || !f || f.length > 64))) {
    throw new Error('fields must be 1–32 field names');
  }
  return fields as string[] | undefined;
}
/** A field is a top-level key, a dotted path ("track_attributes.is_muted", "host_counts.audio_tracks"),
 * or a bare track attribute name ("is_muted") looked up inside track_attributes. */
function pickField(row: Row, field: string): { found: boolean; value?: unknown } {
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
function str(v: unknown, label: string, allowEmpty = false): string {
  if (typeof v !== 'string' || (!allowEmpty && !v.trim()) || v.includes('\0')) throw new Error(`Invalid ${label}`);
  return v;
}
function int(v: unknown, fallback: number, min: number, max: number, label: string): number {
  const n = v === undefined ? fallback : v;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < min || n > max) throw new Error(`Invalid ${label}`);
  return n;
}
function same(a: Identity, b: Identity): boolean { return a.name === b.name && a.path === b.path; }
/** macOS hands back paths in either Unicode normalization; a Chinese session name must still compare equal. */
function samePath(a: string, b: string): boolean { return a.normalize('NFC') === b.normalize('NFC'); }
function validPath(v: unknown): string {
  const p = str(v, 'expected_session_path');
  if (!path.isAbsolute(p) || path.normalize(p) !== p || !p.toLowerCase().endsWith('.ptx')) throw new Error('Session path must be an exact absolute .ptx path');
  return p;
}

/** One queue per server: a request cannot interleave its guard, action and readback with another tool. */
export class ProToolsService {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly permissions: Set<Permission>;
  private readonly configuredPath?: string;
  private readonly catalog?: CatalogAccess;
  private readonly ui?: UiTools;
  private readonly hui?: HuiTools;
  private warnings: unknown[] = [];
  private lastIdentity?: Identity;
  private pendingWrite?: { command: string; taskId?: string; openPath?: string };
  private readonly host: HostProbe;

  constructor(private readonly gateway: PtslGateway, options: ServiceOptions = {}) {
    this.permissions = new Set(options.permissions ?? []);
    this.ui = options.ui;
    this.hui = options.hui;
    this.configuredPath = options.expectedSessionPath === undefined ? undefined : validPath(options.expectedSessionPath);
    this.catalog = options.catalog;
    this.host = options.host ?? systemHost;
  }

  execute(toolName: string, args: Row = {}): Promise<Row> {
    const result = this.queue.then(async () => {
      this.lastIdentity = undefined;
      try { return await this.run(toolName, args); }
      catch (error) {
        // A caller holding a stale path can correct it from the failure itself, without another read.
        const seen = this.lastIdentity as Identity | undefined;
        if (error instanceof Error && seen) Object.assign(error, { currentSession: { name: seen.name, path: seen.path } });
        const opening = this.pendingWrite?.openPath;
        if (error instanceof Error && opening && /deadline exceeded/.test(error.message)) {
          error.message += ` Pro Tools is probably still opening ${opening} (or waiting on a dialog); PTSL does not answer until it finishes. Call get_session_info again later.`;
        }
        throw error;
      }
    });
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async request(command: CommandName, body: Row = {}): Promise<Row> {
    const write = COMMANDS[command].effect !== 'read';
    if (write) this.assertNoPendingWrite();
    try {
      const result: PtslResult = await this.gateway.request(command, body);
      this.warnings.push(...result.warnings);
      return result.body;
    } catch (error) {
      this.rememberPendingWrite(error, write, command);
      throw error;
    }
  }

  private rememberPendingWrite(error: unknown, write: boolean, command: string): void {
    if (!write || !(error instanceof PtslCommandError) || error.command.replace(/^CId_/, '') !== command.replace(/^CId_/, '')) return;
    // A malformed body must not hide an explicitly running envelope status.
    // Registration failures are a different command, before the write is sent.
    const status = normalizeTaskStatus(error.header.status);
    if (['pending', 'waiting_for_user_input'].includes(error.outcome) || status !== undefined && [0, 1, 2, 5].includes(status)) {
      this.pendingWrite = { command: error.command, taskId: error.taskId };
    }
  }

  private assertNoPendingWrite(): void {
    if (!this.pendingWrite) return;
    const { command, taskId, openPath } = this.pendingWrite;
    if (openPath) throw new Error(`Mutations blocked: Pro Tools may still be opening ${openPath}. Call get_session_info; it lifts this block once that session is open or the open has clearly ended. Do not send open again.`);
    throw new Error(`Mutations blocked: ${command} is still pending or waiting for user input. ${taskId ? `Query task_id ${taskId} with get_task_status; do not resubmit the original command.` : 'No task_id was returned. Inspect Pro Tools; this process remains blocked until restart.'}`);
  }

  private async identity(): Promise<Identity> {
    const name = str((await this.request('GetSessionName')).session_name, 'open session name');
    const response = await this.request('GetSessionPath');
    const p = rec(response.session_path).path ?? response.session_path;
    this.lastIdentity = { name, path: validPath(p) };
    return { ...this.lastIdentity };
  }

  private async assertIdentity(expected: Identity): Promise<void> {
    const current = await this.identity();
    if (!same(expected, current)) throw new Error('Session changed during the operation; discard this result and inspect the current session');
  }

  private async run(toolName: string, args: Row): Promise<Row> {
    if (!tools.has(toolName)) throw new Error(`Unknown tool: ${toolName}`);
    this.warnings = [];
    if (toolName === 'list_commands' || toolName === 'describe_command') return this.discover(toolName, args);
    if (toolName === 'execute_command') return this.executeCommand(args);
    if (['session_command', 'media_command', 'history_command'].includes(toolName)) return this.workflow(toolName, args);
    if (toolName === 'get_capabilities') {
      const query = args.query === undefined ? '' : str(args.query, 'query', true).toLowerCase();
      const families = CAPABILITY_FAMILIES.filter(f => JSON.stringify(f).toLowerCase().includes(query));
      return { families: families.map(f => ({ ...f, commands: [...f.reads, ...f.writes, ...f.deletes].map(getCapabilityForCommand) })),
        note: 'Read functions remain read-only. Related write/delete commands are distinct operations; metadata never grants host entitlement.' };
    }
    if (toolName === 'get_task_status') return this.getTaskStatus(args);
    const ui = (uiToolNames as readonly string[]).includes(toolName) ? this.requireUi() : undefined;
    // UI state and the permission prompt do not depend on PTSL or an open session.
    if (ui && (toolName === 'ui_get_state' || toolName === 'ui_request_permission')) return { ...await ui.execute(toolName, args, this.uiContext()), warnings: this.warnings };
    const hui = (huiToolNames as readonly string[]).includes(toolName) ? this.requireHui() : undefined;
    if (hui && toolName === 'hui_get_state') return { ...await hui.execute(toolName, args, this.uiContext()), warnings: this.warnings };
    const permission = ui ? ui.permissionFor(toolName, args) : hui ? hui.permissionFor(toolName, args)
      : toolName === 'set_track_state' ? this.trackState(args.state).permission
      : toolName === 'set_track_properties' ? args.height !== undefined ? 'navigation' : 'tracks'
      : toolName === 'set_transport_modes' ? args.setting === 'record_mode' ? 'recording' : 'transport' : permissionFor[toolName];
    if (permission && !this.permissions.has(permission)) throw new Error(`Permission denied: ${permission}; server is read-only unless explicitly enabled`);
    if (args.activate_temporarily === true && !this.permissions.has('tracks')) throw new Error('Permission denied: tracks; activate_temporarily toggles the track active state');
    if (permission) this.assertNoPendingWrite();
    const expected = permission ? validPath(args.expected_session_path) : undefined;
    if (expected && this.configuredPath && expected !== this.configuredPath) throw new Error('Expected session does not match the server session restriction');
    let openReport: Row | undefined;
    if (toolName === 'get_session_info') {
      // With no session open this is still a valid answer (session: null), not an error.
      const current = await this.identityOrNone();
      openReport = await this.settlePendingOpen(current);
      if (current === null) {
        return { session: null, ptsl: await this.request('GetPTSLVersion'), host: await this.request('HostReadyCheck'), permissions: [...this.permissions],
          ...(openReport ? { pending_open: openReport } : {}), note: 'No session is open in Pro Tools.', warnings: this.warnings };
      }
    }
    const session = await this.identity();
    if (expected && session.path !== expected) throw new Error('Expected session does not match the currently open session');
    let result: Row;
    const context = {
      request: async (command: string, params: Row = {}) => {
        if (commandPolicy(command).permission !== 'read') await this.assertIdentity(session);
        return this.requestNative(command, params);
      },
      tracks: () => this.trackSnapshot(),
      clips: async () => { const p = await this.collect('GetClipList', 'clip_list'); if (!p.complete) throw new Error('Complete clip list required'); return p.rows; },
      assertIdentity: () => this.assertIdentity(session), requireStopped: () => this.requireStopped(),
    };
    switch (toolName) {
      case 'ui_invoke': case 'ui_adjust': result = await ui!.execute(toolName, args, this.uiContext(session)); break;
      case 'hui_set_fader': case 'hui_write_fader_ramp': case 'hui_strip_switch': case 'hui_bank': result = await hui!.execute(toolName, args, this.uiContext(session)); break;
      case 'create_tracks': case 'delete_tracks': case 'set_track_properties': case 'get_track_outputs': case 'set_track_outputs': case 'clear_track_outputs': case 'get_signal_paths':
        result = await new TrackTools(context).execute(toolName, args); break;
      case 'get_editor_settings': case 'set_editor_settings': case 'get_session_settings': case 'set_session_settings': case 'get_transport_modes': case 'set_transport_modes':
        result = await new SettingsTools(context).execute(toolName, args); break;
      case 'get_edit_selection': {
        const time = await this.timeBase();
        result = await new EditTools(context).execute(toolName, args);
        result = { ...result, in_timecode: time.timecode(result.in_sample), out_timecode: time.timecode(result.out_sample), ...(time.note ? { timecode_note: time.note } : {}) };
        break;
      }
      case 'select_tracks': case 'set_timeline_range': case 'rename_clip': case 'edit_timeline': case 'spot_clips':
        result = await new EditTools(context).execute(toolName, args); break;
      case 'get_session_info': {
        result = { ptsl: await this.request('GetPTSLVersion'), host: await this.request('HostReadyCheck'),
          sample_rate: (await this.request('GetSessionSampleRate')).sample_rate,
          timecode_rate: (await this.request('GetSessionTimeCodeRate')).current_setting,
          start_time: (await this.request('GetSessionStartTime')).session_start_time,
          length: (await this.request('GetSessionLength')).session_length,
          permissions: [...this.permissions], ...(openReport ? { pending_open: openReport } : {}),
          ...(args.context === false ? {} : { context: await this.sessionContext() }) };
        break;
      }
      case 'get_track_list': result = this.paginate(await this.collect('GetTrackList', 'track_list'), args, 'tracks'); break;
      case 'get_clip_list': result = { ...this.paginate(await this.collect('GetClipList', 'clip_list'), args, 'clips'), scope: 'session clip list, including unused clips; not timeline placement' }; break;
      case 'convert_time': result = await this.convertTime(args); break;
      case 'set_track_state': result = await this.setTrackState(session, args); break;
      case 'rename_track': result = await this.renameTrack(session, args); break;
      case 'get_markers': {
        const time = await this.timeBase();
        result = { ...this.paginate(await this.collect('GetMemoryLocations', 'memory_locations'), args, 'markers',
          row => ({ ...row, start_timecode: time.timecode(row.start_time), end_timecode: time.timecode(row.end_time) })),
          time_unit: 'samples_from_session_start', ...(time.note ? { timecode_note: time.note } : {}) };
        break;
      }
      case 'get_timeline_clips': result = await this.timelineClips(session, args); break;
      case 'get_session_report': result = await this.sessionReport(session, args); break;
      case 'get_timeline_selection': {
        const samples = await this.selection('TLType_Samples');
        result = { selection: await this.selection(), time_unit: 'timecode',
          samples: { in_sample: samples.in_time, out_sample: samples.out_time, play_start_sample: samples.play_start_marker_time,
            pre_roll_start_sample: samples.pre_roll_start_time, post_roll_stop_sample: samples.post_roll_stop_time } };
        break;
      }
      case 'get_transport_state': result = await this.transport(); break;
      case 'set_timeline_selection': {
        const bySample = args.start_sample !== undefined || args.end_sample !== undefined, byTimecode = args.start_time !== undefined || args.end_time !== undefined;
        if (bySample === byTimecode || (bySample ? args.start_sample === undefined : args.start_time === undefined)) {
          throw new Error('Give either start_time (with optional end_time) in timecode, or start_sample (with optional end_sample) in samples');
        }
        // The sample form is the exact-range writer: it keeps roll settings and needs stopped transport.
        result = bySample
          ? { ...await new EditTools(context).execute('set_timeline_range', { start_sample: args.start_sample, end_sample: args.end_sample ?? args.start_sample }), time_unit: 'samples_from_session_start' }
          : await this.setSelection(session, args);
        break;
      }
      case 'play': case 'stop': result = await this.setTransport(session, toolName === 'play'); break;
      case 'create_marker': case 'edit_marker': case 'delete_marker': result = await this.marker(session, toolName, args); break;
      default: throw new Error('Unreachable tool');
    }
    await this.assertIdentity(session);
    return { session, ...result, warnings: this.warnings };
  }

  private async sessionText(session: Identity, withLists: boolean): Promise<TimelineExport> {
    const body = await this.request('ExportSessionInfoAsText', sessionTextRequest(withLists));
    const parsed = parseTimelineExport(str(body.session_info, 'session text export'));
    if (parsed.session_name !== session.name) throw new Error('Timeline export belongs to a different session');
    return parsed;
  }

  private sampleBound(value: unknown, label: string): bigint | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)$/.test(value) || value.length > 19) throw new Error(`Invalid ${label}; use a non-negative integer sample string`);
    return BigInt(value);
  }

  /** Public substitute for the private playlist-element query: placements parsed from a fresh text export. */
  private async timelineClips(session: Identity, args: Row): Promise<Row> {
    const withSources = args.include_sources === true;
    const parsed = await this.sessionText(session, withSources);
    const live = matchExportedTracks(parsed.tracks.map(t => t.name), (await this.collect('GetTrackList', 'track_list')).rows);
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
    const time = await this.timeBase();
    return { ...this.paginate({ rows, total: rows.length, complete: true }, args, 'clips',
      row => ({ ...row, start_timecode: time.timecode(row.start_sample), end_timecode: time.timecode(row.end_sample) })),
      ...(time.note ? { timecode_note: time.note } : {}),
      time_unit: 'samples_from_session_start', sample_rate: parsed.sample_rate, session_start_time: parsed.session_start_time,
      timecode_format: parsed.timecode_format, exported_track_count: parsed.track_count, export_language: parsed.locale,
      unresolved_track_labels: [...live].filter(([, track]) => track === null).map(([label]) => label),
      includes_fade_events: args.include_fades !== false,
      scope: 'audio-track playlists in a fresh session text export; multichannel tracks list one row per channel; excludes unused clip-list media, MIDI and clip gain' };
  }

  /** Session data that PTSL exposes through no public query: per-track inserts, clip-to-file mapping and offline media. */
  private async sessionReport(session: Identity, args: Row): Promise<Row> {
    const section = args.section === undefined ? 'summary' : str(args.section, 'section');
    if (!(sessionReportSections as readonly string[]).includes(section)) throw new Error(`Unknown session report section: ${section}`);
    const parsed = await this.sessionText(session, true);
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
      const live = matchExportedTracks(parsed.tracks.map(t => t.name), (await this.collect('GetTrackList', 'track_list')).rows);
      rows = parsed.tracks.map(t => ({ ...t, track_id: live.get(t.name)?.id ?? null, track_type: live.get(t.name)?.type ?? null, track_format: live.get(t.name)?.format ?? null }));
    } else rows = (section === 'plugins' ? parsed.plugins : section === 'files' ? parsed.files : parsed.clip_sources).map(row => ({ ...row }));
    return { ...base, ...this.paginate({ rows, total: rows.length, complete: true }, args, section) };
  }

  private requireUi(): UiTools {
    if (!this.ui) throw new Error('The UI helper is not available. Build it with native/build.sh in the protools-mcp folder (macOS only), then restart the client.');
    return this.ui;
  }

  private requireHui(): HuiTools {
    if (!this.hui) throw new Error('The virtual HUI helper is not available. Build it with native/build.sh in the protools-mcp folder (macOS only), then restart the client.');
    return this.hui;
  }

  private uiContext(session?: Identity): { transport(): Promise<{ state: string; record_armed: boolean }>; assertIdentity(): Promise<void>; editSelection(): Promise<unknown> } {
    return { transport: async () => await this.transport() as { state: string; record_armed: boolean },
      assertIdentity: async () => { if (session) await this.assertIdentity(session); },
      editSelection: async () => {
        const selection = await this.requestNative('GetEditSelection', { location_type: 'TLType_Samples' });
        const tracks = await this.trackSnapshot();
        return { in: selection.in_time, out: selection.out_time,
          tracks: tracks.map(t => [t.id, rec(t.track_attributes).has_edit_selection, rec(t.track_attributes).is_selected]) };
      } };
  }

  private requireCatalog(): CatalogAccess {
    if (!this.catalog) throw new Error('Full PTSL command catalog is unavailable; configure a matching SDK descriptor or proto before using command discovery or execution');
    return this.catalog;
  }

  private async requestNative(name: string, body: Row = {}): Promise<Row> {
    const catalog = this.requireCatalog(), command = catalog.getCommand(name), policy = commandPolicy(command.name);
    if (policy.permission === 'blocked') throw new Error(`Command ${name} is blocked`);
    const params = catalog.validateRequest(command.name, body), write = policy.permission !== 'read';
    if (write && !this.permissions.has(policy.permission as Permission)) throw new Error(`Permission denied: ${policy.permission}`);
    if (write) this.assertNoPendingWrite();
    if (!this.gateway.requestKnownCommand) throw new Error('Catalog command transport unavailable');
    try {
      const result = await this.gateway.requestKnownCommand({ id: command.id, name: command.name, effect: policy.permission }, params);
      this.warnings.push(...result.warnings); return result.body;
    } catch (error) { this.rememberPendingWrite(error, write, command.name); throw error; }
  }

  private async workflow(tool: string, args: Row): Promise<Row> {
    const command = workflowCommand(tool, args.action), policy = commandPolicy(command);
    if (!this.permissions.has(policy.permission as Permission)) throw new Error(`Permission denied: ${policy.permission}`);
    this.assertNoPendingWrite();
    let params = args.params ?? {};
    if (tool === 'history_command') {
      params = { levels: int(args.levels, 1, 1, 100, 'levels') };
    }
    this.requireCatalog().validateRequest(command, params as Row);
    const opening = tool === 'session_command' && args.action === 'open';
    if (args.save_current !== undefined && (!opening || typeof args.save_current !== 'boolean')) throw new Error('save_current is a boolean for session_command open only');
    // Offline exports and bounces run as long as the material; PTSL answers only when they finish,
    // so they wait up to an hour by default instead of the 10 s used for every other command.
    // Opening a session blocks PTSL while it loads (30 s to minutes), so open waits up to 10 minutes.
    const long = tool === 'media_command' && (args.action === 'export_mix' || args.action === 'bounce_track');
    if (args.wait_seconds !== undefined && tool !== 'media_command' && !opening) throw new Error('wait_seconds applies to media_command and session_command open only');
    const waitSeconds = args.wait_seconds === undefined ? (long ? 3600 : opening ? 600 : undefined) : int(args.wait_seconds, 0, 10, 14400, 'wait_seconds');
    if (tool === 'media_command' && args.action === 'import_data') {
      const problems = await importSessionProblems(rec(params));
      if (problems.length) {
        const presets = await trackDataPresets();
        throw new Error(`Import of session data is incomplete; Pro Tools would report these one per attempt:\n- ${problems.join('\n- ')}\n${TRACK_DATA_PRESET_HELP}`
          + (presets.length ? `\nTrack data presets found: ${presets.join(', ')}` : '\nNo track data preset was found under ~/Documents/Pro Tools/Pro Tools Presets.'));
      }
      const audioProblems = importAudioProblems(rec(params));
      if (audioProblems.length) throw new Error(`Audio import is incomplete; nothing was sent:\n- ${audioProblems.join('\n- ')}`);
    }
    const importNotes = tool === 'media_command' && args.action === 'import_data' ? await importAudioNotes(rec(params)) : [];
    // Creation/opening can operate from an explicitly confirmed no-session state.
    if (args.expected_session_path !== null) { validPath(args.expected_session_path); await this.requireStopped(); }
    if (opening) return this.openSession(args, rec(params), waitSeconds! * 1000);
    const closing = tool === 'session_command' && args.action === 'close' && typeof args.expected_session_path === 'string';
    const filesBefore = closing ? await sessionFiles(args.expected_session_path as string) : undefined;
    const startedAt = Date.now();
    let result: Row;
    try { result = await this.executeCommand({ command, params, expected_session_path: args.expected_session_path }, waitSeconds === undefined ? undefined : waitSeconds * 1000); }
    catch (error) {
      if (long && error instanceof Error && /deadline exceeded/.test(error.message)) {
        error.message += ` Pro Tools may still be ${args.action === 'export_mix' ? 'exporting' : 'bouncing'} after the ${waitSeconds} s wait: watch its progress window and the destination folder, and pass a larger wait_seconds next time. Do not resubmit while it runs.`;
      }
      throw error;
    }
    return { ...result, action: args.action, workflow: tool, ...(importNotes.length ? { import_notes: importNotes } : {}), ...(long ? { output_check: await exportedFiles(rec(params), startedAt) } : {}),
      ...(filesBefore ? { disk_check: { ...sessionWrites(filesBefore, await sessionFiles(filesBefore.file)), note: 'file_modified compares the .ptx modification time before and after; ptx_written lists .ptx files created or rewritten beside it.' } } : {}) };
  }

  /**
   * Opening while a session is open makes Pro Tools save the current one without asking (and a backup
   * opened from Session File Backups gets a "Save As" that writes X.恢复.ptx). So the current session is
   * closed first, saved only with save_current:true, and what changed on disk is reported.
   * OpenSession blocks PTSL until loading ends; after a short first wait the open is confirmed by polling
   * the session path, and if it does not finish the PACE activation window and Pro Tools dialogs are reported.
   */
  private async openSession(args: Row, params: Row, waitMs: number): Promise<Row> {
    const target = params.session_path;
    if (typeof target !== 'string' || !path.isAbsolute(target) || !target.toLowerCase().endsWith('.ptx')) throw new Error('params.session_path must be the absolute path of the .ptx to open');
    if (this.configuredPath) throw new Error('No-session writes are disabled by the server fixed session restriction');
    if (!this.gateway.requestKnownCommand) throw new Error('This PTSL connection does not support validated catalog commands');
    const host = this.host, started = host.now(), saveCurrent = args.save_current === true;
    const before = await this.identityOrNone();
    if (args.expected_session_path === null && before !== null) throw new Error('expected_session_path:null requires no open session; a saved session is currently open');
    if (args.expected_session_path !== null && before === null) throw new Error('No session is open; pass expected_session_path:null to open one');
    if (before && before.path !== args.expected_session_path) throw new Error('Expected session does not match the currently open session');
    if (before && samePath(before.path, target)) throw new Error(`${target} is already open; nothing was sent`);
    let previous: Row | null = null;
    if (before) {
      const files = await sessionFiles(before.path);
      const closed = await this.executeCommand({ command: 'CloseSession', params: { save_on_close: saveCurrent }, expected_session_path: before.path });
      if (closed.session_after !== null) throw new Error(`CloseSession answered but a session is still open (${JSON.stringify(closed.session_after)}); nothing was opened`);
      previous = { ...before, closed: true, save_requested: saveCurrent, ...sessionWrites(files, await sessionFiles(before.path)) };
    }
    const closedNote = () => !previous ? '' : ` The previous session ${String(previous.path)} was closed${previous.file_modified === true ? ' and its file was rewritten' : previous.file_modified === false ? ' without writing its file' : ''}.`;
    const catalog = this.requireCatalog(), descriptor = catalog.getCommand('OpenSession'), body = catalog.validateRequest('OpenSession', params);
    let response: Row | null = null;
    try {
      const answer = await this.gateway.requestKnownCommand({ id: descriptor.id, name: descriptor.name, effect: 'session' }, body, { timeoutMs: Math.min(waitMs, 15_000) });
      this.warnings.push(...answer.warnings);
      response = { header: answer.header, body: answer.body };
    } catch (error) {
      this.rememberPendingWrite(error, true, 'OpenSession');
      const sent = !(error instanceof PtslCommandError && error.command.replace(/^CId_/, '') === 'RegisterConnection');
      if (!(error instanceof PtslCommandError && /deadline exceeded/.test(error.message) && sent)) {
        if (error instanceof Error) error.message += `${sent ? '' : ' OpenSession was not sent.'}${closedNote()}`;
        throw error;
      }
    }
    // Loading: poll the open session until it is the target, PACE's activation window appears, or the wait ends.
    let opened: Identity | null | undefined, pace: boolean | null = null, dialog: { modal: boolean | null; titles: string[] | null } = { modal: null, titles: null };
    for (;;) {
      try { opened = await this.identityOrNone(); } catch { opened = undefined; }
      if (opened) break;
      pace = await paceActivationRunning(host);
      if (this.ui) dialog = await this.ui.dialogs();
      if (pace === true || host.now() - started >= waitMs) break;
      await host.sleep(3000);
    }
    const waited = Math.round((host.now() - started) / 1000);
    if (opened && !samePath(opened.path, target)) throw new Error(`Pro Tools opened ${opened.path}, not ${target}.${closedNote()} Inspect Pro Tools before anything else.`);
    if (!opened) {
      this.pendingWrite = { command: 'OpenSession', openPath: target };
      const seen = (pace ? ' The PACE/iLok "Software Activation" window is open: loading waits until it is dismissed, and it is a separate process the Pro Tools UI tools cannot see.' : '')
        + (dialog.modal === true ? ` Pro Tools shows a dialog${dialog.titles?.length ? ` (${dialog.titles.join(' | ')})` : ' (its title is not available from this UI helper)'}; loading waits until it is answered, for example the missing-files dialog.`
          : dialog.modal === false ? ' No Pro Tools dialog was seen; it may still be loading.' : ' Whether Pro Tools shows a dialog is unknown (no UI helper answer).');
      throw new Error(`${target} is not open after ${waited} s.${seen}${closedNote()} Do not send open again. Once the dialog is handled or loading finishes, call get_session_info: it reports when the session is open and lifts the block on other changes.`);
    }
    return { action: 'open', workflow: 'session_command', session_before: before, previous_session: previous, session_after: opened,
      response, waited_seconds: waited, verified: true,
      verification_note: `The open session path matches params.session_path.${response ? '' : ' OpenSession itself did not answer within 15 s; the open was confirmed by polling the session path.'} Choices made in dialogs while loading (missing files) are not reported.`,
      warnings: this.warnings };
  }

  /** get_session_info settles an open that was still loading when session_command open returned. */
  private async settlePendingOpen(current: Identity | null): Promise<Row | undefined> {
    const openPath = this.pendingWrite?.openPath;
    if (!openPath) return undefined;
    if (current === null) {
      // No session and PTSL answering: the open ended without loading, unless a blocking window is still up.
      const pace = await paceActivationRunning(this.host), dialog = this.ui ? await this.ui.dialogs() : { modal: null, titles: null };
      if (pace === true || dialog.modal === true) {
        return { path: openPath, status: 'blocked', pace_activation: pace, dialog_open: dialog.modal, dialog_titles: dialog.titles, note: 'A blocking window is still open; changes stay blocked.' };
      }
      this.pendingWrite = undefined;
      return { path: openPath, status: 'not_open', note: 'No session is open and Pro Tools is answering: the open ended without loading (cancelled or failed). It is safe to open again.' };
    }
    this.pendingWrite = undefined;
    return samePath(current.path, openPath) ? { path: openPath, status: 'opened' } : { path: openPath, status: 'other_session_open', note: `${current.path} is open instead.` };
  }

  private discover(tool: string, args: Row): Row {
    const catalog = this.requireCatalog();
    if (tool === 'list_commands') {
      if (args.detail !== undefined && args.detail !== 'compact' && args.detail !== 'full') throw new Error('detail must be "compact" or "full"');
      const full = args.detail === 'full';
      // Full rows are ~1 KB each (a 100-row page exceeded client output limits), so they page in 20s.
      const limit = Math.min(int(args.limit, full ? 10 : 25, 1, 100, 'limit'), full ? 20 : 100);
      const result = catalog.search(args.query === undefined ? '' : str(args.query, 'query', true), limit, int(args.offset, 0, 0, 1000000, 'offset'));
      const commands = result.commands.map(c => {
        const policy = commandPolicy(c.name);
        return full ? { ...c, policy, capability: getCapabilityForCommand(c.name) } : { name: c.name, permission: policy.permission, read_only: policy.permission === 'read' };
      });
      return { ...result, commands, next_offset: result.offset + limit < result.total ? result.offset + limit : null, detail: full ? 'full' : 'compact',
        capability_status: 'schema_only', note: `Catalog entries describe API schemas; availability and behavior have not been verified for every command on this host.${full ? '' : ' Use describe_command, or detail:"full" (max 20 per page), for IDs, types and policy reasons.'}` };
    }
    const command = catalog.getCommand(str(args.command, 'command'));
    if (args.type_name !== undefined) {
      return { command: { id: command.id, name: command.name }, type_schema: catalog.describeType(str(args.type_name, 'type_name')),
        policy: commandPolicy(command.name), capability_status: 'schema_only' };
    }
    return { command_schema: catalog.describe(command.name, { depth: int(args.depth, 1, 0, 2, 'depth') }),
      policy: commandPolicy(command.name), capability: getCapabilityForCommand(command.name), capability_status: 'schema_only' };
  }

  private async executeCommand(args: Row, timeoutMs?: number): Promise<Row> {
    const catalog = this.requireCatalog();
    const command = catalog.getCommand(str(args.command, 'command'));
    const policy = commandPolicy(command.name);
    if (policy.permission === 'blocked') throw new Error(`Command ${command.name} is blocked: ${policy.reason}`);
    if (args.params !== undefined && (args.params === null || typeof args.params !== 'object' || Array.isArray(args.params))) {
      throw new Error('params must be a JSON object');
    }
    const params = catalog.validateRequest(command.name, (args.params ?? {}) as Row);
    const write = policy.permission !== 'read';
    if (write && !this.permissions.has(policy.permission as Permission)) throw new Error(`Permission denied: ${policy.permission}; ${policy.reason}`);
    if (write) this.assertNoPendingWrite();
    const expectNoSession = args.expected_session_path === null;
    const canOpenWithoutSession = ['OpenSession', 'CreateSession'].includes(command.name);
    const isHostRead = ['HostReadyCheck', 'GetPTSLVersion'].includes(command.name) && policy.permission === 'read';
    if (expectNoSession && !isHostRead && !(write && canOpenWithoutSession)) {
      throw new Error('A null expected_session_path is supported only for OpenSession, CreateSession, HostReadyCheck and GetPTSLVersion');
    }
    if (expectNoSession && write && this.configuredPath) throw new Error('No-session writes are disabled by the server fixed session restriction');
    const expected = expectNoSession ? null : write || args.expected_session_path !== undefined ? validPath(args.expected_session_path) : undefined;
    if (write && expected && this.configuredPath && expected !== this.configuredPath) throw new Error('Expected session does not match the server session restriction');
    if (!this.gateway.requestKnownCommand) throw new Error('This PTSL connection does not support validated catalog commands');
    // Explicit null is an assertion that no document is open, not a wildcard path.
    // Only session creation/opening and two session-independent host reads use this branch.
    const before = expectNoSession || isHostRead ? await this.identityOrNone() : await this.identity();
    if (expectNoSession && before !== null) throw new Error('expected_session_path:null requires no open session; a saved session is currently open');
    // Pro Tools saves the open session without asking when another one is opened over it.
    if (command.name === 'OpenSession' && before !== null) throw new Error('OpenSession over an open session makes Pro Tools save that session without asking. Use session_command open (it closes the current session first, saving only with save_current:true) or CloseSession first.');
    if (expected && before?.path !== expected) throw new Error('Expected session does not match the currently open session');
    if (before === null && !isHostRead && !(expectNoSession && write && canOpenWithoutSession)) throw new Error('This command requires an open saved session');
    if (policy.permission === 'transport') {
      const state = await this.transport();
      if (state.record_armed || /record/i.test(String(state.state))) throw new Error('Transport is record-armed or recording; generic transport controls are blocked');
      await this.assertIdentity(before!);
    }
    let response: PtslResult;
    try { response = await this.gateway.requestKnownCommand({ id: command.id, name: command.name, effect: policy.permission }, params, ...(timeoutMs === undefined ? [] : [{ timeoutMs }])); }
    catch (error) { this.rememberPendingWrite(error, write, command.name); throw error; }
    this.warnings.push(...response.warnings);
    const after = command.name === 'CloseSession' || isHostRead ? await this.identityOrNone() : await this.identity();
    const sameSession = before === null && after === null || before !== null && after !== null && same(before, after);
    if (!policy.changesSession && !sameSession) throw new Error('Session changed during the operation; discard this result and inspect the current session');
    return { command: { id: command.id, name: command.name }, policy, session_before: before, session_after: after,
      response: { header: response.header, body: response.body }, warnings: this.warnings,
      capability_status: 'executed', verified: false,
      verification_note: 'PTSL reported completion. This generic command has no command-specific semantic readback; inspect its response and the affected Pro Tools state.' };
  }

  private async identityOrNone(): Promise<Identity | null> {
    try {
      const name = (await this.request('GetSessionName')).session_name;
      if (name === '') {
        if ((await this.request('HostReadyCheck')).is_host_ready === true) return null;
        throw new Error('No-session state could not be confirmed: host is not ready');
      }
      const body = await this.request('GetSessionPath');
      return { name: str(name, 'open session name'), path: validPath(rec(body.session_path).path ?? body.session_path) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const noOpenSession = /CEType_PT_NoOpen(?:ed)?(?:Session|Document)\b|\bno (?:currently )?open(?:ed)? (?:session|document)\b|\bno (?:session|document) (?:is )?open\b|\b(?:session|document) (?:is )?not open\b/i.test(message);
      if (noOpenSession && (await this.request('HostReadyCheck')).is_host_ready === true) return null;
      throw error;
    }
  }

  private async getTaskStatus(args: Row): Promise<Row> {
    const taskId = str(args.task_id, 'task_id');
    const body = await this.request('GetTaskStatus', { task_id: taskId });
    if (body.task_id !== undefined && body.task_id !== '' && body.task_id !== taskId) throw new Error('GetTaskStatus returned a different task_id; pending mutation remains blocked');
    const found = body.task_id === taskId;
    const status = found ? normalizeTaskStatus(body.status) : undefined;
    if (found && status === undefined) throw new Error('GetTaskStatus returned an unknown body status; pending mutation remains blocked');
    if (body.progress !== undefined && (typeof body.progress !== 'number' || !Number.isInteger(body.progress) || body.progress < 0 || body.progress > 100)) {
      throw new Error('GetTaskStatus returned invalid progress; pending mutation remains blocked');
    }
    const terminal = status === 3 || status === 4;
    const released = terminal && this.pendingWrite?.taskId === taskId;
    if (released) this.pendingWrite = undefined;
    return { task_id: taskId, task_found: found, status: found ? body.status : null, status_code: status ?? null,
      progress: body.progress ?? null, terminal, completed: status === 3, pending_write_released: released,
      mutation_blocked: this.pendingWrite !== undefined, pending_write: this.pendingWrite ?? null,
      response: body, warnings: this.warnings, verified: false,
      verification_note: 'This is the host task status, not semantic verification of the original command. A missing or expired task does not prove completion; commands are never replayed automatically.' };
  }

  private async convertTime(args: Row): Promise<Row> {
    const from = str(args.from_type, 'from_type') as keyof typeof timeTypes;
    const to = str(args.to_type, 'to_type') as keyof typeof timeTypes;
    if (!Object.hasOwn(timeTypes, from) || !Object.hasOwn(timeTypes, to)) throw new Error('Unsupported timeline time type');
    const rate = from === 'timecode' || to === 'timecode' ? (await this.request('GetSessionTimeCodeRate')).current_setting : undefined;
    const normalizeLocation = (value: unknown, type: keyof typeof timeTypes): string => {
      // JSON numbers are accepted only when exact. Do not round sample/tick values.
      if (typeof value === 'number') {
        if (type === 'seconds' ? !Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER : !Number.isSafeInteger(value)) throw new Error(`Unsafe numeric ${type} location returned by Pro Tools`);
        value = String(value);
      }
      let location = str(value, `${type} location`).trim();
      if (location.length > 256) throw new Error('Timeline location is too long');
      // The host pads ruler columns for display (for example "    1| 1| 000").
      // Normalize only this spacing; keep the untouched host body below.
      if (type === 'bars_beats') location = location.replace(/\s*\|\s*/g, '|');
      if (['samples', 'ticks', 'frames'].includes(type) && !/^-?\d+$/.test(location)) throw new Error(`Invalid integer ${type} location`);
      if (type === 'seconds' && (!/^-?\d+(?:\.\d+)?$/.test(location) || !Number.isFinite(Number(location)))) throw new Error('Invalid seconds location');
      if (type === 'timecode') {
        // Validate label ranges at the live session rate. Native conversion owns
        // the arithmetic; unsupported rates fail visibly instead of assuming 30.
        parseTimecode(location, frameRate(rate));
      }
      if (type === 'min_secs' && !/^-?\d+:[0-5]\d(?:\.\d+)?$/.test(location)) throw new Error('Invalid minutes/seconds location');
      if (type === 'bars_beats' && !/^-?\d+\|\d+\|\d+$/.test(location)) throw new Error('Invalid bars/beats location');
      if (type === 'feet_frames' && !/^-?\d+\+\d+(?:\.\d+)?$/.test(location)) throw new Error('Invalid feet/frames location');
      return location;
    };
    const location = normalizeLocation(str(args.location, 'location'), from);
    const response = await this.request('GetTimeAsType', { location: { location, time_type: timeTypes[from] }, time_type: timeTypes[to] });
    const converted = rec(response.converted_location);
    const enumNumber: Record<keyof typeof timeTypes, number> = { samples: 1, ticks: 2, frames: 3, min_secs: 4, timecode: 5, bars_beats: 6, feet_frames: 7, seconds: 8 };
    if (converted.time_type !== timeTypes[to] && converted.time_type !== enumNumber[to]) throw new Error('Native time conversion returned a missing or mismatched time unit');
    const output = normalizeLocation(converted.location, to);
    if (rate !== undefined && (await this.request('GetSessionTimeCodeRate')).current_setting !== rate) throw new Error('Session timecode rate changed during conversion');
    return { input: { location, time_type: timeTypes[from] }, converted_location: { location: output, time_type: timeTypes[to] },
      normalized: output !== converted.location || converted.time_type !== timeTypes[to], native_response: response, verified: false,
      verification_note: 'Pro Tools performed the conversion. converted_location normalizes ruler padding and numeric representation; native_response preserves the original. Format and time unit were validated; arithmetic has not been independently verified.' };
  }

  private trackState(value: unknown): typeof trackStates[keyof typeof trackStates] {
    if (typeof value !== 'string' || !Object.hasOwn(trackStates, value)) throw new Error('Unsupported track state');
    return trackStates[value as keyof typeof trackStates];
  }

  private effectiveTrackState(track: Row, attribute: string): boolean {
    const value = rec(track.track_attributes)[attribute];
    if (!['is_hidden', 'is_inactive', 'is_input_monitoring_on'].includes(attribute) && typeof value === 'boolean') return value;
    if (['is_hidden', 'is_inactive', 'is_input_monitoring_on'].includes(attribute)) {
      if (typeof value === 'boolean') return value;
      if (value === 'TAState_None' || value === 1) return false;
      if (['SetExplicitly', 'TAState_SetExplicitly', 'SetImplicitly', 'TAState_SetImplicitly', 'SetExplicitlyAndImplicitly', 'TAState_SetExplicitlyAndImplicitly'].includes(String(value)) || [2, 3, 4].includes(value as number)) return true;
    }
    throw new Error(`Missing or unknown ${attribute} for track ${String(track.id)}; refusing to infer its state`);
  }

  private async trackSnapshot(): Promise<Row[]> {
    const page = await this.collect('GetTrackList', 'track_list');
    if (!page.complete) throw new Error('A complete track list is required before changing tracks');
    for (const track of page.rows) { str(track.id, 'track ID'); str(track.name, 'track name'); }
    return page.rows;
  }

  private findTrack(tracks: Row[], id: string): Row {
    const track = tracks.find(t => t.id === id);
    if (!track) throw new Error(`Track ID ${id} does not exist`);
    const name = String(track.name).toLocaleLowerCase();
    if (tracks.some(t => t.id !== id && String(t.name).toLocaleLowerCase() === name)) throw new Error('Target track name is ambiguous; refusing to mutate it');
    return track;
  }

  private async requireStopped(): Promise<void> {
    const state = await this.transport();
    if (state.record_armed || state.state !== 'TState_TransportStopped') throw new Error('Track changes require a stopped, unarmed transport');
  }

  private async trackPreflight(session: Identity, before: Row[]): Promise<void> {
    await this.assertIdentity(session);
    if (!isDeepStrictEqual(await this.trackSnapshot(), before)) throw new Error('Tracks changed during preflight; no track command sent');
    await this.requireStopped();
  }

  /** IDs of every track nested under folderId, following parent_folder_id (the parent's track ID). */
  private descendants(tracks: Row[], folderId: string): Set<string> {
    const found = new Set<string>();
    for (let grew = true; grew;) {
      grew = false;
      for (const t of tracks) {
        const id = String(t.id), parent = String(t.parent_folder_id ?? '');
        if (!found.has(id) && id !== folderId && (parent === folderId || found.has(parent))) { found.add(id); grew = true; }
      }
    }
    return found;
  }

  /** Changed field paths between two snapshots of one track, e.g. ["track_attributes.is_muted"]. */
  private changedFields(before: Row, after: Row | undefined): string[] {
    if (!after) return ['(missing)'];
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].flatMap(key => {
      if (isDeepStrictEqual(before[key], after[key])) return [];
      if (key !== 'track_attributes') return [key];
      const a = rec(before[key]), b = rec(after[key]);
      return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => !isDeepStrictEqual(a[k], b[k])).map(k => `${key}.${k}`);
    });
  }

  /** Other tracks may change only inside `expected` (fields Pro Tools derives from the target, on its folder
   * descendants); those are reported as a warning. Anything else, such as mute/solo carried by a group, fails. */
  private verifyOtherTracks(before: Row[], after: Row[], targetId: string, expected?: { tracks: Set<string>; fields: string[]; code: string; message: string }): void {
    const beforeIds = before.map(t => t.id).sort();
    const afterIds = after.map(t => t.id).sort();
    if (!isDeepStrictEqual(beforeIds, afterIds)) throw new Error('Track set changed after mutation; inspect Pro Tools before retrying');
    const changed: Array<{ id: unknown; fields: string[] }> = []; const derived: string[] = [];
    for (const t of before) {
      if (t.id === targetId) continue;
      const fields = this.changedFields(t, after.find(a => a.id === t.id));
      if (!fields.length) continue;
      if (expected?.tracks.has(String(t.id)) && fields.every(f => expected.fields.includes(f))) derived.push(String(t.id));
      else changed.push({ id: t.id, fields });
    }
    if (changed.length) {
      // Observed on a real session: with an enabled mix group covering the track (including <ALL>),
      // Pro Tools applies mute and solo to every member. PTSL cannot read or suspend groups.
      throw new Error(`Collateral changes detected on ${changed.length} other track(s): ${JSON.stringify(changed.slice(0, 20))}${changed.length > 20 ? ' …' : ''}. The requested mutation applied, and Pro Tools carried it to these tracks as well; an enabled mix group does this for mute and solo. No rollback was attempted: sending the opposite state would spread the same way and not restore the earlier per-track states. Suspend groups before changing single tracks: ui_invoke command "track_suspend_groups" sends ⌘⇧G, which toggles suspension and cannot be read back, so confirm in Pro Tools that the group names are greyed.`);
    }
    if (derived.length && expected) this.warnings.push({ code: expected.code, message: `${expected.message} (${derived.length} track(s))`, track_ids: derived.slice(0, 20) });
  }

  private async setTrackState(session: Identity, args: Row): Promise<Row> {
    const state = this.trackState(args.state);
    if (typeof args.enabled !== 'boolean') throw new Error('enabled must be a boolean');
    const id = str(args.track_id, 'track_id');
    await this.requireStopped();
    const before = await this.trackSnapshot();
    const target = this.findTrack(before, id);
    if (this.effectiveTrackState(target, state.attribute) === args.enabled) return { changed: false, track: target, state: args.state, enabled: args.enabled, verified: true };
    await this.trackPreflight(session, before);
    const params = state.command === 'SetTrackOnlineState' ? { track_id: id, enabled: args.enabled } : { track_ids: [id], enabled: args.enabled };
    if (Object.hasOwn(COMMANDS, state.command)) await this.request(state.command as CommandName, params);
    else await this.requestNative(state.command, params);
    await this.assertIdentity(session);
    const after = await this.trackSnapshot();
    // Opening or closing a folder moves selection between the folder and its members (observed:
    // members turn TAState_SetImplicitly). Selection is derived navigation state, not a mix change.
    const selection = ['is_selected', 'has_edit_selection'];
    const folderToggle = state.attribute === 'is_open';
    this.verifyOtherTracks(before, after, id, folderToggle ? { tracks: this.descendants(before, id),
      fields: selection.map(k => `track_attributes.${k}`), code: 'FOLDER_SELECTION_CHANGED',
      message: 'Opening or closing the folder changed the derived selection of its member tracks' } : undefined);
    const actual = this.findTrack(after, id);
    if (actual.name !== target.name || this.effectiveTrackState(actual, state.attribute) !== args.enabled) throw new Error('Track state readback did not match; inspect Pro Tools before retrying');
    const otherBefore = { ...rec(target.track_attributes) }; const otherAfter = { ...rec(actual.track_attributes) };
    for (const key of [state.attribute, ...(folderToggle ? selection : [])]) { delete otherBefore[key]; delete otherAfter[key]; }
    if (!isDeepStrictEqual(otherBefore, otherAfter)) throw new Error(`Collateral changes detected in other attributes of track ID ${id}. No automatic rollback was attempted.`);
    if (folderToggle && selection.some(k => !isDeepStrictEqual(rec(target.track_attributes)[k], rec(actual.track_attributes)[k]))) {
      this.warnings.push({ code: 'FOLDER_SELECTION_CHANGED', message: 'Opening or closing the folder changed its own selection state', track_ids: [id] });
    }
    return { changed: true, track: actual, state: args.state, enabled: args.enabled, verified: true };
  }

  private async renameTrack(session: Identity, args: Row): Promise<Row> {
    const id = str(args.track_id, 'track_id');
    const name = str(args.new_name, 'new_name');
    if (name.length > 128) throw new Error('Track name must be at most 128 characters');
    await this.requireStopped();
    const before = await this.trackSnapshot();
    const target = this.findTrack(before, id);
    if (before.some(t => t.id !== id && String(t.name).toLocaleLowerCase() === name.toLocaleLowerCase())) throw new Error('Track name already exists; refusing a collision');
    if (target.name === name) return { changed: false, track: target, verified: true };
    await this.trackPreflight(session, before);
    await this.request('RenameTargetTrack', { track_id: id, current_name: target.name, new_name: name });
    await this.assertIdentity(session);
    const after = await this.trackSnapshot();
    // Members of a renamed folder report the new name in parent_folder_name; that is the rename itself.
    this.verifyOtherTracks(before, after, id, { tracks: this.descendants(before, id), fields: ['parent_folder_name', 'parent_folder_id'],
      code: 'FOLDER_MEMBERS_UPDATED', message: 'Folder members now report the new parent folder name' });
    const actual = this.findTrack(after, id);
    if (actual.name !== name || !isDeepStrictEqual(actual.track_attributes, target.track_attributes)) throw new Error('Track rename readback did not match; inspect Pro Tools before retrying');
    return { changed: true, track: actual, verified: true };
  }

  private async collect(command: 'GetTrackList' | 'GetMemoryLocations' | 'GetClipList', key: string): Promise<Page> {
    const rows: Row[] = [];
    let expectedTotal: number | null = null;
    const seenIds = new Set<string>();
    const batch = 500;
    for (let offset = 0; offset < 10000;) {
      const body = await this.request(command, { pagination_request: { offset, limit: batch } });
      let raw = body[key];
      if (command === 'GetClipList') {
        if (Object.hasOwn(body, 'clip_list') && Object.hasOwn(body, 'clips') && !isDeepStrictEqual(body.clip_list, body.clips)) {
          throw new Error('GetClipList returned conflicting clip_list and clips arrays');
        }
        raw = body.clip_list ?? body.clips;
      }
      if (!Array.isArray(raw)) throw new Error(`Missing ${key} array in ${command} response`);
      const page = raw.map(v => {
        if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error(`Invalid ${key} item`);
        return v as Row;
      });
      const pagination = rec(body.pagination_response ?? body.stats);
      const total = pagination.total;
      if (page.length > batch || (typeof pagination.offset === 'number' && pagination.offset !== offset)) throw new Error('PTSL returned an unexpected page; refusing incomplete list');
      if (page.length > 0 && typeof total === 'number' && Number.isSafeInteger(total) && total >= 0) {
        if (total < page.length) throw new Error('PTSL pagination count is smaller than the returned page');
        // Observed host responses use total as the current page size. Only larger
        // totals can be treated as an overall bound; a full page never proves EOF.
        if (total > page.length) {
          if (expectedTotal !== null && total !== expectedTotal) throw new Error('List changed while paging; retry the read');
          expectedTotal = total;
        }
      }
      for (const row of page) {
        const id = command === 'GetClipList' ? row.clip_id ?? row.id : command === 'GetMemoryLocations' ? row.number : row.id;
        if (typeof id === 'string' || typeof id === 'number') {
          const key = String(id);
          if (seenIds.has(key)) throw new Error('PTSL returned repeated item IDs while paging; refusing duplicated or stale results');
          seenIds.add(key);
        }
      }
      rows.push(...page);
      if (expectedTotal !== null && rows.length > expectedTotal) throw new Error('PTSL pagination count does not match its declared total');
      if (page.length < batch) {
        if (expectedTotal !== null && rows.length < expectedTotal) throw new Error('PTSL returned an empty page before its declared total');
        return { rows, complete: true, total: rows.length };
      }
      offset += page.length;
    }
    this.warnings.push({ code: 'READ_LIMIT', message: 'Read stopped at 10,000 rows; filtered totals may be partial' });
    return { rows, complete: false, total: expectedTotal };
  }

  /**
   * Session-relative samples to timecode labels, computed locally so list rows cost no extra host calls.
   * When the session timing cannot be converted exactly, labels are null and `note` says why.
   */
  private async timeBase(): Promise<{ timecode(samples: unknown): string | null; note?: string }> {
    try {
      const rate = frameRate((await this.request('GetSessionTimeCodeRate')).current_setting);
      const origin = str((await this.request('GetSessionStartTime')).session_start_time, 'session start time').replace(/\.\d+$/, '');
      const samplesPerSecond = sampleRate((await this.request('GetSessionSampleRate')).sample_rate);
      const pull = (await this.request('GetSessionAudioRatePullSettings')).current_setting;
      if (pull !== 'SRPull_None' && pull !== 'SRP_None') return { timecode: () => null, note: 'Timecode labels are omitted: the session uses an audio pull rate.' };
      parseTimecode(origin, rate);
      return { timecode: samples => typeof samples === 'string' && /^\d{1,19}$/.test(samples) ? samplesToTimecode(BigInt(samples), origin, rate, samplesPerSecond) : null };
    } catch (error) {
      return { timecode: () => null, note: `Timecode labels are omitted: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** What an agent needs before acting, in the same call that confirms the session. */
  private async sessionContext(): Promise<Row> {
    const time = await this.timeBase(), transport = await this.transport(), selection = await this.selection('TLType_Samples');
    const tracks = await this.collect('GetTrackList', 'track_list'), markers = await this.collect('GetMemoryLocations', 'memory_locations');
    let selected: Row[] | null;
    try { selected = tracks.rows.filter(track => explicit(rec(track.track_attributes).is_selected)).map(track => ({ id: track.id, name: track.name })); }
    catch { selected = null; this.warnings.push({ code: 'SELECTION_UNKNOWN', message: 'A track reported an unrecognized selection state; selected_tracks is null' }); }
    return { transport,
      timeline_selection: { in_sample: selection.in_time, out_sample: selection.out_time, in_timecode: time.timecode(selection.in_time), out_timecode: time.timecode(selection.out_time),
        play_start_sample: selection.play_start_marker_time },
      // A select-all would otherwise dominate the reply; the full set is in get_edit_selection.
      selected_tracks: selected?.slice(0, 25) ?? null, selected_track_count: selected?.length ?? null, track_count: tracks.complete ? tracks.rows.length : null, marker_count: markers.complete ? markers.rows.length : null,
      ...(time.note ? { timecode_note: time.note } : {}) };
  }

  private paginate(page: Page, args: Row, key: string, decorate?: (row: Row) => Row): Row {
    const offset = int(args.offset, 0, 0, 1000000, 'offset');
    const limit = int(args.limit, 50, 1, 500, 'limit');
    const fields = fieldList(args.fields);
    const query = args.query === undefined ? '' : str(args.query, 'query', true).toLocaleLowerCase();
    const rows = query ? page.rows.filter(r => [r.name, r.comments, r.track_name, r.clip_full_name, r.clip_root_name, r.source_file, r.manufacturer].some(v => typeof v === 'string' && v.toLocaleLowerCase().includes(query))) : page.rows;
    const hasMore = offset + limit < rows.length;
    let slice = rows.slice(offset, offset + limit);
    if (decorate) slice = slice.map(decorate);
    let unknown: string[] = [];
    if (fields) {
      const wanted = fields as string[];
      unknown = slice.length ? wanted.filter(field => !slice.some(row => pickField(row, field).found)) : [];
      slice = slice.map(row => Object.fromEntries(wanted.flatMap(field => { const hit = pickField(row, field); return hit.found ? [[field, hit.value]] : []; })));
    }
    return { [key]: slice, total: page.complete ? rows.length : null,
      source_total: page.total, loaded_count: page.rows.length, offset, limit, next_offset: hasMore ? offset + limit : null, complete: page.complete,
      has_more: hasMore || !page.complete, ...(unknown.length ? { unknown_fields: unknown } : {}) };
  }

  private async selection(locationType = 'TLType_TimeCode'): Promise<Row> {
    const selection = await this.request('GetTimelineSelection', { location_type: locationType });
    for (const key of ['play_start_marker_time', 'in_time', 'out_time', 'pre_roll_start_time', 'post_roll_stop_time']) {
      const value = str(selection[key], `timeline selection ${key}`);
      if (locationType === 'TLType_Samples' && !/^-?\d+$/.test(value)) throw new Error(`Invalid sample selection ${key}`);
    }
    for (const key of ['pre_roll_enabled', 'post_roll_enabled']) {
      if (typeof selection[key] !== 'boolean') throw new Error(`Incomplete timeline selection: ${key}`);
    }
    return selection;
  }
  private async transport(): Promise<Row> {
    const state = (await this.request('GetTransportState')).current_setting;
    const armed = (await this.request('GetTransportArmed')).is_transport_armed;
    if (typeof state !== 'string' || typeof armed !== 'boolean') throw new Error('Unrecognized transport status; refusing to infer safety');
    return { state, record_armed: armed };
  }

  private async setTransport(session: Identity, playing: boolean): Promise<Row> {
    const before = await this.transport();
    if (before.record_armed || /record/i.test(String(before.state))) throw new Error('Transport is record-armed or recording; playback controls are blocked');
    const target = playing ? 'TState_TransportPlaying' : 'TState_TransportStopped';
    if (before.state === target) return { changed: false, transport: before };
    if (!['TState_TransportPlaying', 'TState_TransportStopped', 'TState_TransportPlayingHalfSpeed'].includes(String(before.state))) {
      throw new Error(`Unsupported transition from ${String(before.state)}; wait for a stable stopped or playing transport`);
    }
    if (playing && before.state === 'TState_TransportPlayingHalfSpeed') return { changed: false, transport: before };
    await this.assertIdentity(session);
    // Guard again immediately before the toggle; there is no atomic compare-and-set in PTSL.
    const checked = await this.transport();
    if (checked.state !== before.state || checked.record_armed) throw new Error('Transport changed during preflight; no toggle sent');
    await this.request('TogglePlayState');
    await this.assertIdentity(session);
    const after = await this.transport();
    if (after.state !== target || after.record_armed) throw new Error('Transport readback did not match the request; inspect Pro Tools before retrying');
    return { changed: true, transport: after };
  }

  private async setSelection(session: Identity, args: Row): Promise<Row> {
    const rate = frameRate((await this.request('GetSessionTimeCodeRate')).current_setting);
    const start = parseTimecode(args.start_time, rate);
    const end = parseTimecode(args.end_time ?? args.start_time, rate);
    if (end.hundredthFrames < start.hundredthFrames) throw new Error('end_time precedes start_time');
    const origin = parseTimecode((await this.request('GetSessionStartTime')).session_start_time, rate);
    if (start.hundredthFrames < origin.hundredthFrames) throw new Error('start_time precedes the session start');
    await this.assertIdentity(session);
    if ((await this.request('GetSessionTimeCodeRate')).current_setting !== rate.name) throw new Error('Session frame rate changed during preflight');
    await this.request('SetTimelineSelection', { in_time: start.text, out_time: end.text,
      play_start_marker_time: start.text, location_type: 'TLType_TimeCode', propagate_to_satellites: 'TBool_False' });
    await this.assertIdentity(session);
    const after = await this.selection();
    if (parseTimecode(after.in_time, rate).hundredthFrames !== start.hundredthFrames || parseTimecode(after.out_time, rate).hundredthFrames !== end.hundredthFrames) {
      throw new Error('Timeline selection readback did not match; inspect Pro Tools before retrying');
    }
    return { changed: true, selection: after, time_unit: 'timecode' };
  }

  private async marker(session: Identity, operation: string, args: Row): Promise<Row> {
    const number = int(args.number, -1, 1, 99999, 'marker number');
    const page = await this.collect('GetMemoryLocations', 'memory_locations');
    if (!page.complete) throw new Error('Complete marker list is required before changing markers');
    const existing = page.rows.find(r => r.number === number);
    if (operation === 'create_marker' && existing) throw new Error('Marker number already exists; create will not overwrite it');
    if (operation !== 'create_marker' && !existing) throw new Error('Marker number does not exist');
    if (existing && !['TProperties_Marker', 'TP_Marker'].includes(String(existing.time_properties))) throw new Error('Only point markers can be edited or deleted with these tools');
    if (existing && !['MLReference_Absolute', 'MLR_Absolute'].includes(String(existing.reference))) throw new Error('Only absolute sample-based markers are supported');
    if (existing && !this.isMainRulerMarker(existing)) throw new Error('Only main-ruler markers are supported; track and other named rulers are excluded');
    if (operation === 'delete_marker') {
      await this.assertIdentity(session);
      await this.assertMarkerUnchanged(number, existing);
      await this.request('ClearMemoryLocation', { location_list: [number] });
      await this.assertIdentity(session);
      const after = await this.collect('GetMemoryLocations', 'memory_locations');
      if (!after.complete || after.rows.some(r => r.number === number)) throw new Error('Marker deletion could not be verified; inspect Pro Tools before retrying');
      return { changed: true, deleted_number: number };
    }
    if (operation === 'edit_marker' && args.name === undefined && args.start_time === undefined && args.comments === undefined) throw new Error('No marker changes requested');
    const body: Row = { number };
    // EditMemoryLocation is not a patch API: the host requires the unchanged start/end
    // times as well. Preserve the complete fresh snapshot before applying requested edits.
    if (existing) {
      for (const key of ['name', 'start_time', 'end_time', 'time_properties', 'reference', 'location', 'track_name', 'color_index', 'general_properties', 'comments']) {
        if (existing[key] === undefined) throw new Error(`Incomplete marker snapshot: ${key}; refusing edit`);
        body[key] = structuredClone(existing[key]);
      }
    }
    if (args.name !== undefined || operation === 'create_marker') body.name = str(args.name, 'marker name');
    if (args.comments !== undefined) {
      body.comments = str(args.comments, 'marker comments', true);
      if ((body.comments as string).length > 999) throw new Error('Marker comments must be at most 999 characters');
    }
    if (existing && existing.color_index !== undefined) body.color_index = existing.color_index;
    let expectedSample: string | undefined;
    let timing: { rate: string; origin: string; sampleRate: unknown } | undefined;
    if (args.start_time !== undefined || operation === 'create_marker') {
      const rate = frameRate((await this.request('GetSessionTimeCodeRate')).current_setting);
      const start = parseTimecode(args.start_time, rate).text;
      const origin = str((await this.request('GetSessionStartTime')).session_start_time, 'session start');
      const rawSampleRate = (await this.request('GetSessionSampleRate')).sample_rate;
      const samples = sampleRate(rawSampleRate);
      const pull = (await this.request('GetSessionAudioRatePullSettings')).current_setting;
      if (pull !== 'SRPull_None') throw new Error('Marker position writes require no audio rate pull; this configuration is not supported');
      expectedSample = timecodeToSamples(start, origin, rate, samples);
      timing = { rate: rate.name, origin, sampleRate: rawSampleRate };
      body.start_time = start; body.end_time = start;
    }
    if (operation === 'create_marker') Object.assign(body, { time_properties: 'TProperties_Marker', reference: 'MLReference_Absolute',
      comments: body.comments ?? '', location: 'MarkerLocation_MainRuler', general_properties: {
        zoom_settings: false, pre_post_roll_times: false, track_visibility: false, track_heights: false,
        group_enables: false, window_configuration: false,
      } });
    // This full edit payload preserves the existing ruler, reference, general properties and color.
    const selectionBefore = await this.selection('TLType_Samples');
    await this.assertIdentity(session);
    await this.assertMarkerUnchanged(number, existing);
    if (timing && ((await this.request('GetSessionTimeCodeRate')).current_setting !== timing.rate ||
        (await this.request('GetSessionStartTime')).session_start_time !== timing.origin ||
        (await this.request('GetSessionSampleRate')).sample_rate !== timing.sampleRate ||
        (await this.request('GetSessionAudioRatePullSettings')).current_setting !== 'SRPull_None')) {
      throw new Error('Session timing changed during marker preflight; no marker command sent');
    }
    await this.request(operation === 'create_marker' ? 'CreateMemoryLocation' : 'EditMemoryLocation', body);
    let marker: Row | undefined;
    try {
      await this.assertIdentity(session);
      const after = await this.collect('GetMemoryLocations', 'memory_locations');
      marker = after.rows.find(r => r.number === number);
      let mismatch = !after.complete || !marker;
      if (marker) {
        for (const key of ['name', 'comments']) if (body[key] !== undefined && marker[key] !== body[key]) mismatch = true;
        if (expectedSample !== undefined && (String(marker.start_time) !== expectedSample || String(marker.end_time) !== expectedSample)) mismatch = true;
        if (existing) {
          for (const key of ['location', 'track_name', 'reference', 'time_properties', 'color_index', 'general_properties']) {
            if (JSON.stringify(existing[key]) !== JSON.stringify(marker[key])) mismatch = true;
          }
          for (const key of ['name', 'comments', 'start_time', 'end_time']) {
            const requested = key === 'end_time' ? args.start_time : args[key];
            if (requested === undefined && existing[key] !== marker[key]) mismatch = true;
          }
        } else {
          if (!this.isMainRulerMarker(marker) || marker.reference !== 'MLReference_Absolute' || marker.time_properties !== 'TProperties_Marker') mismatch = true;
          const general = rec(marker.general_properties);
          for (const key of ['zoom_settings', 'pre_post_roll_times', 'track_visibility', 'track_heights', 'group_enables', 'window_configuration']) {
            if (general[key] !== false) mismatch = true;
          }
        }
      }
      if (mismatch) throw new Error('Marker readback did not match; inspect Pro Tools before retrying');
    } finally {
      // Only restore after a successful command reply. A command timeout has an unknown outcome.
      await this.restoreSelection(session, selectionBefore);
    }
    return { changed: true, marker, time_unit: 'samples_from_session_start', timeline_selection_restored: true };
  }

  private async assertMarkerUnchanged(number: number, expected: Row | undefined): Promise<void> {
    const page = await this.collect('GetMemoryLocations', 'memory_locations');
    const current = page.rows.find(r => r.number === number);
    if (!page.complete || JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('Marker changed during preflight; no marker command sent');
  }

  private isMainRulerMarker(marker: Row): boolean {
    // Current hosts report the default marker ruler as a named ruler whose name is localized
    // ("Markers", "标记点"). Only names observed from a real host are accepted; additional
    // rulers ("Markers 2", user-named) and track markers stay excluded.
    return ['MarkerLocation_MainRuler', 'MLC_MainRuler'].includes(String(marker.location)) ||
      (marker.location === 'MarkerLocation_NamedRuler' && MAIN_MARKER_RULER_NAMES.has(String(marker.track_name)));
  }

  private async restoreSelection(session: Identity, before: Row): Promise<void> {
    const current = await this.selection('TLType_Samples');
    const keys = ['play_start_marker_time', 'in_time', 'out_time', 'pre_roll_start_time', 'post_roll_stop_time', 'pre_roll_enabled', 'post_roll_enabled'];
    if (keys.every(k => before[k] === current[k])) return;
    await this.assertIdentity(session);
    const body: Row = { location_type: 'TLType_Samples', propagate_to_satellites: 'TBool_False' };
    for (const k of keys) {
      if (before[k] === undefined) throw new Error('Cannot restore incomplete timeline selection; inspect Pro Tools');
      body[k] = typeof before[k] === 'boolean' ? (before[k] ? 'TBool_True' : 'TBool_False') : before[k];
    }
    await this.request('SetTimelineSelection', body);
    await this.assertIdentity(session);
    const restored = await this.selection('TLType_Samples');
    if (!keys.every(k => before[k] === restored[k])) throw new Error('Marker command finished but timeline selection restoration was not verified');
  }
}
