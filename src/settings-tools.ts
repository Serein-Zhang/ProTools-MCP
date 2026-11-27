import { isDeepStrictEqual } from 'node:util';

type Row = Record<string, unknown>;
export const editorSettingNames = ['edit_mode', 'edit_tool', 'main_counter', 'sub_counter', 'edit_mode_options'] as const;
export const sessionSettingNames = ['audio_format', 'bit_depth', 'interleaved', 'timecode_rate', 'feetframes_rate', 'audio_pull', 'video_pull', 'start_time', 'length', 'tempo_mode'] as const;
export const transportModeNames = ['playback_mode', 'record_mode'] as const;
export const settingsToolNames = ['get_editor_settings', 'set_editor_settings', 'get_session_settings', 'set_session_settings', 'get_transport_modes', 'set_transport_modes'] as const;
export const editModeOptionNames = ['tab_to_transients', 'link_timeline_and_edit_selection', 'link_track_and_edit_selection', 'insertion_follows_playback', 'automation_follows_edit', 'markers_follow_edit', 'mirrored_midi_editing', 'layered_editing'] as const;

type Setting = typeof editorSettingNames[number] | typeof sessionSettingNames[number] | typeof transportModeNames[number];
export interface SettingsContext {
  /** The caller performs catalog validation, permission checks and pending-write bookkeeping. */
  request(command: string, params?: Row): Promise<Row>;
  /** Bound to the saved session identity checked by the caller. */
  assertIdentity(): Promise<void>;
  /** Must reject both moving transport and any recording/record-armed state. */
  requireStopped(): Promise<void>;
}

