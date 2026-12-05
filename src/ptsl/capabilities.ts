import { commandPolicy, type CommandPolicy } from '../policy.js';
import { legacyPtslCoverage } from './ptsl-legacy-coverage.js';
import { findNativeAction } from './ptsl-native-actions.js';

export type ReadRelationship = 'read-only-by-nature' | 'writable-counterpart' | 'no-public-counterpart';
export type CapabilityAvailability = 'known-host-private-gate' | 'known-host-limitation' | 'notverified';
export interface CapabilityFamily {
  id: string;
  title: string;
  description: string;
  reads: readonly string[];
  writes: readonly string[];
  deletes: readonly string[];
  mcp_read_tool?: string;
}
interface ReadMapping {
  relationship: ReadRelationship;
  writes: readonly string[];
  deletes: readonly string[];
  note: string;
}
export interface CommandCapability {
  command: string;
  family_id: string;
  family_title: string;
  operation: 'read' | 'write' | 'delete';
  read_only: boolean;
  permission: CommandPolicy['permission'];
  mcp_route?: { tool: string; action?: string };
  relationship: ReadRelationship | 'mutation' | 'internal-control';
  read_counterparts: string[];
  write_counterparts: string[];
  delete_counterparts: string[];
  availability: CapabilityAvailability;
  notes: string[];
}

