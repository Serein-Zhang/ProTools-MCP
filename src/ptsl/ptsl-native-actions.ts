import { z } from 'zod';

import manifest from '../../contract/ptsl-commands-26.11.1.json' with { type: 'json' };
import { commandPolicy } from '../policy.js';
import { editNativeActions } from './ptsl-edit-actions.js';
import { timeNativeActions } from './ptsl-time-actions.js';

const text = z.string().min(1).max(4096).regex(/^[^\0]+$/);
const id = z.string().min(1).max(256).regex(/^[^\0]+$/);
const idList = z.array(id).min(1).max(128).refine(v => new Set(v).size === v.length, 'IDs must be unique');
const i32 = z.number().int().min(-2147483648).max(2147483647);
const i64 = z.union([z.number().int(), z.string().regex(/^-?(?:0|[1-9]\d*)$/).max(20)
  .refine(s => BigInt(s) >= -(1n << 63n) && BigInt(s) < (1n << 63n), 'Expected signed int64')]);
const empty = z.strictObject({});
const pathGuard = text.describe('Exact path from get_session_info. Required for writes and event operations.');
const confirmation = z.literal(true).describe('Confirm the named destructive or recording action.');
const markerNumber = z.number().int().min(1).max(2147483647);
const expectedSelection = z.strictObject({ in_sample: z.string().regex(/^\d{1,19}$/),
  out_sample: z.string().regex(/^\d{1,19}$/), track_ids: idList });

const trackEventIds = ['EId_TrackRecordEnabledStateChanged', 'EId_TrackInputMonitorStateChanged', 'EId_TrackSoloStateChanged',
  'EId_TrackMuteStateChanged', 'EId_TrackNameChanged', 'EId_TrackMainOutChanged', 'EId_TrackDeleted'] as const;
const verifiedEventIds = ['EId_SessionOpened', 'EId_SessionCreated', 'EId_SessionClosed', 'EId_MenuItemSelected', ...trackEventIds] as const;
const unverifiedEventIds = ['EId_BatchJobStatusChanged'] as const;
const eventId = z.enum([...verifiedEventIds, ...unverifiedEventIds]).describe(
  'The 11 event IDs verified as accepted are session open/create/close, menu selection, and the seven track events. EId_BatchJobStatusChanged is retained but unverified.');
const eventData = z.string().max(8192).refine(value => {
  try { const decoded: unknown = JSON.parse(value); return decoded !== null && typeof decoded === 'object' && !Array.isArray(decoded); }
  catch { return false; }
}, 'Expected an encoded JSON object');
function hasTrackFilter(value: string): boolean {
  try {
    const decoded: unknown = JSON.parse(value);
    return decoded !== null && typeof decoded === 'object' && !Array.isArray(decoded) &&
      'track_id' in decoded && id.safeParse(decoded.track_id).success;
  } catch { return false; }
}
const eventParams = z.strictObject({ events: z.array(z.strictObject({
  event_id: eventId,
  event_data_json: eventData.optional().describe('Native event filter as an encoded JSON object. Track events require a track_id filter.'),
  track_id: id.optional().describe('Track-event filter; encoded by this tool as event_data_json containing {"track_id":"…"}; do not combine with event_data_json.'),
}).superRefine((event, ctx) => {
  const trackEvent = trackEventIds.some(id => id === event.event_id);
  if (event.track_id !== undefined && !trackEvent) ctx.addIssue({ code: 'custom', path: ['track_id'], message: 'track_id is only valid for track events' });
  if (event.track_id !== undefined && event.event_data_json !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['event_data_json'], message: 'Give either track_id or event_data_json, not both' });
  }
  if (trackEvent && event.track_id === undefined &&
      (event.event_data_json === undefined || !hasTrackFilter(event.event_data_json))) {
    ctx.addIssue({ code: 'custom', path: ['event_data_json'], message: 'Track events require a track_id filter' });
  }
})).min(1).max(32) });
export type NativeEventParams = z.infer<typeof eventParams>;
export function encodeEventParams(params: NativeEventParams) {
  return { events: params.events.map(({ track_id, ...event }) =>
    track_id === undefined ? event : { ...event, event_data_json: JSON.stringify({ track_id }) }) };
}
const pageLimit = z.number().int().min(1).max(500);