interface Definition {
  get: string;
  set: string;
  input: string;
  output: string;
  kind: 'enum' | 'bool' | 'counter' | 'options' | 'time' | 'start' | 'playback' | 'tempo';
  prefixes?: readonly string[];
  canonicalPrefix?: string;
}
const definitions: Record<Setting, Definition> = {
  edit_mode: { get: 'GetEditMode', set: 'SetEditMode', input: 'edit_mode', output: 'current_setting', kind: 'enum', prefixes: ['EMode_', 'EMO_'], canonicalPrefix: 'EMode_' },
  edit_tool: { get: 'GetEditTool', set: 'SetEditTool', input: 'edit_tool', output: 'current_setting', kind: 'enum', prefixes: ['ETool_', 'ET_'], canonicalPrefix: 'ETool_' },
  main_counter: { get: 'GetMainCounterFormat', set: 'SetMainCounterFormat', input: 'location_type', output: 'current_type', kind: 'counter' },
  sub_counter: { get: 'GetSubCounterFormat', set: 'SetSubCounterFormat', input: 'location_type', output: 'current_type', kind: 'counter' },
  edit_mode_options: { get: 'GetEditModeOptions', set: 'SetEditModeOptions', input: 'edit_mode_options', output: 'edit_mode_options', kind: 'options' },
  audio_format: { get: 'GetSessionAudioFormat', set: 'SetSessionAudioFormat', input: 'audio_format', output: 'current_setting', kind: 'enum', prefixes: ['SAFormat_', 'SAF_'], canonicalPrefix: 'SAFormat_' },
  bit_depth: { get: 'GetSessionBitDepth', set: 'SetSessionBitDepth', input: 'bit_depth', output: 'current_setting', kind: 'enum', prefixes: ['BDepth_'], canonicalPrefix: 'BDepth_' },
  interleaved: { get: 'GetSessionInterleavedState', set: 'SetSessionInterleavedState', input: 'interleaved_state', output: 'current_setting', kind: 'bool' },
  timecode_rate: { get: 'GetSessionTimeCodeRate', set: 'SetSessionTimeCodeRate', input: 'time_code_rate', output: 'current_setting', kind: 'enum', prefixes: ['STCRate_', 'SSTCRate_', 'STCR_'], canonicalPrefix: 'STCRate_' },
  feetframes_rate: { get: 'GetSessionFeetFramesRate', set: 'SetSessionFeetFramesRate', input: 'feet_frames_rate', output: 'current_setting', kind: 'enum', prefixes: ['SFFRate_', 'SFFR_'], canonicalPrefix: 'SFFRate_' },
  audio_pull: { get: 'GetSessionAudioRatePullSettings', set: 'SetSessionAudioRatePullSettings', input: 'audio_rate_pull', output: 'current_setting', kind: 'enum', prefixes: ['SRPull_', 'SRP_'], canonicalPrefix: 'SRPull_' },
  video_pull: { get: 'GetSessionVideoRatePullSettings', set: 'SetSessionVideoRatePullSettings', input: 'video_rate_pull', output: 'current_setting', kind: 'enum', prefixes: ['SRPull_', 'SRP_'], canonicalPrefix: 'SRPull_' },
  start_time: { get: 'GetSessionStartTime', set: 'SetSessionStartTime', input: 'session_start_time', output: 'session_start_time', kind: 'start' },
  length: { get: 'GetSessionLength', set: 'SetSessionLength', input: 'session_length', output: 'session_length', kind: 'time' },
  tempo_mode: { get: 'GetSessionTempoMode', set: 'SetSessionTempoMode', input: 'mode', output: 'mode', kind: 'tempo' },
  playback_mode: { get: 'GetPlaybackMode', set: 'SetPlaybackMode', input: 'playback_mode', output: 'current_settings', kind: 'playback', prefixes: ['PMode_', 'PM_'], canonicalPrefix: 'PMode_' },
  record_mode: { get: 'GetRecordMode', set: 'SetRecordMode', input: 'record_mode', output: 'current_setting', kind: 'enum', prefixes: ['RMode_', 'RM_'], canonicalPrefix: 'RMode_' },
};
interface Snapshot { current: unknown; possible_values?: unknown[]; native_response: Row; counter_encoding?: 'location_type' | 'time_scale' }
function object(value: unknown): value is Row { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || value.includes('\0')) throw new Error(`Invalid ${label}; use a nonempty native string.`);
  return value;
}
function nativeTime(value: unknown): string {
  // Preserve native textual units; this helper does not independently calculate
  // time or move clips to test the effect of changing the session start.
  return string(value, 'native time').trim();
}
function comparableTime(value: unknown): string {
  return nativeTime(value).replace(/(\d{2,}:\d{2}:\d{2}[:;]\d{2,3})\.0{1,2}$/, '$1');
}
const tempoModes = ['STMode_Manual', 'STMode_Ruler'] as const;
const tempoKeys = ['mode', 'manual_tempo_bpm', 'tempo_resolution'] as const;
/** Normalizes a GetSessionTempoMode body or a requested value; manual fields are valid only in manual mode. */
function tempoValue(value: unknown, label: string): Row {
  if (!object(value) || Object.keys(value).some(key => !(tempoKeys as readonly string[]).includes(key))) {
    throw new Error(`${label} must be an object containing mode and, for STMode_Manual only, optional manual_tempo_bpm and tempo_resolution.`);
  }
  if (!(tempoModes as readonly unknown[]).includes(value.mode)) throw new Error(`${label} mode must be STMode_Manual or STMode_Ruler.`);
  const out: Row = { mode: value.mode };
  if (value.manual_tempo_bpm !== undefined) {
    if (typeof value.manual_tempo_bpm !== 'number' || !Number.isFinite(value.manual_tempo_bpm) || value.manual_tempo_bpm < 5 || value.manual_tempo_bpm > 500) {
      throw new Error(`${label} manual_tempo_bpm must be a number from 5 to 500.`);
    }
    out.manual_tempo_bpm = value.manual_tempo_bpm;
  }
  if (value.tempo_resolution !== undefined) {
    if (typeof value.tempo_resolution !== 'string' || !/^TR_[A-Za-z]+$/.test(value.tempo_resolution) || value.tempo_resolution === 'TR_Unknown') {
      throw new Error(`${label} tempo_resolution must be a native TR_* name other than TR_Unknown.`);
    }
    out.tempo_resolution = value.tempo_resolution;
  }
  return out;
}
function enumKey(setting: Setting, value: unknown): string {
  const name = string(value, `${setting} enum`);
  if (setting === 'bit_depth') {
    const legacy: Record<string, string> = { Bit_None: 'None', Bit16: '16', Bit24: '24', Bit32Float: '32Float' };
    if (Object.hasOwn(legacy, name)) return legacy[name]!;
  }
  const prefixes = definitions[setting].kind === 'counter' ? ['TLType_', 'TOOptions_'] : definitions[setting].prefixes ?? [];
  const prefix = prefixes.find(candidate => name.startsWith(candidate));
  const key = prefix ? name.slice(prefix.length) : definitions[setting].kind === 'counter' && ['Samples', 'TimeCode', 'MinSecs', 'BarsBeats', 'FeetFrames'].includes(name) ? name : undefined;
  if (!key || key === 'Unknown') throw new Error(`Unsupported ${setting} enum name: ${name}. Use a value returned by its getter.`);
  return key;
}
function enumEqual(setting: Setting, first: unknown, second: unknown): boolean {
  try { return enumKey(setting, first) === enumKey(setting, second); } catch { return false; }
}