// Semantic inventory of the 168 command names: the reviewed 2026.4 catalog plus the three
// commands added in the 2026.11 descriptor (Get/SetSessionTempoMode, QuitProTools).
// This is not a protocol descriptor, an entitlement list, or a permission grant.
export const CAPABILITY_FAMILIES: readonly CapabilityFamily[] = [
  { id: 'host-status', title: 'Host and task status', description: 'Inspect the host, protocol version and an existing task handle. QuitProTools (2026.11) is blocked through tools.',
    reads: ['HostReadyCheck', 'GetPTSLVersion', 'GetTaskStatus'], writes: ['QuitProTools'], deletes: [] },
  { id: 'time-arithmetic', title: 'Time conversion and arithmetic', description: 'Calculate locations and lengths without moving the timeline.',
    reads: ['GetTimeAsType', 'SubtractLocations', 'AddLengthToLocation', 'SubtractPositions', 'AddLengthToPosition'], writes: [], deletes: [] },
  { id: 'session-files', title: 'Session identity and files', description: 'Inspect or change the active document and persist session files.',
    reads: ['GetSessionName', 'GetSessionPath', 'GetSessionIDs'],
    writes: ['CreateSession', 'OpenSession', 'CloseSession', 'SaveSession', 'SaveSessionAs'], deletes: [] },
  { id: 'session-format', title: 'Session audio format', description: 'Inspect audio format settings; there is no SetSessionSampleRate command in this catalog.',
    reads: ['GetSessionAudioFormat', 'GetSessionSampleRate', 'GetSessionBitDepth', 'GetSessionInterleavedState'],
    writes: ['SetSessionAudioFormat', 'SetSessionBitDepth', 'SetSessionInterleavedState'], deletes: [] },
  { id: 'session-timing', title: 'Session timing', description: 'Read and set timecode, feet/frames, pull settings, origin, length and (2026.11) tempo mode.',
    reads: ['GetSessionTimeCodeRate', 'GetSessionFeetFramesRate', 'GetSessionAudioRatePullSettings', 'GetSessionVideoRatePullSettings', 'GetSessionStartTime', 'GetSessionLength', 'GetSessionTempoMode'],
    writes: ['SetSessionTimeCodeRate', 'SetSessionFeetFramesRate', 'SetSessionAudioRatePullSettings', 'SetSessionVideoRatePullSettings', 'SetSessionStartTime', 'SetSessionLength', 'SetSessionTempoMode'], deletes: [] },
  { id: 'session-delay', title: 'System delay information', description: 'Inspect calculated session delay information; no direct setter is exposed.',
    reads: ['GetSessionSystemDelayInfo'], writes: [], deletes: [] },
  { id: 'playback', title: 'Playback and scrubbing', description: 'Inspect transport and control playback. Armed recording is a separate risk and permission.',
    reads: ['GetPlaybackMode', 'GetTransportState'],
    writes: ['SetPlaybackMode', 'TogglePlayState', 'PlayHalfSpeed', 'BeginScrub', 'ContinueScrub', 'EndScrub'], deletes: [] },
  { id: 'recording', title: 'Recording mode and arm state', description: 'Recording and monitoring controls require recording permission.',
    reads: ['GetRecordMode', 'GetTransportArmed'], writes: ['SetRecordMode', 'ToggleRecordEnable', 'RecordHalfSpeed'], deletes: [] },
  { id: 'editor-settings', title: 'Editor modes and counters', description: 'Read and change edit modes, tools, options, counters and zoom.',
    reads: ['GetEditMode', 'GetEditTool', 'GetEditModeOptions', 'GetMainCounterFormat', 'GetSubCounterFormat'],
    writes: ['SetEditMode', 'SetEditTool', 'SetEditModeOptions', 'SetMainCounterFormat', 'SetSubCounterFormat', 'RecallZoomPreset'], deletes: [] },
  { id: 'selections', title: 'Track and timeline selection', description: 'Selection-changing commands do not establish which clips a later edit will affect. Independent edit selection has no direct setter here.',
    reads: ['GetTimelineSelection', 'GetEditSelection'],
    writes: ['SetTimelineSelection', 'SelectAllClipsOnTrack', 'ExtendSelectionToTargetTracks', 'SelectTracksByName'], deletes: [] },
  { id: 'memory-locations', title: 'Markers and memory locations', description: 'Inspect, create, edit, recall or remove stored memory locations. Recall can change selection and visibility.',
    reads: ['GetMemoryLocations', 'GetMemoryLocationsManageMode'],
    writes: ['CreateMemoryLocation', 'EditMemoryLocation', 'SelectMemoryLocation', 'SetMemoryLocationsManageMode'],
    deletes: ['ClearMemoryLocation', 'ClearAllMemoryLocations'] },
  { id: 'tracks', title: 'Track structure and state', description: 'Fresh track IDs support structural, display, mix, processing and recording changes under their separate policy categories.',
    reads: ['GetTrackList'], writes: ['RenameTargetTrack', 'CreateNewTracks', 'SetTrackColor', 'SetTrackTimebase', 'SetTrackHeight',
      'SetTrackMuteState', 'SetTrackSoloState', 'SetTrackSoloSafeState', 'SetTrackRecordEnableState', 'SetTrackRecordSafeEnableState',
      'SetTrackInputMonitorState', 'SetTrackSmartDspState', 'SetTrackHiddenState', 'SetTrackInactiveState', 'SetTrackFrozenState',
      'SetTrackOnlineState', 'SetTrackOpenState', 'SetTrackDSPModeSafeState'], deletes: ['DeleteTracks'] },
  { id: 'playlists', title: 'Playlists and clip instances', description: 'Inspect track playlist metadata and read playlist elements when Avid Private API access permits it. No direct public playlist-ID editing command is established by this inventory.',
    reads: ['GetTrackPlaylists', 'GetPlaylistElements'], writes: [], deletes: [] },
  { id: 'clip-library', title: 'Session clip library', description: 'Inspect clip IDs, rename by unique name or create audio clip definitions. This catalog has no RenameClipByID or DeleteClipByID.',
    reads: ['GetClipList'], writes: ['RenameTargetClip', 'CreateAudioClips'], deletes: [] },
  { id: 'clip-editing', title: 'Selected clip and timeline editing', description: 'These commands use an established edit selection, except SpotClipsByID which accepts source clip IDs and a destination track. Clear removes selected content; it is not a clip-library delete-by-ID API.',
    reads: [], writes: ['TrimToSelection', 'CreateFadesBasedOnPreset', 'ConsolidateClip', 'Cut', 'Copy', 'Paste', 'CutSpecial',
      'CopySpecial', 'PasteSpecial', 'Spot', 'RenameSelectedClip', 'GroupClips', 'UngroupClips', 'UngroupAllClips',
      'RegroupClips', 'RepeatSelection', 'DuplicateSelection', 'SpotClipsByID'], deletes: ['Clear', 'ClearSpecial'] },
  { id: 'source-media', title: 'Source media and import', description: 'Inspect source files, import media, or reload externally changed audio. Metadata queries do not rewrite existing media properties.',
    reads: ['GetMediaFileInfo', 'GetFileLocation'],
    writes: ['Import', 'ImportVideo', 'ImportAudioToClipList', 'RefreshTargetAudioFiles', 'RefreshAllModifiedAudioFiles'], deletes: [] },
  { id: 'export', title: 'Bounce and export', description: 'Enumerate mix sources and render or export selected content. Output paths and import-back options can change disk/session state.',
    reads: ['GetExportMixSourceList'], writes: ['ExportMix', 'BounceTrack', 'ExportClipsAsFiles', 'ExportSelectedTracksAsAAFOMF',
      'ExportSessionInfoAsText', 'WriteSelectedTranscriptionToJSONFile'], deletes: [] },
  { id: 'routing', title: 'Output routing', description: 'Inspect routing and assign track outputs. A monitor/renderer path query is not evidence of a corresponding direct setter.',
    reads: ['GetTrackMainOutputAssignments', 'GetMonitorOutputPath', 'GetRendererOutSignalPath'],
    writes: ['CreateSignalPath', 'SetTrackMainOutputAssignments', 'ShowRendererWindow'], deletes: ['ClearTrackMainOutputAssignments', 'DeleteSignalPaths'] },
  { id: 'control-automation', title: 'Track and plugin control automation', description: 'Read exact control breakpoints with get_track_automation_curve when the host grants Private API access. Schema presence does not establish entitlement or plugin parameter support.',
    mcp_read_tool: 'get_track_automation_curve',
    reads: ['GetTrackControlInfo', 'GetTrackControlBreakpoints'], writes: ['SetTrackControlBreakpoints'], deletes: [] },
  { id: 'color-palette', title: 'Available colors', description: 'Read palette choices; SetTrackColor applies a choice without changing the palette.',
    reads: ['GetColorPalette'], writes: [], deletes: [] },
  { id: 'dynamic-properties', title: 'Dynamic property descriptions', description: 'Query dynamic descriptors. This command was rejected as unsupported in the observed host; that is not a private-API diagnosis.',
    reads: ['GetDynamicProperties'], writes: [], deletes: [] },
  { id: 'edit-history', title: 'Undo and redo history', description: 'History operations can reverse changes from multiple permission categories.',
    reads: [], writes: ['Undo', 'Redo', 'UndoAll', 'RedoAll'], deletes: ['ClearUndoQueue'] },
  { id: 'events', title: 'Connection event subscriptions', description: 'Subscribe, consume queued events and unsubscribe; polling is not a pure state query.',
    reads: [], writes: ['SubscribeToEvents', 'PollEvents'], deletes: ['UnsubscribeFromEvents'] },
  { id: 'menu-integration', title: 'Application menu integration', description: 'Install and remove application menu handlers on the event connection. Menu selections are a separate EId_MenuItemSelected subscription.',
    reads: [], writes: ['InstallMenuHandler'], deletes: ['UninstallMenuHandler'] },
  { id: 'video-integration', title: 'Specialized video integration', description: 'Control a specialized video integration whose effects are not verified by this registry.',
    reads: [], writes: ['EnableCueProVideoPlugIn', 'UpdateVideo'], deletes: [] },
  { id: 'batch-jobs', title: 'Compound batch jobs', description: 'Batch status is a read; batch execution/control remains blocked until all nested operations have the same policy validation.',
    reads: ['GetBatchJobStatus'], writes: ['CreateBatchJob', 'CompleteBatchJob', 'CancelBatchJob'], deletes: [] },
  { id: 'connection-internals', title: 'Internal connection and API authorization', description: 'Registration, API activation and key exchange are blocked through tools, including when their schemas are present.',
    reads: [], writes: ['RegisterConnection', 'EnableAPI', 'ExchangePublicKeys'], deletes: [] },
];

