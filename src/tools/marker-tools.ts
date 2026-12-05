import type { PtslGateway } from '../ptsl.js';
import { frameRate, noAudioPull, parseTimecode, sampleRate, timecodeToSamples } from '../lib/timecode.js';

type Row = Record<string, unknown>;
type CommandName = Parameters<PtslGateway['request']>[0];
export interface MarkerPage { rows: Row[]; complete: boolean; total: number | null }


export interface MarkerContext {
  request(command: CommandName, body?: Row): Promise<Row>;
  collect(command: 'GetTrackList' | 'GetMemoryLocations' | 'GetClipList', key: string): Promise<MarkerPage>;
  selection(locationType?: string): Promise<Row>;
  assertIdentity(): Promise<void>;
}

const rec = (v: unknown): Row => typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Row : {};
function str(v: unknown, label: string, allowEmpty = false): string {
  if (typeof v !== 'string' || (!allowEmpty && !v.trim()) || v.includes('\0')) throw new Error(`Invalid ${label}`);
  return v;
}
function int(v: unknown, fallback: number, min: number, max: number, label: string): number {
  const n = v === undefined ? fallback : v;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < min || n > max) throw new Error(`Invalid ${label}`);
  return n;
}

export class MarkerTools {
  constructor(private readonly context: MarkerContext) {}

