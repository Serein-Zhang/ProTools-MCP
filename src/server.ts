import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Config } from './config.js';
import { projectRoot } from './project-root.js';
import { PtslCommandError, ptslErrorDetails } from './ptsl.js';
import { commandPolicy } from './policy.js';
import { PlaylistError } from './tools/playlist-tools.js';
import { TrackInsertionError, trackInsertionPositions } from './tools/track-tools.js';
import { editorSettingNames, sessionSettingNames, transportModeNames } from './tools/settings-tools.js';
import { EDIT_ACTIONS } from './tools/edit-tools.js';
import { sessionReportSections } from './tools/session-report.js';
import { executeOfflineTool, offlineToolDefinitions } from './offline/index.js';
import { uiAdjustControls } from './ui/ui-tools.js';
import { huiStripSwitches } from './ui/hui-tools.js';
import { SESSION_ACTIONS, MEDIA_ACTIONS, HISTORY_ACTIONS } from './tools/workflows.js';
import { SERVER_VERSION } from './version.js';
import { experimentalFailure, experimentalToolDefinitions, isExperimentalTool } from './tools/experimental-contract.js';
import { ExperimentalError } from './ptsl/experimental-ptsl.js';
import { addNativeActions, describeNativeActions } from './ptsl/ptsl-native-actions.js';
import { changeSections } from './tools/change-tools.js';
import { SecurityState, parseSecurityLevel, securityLevels } from './security.js';