const readMappings = new Map<string, ReadMapping>();
function read(name: string, relationship: ReadRelationship, writes: readonly string[], deletes: readonly string[], note: string): void {
  if (readMappings.has(name)) throw new Error(`Duplicate capability read mapping: ${name}`);
  readMappings.set(name, { relationship, writes, deletes, note });
}
function pure(names: readonly string[], note: string): void {
  for (const name of names) read(name, 'read-only-by-nature', [], [], note);
}
function pair(query: string, mutation: string, note = 'The read remains read-only; its separate setter requires its own permission and state verification.'): void {
  read(query, 'writable-counterpart', [mutation], [], note);
}
pure(['HostReadyCheck', 'GetPTSLVersion', 'GetTaskStatus', 'GetBatchJobStatus'],
  'Observation of host/protocol/task state is read-only by nature. It does not start, retry, cancel or authorize an operation.');
pure(['GetTimeAsType', 'SubtractLocations', 'AddLengthToLocation', 'SubtractPositions', 'AddLengthToPosition'],
  'Pure time conversion/arithmetic: the returned value can be used in a separate mutation, but this command never applies it.');
pure(['GetSessionSystemDelayInfo'], 'Calculated delay metadata is an observation, not a directly writable setting.');
for (const name of ['GetSessionName', 'GetSessionPath']) read(name, 'writable-counterpart', ['CreateSession', 'OpenSession', 'SaveSessionAs'], [],
  'These operations can replace the active identity. There is no independent session-name/path setter; SaveSession persists the existing identity.');
