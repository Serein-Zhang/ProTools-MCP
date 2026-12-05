export type Permission =
  | 'navigation' | 'markers' | 'transport' | 'editing' | 'tracks' | 'mix'
  | 'routing' | 'session' | 'export' | 'recording' | 'advanced';

export interface CommandPolicy {
  permission: Permission | 'read' | 'blocked';
  reason: string;
  /** Discovered but not reviewed; conservatively treated as a mutation. */
  unclassified?: true;
  /** The command can replace/close the active session identity, not merely edit its contents. */
  changesSession?: boolean;
}

const registry = new Map<string, Readonly<CommandPolicy>>();
function add(names: readonly string[], permission: CommandPolicy['permission'], reason: string, changesSession = false): void {
  for (const name of names) {
    const key = name.toLowerCase();
    if (registry.has(key)) throw new Error(`Duplicate PTSL command policy: ${name}`);
    registry.set(key, Object.freeze({ permission, reason, ...(changesSession ? { changesSession: true } : {}) }));
  }
}

// Audited against CommandId in the installed Pro Tools 2026.4 descriptor.
// These are explicit query allowlists: a new Get* command is NEVER read-only by its spelling.
add(['HostReadyCheck', 'GetPTSLVersion', 'GetTaskStatus', 'GetBatchJobStatus'], 'read',
  'Reads host, protocol, or task status without starting or controlling a task.');
add(['GetSessionAudioFormat', 'GetSessionSampleRate', 'GetSessionBitDepth', 'GetSessionInterleavedState',
  'GetSessionTimeCodeRate', 'GetSessionFeetFramesRate', 'GetSessionAudioRatePullSettings',
  'GetSessionVideoRatePullSettings', 'GetSessionName', 'GetSessionPath', 'GetSessionStartTime',
  'GetSessionLength', 'GetSessionIDs', 'GetSessionSystemDelayInfo'], 'read',
  'Reads current session identity, format, timing, or delay metadata.');
add(['GetSessionTempoMode'], 'read',
  'Reads the session tempo mode, manual tempo and tempo resolution (added in PTSL 2026.11) without changing them.');
add(['GetPlaybackMode', 'GetRecordMode', 'GetTransportArmed', 'GetTransportState'], 'read',
  'Reads playback or recording state without arming or toggling transport.');
add(['GetEditMode', 'GetEditTool', 'GetEditModeOptions', 'GetTimelineSelection', 'GetEditSelection',
  'GetMainCounterFormat', 'GetSubCounterFormat'], 'read',
  'Reads editor settings or selections without moving or changing them.');
add(['GetMemoryLocations', 'GetMemoryLocationsManageMode'], 'read',
  'Reads memory-location data or its management mode without recalling a location.');
add(['GetTrackList', 'GetTrackPlaylists', 'GetClipList', 'GetMediaFileInfo',
  'GetFileLocation'], 'read',
  'Reads tracks, playlists, clips, or source-file metadata without refreshing, importing, or editing media.');
add(['GetColorPalette'], 'read', 'Reads the set of available track colors.');
add(['GetExportMixSourceList', 'GetMonitorOutputPath', 'GetRendererOutSignalPath',
  'GetTrackMainOutputAssignments'], 'read',
  'Reads signal paths and assignments without changing routing or starting a bounce.');
add(['GetDynamicProperties'], 'read',
  'Queries supported dynamic-property descriptions; does not apply property values.');
add(['GetTimeAsType', 'SubtractLocations', 'AddLengthToLocation', 'SubtractPositions',
  'AddLengthToPosition'], 'read',
  'Converts or calculates time values without moving the timeline or modifying media.');

add(['SelectAllClipsOnTrack', 'ExtendSelectionToTargetTracks', 'SelectTracksByName',
  'SetTimelineSelection'], 'navigation', 'Changes selected tracks, clips, or timeline ranges.');
add(['SetEditMode', 'SetEditTool', 'RecallZoomPreset', 'SetEditModeOptions',
  'SetMemoryLocationsManageMode', 'SetMainCounterFormat', 'SetSubCounterFormat',
  'SetTrackHiddenState', 'SetTrackOpenState', 'SetTrackHeight', 'ShowRendererWindow'], 'navigation',
  'Changes editor, display, or window state; it is not a read-only query.');