/** Verified readback helpers; all command execution and session ownership remain in the caller. */
export class SettingsTools {
  constructor(private readonly context: SettingsContext) {}

  async execute(tool: string, args: Row = {}): Promise<Row> {
    const family = tool.endsWith('_editor_settings') ? editorSettingNames : tool.endsWith('_session_settings') ? sessionSettingNames : tool.endsWith('_transport_modes') ? transportModeNames : undefined;
    if (!family || !(settingsToolNames as readonly string[]).includes(tool)) throw new Error(`Unknown settings tool: ${tool}`);
    const setting = args.setting;
    if (setting !== undefined && (typeof setting !== 'string' || !(family as readonly string[]).includes(setting))) throw new Error(`Invalid setting for ${tool}.`);
    if (tool.startsWith('get_')) {
      if (Object.keys(args).some(key => key !== 'setting' && key !== 'expected_session_path')) throw new Error('Settings reads accept only an optional setting selector.');
      const selected = setting === undefined ? [...family] : [setting as Setting];
      await this.context.assertIdentity();
      const settings: Row = {};
      for (const key of selected) {
        // The tempo getter exists only from Pro Tools 2026.11. An unfiltered read on an
        // older host or catalog reports that one setting as unavailable, not a failed read.
        if (key === 'tempo_mode' && setting === undefined) {
          try { settings[key] = await this.read(key); }
          catch (error) { settings[key] = { unavailable: true, reason: error instanceof Error ? error.message : String(error) }; }
        } else settings[key] = await this.read(key);
        await this.context.assertIdentity();
      }
      return { settings, evidence: 'Native Get responses; available values are host-reported, not proof that each Set has been tested.', verified: false };
    }
    if (setting === undefined || !Object.hasOwn(args, 'value') || Object.keys(args).some(key => !['setting', 'value', 'expected_session_path'].includes(key))) {
      throw new Error('Each settings mutation requires exactly one setting and value.');
    }
    return this.set(setting as Setting, args.value);
  }