interface ActionSpec {
  command: string;
  params: z.ZodObject;
  selection?: boolean;
  confirm?: boolean;
  readback?: 'selection' | 'timeline' | 'transport' | 'markers' | 'marker_mode' | 'clips' | 'routing';
}
const groups: Readonly<Record<string, Readonly<Record<string, ActionSpec>>>> = {
  ...editNativeActions,
  ...timeNativeActions,
  select_tracks: {
    select_all_clips: { command: 'SelectAllClipsOnTrack', params: z.strictObject({ track_id: id.optional(), track_name: id.optional() })
      .refine(v => (v.track_id === undefined) !== (v.track_name === undefined), 'Give either track_id or track_name'), readback: 'selection' },
    extend_selection: { command: 'ExtendSelectionToTargetTracks', params: z.strictObject({ tracks_to_extend_to: idList }), readback: 'selection' },
  },
  set_editor_settings: {
    recall_zoom_preset: { command: 'RecallZoomPreset', params: z.strictObject({ zoom_preset: z.number().int().min(1).max(5) }) },
    show_renderer_window: { command: 'ShowRendererWindow', params: empty },
  },
  get_editor_settings: {
    get_color_palette: { command: 'GetColorPalette', params: z.strictObject({ color_palette_target: z.enum([
      'CPTarget_Tracks', 'CPTarget_ClipInstances', 'CPTarget_Clips', 'CPTarget_Groups', 'CPTarget_Markers',
    ]) }) },
  },
  get_markers: { get_manage_mode: { command: 'GetMemoryLocationsManageMode', params: empty } },
  edit_marker: {
    recall: { command: 'SelectMemoryLocation', params: z.strictObject({ number: markerNumber }), readback: 'timeline' },
    set_manage_mode: { command: 'SetMemoryLocationsManageMode', params: z.strictObject({ enabled: z.boolean() }), readback: 'marker_mode' },
  },
  delete_marker: { clear_all: { command: 'ClearAllMemoryLocations', params: empty, confirm: true, readback: 'markers' } },
  media_command: {
    refresh_target_audio_files: { command: 'RefreshTargetAudioFiles', params: z.strictObject({ file_list: z.array(text).min(1).max(128) }) },
    refresh_all_modified_audio_files: { command: 'RefreshAllModifiedAudioFiles', params: empty },
    enable_cue_pro_video_plugin: { command: 'EnableCueProVideoPlugIn', params: z.strictObject({ enable: z.boolean() }) },
    update_video: { command: 'UpdateVideo', params: z.strictObject({ frame_position: i64 }) },
  },
  get_media_info: {
    get_file_location: { command: 'GetFileLocation', params: z.strictObject({ page_limit: pageLimit.optional(),
      file_filters: z.array(z.enum(['FLTFilter_AllFiles', 'FLTFilter_OnTimelineFiles', 'FLTFilter_NotOnTimelineFiles',
        'FLTFilter_OnlineFiles', 'FLTFilter_OfflineFiles', 'FLTFilter_AudioFiles', 'FLTFilter_VideoFiles', 'FLTFilter_RenderedFiles',
        'FLTFilter_SelectedClipsTimeline', 'FLTFilter_SelectedClipsClipsList'])).max(10).optional(),
      pagination_request: z.strictObject({ limit: pageLimit.optional(), offset: z.number().int().min(0).max(2147483647).optional() }).optional(),
    }) },
    get_media_file_info: { command: 'GetMediaFileInfo', params: z.strictObject({ file_id: id }) },
  },
  get_capabilities: { get_dynamic_properties: { command: 'GetDynamicProperties',
    params: z.strictObject({ property_type: z.enum(['DPType_CodecInfo', 'DPType_DolbyAtmosInfo']) }) } },
  get_signal_paths: {
    get_monitor_output: { command: 'GetMonitorOutputPath', params: empty },
    get_renderer_output: { command: 'GetRendererOutSignalPath', params: empty },
  },
  delete_signal_paths: { delete: { command: 'DeleteSignalPaths', params: z.strictObject({ signalpath_ids: idList }), confirm: true, readback: 'routing' } },
  transport_command: {
    play_half_speed: { command: 'PlayHalfSpeed', params: empty, readback: 'transport' },
    toggle_record_enable: { command: 'ToggleRecordEnable', params: empty, confirm: true, readback: 'transport' },
    record_half_speed: { command: 'RecordHalfSpeed', params: empty, confirm: true, readback: 'transport' },
    begin_scrub: { command: 'BeginScrub', params: z.strictObject({ start_position: i64 }), readback: 'transport' },
    continue_scrub: { command: 'ContinueScrub', params: z.strictObject({ velocity: i32 }), readback: 'transport' },
    end_scrub: { command: 'EndScrub', params: empty, readback: 'transport' },
  },
  event_command: {
    subscribe: { command: 'SubscribeToEvents', params: eventParams },
    poll: { command: 'PollEvents', params: z.strictObject({
      timeout_ms: z.number().int().min(100).max(60_000).optional()
        .describe('Maximum poll wait in milliseconds (100–60000); omitted uses the configured PTSL timeout.'),
    }) },
    unsubscribe: { command: 'UnsubscribeFromEvents', params: eventParams },
    install_menu_handler: { command: 'InstallMenuHandler', params: z.strictObject({ menu_info: z.strictObject({
      menu_area: z.enum(['MArea_Import', 'MArea_Export']),
      menu_label: z.array(z.strictObject({ locale: id, ui_string: id })).min(1).max(32),
    }) }) },
    uninstall_menu_handler: { command: 'UninstallMenuHandler', params: z.strictObject({ menu_item_id: id }) },
  },
  get_batch_job_status: { get_status: { command: 'GetBatchJobStatus', params: z.strictObject({ id }) } },
};