add(['SelectMemoryLocation'], 'navigation',
  'Recalls a memory location, which can also recall its stored selection, zoom, and visibility settings.');

add(['CreateMemoryLocation', 'EditMemoryLocation', 'ClearMemoryLocation',
  'ClearAllMemoryLocations'], 'markers', 'Creates, changes, or deletes stored memory locations.');
add(['SetPlaybackMode', 'TogglePlayState', 'PlayHalfSpeed'], 'transport', 'Changes playback or playback mode.');
add(['SetRecordMode', 'ToggleRecordEnable', 'RecordHalfSpeed', 'SetTrackRecordEnableState',
  'SetTrackRecordSafeEnableState', 'SetTrackInputMonitorState'], 'recording',
  'Changes recording or input-monitoring state and may arm recording or capture audio.');

add(['TrimToSelection', 'CreateFadesBasedOnPreset', 'ConsolidateClip', 'Cut', 'Copy', 'Paste',
  'Clear', 'CutSpecial', 'CopySpecial', 'ClearSpecial', 'PasteSpecial', 'Spot',
  'RenameSelectedClip', 'RenameTargetClip', 'GroupClips', 'UngroupClips', 'UngroupAllClips',
  'RegroupClips', 'RepeatSelection', 'DuplicateSelection', 'SpotClipsByID',
  'CreateAudioClips'], 'editing', 'Changes clips, arrangement, fades, or the editing clipboard.');
add(['Undo', 'Redo', 'UndoAll', 'RedoAll', 'ClearUndoQueue'], 'editing',
  'Changes edit history or replays/reverses previous operations, potentially across other permission categories.');
add(['RefreshTargetAudioFiles', 'RefreshAllModifiedAudioFiles'], 'editing',
  'Reloads changed source media and may change the audio used by the current session.');

add(['RenameTargetTrack', 'CreateNewTracks', 'DeleteTracks', 'SetTrackColor', 'SetTrackTimebase'], 'tracks',
  'Changes track structure, naming, appearance, or timebase.');
add(['SetTrackSmartDspState', 'SetTrackInactiveState', 'SetTrackFrozenState', 'SetTrackOnlineState',
  'SetTrackDSPModeSafeState'], 'tracks',
  'Changes track processing, availability, or freeze state and can generate or replace rendered media.');
add(['SetTrackMuteState', 'SetTrackSoloState', 'SetTrackSoloSafeState'], 'mix',
  'Changes audible mix state or solo behavior.');
add(['CreateSignalPath', 'DeleteSignalPaths', 'SetTrackMainOutputAssignments',
  'ClearTrackMainOutputAssignments'], 'routing', 'Creates, removes, or changes signal paths and output assignments.');

add(['CreateSession', 'OpenSession', 'CloseSession', 'SaveSessionAs'], 'session',
  'Creates, opens, closes, or saves under a new session identity; the original active-session path can change.', true);
add(['SaveSession'], 'session', 'Persists the active session to disk.');
add(['SetSessionAudioFormat', 'SetSessionBitDepth', 'SetSessionInterleavedState',
  'SetSessionTimeCodeRate', 'SetSessionFeetFramesRate', 'SetSessionAudioRatePullSettings',
  'SetSessionVideoRatePullSettings', 'SetSessionStartTime', 'SetSessionLength'], 'session',
  'Changes session-wide format or timing settings.');
add(['SetSessionTempoMode'], 'session',
  'Changes the session tempo mode or manual tempo (added in PTSL 2026.11); bar/beat-based material and grids can move.');

add(['Import', 'ImportVideo', 'ImportAudioToClipList'], 'export',
  'Imports external media or session data; can modify the session and copy files to disk.');
add(['ExportClipsAsFiles', 'ExportSelectedTracksAsAAFOMF', 'ExportMix', 'BounceTrack',
  'WriteSelectedTranscriptionToJSONFile'], 'export',
  'Exports or renders content to disk; options may also import the result into the session.');
add(['ExportSessionInfoAsText'], 'export',
  'The generic command can write a session report to an arbitrary output path; only the dedicated string-export reader is read-only.');

add(['SubscribeToEvents', 'PollEvents', 'UnsubscribeFromEvents'], 'advanced',
  'Changes or consumes connection-scoped event subscriptions; it is not a pure state query.');