read('GetSessionIDs', 'no-public-counterpart', [], [], 'No setter for session IDs is present. Creating another session is not modification of an existing ID.');
read('GetSessionSampleRate', 'no-public-counterpart', [], [], 'No in-place SetSessionSampleRate command is present. A new session can specify a sample rate; that is a separate document operation.');
pair('GetSessionAudioFormat', 'SetSessionAudioFormat');
pair('GetSessionBitDepth', 'SetSessionBitDepth');
pair('GetSessionInterleavedState', 'SetSessionInterleavedState');
pair('GetSessionTimeCodeRate', 'SetSessionTimeCodeRate');
pair('GetSessionFeetFramesRate', 'SetSessionFeetFramesRate');
pair('GetSessionAudioRatePullSettings', 'SetSessionAudioRatePullSettings');
pair('GetSessionVideoRatePullSettings', 'SetSessionVideoRatePullSettings');
pair('GetSessionStartTime', 'SetSessionStartTime');
pair('GetSessionLength', 'SetSessionLength');
pair('GetSessionTempoMode', 'SetSessionTempoMode');
pair('GetPlaybackMode', 'SetPlaybackMode');
read('GetTransportState', 'writable-counterpart', ['TogglePlayState', 'PlayHalfSpeed', 'BeginScrub', 'ContinueScrub', 'EndScrub', 'ToggleRecordEnable', 'RecordHalfSpeed'], [],
  'Playback and recording controls change transport state under different permission categories. A state query never arms or starts either.');
pair('GetRecordMode', 'SetRecordMode');
pair('GetTransportArmed', 'ToggleRecordEnable', 'The counterpart is a toggle, not an idempotent arm setter; inspect and guard the current record state.');
pair('GetEditMode', 'SetEditMode');
pair('GetEditTool', 'SetEditTool');
pair('GetEditModeOptions', 'SetEditModeOptions');
pair('GetMainCounterFormat', 'SetMainCounterFormat');
pair('GetSubCounterFormat', 'SetSubCounterFormat');
pair('GetTimelineSelection', 'SetTimelineSelection', 'Use sample positions when exact restoration matters; timecode display can round arbitrary samples.');
read('GetEditSelection', 'no-public-counterpart', [], [],
  'No independent SetEditSelection command is present. SetTimelineSelection affects edit selection only under the relevant linking mode; it is not an unconditional counterpart.');
read('GetMemoryLocations', 'writable-counterpart', ['CreateMemoryLocation', 'EditMemoryLocation', 'SelectMemoryLocation'], ['ClearMemoryLocation', 'ClearAllMemoryLocations'],
  'Create/edit/remove stored locations. Recall can also apply saved selection, visibility or zoom settings.');
pair('GetMemoryLocationsManageMode', 'SetMemoryLocationsManageMode');
read('GetTrackList', 'writable-counterpart', CAPABILITY_FAMILIES.find(f => f.id === 'tracks')!.writes, ['DeleteTracks'],
  'Track IDs support specific commands under tracks, navigation, mix or recording permissions. A family is not one permission grant.');
read('GetTrackPlaylists', 'no-public-counterpart', [], [],
  'get_track_playlists reads native metadata for a uniquely resolved track. No direct playlist-ID create, switch or delete API is established; editing the current playlist is a separate selection-based workflow.');
read('GetPlaylistElements', 'no-public-counterpart', [], [],
  'get_playlist_elements reads native elements only, subject to host entitlement; timeline export is not a substitute. SpotClipsByID creates placements from clip IDs rather than editing returned elements.');
read('GetClipList', 'writable-counterpart', ['RenameTargetClip', 'CreateAudioClips', 'ImportAudioToClipList'], [],
  'RenameTargetClip accepts a name, not a clip ID. An ID-facing wrapper must verify a unique current name and read back the original ID. No clip-library delete-by-ID command is present.');
read('GetMediaFileInfo', 'no-public-counterpart', [], [],
  'No in-place setter for existing media-file metadata is present. Import, refresh and export are separate operations with file/session effects.');