  private async read(setting: Setting): Promise<Snapshot> {
    const definition = definitions[setting];
    const response = await this.context.request(definition.get, {});
    if (!object(response)) throw new Error(`${definition.get} returned a malformed body.`);
    if (definition.kind === 'counter') {
      const modern = Object.hasOwn(response, 'current_type');
      const current = response[modern ? 'current_type' : 'current_setting'];
      enumKey(setting, current);
      const possible = response[modern ? 'possible_types' : 'possible_settings'];
      return { current, ...(Array.isArray(possible) ? { possible_values: possible } : {}), native_response: response,
        counter_encoding: modern ? 'location_type' : 'time_scale' };
    }
    if (definition.kind === 'tempo') {
      const manual = response.mode === 'STMode_Manual';
      const current = tempoValue(Object.fromEntries(tempoKeys.filter(key => response[key] !== undefined && (manual || key === 'mode')).map(key => [key, response[key]])), 'GetSessionTempoMode response');
      return { current, possible_values: [...tempoModes], native_response: response };
    }
    const current = response[definition.output];
    if (definition.kind === 'options') {
      if (!object(current) || Object.entries(current).some(([, value]) => typeof value !== 'boolean')) throw new Error('GetEditModeOptions did not return a boolean options object.');
    } else if (definition.kind === 'bool') {
      if (typeof current !== 'boolean') throw new Error(`${definition.get} did not return a boolean current_setting.`);
    } else if (definition.kind === 'time' || definition.kind === 'start') nativeTime(current);
    else if (definition.kind === 'playback') {
      if (!Array.isArray(current) || !current.length) throw new Error('GetPlaybackMode did not return active mode names.');
      for (const item of current) enumKey(setting, item);
    } else enumKey(setting, current);
    return { current: structuredClone(current), ...(Array.isArray(response.possible_settings) ? { possible_values: response.possible_settings } : {}), native_response: response };
  }

  private prepare(setting: Setting, value: unknown, before: Snapshot): { params: Row; expected: unknown } {
    const definition = definitions[setting];
    if (definition.kind === 'options') {
      if (!object(value) || Object.keys(value).length !== 1) throw new Error('edit_mode_options value must contain exactly one boolean option.');
      const [name, enabled] = Object.entries(value)[0]!;
      if (!(editModeOptionNames as readonly string[]).includes(name) || typeof enabled !== 'boolean') throw new Error('Unknown or nonboolean edit-mode option.');
      const current = before.current as Row;
      if (Object.keys(current).some(key => !(editModeOptionNames as readonly string[]).includes(key)) ||
          editModeOptionNames.some(key => typeof current[key] !== 'boolean')) {
        throw new Error('Cannot safely preserve all edit-mode options; the host response is incomplete or contains unknown options.');
      }
      const expected = { ...current, [name]: enabled };
      return { params: { edit_mode_options: expected }, expected };
    }
    if (definition.kind === 'start') {
      if (!object(value) || Object.keys(value).some(key => !['timecode', 'maintain_relative_position'].includes(key)) ||
          typeof value.maintain_relative_position !== 'boolean') {
        throw new Error('start_time value requires timecode and an explicit maintain_relative_position boolean.');
      }
      const timecode = nativeTime(value.timecode);
      return { params: { session_start_time: timecode, track_offset_opts: 'TOOptions_TimeCode', maintain_relative_position: value.maintain_relative_position }, expected: timecode };
    }
    if (definition.kind === 'tempo') {
      const expected = tempoValue(value, 'tempo_mode value');
      if (expected.mode === 'STMode_Ruler' && Object.keys(expected).length !== 1) throw new Error('STMode_Ruler follows the tempo ruler; manual_tempo_bpm and tempo_resolution are accepted only with STMode_Manual.');
      return { params: expected, expected };
    }
    if (definition.kind === 'time') { const time = nativeTime(value); return { params: { [definition.input]: time }, expected: time }; }
    if (definition.kind === 'bool') {
      if (typeof value !== 'boolean') throw new Error(`${setting} requires a boolean.`);
      return { params: { [definition.input]: value }, expected: value };
    }
    const key = enumKey(setting, value);
    const alreadyActive = definition.kind === 'playback'
      ? Array.isArray(before.current) && before.current.some(mode => enumEqual(setting, mode, value))
      : enumEqual(setting, before.current, value);
    if (!alreadyActive && (!before.possible_values?.length || !before.possible_values.some(possible => enumEqual(setting, possible, value)))) {
      throw new Error(`${setting} value was not advertised in this host's possible settings.`);
    }
    const prefix = definition.kind === 'counter' ? (before.counter_encoding === 'time_scale' ? 'TOOptions_' : 'TLType_') : definition.canonicalPrefix!;
    const expected = prefix + key;
    return { params: { [definition.kind === 'counter' ? before.counter_encoding! : definition.input]: expected,
      ...(setting === 'record_mode' ? { record_arm_transport: false } : {}) }, expected };
  }