  async execute(operation: string, args: Row): Promise<Row> {
    const number = int(args.number, -1, 1, 99999, 'marker number');
    const page = await this.context.collect('GetMemoryLocations', 'memory_locations');
    if (!page.complete) throw new Error('Complete marker list is required before changing markers');
    const existing = page.rows.find(r => r.number === number);
    if (operation === 'create_marker' && existing) throw new Error('Marker number already exists; create will not overwrite it');
    if (operation !== 'create_marker' && !existing) throw new Error('Marker number does not exist');
    if (existing && !['TProperties_Marker', 'TP_Marker'].includes(String(existing.time_properties))) throw new Error('Only point markers can be edited or deleted with these tools');
    if (existing && !['MLReference_Absolute', 'MLR_Absolute'].includes(String(existing.reference))) throw new Error('Only absolute sample-based markers are supported');
    if (existing && !this.isSupportedMarkerRuler(existing)) throw new Error('Only main-ruler and named-ruler markers are supported; track markers are excluded');
    if (operation === 'delete_marker') {
      await this.context.assertIdentity();
      await this.assertMarkerUnchanged(number, existing);
      await this.context.request('ClearMemoryLocation', { location_list: [number] });
      await this.context.assertIdentity();
      const after = await this.context.collect('GetMemoryLocations', 'memory_locations');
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
    let timing: { rate: string; origin: string; sampleRate: bigint } | undefined;
    if (args.start_time !== undefined || operation === 'create_marker') {
      const rate = frameRate((await this.context.request('GetSessionTimeCodeRate')).current_setting);
      const start = parseTimecode(args.start_time, rate).text;
      const origin = str((await this.context.request('GetSessionStartTime')).session_start_time, 'session start');
      const rawSampleRate = (await this.context.request('GetSessionSampleRate')).sample_rate;
      const samples = sampleRate(rawSampleRate);
      const pull = (await this.context.request('GetSessionAudioRatePullSettings')).current_setting;
      if (!noAudioPull(pull)) throw new Error('Marker position writes require no audio rate pull; this configuration is not supported');
      expectedSample = timecodeToSamples(start, origin, rate, samples);
      timing = { rate: rate.name, origin, sampleRate: samples };
      body.start_time = start; body.end_time = start;
    }
    if (operation === 'create_marker') Object.assign(body, { time_properties: 'TProperties_Marker', reference: 'MLReference_Absolute',
      comments: body.comments ?? '', location: 'MarkerLocation_MainRuler', general_properties: {
        zoom_settings: false, pre_post_roll_times: false, track_visibility: false, track_heights: false,
        group_enables: false, window_configuration: false,
      } });
    // This full edit payload preserves the existing ruler, reference, general properties and color.
    const selectionBefore = await this.context.selection('TLType_Samples');
    await this.context.assertIdentity();
    await this.assertMarkerUnchanged(number, existing);
    if (timing && (frameRate((await this.context.request('GetSessionTimeCodeRate')).current_setting).name !== timing.rate ||
        (await this.context.request('GetSessionStartTime')).session_start_time !== timing.origin ||
        sampleRate((await this.context.request('GetSessionSampleRate')).sample_rate) !== timing.sampleRate ||
        !noAudioPull((await this.context.request('GetSessionAudioRatePullSettings')).current_setting))) {
      throw new Error('Session timing changed during marker preflight; no marker command sent');
    }
    await this.context.request(operation === 'create_marker' ? 'CreateMemoryLocation' : 'EditMemoryLocation', body);
    let marker: Row | undefined;
    try {
      await this.context.assertIdentity();
      const after = await this.context.collect('GetMemoryLocations', 'memory_locations');
      marker = after.rows.find(r => r.number === number);
      let mismatch = !after.complete || !marker;
      if (marker) {
        if (operation === 'create_marker') {
          for (const key of ['name', 'comments']) {
            if (args[key] !== undefined && marker[key] !== args[key]) mismatch = true;
          }
        } else {
          for (const key of ['name', 'comments']) if (body[key] !== undefined && marker[key] !== body[key]) mismatch = true;
        }
        if (expectedSample !== undefined && (String(marker.start_time) !== expectedSample || String(marker.end_time) !== expectedSample)) mismatch = true;
        if (existing) {
          for (const key of ['location', 'track_name', 'reference', 'time_properties', 'color_index', 'general_properties']) {
            if (JSON.stringify(existing[key]) !== JSON.stringify(marker[key])) mismatch = true;
          }
          for (const key of ['name', 'comments', 'start_time', 'end_time']) {
            const requested = key === 'end_time' ? args.start_time : args[key];
            if (requested === undefined && existing[key] !== marker[key]) mismatch = true;
          }
        }
      }
      if (mismatch) throw new Error('Marker readback did not match; inspect Pro Tools before retrying');
    } finally {
      // Only restore after a successful command reply. A command timeout has an unknown outcome.
      await this.restoreSelection(selectionBefore);
    }
    return { changed: true, marker, time_unit: 'samples_from_session_start', timeline_selection_restored: true };
  }

  async assertMarkerUnchanged(number: number, expected: Row | undefined): Promise<void> {
    if (expected) {
      const keys = ['name', 'start_time', 'end_time', 'location'];
      if (expected.location === 'MarkerLocation_NamedRuler') keys.push('track_name');
      const missing = keys.filter(key => expected[key] === undefined || expected[key] === null);
      if (missing.length) throw new Error(`Incomplete marker snapshot: ${missing.join(', ')}; refusing mutation`);
      if (typeof expected.name !== 'string' ||
          (expected.location === 'MarkerLocation_NamedRuler' &&
            (typeof expected.track_name !== 'string' || !expected.track_name.trim()))) {
        throw new Error('Incomplete marker snapshot: name or ruler; refusing mutation');
      }
    }
    const page = await this.context.collect('GetMemoryLocations', 'memory_locations');
    const current = page.rows.find(r => r.number === number);
    if (!page.complete || JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('Marker changed during preflight; no marker command sent');
  }

  isSupportedMarkerRuler(marker: Row): boolean {
    // Pro Tools 26.11 reports the default ruler ("标记点") and secondary named
    // rulers ("标记点 2", "标记点 3") as MarkerLocation_NamedRuler.
    // Keep track markers excluded because track-specific targeting is not modeled.
    return ['MarkerLocation_MainRuler', 'MLC_MainRuler', 'MarkerLocation_NamedRuler'].includes(String(marker.location));
  }

  async restoreSelection(before: Row): Promise<void> {
    const current = await this.context.selection('TLType_Samples');
    const keys = ['play_start_marker_time', 'in_time', 'out_time', 'pre_roll_start_time', 'post_roll_stop_time', 'pre_roll_enabled', 'post_roll_enabled'];
    if (keys.every(k => before[k] === current[k])) return;
    await this.context.assertIdentity();
    const body: Row = { location_type: 'TLType_Samples', propagate_to_satellites: 'TBool_False' };
    for (const k of keys) {
      if (before[k] === undefined) throw new Error('Cannot restore incomplete timeline selection; inspect Pro Tools');
      body[k] = typeof before[k] === 'boolean' ? (before[k] ? 'TBool_True' : 'TBool_False') : before[k];
    }
    await this.context.request('SetTimelineSelection', body);
    await this.context.assertIdentity();
    const restored = await this.context.selection('TLType_Samples');
    if (!keys.every(k => before[k] === restored[k])) throw new Error('Marker command finished but timeline selection restoration was not verified');
  }
}