export const nativeOnlyTools: ReadonlySet<string> = new Set(['get_media_info', 'delete_signal_paths', 'transport_command', 'event_command', 'get_batch_job_status']);
export const nativeActionToolNames = Object.keys(groups);
export interface NativeAction extends ActionSpec { tool: string; action: string; id: number; write: boolean }
const commandIds = new Map(manifest.map(entry => [entry.name, entry.id]));
const byCommand = new Map<string, NativeAction>();
const byId = new Map<number, NativeAction>();
const byTool = new Map<string, Map<string, NativeAction>>();
for (const [tool, actions] of Object.entries(groups)) {
  const routes = new Map<string, NativeAction>();
  byTool.set(tool, routes);
  for (const [action, spec] of Object.entries(actions)) {
    const id = commandIds.get(spec.command);
    const policy = commandPolicy(spec.command);
    if (id === undefined || byId.has(id) || policy.permission === 'blocked' || policy.unclassified) throw new Error(`Invalid PTSL route for ${spec.command}`);
    const route = { ...spec, id, tool, action, write: policy.permission !== 'read' };
    byCommand.set(spec.command.toLowerCase(), route);
    byId.set(id, route);
    routes.set(action, route);
  }
}

export function findNativeAction(name: string, id?: number): NativeAction | undefined {
  return (id === undefined ? undefined : byId.get(id)) ?? byCommand.get(name.replace(/^CId_/i, '').toLowerCase());
}

export function resolveNativeAction(tool: string, args: Record<string, unknown>): NativeAction | undefined {
  return typeof args.action === 'string' ? byTool.get(tool)?.get(args.action) : undefined;
}

export function nativeInput(route: NativeAction) {
  return z.strictObject({ action: z.literal(route.action), params: route.params.prefault({}),
    ...(route.write ? { expected_session_path: pathGuard } : {}),
    ...(route.confirm ? { confirm: confirmation } : {}),
    ...(route.selection ? { expected_selection: expectedSelection } : {}),
  });
}

export function addNativeActions(tool: string, legacy: z.ZodObject): z.ZodObject {
  const routes = byTool.get(tool);
  if (!routes) return legacy;
  const only = nativeOnlyTools.has(tool);
  const specs = [...routes.values()];
  const params = specs.map(r => r.params.describe(`${r.action}: ${r.command}`));
  const action = z.enum(specs.map(r => r.action));
  const legacyAction = legacy.shape.action;
  const combinedAction = legacyAction ? z.union([legacyAction, action]) : only ? action : action.optional();
  const legacyParams = legacy.shape.params;
  const nativeParams = params.length === 1 ? params[0]! : z.union(params);
  const shaped = {
    ...Object.fromEntries(Object.entries(legacy.shape).map(([key, schema]) => [key, (schema as z.ZodType).optional()])),
    action: combinedAction,
    params: (legacyParams ? z.union([legacyParams, nativeParams]) : nativeParams).optional(),
    ...(specs.some(r => r.write) ? { expected_session_path:
      specs.every(r => r.write) && (only || legacy.shape.expected_session_path) ? pathGuard : pathGuard.optional() } : {}),
    ...(specs.some(r => r.confirm) ? { confirm: confirmation.optional() } : {}),
    ...(specs.some(r => r.selection) ? { expected_selection: expectedSelection.optional() } : {}),
  };
  // MCP tools/list requires an object-shaped schema. Each branch is still strict when called.
  return z.strictObject(shaped).superRefine((value, ctx) => {
    const route = resolveNativeAction(tool, value);
    const parsed = (route ? nativeInput(route) : legacy).safeParse(value);
    if (!parsed.success) for (const issue of parsed.error.issues) ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
  });
}

export function describeNativeActions(tool: string): string {
  const routes = byTool.get(tool);
  if (!routes) return '';
  return ` Dedicated PTSL actions: ${[...routes.values()].map(r => `${r.action} (${r.command}${r.confirm ? ', confirm: true' : ''}${r.selection ? ', expected_selection required' : ''})`).join('; ')}. Pass native fields under params; host support and verification are reported separately.`;
}