read('GetFileLocation', 'writable-counterpart', ['Import', 'ImportAudioToClipList', 'RefreshTargetAudioFiles', 'RefreshAllModifiedAudioFiles'], [],
  'Imports can add referenced media and refresh reloads externally changed files. These are not arbitrary filesystem move/delete operations.');
read('GetExportMixSourceList', 'writable-counterpart', ['ExportMix', 'BounceTrack'], [],
  'Enumerated sources are inputs to separate rendering operations; rendering does not edit the source-list metadata.');
read('GetTrackMainOutputAssignments', 'writable-counterpart', ['SetTrackMainOutputAssignments'], ['ClearTrackMainOutputAssignments'],
  'Assign/clear existing track outputs by fresh IDs. Deleting a signal path is a separate global routing operation.');
read('GetMonitorOutputPath', 'no-public-counterpart', [], [], 'No direct monitor-output-path setter is present in this catalog.');
read('GetRendererOutSignalPath', 'no-public-counterpart', [], [], 'No direct renderer-output-path setter is present; ShowRendererWindow only controls window visibility.');
pair('GetTrackControlInfo', 'SetTrackControlBreakpoints', 'Control information can identify a target for breakpoint writes. It does not grant access or modify plugin metadata; the writer has not been verified by this mapping.');
pair('GetTrackControlBreakpoints', 'SetTrackControlBreakpoints', 'The schema contains a breakpoint writer. Its replace/delete semantics and entitlement require dedicated verification; no delete operation is inferred from an empty list.');
pair('GetColorPalette', 'SetTrackColor', 'The writer applies a palette choice to tracks; it does not modify the palette itself.');
read('GetDynamicProperties', 'no-public-counterpart', [], [],
  'There is no generic dynamic-property setter here. This query was observed to return UnsupportedCommand, which differs from a private-API gate.');

const hostPrivateGate = new Set(['GetPlaylistElements', 'GetTrackControlInfo', 'GetTrackControlBreakpoints']);
/** Observed host behavior that callers should know before trying the command. */
const hostLimitations = new Map([
  ['CreateSignalPath', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): SPType_Bus returned CEType_PT_UnsupportedCommand. For a bus, use Pro Tools itself, e.g. a send selector "New Track…" creates the aux track, its bus and the sends in one step. SPType_RendererObject/RendererBed also need the internal global renderer to be active.'],
  ['GetDynamicProperties', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): the host returned CEType_PT_UnsupportedCommand. This observation is scoped to that host and does not establish support in other versions.'],
  ['InstallMenuHandler', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): CEType_PT_CannotBeDone: Private API has not been enabled in this session. Stop; do not attempt to enable or bypass the private API.'],
  ['UninstallMenuHandler', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): CEType_PT_CannotBeDone: Private API has not been enabled in this session. Stop; do not attempt to enable or bypass the private API.'],
  ['GetBatchJobStatus', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): an arbitrary or unrecognized batch ID returned CEType_PT_InvalidParameter (invalid ID format or task not found). Only query IDs for jobs created in your own workflow.'],
  ['ShowRendererWindow', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): when the external Dolby Atmos Renderer is not connected, this command opens a modal I/O Setup window on the Renderer page instead of the Renderer window; the page shows Renderer Host, Connection Status, and Monitor Path. The sample stack confirms the PTSL main thread blocks in runModalForWindow until dismissed. A timeout leaves the result unknown. Click Cancel in I/O Setup (not Esc); do not retry or send further PTSL commands until it closes. GetRendererOutSignalPath only returns signal-path metadata and does not report Renderer connection state, so it cannot safely preflight this condition.'],
  ['BeginScrub', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): CEType_PT_CannotBeDone because the Avid Private API was not enabled. Stop on this authorization refusal; do not attempt to enable or bypass it. ContinueScrub and EndScrub were not measured.'],
  ['ClearSpecial', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): with a complete clip selected in Slip mode, ClearSpecial returned CEType_PT_Forbidden because the command was disabled in the current state. Use Clear for the selected timeline content instead.'],
  ['RefreshTargetAudioFiles', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): refreshing an unmodified file returned success_count 0 and failure_count 1; the host supplied no per-item error code. Do not infer a specific cause from those counts or blindly retry an unchanged file.'],
  ['DeleteSignalPaths', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): a nonexistent path name returned CEType_PT_CannotBeDone and a CEType_PT_InvalidParameter warning. Refresh the signal-path list and verify the exact current name before deciding whether to retry.'],
  ['ClearUndoQueue', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): when the undo queue was empty, the host returned CEType_PT_CannotBeDone: Nothing to clear. Clearing a non-empty queue removes the entire undo history; tell the user before using it.'],
  ['Undo', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): with no undoable operation, the host returned Nothing to undo. No change was made.'],
  ['CreateAudioClips', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): created clips do not enter the undo history; an immediate Undo returned Nothing to undo. PTSL has no command to delete a clip by ID. Warn the user before creation that clips remain in the clip list and can only be cleaned up in the Pro Tools UI.'],
  ['UndoAll', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): UndoAll removes the entire undo queue. UndoAll and RedoAll were observed as a recoverable pair when used without intervening edits; tell the user before UndoAll that the whole queue will be undone.'],
  ['RedoAll', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): UndoAll and RedoAll were observed as a recoverable pair when used without intervening edits.'],
  ['EnableCueProVideoPlugIn', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): the host accepted the command, but its effect cannot be read back through PTSL. Report host acceptance only, not a verified effect.'],
  ['UpdateVideo', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): the host accepted the command, but its effect cannot be read back through PTSL. Report host acceptance only, not a verified effect.'],
  ['RefreshAllModifiedAudioFiles', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): the host accepted the command, but its effect cannot be read back through PTSL. Report host acceptance only, not a verified effect.'],
  ['SubscribeToEvents', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): subscription was accepted, but renaming or deleting a subscribed track produced no event on either the PollEvents or streaming channel. Event delivery was not observed; do not rely on notifications, and query current state directly.'],
  ['PollEvents', 'Observed on Pro Tools 26.11.1 (PTSL 2026.11): after subscription, renaming or deleting a subscribed track produced no event on either the polling or streaming channel. Event delivery was not observed; query current state directly instead of relying on notifications.'],
]);
const byCommand = new Map<string, { family: CapabilityFamily; operation: CommandCapability['operation'] }>();
for (const family of CAPABILITY_FAMILIES) {
  for (const [key, operation] of [['reads', 'read'], ['writes', 'write'], ['deletes', 'delete']] as const) {
    for (const command of family[key]) {
      if (byCommand.has(command)) throw new Error(`Duplicate capability command: ${command}`);
      byCommand.set(command, { family, operation });
    }
  }
}