  private matches(setting: Setting, current: unknown, expected: unknown): boolean {
    const kind = definitions[setting].kind;
    if (kind === 'tempo') {
      const now = current as Row, want = expected as Row;
      return now.mode === want.mode &&
        (want.manual_tempo_bpm === undefined || typeof now.manual_tempo_bpm === 'number' && Math.abs(now.manual_tempo_bpm - (want.manual_tempo_bpm as number)) < 0.01) &&
        (want.tempo_resolution === undefined || now.tempo_resolution === want.tempo_resolution);
    }
    if (kind === 'options' || kind === 'bool') return isDeepStrictEqual(current, expected);
    if (kind === 'start' || kind === 'time') return comparableTime(current) === comparableTime(expected);
    if (kind === 'playback') return Array.isArray(current) && current.some(mode => enumEqual(setting, mode, expected));
    return enumEqual(setting, current, expected);
  }

  private async set(setting: Setting, value: unknown): Promise<Row> {
    await this.context.requireStopped();
    await this.context.assertIdentity();
    const before = await this.read(setting);
    const prepared = this.prepare(setting, value, before);
    if (this.matches(setting, before.current, prepared.expected)) {
      await this.context.assertIdentity();
      return { setting, changed: false, mutation_sent: false, requested: structuredClone(value), before, after: before, verified: true,
        verification_scope: 'The requested native value was already present; no Set command was sent.' };
    }
    await this.context.requireStopped();
    await this.context.assertIdentity();
    if (setting === 'edit_mode_options') {
      // SetEditModeOptions carries a whole options message. Avoid overwriting a
      // user's intervening change while preserving unrelated booleans.
      const latest = await this.read(setting);
      if (!isDeepStrictEqual(latest.current, before.current)) throw new Error('Edit-mode options changed before the mutation; no Set command was sent.');
      await this.context.assertIdentity();
    }
    const nativeSetResponse = await this.context.request(definitions[setting].set, prepared.params);
    await this.context.assertIdentity();
    const after = await this.read(setting);
    await this.context.assertIdentity();
    await this.context.requireStopped();
    const verified = this.matches(setting, after.current, prepared.expected);
    if (!verified) {
      throw new Error(`Settings verification failed for ${setting}; the Set command may already have changed Pro Tools. Inspect the readback before deciding on another command; no automatic retry or rollback was attempted. ${JSON.stringify({ requested: value, before: before.current, after: after.current })}`);
    }
    return {
      setting, changed: !isDeepStrictEqual(before.current, after.current), mutation_sent: true,
      requested: structuredClone(value), native_request: prepared.params, native_set_response: nativeSetResponse,
      before, after, verified,
      verification_scope: definitions[setting].kind === 'playback'
        ? 'Requested playback-mode membership in GetPlaybackMode; inspect the returned complete mode list for other mode changes.'
        : setting === 'start_time'
          ? 'Session start-time Get readback only; clip positions and external sync were not independently verified.'
          : setting === 'edit_mode_options'
            ? 'All eight edit-mode booleans match the intended one-property update.'
            : setting === 'tempo_mode'
              ? 'GetSessionTempoMode readback of the requested fields only; existing tempo-ruler events and tick-based clip positions were not inspected.'
            : 'Native Get readback of this setting only; physical or downstream workflow behavior was not independently verified.',
    };
  }
}