add(['EnableCueProVideoPlugIn', 'UpdateVideo'], 'advanced',
  'Controls a specialized video integration whose effects are not verified by the generic bridge.');

// Authentication/API activation is server-internal even when a host descriptor advertises it.
add(['RegisterConnection', 'AuthorizeConnection', 'EnableAPI', 'ExchangePublicKeys',
  'EnablePrivateAPI', 'SetPrivateAPIEnabled', 'EnablePrivateCommands', 'SetPrivateAPI'], 'blocked',
  'Connection registration, authorization, API activation, and key exchange are internal and cannot be invoked through tools.');
// Added in PTSL 2026.11. Quitting the host can discard unsaved work and ends every client's connection.
add(['QuitProTools'], 'blocked',
  'Quitting Pro Tools is never exposed through tools: it can discard unsaved work and disconnects every PTSL client.');
add(['CreateBatchJob', 'CompleteBatchJob', 'CancelBatchJob'], 'blocked',
  'Compound batch execution/control is blocked: host requests expose job metadata or an ID, not a complete command list that can be validated against the same policy.');

// Avid 只向获得 Private API 授权的开发者开放这些命令；普通 Pro Tools 用户的主机一律拒绝，所以这里不提供。
add(['GetPlaylistElements', 'GetTrackControlInfo', 'GetTrackControlBreakpoints', 'SetTrackControlBreakpoints',
  'BeginScrub', 'ContinueScrub', 'EndScrub', 'InstallMenuHandler', 'UninstallMenuHandler'], 'blocked',
  'This command needs the Avid Private API, which ordinary Pro Tools installations do not have; it is not offered.');

// Pin the native command number independently of installed descriptor data.
export const QUIT_PRO_TOOLS_ID = 168;
export function isQuitProToolsName(name: string): boolean {
  return name.replace(/^CId_/i, '').toLowerCase() === 'quitprotools';
}
export function assertQuitProToolsBlocked(name: string, id?: number): void {
  if (id === QUIT_PRO_TOOLS_ID || isQuitProToolsName(name)) throw new Error('QuitProTools is blocked: it can discard unsaved work and disconnect every client.');
}

// Keep the audited IDs blocked even if a configured catalog gives them other names.
const blockedCatalogIds: Readonly<Partial<Record<number, string>>> = {
  70: 'RegisterConnection', 129: 'CreateBatchJob', 137: 'CompleteBatchJob',
  138: 'CancelBatchJob', 144: 'EnableAPI', 145: 'ExchangePublicKeys',
};
const connectionInternals = new Set(['registerconnection', 'authorizeconnection', 'enableapi', 'exchangepublickeys',
  'enableprivateapi', 'setprivateapienabled', 'enableprivatecommands', 'setprivateapi']);
/** 连接注册、授权与 API 激活由服务自己处理；最高安全档位也不经工具放行。 */
export function isConnectionInternal(name: string, id?: number): boolean {
  const canonical = (id === undefined ? undefined : { 70: 'RegisterConnection', 144: 'EnableAPI', 145: 'ExchangePublicKeys' }[id]) ?? name;
  return connectionInternals.has(canonical.replace(/^CId_/i, '').toLowerCase());
}
export function assertCatalogCommandAllowed(name: string, id?: number, unlockBlocked = false): void {
  if (unlockBlocked) {
    if (isConnectionInternal(name, id)) throw new Error(`Command ${name} is blocked at every security level: connection registration and API activation are internal to the server.`);
    return;
  }
  assertQuitProToolsBlocked(name, id);
  const canonical = (id === undefined ? undefined : blockedCatalogIds[id]) ?? name;
  const policy = registry.get(canonical.replace(/^CId_/i, '').toLowerCase());
  if (policy?.permission === 'blocked') throw new Error(`Command ${canonical} is blocked: ${policy.reason}`);
}

/** A category grants permission to attempt a command, not proof that the host exposes or supports it. */
export function commandPolicy(name: string): CommandPolicy {
  const known = registry.get(name.replace(/^CId_/i, '').toLowerCase());
  return known ? { ...known } : {
    permission: 'advanced',
    reason: 'Unclassified command: its effects have not been reviewed. Treated as a mutation; check the result in Pro Tools.',
    unclassified: true,
  };
}