/** Static discovery metadata only; the policy and host still decide whether a command may run. */
export function getCapabilityForCommand(name: string): CommandCapability | undefined {
  const command = name.startsWith('CId_') ? name.slice(4) : name;
  const entry = byCommand.get(command);
  if (!entry) return undefined;
  const policy = commandPolicy(command);
  const mapping = readMappings.get(command);
  const privateGate = hostPrivateGate.has(command);
  const limitation = hostLimitations.get(command);
  const native = findNativeAction(command);
  const legacy = legacyPtslCoverage[command];
  const experimentalTool = command === 'SetTrackControlBreakpoints' ? 'set_track_automation_curve_experimental'
    : command === 'CreateSignalPath' ? 'create_signal_path_experimental' : undefined;
  return {
    command, family_id: entry.family.id, family_title: entry.family.title, operation: entry.operation,
    read_only: policy.permission === 'read', permission: policy.permission,
    ...(native ? { mcp_route: { tool: native.tool, action: native.action } } : legacy ? { mcp_route: { tool: legacy } } : {}),
    relationship: mapping?.relationship ?? (policy.permission === 'blocked' ? 'internal-control' : 'mutation'),
    read_counterparts: [...readMappings].filter(([, m]) => m.writes.includes(command) || m.deletes.includes(command)).map(([query]) => query),
    write_counterparts: [...mapping?.writes ?? []], delete_counterparts: [...mapping?.deletes ?? []],
    availability: privateGate ? 'known-host-private-gate' : limitation ? 'known-host-limitation' : 'notverified',
    notes: [mapping?.note ?? entry.family.description,
      privateGate
        ? 'The observed 2026.4 and 2026.11 hosts rejected this query because their private API was not enabled. This is scoped to those hosts and does not claim every version or account has the same gate.'
        : limitation ?? 'This registry does not establish host acceptance or semantic correctness. Consult separate validation evidence before relying on an operation.',
      ...(experimentalTool ? [`Use ${experimentalTool}; execute_command cannot invoke this write. Experimental: host acceptance is not independent verification, and no live validation is claimed.`] : []),
      ...(policy.permission === 'blocked' ? [policy.reason] : [])],
  };
}