export interface ToolService {
  execute(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
}

const page = {
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(500).optional().describe('Rows per call; default 50. Continue with next_offset.'),
  fields: z.array(z.string().min(1).max(64)).min(1).max(32).optional().describe('Return only these row fields to keep the reply small, e.g. ["id","name"]. Nested values by dotted path, e.g. "track_attributes.is_muted"; on tracks a bare attribute name such as "is_muted" also works.'),
};
const search = { ...page, query: z.string().max(256).optional() };
const groupsSuspended = z.boolean().optional().describe('mute/solo only. true = skip the Group List check because the user has confirmed that no enabled group will carry this change. Not needed after suspending or deactivating groups: the list then reads no enabled group and the call passes without it. Do not set it to get past the refusal without that confirmation.');
const sessionPath = z.string().min(1).max(4096).describe('Exact path returned by get_session_info. Required on every state-changing call at security level GUARDED; at RELAXED and FULL it may be omitted and the open session is used.');
const guard = { expected_session_path: sessionPath.optional() };
const tc = z.string().regex(/^\d{2}:\d{2}:\d{2}[:;]\d{2}(?:\.\d{2})?$/).describe('SMPTE HH:MM:SS:FF[.ss] at the current session frame rate, with optional hundredth-frame subframes. Unsupported rates fail explicitly.');
const markerNumber = z.number().int().min(1).max(99999);
const timeType = z.enum(['samples', 'timecode', 'seconds', 'ticks', 'frames', 'bars_beats', 'min_secs', 'feet_frames']);
const id = z.string().min(1).max(256);
const playlistPage = {
  offset: z.number().int().min(0).max(2147483647).optional(),
  limit: z.number().int().min(1).max(500).optional(),
};
const samples = z.string().regex(/^(?:0|[1-9]\d*)$/).max(19);
const trackIds = z.array(id).min(1).max(128);
const activate = z.boolean().optional().describe('Allow an inactive track: activate it, change the output, make it inactive again, reading back each step. Needs tracks permission too.');
const actionEnum = <T extends Record<string, string>>(actions: T) => z.enum(Object.keys(actions) as [string, ...string[]]);
const nativeParams = z.record(z.string(), z.unknown()).optional();

const baseToolDefinitions = [
  { name: 'get_capabilities', description: 'Find public read/write/delete command counterparts by functional family. Pure computations and host metadata remain read-only. Reports known host restrictions without claiming untested commands work.', schema: z.strictObject({ query: z.string().max(256).optional() }), read: true },
  { name: 'create_tracks', description: 'Create 1–32 tracks at the end of the session by default. To insert new tracks, choose TIPoint_First, TIPoint_Last, TIPoint_Before or TIPoint_After; only Before and After require a unique insertion_point_track_name. Verifies new tracks and any explicit insertion by reading the track list. Requires tracks permission and stopped, unarmed transport. Does not save, reorder existing tracks, or move them into folders. Pro Tools chooses the new tracks\' outputs; see default_outputs and routing_warnings and assign outputs explicitly if needed.', schema: z.strictObject({ ...guard, count: z.number().int().min(1).max(32), name: z.string().min(1).max(128), type: z.string().regex(/^TType_/), format: z.string().regex(/^TFormat_/), timebase: z.string().regex(/^TTimebase_/), insertion_point_position: z.enum(trackInsertionPositions).optional(), insertion_point_track_name: id.optional() }), read: false },
  { name: 'delete_tracks', description: 'Delete exactly the supplied fresh track IDs after matching their expected names. This deletes track contents; folder members are retained. Explicit playlist/automation behavior is required. Verify absence after completion. No automatic undo or save.', schema: z.strictObject({ ...guard, track_ids: z.array(id).min(1).max(32), expected_track_names: z.array(z.string().min(1).max(256)).min(1).max(32), keep_folder_members: z.literal(true).optional(), keep_alternate_playlists: z.boolean(), coalesce_automation: z.boolean() }), read: false, destructive: true },
  { name: 'set_track_properties', description: 'Change exactly one property on a fresh track ID: height, timebase, or one-based palette color_index. Verify readback. Height requires navigation permission; others require tracks.', schema: z.strictObject({ ...guard, track_id: id, height: z.string().regex(/^THeight_/).optional(), timebase: z.string().regex(/^TTimebase_/).optional(), color_index: z.number().int().min(1).max(10000).optional() }).refine(a => [a.height, a.timebase, a.color_index].filter(v => v !== undefined).length === 1, 'Choose exactly one property'), read: false },
  { name: 'get_track_outputs', description: 'Read output signal-path IDs for one fresh track_id, or for many with track_ids (one host read per track; returns tracks[{track_id,track_name,signalpath_ids}] plus skipped[{track_id,reason}] for basic folders, video tracks, unknown IDs or failed reads). An empty list means unassigned. These IDs do not verify physical routing or sound. After a routing change made in the Pro Tools UI, outputs can read stale for a few seconds; read again before relying on them. get_signal_paths relates IDs to names and folders.', schema: z.strictObject({ track_id: id.optional(), track_ids: z.array(id).min(1).max(256).optional() }), read: true },
  { name: 'get_track_playlists', description: 'Read one PTSL page of playlist metadata for exactly one uniquely resolved track_id or track_name. Returns the native playlist rows and pagination without changing the selection or session. Defaults: limit 50, offset 0; use next_offset to continue.', schema: z.strictObject({ track_id: id.optional(), track_name: id.optional(), ...playlistPage }), read: true },
  { name: 'get_signal_paths', description: 'List signal-path names by kind (bus, output, physical_out, renderer; from the export source list) and the output IDs tracks use, with the tracks per ID and likely_folder_input when all of them sit in one routing folder. PTSL offers no name↔ID mapping, so names and IDs are reported side by side; the folder link is inferred. One host read per track.', schema: z.strictObject({}), read: true },
  { name: 'set_track_outputs', description: 'Assign existing signal-path IDs to one fresh track and verify returned assignments. Requires routing permission and stopped, unarmed transport. Does not create buses (PTSL CreateSignalPath cannot make a bus on Pro Tools 26.11; use a send\'s "New Track…" in Pro Tools). A readback that does not match yet is re-read for up to about 3 s. Pro Tools refuses inactive tracks: the call fails before sending unless activate_temporarily is true (also needs tracks permission), which activates, assigns, and makes the track inactive again, reading back each step. Dolby Atmos objects are not output assignments: a track is made an object in the Edit window Object column, which no tool here sets (see docs/ui-workflows.md).', schema: z.strictObject({ ...guard, track_id: id, signalpath_ids: z.array(id).min(1).max(32), activate_temporarily: activate }), read: false },
  { name: 'clear_track_outputs', description: 'Remove main-output assignments from one fresh track, then verify it is unassigned. Does not delete buses or signal paths. Requires routing permission. Inactive tracks are refused unless activate_temporarily is true, as for set_track_outputs.', schema: z.strictObject({ ...guard, track_id: id, activate_temporarily: activate }), read: false, destructive: true },
  { name: 'get_editor_settings', description: 'Read editor mode/tool, main/sub counter units and edit-mode options, including host-reported valid values.', schema: z.strictObject({ setting: z.enum(editorSettingNames).optional() }), read: true },
  { name: 'set_editor_settings', description: 'Change one editor setting and verify Get readback. Use native enum values from get_editor_settings. For edit_mode_options pass an object containing exactly one boolean option. Requires navigation permission.', schema: z.strictObject({ ...guard, setting: z.enum(editorSettingNames), value: z.unknown() }), read: false },
  { name: 'get_session_settings', description: 'Read writable session format/timing settings and host-reported possible values. No sample-rate setter is implied.', schema: z.strictObject({ setting: z.enum(sessionSettingNames).optional() }), read: true },
  { name: 'set_session_settings', description: 'Set one session-wide format/timing property and verify its Get response. Use native values from get_session_settings. start_time value requires {timecode, maintain_relative_position:boolean}; tempo_mode value requires {mode:STMode_Manual|STMode_Ruler} plus optional manual_tempo_bpm and tempo_resolution in manual mode (Pro Tools 2026.11+, setter unverified); it can move session contents. Requires session permission; does not save.', schema: z.strictObject({ ...guard, setting: z.enum(sessionSettingNames), value: z.unknown() }), read: false, destructive: true },
  { name: 'get_transport_modes', description: 'Read configured playback and recording modes and available values. Does not arm or start transport.', schema: z.strictObject({ setting: z.enum(transportModeNames).optional() }), read: true },
  { name: 'set_transport_modes', description: 'Set playback_mode or record_mode while stopped/unarmed, then verify. Use host enum strings. Recording mode explicitly leaves transport unarmed. Requires transport or recording permission respectively; does not start recording.', schema: z.strictObject({ ...guard, setting: z.enum(transportModeNames), value: z.string().min(1).max(256) }), read: false },
  { name: 'get_edit_selection', description: 'Read exact sample edit range, affected edit-track IDs and explicitly selected track IDs. Use this snapshot to bind edit_timeline to its intended target.', schema: z.strictObject({}), read: true },
  { name: 'select_tracks', description: 'Select tracks by fresh IDs using replace/add/subtract, checking unique names and reading back explicit selection IDs. May update linked edit selection. Requires navigation permission. A track inside a closed folder can be selected but not edited: the result then carries collapsed_folders and collapsed_folder_warning.', schema: z.strictObject({ ...guard, track_ids: trackIds, mode: z.enum(['replace', 'add', 'subtract']) }), read: false },
  { name: 'set_timeline_range', description: 'Set exact sample timeline start/end. Preserves roll settings and existing play-start unless play_start_sample is supplied. Verifies all timeline fields without timecode rounding. Requires navigation permission.', schema: z.strictObject({ ...guard, start_sample: samples, end_sample: samples, play_start_sample: samples.optional() }), read: false },
  { name: 'rename_clip', description: 'Resolve a fresh Clip List ID to its unique expected name, rename the clip without renaming its media file, and verify stable ID/name and other clip metadata. Ambiguous multichannel names are refused. Requires editing permission.', schema: z.strictObject({ ...guard, clip_id: id, expected_name: z.string().min(1).max(256), new_name: z.string().min(1).max(128) }), read: false },
  { name: 'edit_timeline', description: 'Apply one edit to the exact expected sample edit selection and edit-track IDs from get_edit_selection. Supports cut/copy/paste/clear/trim/duplicate/repeat/consolidate/group/ungroup/regroup/fades. repeat requires repeats; fades requires fade_preset_name and auto_adjust_bounds. Host completion is not audio or placement verification. The clipboard does not survive closing a session: paste after a copy made in another session fails (CEType_PT_Forbidden "disabled"); use media_command import_data instead. fades applies the preset at every clip boundary inside the selection: on butted loop clips each seam gets a fade-out and a fade-in (an audible dip), so for a loop bed select only a short range at its head or tail; the selection length is the fade length. Edits on tracks inside a closed folder (is_open false on any parent folder) are refused before sending, because Pro Tools accepts them, changes nothing and drops the track from the edit selection; an edit after which the edit selection has no tracks left is reported as an error. With layered editing on, paste keeps existing clips wherever the pasted material is empty (an uncovered, unfaded tail); pass clear_first:true to clear the range first (Clear, re-check the selection, then Paste; the clipboard is kept). Requires editing permission; no automatic retry/undo.', schema: z.strictObject({ ...guard, action: actionEnum(EDIT_ACTIONS), expected_selection: z.strictObject({ in_sample: samples, out_sample: samples, track_ids: trackIds }), repeats: z.number().int().min(1).max(1000).optional(), fade_preset_name: z.string().min(1).max(256).optional(), auto_adjust_bounds: z.boolean().optional(), clear_first: z.boolean().optional().describe('paste only: clear the selected range on the target tracks before pasting, so nothing old shows through gaps in the pasted material.') }), read: false, destructive: true },
  { name: 'spot_clips', description: 'Place known Clip List IDs on a fresh audio track ID at a sample location. Requires editing permission. Returns host completion only; inspect timeline placements afterward. Source IDs are not timeline instance IDs.', schema: z.strictObject({ ...guard, clip_ids: z.array(id).min(1).max(128), track_id: id, start_sample: samples }), read: false, destructive: true },
  {
    name: 'session_command', description: 'Create/open/close/save/save-as through validated native schemas. Read get_capabilities and describe_command for the action request fields. Explicit null path is allowed only for create/open with no session open. May replace current session or persist edits. Host completion requires separate file/state verification. open checks that params.session_path is a readable .ptx file before it closes the current session WITHOUT saving unless save_current:true (Pro Tools itself would save it silently, or show Save As for a backup opened from Session File Backups), and reports previous_session.file_modified and ptx_written. It then waits up to wait_seconds (default 600) for loading, confirming by the session path; if loading does not finish it reports the PACE/iLok "Software Activation" window and Pro Tools dialogs (missing files) and blocks other changes until get_session_info sees the session open. close reports disk_check the same way. Closing a session empties the Pro Tools clipboard, so copy in one session and paste in another fails (CEType_PT_Forbidden "disabled").', schema: z.strictObject({
      expected_session_path: guard.expected_session_path.nullable(), action: actionEnum(SESSION_ACTIONS), params: nativeParams,
      save_current: z.boolean().optional().describe('open only: save the session that is open now before opening the new one. Default false: it is closed without saving.'),
      wait_seconds: z.number().int().min(10).max(14400).optional().describe('open only: how long to wait for the session to finish loading (default 600).')
    }), read: false, destructive: true
  },
  { name: 'media_command', description: 'Import audio/video/session data, export mix/clips/AAF/session text/transcription, or bounce a track using validated native params. See get_capabilities and describe_command. Requires export permission and stopped/unarmed transport; may write files or import results. export_mix and bounce_track wait up to wait_seconds (default 3600) and return output_check with on-disk evidence and WAV metadata. Export checks for new or changed files matching file_name. Bounce checks the returned file_paths or changes matching file_name_prefix. If the wait runs out, Pro Tools may still be writing: do not resubmit. import_data with import_type IType_Session needs session_path plus every session_data option (audio_options, audio_handle_size, video_options, match_options, playlist_options, timecode_mapping_units, adjust_session_start_time_to_match_source) and track_data_to_import with clips_and_media, clip_gain, volume_automation and track_data_preset_path: a .ptpreset that Pro Tools saved from the Import Session Data dialog: tick Track Data to Import (e.g. Clips and Media, Clip Gain, Clip Effects), then Librarian menu > Save Settings As…, by default into ~/Documents/Pro Tools/Pro Tools Presets/Track Data to Import/; a hand-written file is refused. Missing fields are listed all at once before anything is sent. import_data with IType_Audio and audio_destination MDestination_NewTrack also needs audio_data.location_data, e.g. {location_type:"SLType_Start", location:{location:"0", time_type:"TLType_Samples"}}; it is checked before sending. A multichannel WAV without a channel layout comes in as one mono track per channel (FILE.A1, FILE.A2…; reported in import_notes): keep them as separate tracks unless the user asked for a multichannel track.', schema: z.strictObject({ ...guard, action: actionEnum(MEDIA_ACTIONS), params: nativeParams, wait_seconds: z.number().int().min(10).max(14400).optional().describe('How long to wait for Pro Tools to answer. export_mix and bounce_track default to 3600 (offline exports answer only when done); other actions use the normal 10 s.') }), read: false, destructive: true },
  { name: 'history_command', description: 'Undo or redo a bounded number of session history operations. This may affect edits made outside MCP; inspect returned operations and resulting state. Requires editing permission and exact session path. No automatic retry.', schema: z.strictObject({ ...guard, action: actionEnum(HISTORY_ACTIONS), levels: z.number().int().min(1).max(100).optional() }), read: false, destructive: true },
  { name: 'get_task_status', description: 'Read a known PTSL task handle, including pending or user-input status. Does not start, retry or cancel tasks. A missing/expired task is not evidence of completion.', schema: z.strictObject({ task_id: z.string().min(1).max(256) }), read: true },
  { name: 'get_clip_list', description: 'Read the session clip list with fresh pagination and optional name filter. Includes unused clips; these are not timeline placements. Handles live clip_list response naming.', schema: z.strictObject(search), read: true },
  { name: 'convert_time', description: 'Ask Pro Tools to convert one timeline location using current session timing. Supports samples, timecode, seconds, ticks, frames, bars/beats, minutes/seconds and feet/frames; timecode uses the validated non-drop-frame rates. Preserves raw host formatting alongside normalized output. Does not move the selection.', schema: z.strictObject({ location: z.string().min(1).max(256), from_type: timeType, to_type: timeType }), read: true },
  { name: 'set_track_state', description: 'Set a fresh track state and read back: mute/solo/solo_safe, hidden/open, inactive/frozen/online/Smart DSP, or recording/input-monitor states. Requires the corresponding mix/navigation/tracks/recording permission and stopped/unarmed transport. Record-enable arms the track; it does not start transport. Freeze can render files. Collateral changes are reported without automatic rollback. Groups: when a mix group that contains the track is enabled (including the ALL group), Pro Tools applies mute and solo to every member, and PTSL can neither see nor suspend groups. Before mute/solo the server reads the Edit window Group List through the UI helper and refuses, sending nothing, while any group is enabled and not suspended; suspend groups in Pro Tools (ui_invoke "track_suspend_groups" sends ⌘⇧G) and call again: suspended groups no longer read as enabled (ui_get_state active_mix_groups is empty). With the Edit window closed the list cannot be read and the write goes ahead with warning MIX_GROUPS_UNKNOWN. If a spread still happens, the error lists each affected track\'s pre-write mute/solo state to restore.', schema: z.strictObject({ ...guard, track_id: z.string().min(1).max(256), state: z.enum(['mute', 'hidden', 'inactive', 'solo', 'solo_safe', 'record_enabled', 'record_safe', 'input_monitor', 'smart_dsp', 'dsp_safe', 'frozen', 'online', 'open']), enabled: z.boolean(), groups_suspended: groupsSuspended }), read: false, destructive: true },
  { name: 'rename_track', description: 'Rename one track identified by its fresh ID, rejecting name collisions, then verify its identity and name. Requires tracks permission and exact session path.', schema: z.strictObject({ ...guard, track_id: z.string().min(1).max(256), new_name: z.string().min(1).max(128) }), read: false },
  { name: 'list_commands', description: 'Search the locally discovered Pro Tools PTSL command catalog. A schema entry is not proof of API entitlement or live functionality. Use describe_command before executing.', schema: z.strictObject({ query: z.string().max(256).optional(), limit: z.number().int().min(1).max(100).optional(), offset: z.number().int().min(0).max(1000000).optional(), detail: z.enum(['compact', 'full']).optional().describe('compact (default): name, permission, read_only and unclassified (when true). full: IDs, types, policy and capability; at most 20 per page.') }), read: true },
  { name: 'describe_command', description: 'Read a discovered PTSL request schema, enums and permission policy. Use type_name to inspect an unexpanded message or enum. Parameters must follow the schema exactly.', schema: z.strictObject({ command: z.string().min(1).max(128), depth: z.number().int().min(0).max(2).optional(), type_name: z.string().min(1).max(256).optional() }), read: true },
  { name: 'execute_command', description: 'Attempt one discovered PTSL command after strict parameter and policy validation. Reads need no permission; mutations require their permission and the exact saved-session path. Unclassified commands use advanced permissions and require a stopped, unarmed transport. Null only asserts no open session for CreateSession, OpenSession, HostReadyCheck or GetPTSLVersion. QuitProTools, authentication/API activation and batch execution/control are blocked. Host responses do not prove resulting state; query it separately. Never automatically retry a failed mutation.', schema: z.strictObject({ command: z.string().min(1).max(128), params: z.record(z.string(), z.unknown()).optional(), expected_session_path: guard.expected_session_path.nullable().optional() }), read: false, destructive: true },
  { name: 'get_session_info', description: 'Read the open session and, in the same call, what is needed before acting: path and name, sample rate, frame rate, start and length, PTSL version, permissions, and context — transport state, timeline selection in samples and timecode, selected tracks, track count and marker count. Call this first; pass context:false for identity only. With no session open it returns session:null. After an open that was still loading, pending_open reports whether it finished.', schema: z.strictObject({ context: z.boolean().optional() }), read: true },
  { name: 'get_track_list', description: 'Read a paginated track list with optional literal name filter. Rows are large; pass fields such as ["id","name","type"]. Track attributes can be fields too, by bare name or path: is_muted, is_soloed, is_hidden, is_inactive, is_selected, is_open, or "track_attributes.is_muted" (hidden/inactive/selected are TAState enums, not booleans).', schema: z.strictObject(search), read: true },
  { name: 'get_timeline_clips', description: 'Read audio clip and fade placements from a fresh session text export, in samples, with muted state, original timestamp and resolved track_id. Filter by track_name or track_id and by an overlapping sample range; include_sources joins each clip to its source file, channel and online state. This is the public substitute for the private playlist-element query. English and Simplified Chinese hosts; no MIDI, clip gain or audio content.', schema: z.strictObject({ ...search, track_name: z.string().min(1).max(256).optional(), track_id: id.optional(), track_ids: z.array(id).min(1).max(256).optional().describe('Several tracks at once, as in select_tracks; instead of track_id.'), range_start_sample: samples.optional(), range_end_sample: samples.optional(), include_fades: z.boolean().optional(), include_sources: z.boolean().optional() }), read: true },
  { name: 'get_session_report', description: 'Read session facts that have no public PTSL query, parsed from a fresh session text export. Sections: summary (counts, offline files and clips), tracks (state flags, comments and insert plug-in names per audio track), plugins (inventory with instance counts), files (media files with location and online state), clip_sources (clip-to-source-file mapping). Audio tracks only; English and Simplified Chinese hosts. fields works on every section; on summary it picks keys or dotted paths such as "host_counts.audio_tracks".', schema: z.strictObject({ ...search, section: z.enum(sessionReportSections).optional() }), read: true },
  { name: 'ui_get_state', description: 'Read Pro Tools interface state through macOS Accessibility: whether the helper has permission, front window kind, open dialog, text focus, selected track name, which menu/window/plug-in commands are available now and their on/off state, and the adjustable controls. Never activates Pro Tools. Pass command for one command, or category to filter. Use this before ui_invoke or ui_adjust.', schema: z.strictObject({ command: z.string().min(1).max(64).optional(), category: z.string().min(1).max(32).optional() }), read: true },
  { name: 'ui_request_permission', description: 'Ask macOS for the UI helper\'s permissions: the Accessibility prompt (named "System & App Protection Override" on macOS 27) and, when Full Disk Access is missing, open that settings page with the helper selected in Finder. Only the person at the computer can allow them; this changes nothing in Pro Tools.', schema: z.strictObject({}), read: false },
  { name: 'ui_invoke', description: 'Perform one interface command that PTSL does not provide, by its id from ui_get_state: menu commands, edit tools and modes, automation modes and enables, clip gain and clip effects views, AudioSuite and RX plug-in windows, Mix and other windows. Bound to the process and document read immediately before sending; refused while a dialog is open or a text field has focus; sent once. May bring Pro Tools to the front. Permission follows the command category. verified is true only when the helper saw the expected change. audiosuite_render writes new audio files and replaces the selected audio, and audiosuite_analyze sends the selection to the plug-in (RX Connect: to RX); both are sent without additional confirmation unless confirm_audio_processing is false. This tool does not verify their result.', schema: z.strictObject({ ...guard, command: z.string().min(1).max(64), confirm_audio_processing: z.boolean().optional().describe('Optional for AudioSuite Render and Analyze. Omit or pass true to proceed; false refuses to send.') }), read: false },
  { name: 'ui_adjust', description: 'Nudge one control by -10..10 steps: selected_fader or selected_pan (exactly one selected track; mix permission), clip_gain (one track, a clip range selected, transport stopped; editing permission), horizontal_zoom or waveform_zoom (navigation permission). Relative only; read the value before and after. Pass expected_track_name to refuse if another track is selected. clip_gain cannot read the clip\'s level: the reply gives estimated_change_db (0.5 dB per step at the default nudge). If the first nudge after a selection change stops part-way with clip_gain_selection_changed but PTSL shows the same selection, the remaining steps are sent once (continued_after_selection_check).', schema: z.strictObject({ ...guard, control: z.enum(uiAdjustControls), ticks: z.number().int().min(-10).max(10), expected_track_name: z.string().min(1).max(256).optional() }), read: false },
  { name: 'hui_get_state', description: 'Read the virtual HUI control surface: whether Pro Tools is connected to it, and for the eight tracks in the current bank the 4-character name, fader position (raw 0–16383), and select/mute/solo/record/automation lights. Returns the one-time Peripherals setup steps when Pro Tools is not connected.', schema: z.strictObject({}), read: true },
  { name: 'hui_set_fader', description: 'Move one track fader through the virtual HUI to a raw position 0–16383, touching it as a hand would, and read the echoed position. channel is the strip position 0–7; expected_strip_name must match the name shown on that strip. In an automation write mode during playback this writes automation. Requires mix permission.', schema: z.strictObject({ ...guard, channel: z.number().int().min(0).max(7), expected_strip_name: z.string().min(1).max(8), value: z.number().int().min(0).max(16383) }), read: false },
  { name: 'hui_write_fader_ramp', description: 'Write a volume automation curve in real time: holds the fader touched and moves it through {ms, value} points (raw 0–16383) while Pro Tools plays. Put the track in Touch or Latch and start playback first; the call lasts as long as the curve (max 10 minutes). Refused when not playing unless while_stopped is true. Result is not verified; inspect the volume lane. Requires mix permission.', schema: z.strictObject({ ...guard, channel: z.number().int().min(0).max(7), expected_strip_name: z.string().min(1).max(8), points: z.array(z.strictObject({ ms: z.number().int().min(0).max(600000), value: z.number().int().min(0).max(16383) })).min(2).max(2000), while_stopped: z.boolean().optional() }), read: false },
  { name: 'hui_strip_switch', description: 'Press select, mute or solo on one strip of the virtual HUI and read the strip light before and after. These are toggles. expected_strip_name must match. mute/solo need mix permission, select needs navigation. mute/solo are refused while the Edit window Group List shows an enabled group (they would follow the group); suspend groups in Pro Tools and call again.', schema: z.strictObject({ ...guard, channel: z.number().int().min(0).max(7), expected_strip_name: z.string().min(1).max(8), switch: z.enum(Object.keys(huiStripSwitches) as [string, ...string[]]), groups_suspended: groupsSuspended }), read: false },
  { name: 'hui_bank', description: 'Shift which eight tracks the virtual HUI shows, by one track or one bank of eight, and return the strip names before and after. Requires navigation permission.', schema: z.strictObject({ ...guard, direction: z.enum(['left', 'right']), by: z.enum(['bank', 'channel']).optional() }), read: false },
  { name: 'get_timeline_selection', description: 'Read the current timeline selection without moving it, as timecode and as samples.', schema: z.strictObject({}), read: true },
  { name: 'get_markers', description: 'Read session memory locations with pagination and optional name filter. Positions are samples plus start_timecode/end_timecode. Rows are large; pass fields such as ["number","name","start_time","start_timecode"].', schema: z.strictObject(search), read: true },
  { name: 'get_transport_state', description: 'Read playback/record state without changing it.', schema: z.strictObject({}), read: true },
  { name: 'get_session_changes', description: 'Report what changed in the open session since the previous call: transport state, timeline selection, tracks added, removed, renamed, reordered or with changed state (mute, solo, record, selection, visibility), memory locations, the clip list and, with section "timeline", clips placed, removed, moved or muted on audio tracks. The first call, and the first call after another session is opened, records a baseline and compares nothing. Use it to see what the user did by hand or to confirm that a write changed only what was intended; Pro Tools does not deliver change events, so this compares two reads. Read-only.',
    schema: z.strictObject({ sections: z.array(z.enum(changeSections)).min(1).max(changeSections.length).optional().describe('Default transport, selection, tracks, markers, clips. timeline runs a session text export.'),
      reset: z.boolean().optional().describe('Record a new baseline now and compare nothing.'), keep_baseline: z.boolean().optional().describe('Compare without moving the baseline, so the next call compares against the same moment.'),
      limit: z.number().int().min(1).max(500).optional().describe('Most rows per list; default 50. Totals are always exact.') }), read: true },
  { name: 'set_timeline_selection', description: 'Set the timeline selection, then read back. Give start_time/end_time in session timecode, or start_sample/end_sample in samples (exact; keeps roll settings; needs stopped transport). Requires navigation permission and exact session path.', schema: z.strictObject({ ...guard, start_time: tc.optional(), end_time: tc.optional(), start_sample: samples.optional(), end_sample: samples.optional() }), read: false },
  { name: 'create_marker', description: 'Create one main-ruler point marker in an unused number, then verify it. Requires markers permission and exact session path. Does not save the session.', schema: z.strictObject({ ...guard, number: markerNumber, name: z.string().min(1).max(256), start_time: tc, comments: z.string().max(999).optional() }), read: false },
  { name: 'edit_marker', description: 'Edit a main-ruler point marker, preserving unspecified fields, then verify it. Requires markers permission and exact session path.', schema: z.strictObject({ ...guard, number: markerNumber, name: z.string().min(1).max(256).optional(), start_time: tc.optional(), comments: z.string().max(999).optional() }), read: false },
  { name: 'delete_marker', description: 'Delete exactly one numbered marker and verify its absence. Requires markers permission and exact session path.', schema: z.strictObject({ ...guard, number: markerNumber }), read: false, destructive: true },
  { name: 'play', description: 'Start playback only if stopped and recording is not armed. Requires transport permission and exact session path. Never records.', schema: z.strictObject(guard), read: false },
  { name: 'stop', description: 'Stop the transport from any active state. This also ends a recording in progress and keeps what was recorded; it is the only way this server stops one. Requires transport permission and exact session path.', schema: z.strictObject(guard), read: false },
  { name: 'get_media_info', description: 'Read file locations or native source-file metadata in the open session.', schema: z.strictObject({}), read: true },
  { name: 'delete_signal_paths', description: 'Remove explicit signal-path IDs, not just their track assignments. Requires routing permission and a stopped, unarmed transport. Assignment readback is not proof a path was deleted.', schema: z.strictObject({}), read: false, destructive: true },
  { name: 'transport_command', description: 'Operate half-speed playback or recording, or toggle recording arm. Playback requires transport permission; recording requires recording permission and confirm: true.', schema: z.strictObject({}), read: false, destructive: true },
  { name: 'event_command', description: 'Subscribe, receive one event or unsubscribe on this PTSL connection. Use the same MCP process for every action. Poll waits on the bounded server stream. Requires advanced permission.', schema: z.strictObject({}), read: false, destructive: true },
  { name: 'get_batch_job_status', description: 'Look up an existing native batch ID. This never starts, completes or cancels a batch.', schema: z.strictObject({}), read: true },
  ...experimentalToolDefinitions,
] as const;

export const toolDefinitions = baseToolDefinitions.map(definition => ({
  ...definition,
  description: definition.description + describeNativeActions(definition.name),
  schema: definition.schema instanceof z.ZodObject ? addNativeActions(definition.name, definition.schema) : definition.schema,
}));

/** The agent skill that teaches a caller how Pro Tools works and how to use these tools. */
export const USAGE_GUIDE = { skill: 'protools-control', file: 'skills/protools-control/SKILL.md' } as const;

/** Sent in the MCP handshake: tool limits and the steps required before an in-session write. */
export const SERVER_INSTRUCTIONS = [
  'Pro Tools control through PTSL, a fixed set of UI commands (ui_*) and a virtual HUI (hui_*). Write tools need the exact path from get_session_info and are never retried automatically.',
  `Usage guide: the agent skill "${USAGE_GUIDE.skill}" (${USAGE_GUIDE.file} in this server's repository; get_server_status returns its absolute path as usage_guide.path). It gives the call order, ready-made parameters, how Pro Tools itself behaves, UI-only work and an error lookup. Load or read it before the first write instead of guessing parameters or searching the server source.`,
  'Execute actions the user has specified without asking for the same confirmation again; read the result back and report what was and was not verified. Experimental UI workflows can activate Pro Tools and open dialogs, and they refuse unrecognisable controls rather than guessing. Send, plug-in, track-structure and Atmos assign_object workflows have been verified live on Pro Tools 26.11.2 (Chinese UI); clip gain and Atmos create_map_and_assign have not.',
  '- Track moves and reordering use ui_track_structure_experimental; the Move to New Folder workflow and other foreground steps are documented in docs/ui-workflows.md. Its native workflow requires a provably matching selection and structure.',
  '- External Renderer Object mapping uses ui_atmos_object_experimental, not CreateSignalPath or set_track_outputs. Verify the target is not an LFE track; keep LFE on the bed LFE.',
  '- In the I/O Setup window Esc means Cancel and discards every change in it; do not press Esc there, even when the UI seems stuck. Open a popup first, then choose with arrow keys and Return (Return with the popup closed presses the default button, e.g. Create).',
  'Security level (READONLY, GUARDED, RELAXED, FULL) decides how much is checked and how often you should stop: get_session_info returns the current level with its guidance, which overrides the confirm-first, back-up-first and stop-on-mismatch habits above. Change it with set_security_level only when the user asks (for example by typing /security FULL); never raise it yourself to get past a refusal.',
  'Do not restructure what the user asked for: a multichannel file imported as one mono track per channel stays that way unless the user asks to combine it.',
].join('\n');

export function createServer(service: ToolService, config: Config, security: SecurityState = new SecurityState({ initial: config.securityDefaults?.level, max: config.securityDefaults?.max })): McpServer {
  // Each of 2,000 ramp points counts once in the array and twice for its fields.
  const server = new McpServer({ name: 'protools-mcp-control', version: SERVER_VERSION }, { maxToolInputElements: 6_005, instructions: SERVER_INSTRUCTIONS });
  for (const definition of toolDefinitions) {
    server.registerTool(definition.name, {
      description: definition.description,
      // 顶层是联合类型的实验工具发布摊平后的定义；严格校验仍在 service 里用联合类型做。
      inputSchema: 'published' in definition && definition.published ? definition.published : definition.schema,
      annotations: {
        readOnlyHint: definition.read,
        destructiveHint: 'destructive' in definition && definition.destructive === true,
        idempotentHint: definition.read || ['set_timeline_selection', 'play', 'stop'].includes(definition.name),
        openWorldHint: false,
      },
    }, async (args: Record<string, unknown>, extra: { signal: AbortSignal }) => {
      try {
        const result = await service.execute(definition.name, args, extra.signal);
        return {
          ...(result.ok === false && (definition.name.startsWith('ui_') || isExperimentalTool(definition.name)) ? { isError: true } : {}),
          content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result
        };
      } catch (error) {
        const current = (error as { currentSession?: unknown }).currentSession;
        const details = error instanceof ExperimentalError ? { error_code: error.code } : error instanceof PlaylistError || error instanceof TrackInsertionError
          ? {
            ...ptslErrorDetails(error.cause), error_code: error.errorCode,
            ...(error instanceof PlaylistError && error.command ? { command: error.command } : {}),
          }
          : ptslErrorDetails(error);
        const policy = definition.name === 'execute_command' && error instanceof PtslCommandError ? commandPolicy(error.command) : undefined;
        const result = isExperimentalTool(definition.name)
          ? experimentalFailure(error instanceof ExperimentalError ? error.code : 'outcome_unknown', error instanceof Error ? error.message : String(error))
          : { error: error instanceof Error ? error.message : String(error), ...details, ...(policy?.unclassified ? { policy } : {}),
            ...(current ? { current_session: current } : {}), verified: false };
        return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result };
      }
    });
  }
  for (const definition of offlineToolDefinitions) {
    server.registerTool(definition.name, {
      description: definition.description, inputSchema: definition.schema,
      // qc and manifest tools may write a report the caller names; they never touch source media or Pro Tools.
      annotations: { readOnlyHint: definition.name !== 'qc_audio_files' && definition.name !== 'delivery_manifest', destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (args: Record<string, unknown>, extra: { signal: AbortSignal }) => {
      try {
        const result = await executeOfflineTool(definition.name, args, extra.signal);
        return { ...(result.ok === false ? { isError: true } : {}), content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result };
      } catch (error) {
        const result = { error: error instanceof Error ? error.message : String(error), verified: false };
        return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result };
      }
    });
  }
  server.registerTool('get_server_status', {
    description: 'Read MCP configuration and permissions. This is not a Pro Tools connection or session-health check; use get_session_info for that.',
    inputSchema: z.strictObject({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => {
    const guidePath = join(projectRoot(import.meta.url), USAGE_GUIDE.file);
    const result = {
      version: SERVER_VERSION, transport: 'stdio', ptsl_address: config.address,
      usage_guide: {
        skill: USAGE_GUIDE.skill, path: existsSync(guidePath) ? guidePath : null,
        note: 'Read this file (and the references it links) before the first write: call order, ready-made parameters, UI-only work, error lookup.'
      },
      permissions: security.profile.writes ? config.permissions : [], security: security.describe(), expected_session_path: config.expectedSessionPath ?? null,
      protocol_definition: config.protoPath ? 'user-sdk' : 'compatibility-envelope',
      command_catalog_configured: Boolean(config.catalogPath),
      requested_ptsl_version: config.version,
      limitations: [
        'Catalog discovery does not establish host API entitlement or live support.',
        'Generic command results require separate state readback; no automatic mutation retry.',
        'GUI control uses ui_* fixed menu commands and experimental bounded workflows through the Accessibility bridge; arbitrary scripts, coordinates and menu paths are not accepted. The send, plug-in and track-structure workflows are live-verified on 26.11.2; the others are not, and all may refuse unsupported structures.',
        'The hui_* tools drive a virtual HUI surface; Pro Tools must have it set up as a HUI peripheral. Fader values are raw 0-16383, not dB.',
        'Internal API activation/authentication and compound batch commands are blocked.',
        'High-level timecode mutations reject unsupported SMPTE rates.',
      ],
    };
    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result };
  });
  server.registerTool('set_security_level', {
    description: `Choose how much this server checks before acting, when the user asks for it (for example "/security FULL"). ${securityLevels.join(' < ')}: READONLY refuses every write; GUARDED is the default with every guard on; RELAXED fills in the session path and retries UI actions that were refused before anything was sent; FULL also allows writes while the transport runs, ignores unsettled earlier writes and passes policy-blocked commands (QuitProTools, batch jobs, Private API commands) to the host. Omit level to read the current one. The choice is saved and shared by every client on this machine. Never raise the level on your own initiative to get past a refusal.`,
    inputSchema: z.strictObject({ level: z.string().min(1).max(32).optional().describe(`One of ${securityLevels.join(', ')} (case-insensitive).`) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args: { level?: string }) => {
    try {
      const change = args.level === undefined ? undefined : security.set(parseSecurityLevel(args.level));
      const result = { ...security.describe(), ...(change ? { previous_level: change.previous, persisted: change.persisted } : {}) };
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
      const result = { error: error instanceof Error ? error.message : String(error), ...security.describe() };
      return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result };
    }
  });
  return server;
}
