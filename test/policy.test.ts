import assert from 'node:assert/strict';
import test from 'node:test';
import { commandPolicy } from '../src/policy.js';

test('unknown command names, including Get-prefixed names, require advanced permission and are marked unclassified', () => {
  for (const name of ['GetFutureCommand', 'GetAndDeleteSession', 'UnknownCommand', '', 'constructor', '__proto__']) {
    const policy = commandPolicy(name);
    assert.equal(policy.permission, 'advanced', name);
    assert.equal(policy.unclassified, true);
    assert.match(policy.reason, /Unclassified/);
  }
});

test('internal registration, authorization, API activation, and batch wrappers cannot be enabled by advanced permission', () => {
  for (const name of ['RegisterConnection', 'AuthorizeConnection', 'EnableAPI', 'ExchangePublicKeys',
    'EnablePrivateAPI', 'SetPrivateAPIEnabled', 'EnablePrivateCommands', 'SetPrivateAPI',
    'CreateBatchJob', 'CompleteBatchJob', 'CancelBatchJob']) {
    assert.equal(commandPolicy(name).permission, 'blocked', name);
    assert.deepEqual(commandPolicy(`CId_${name}`), commandPolicy(name));
  }
  assert.equal(commandPolicy('GetBatchJobStatus').permission, 'read');
});

test('commands that need the Avid Private API are blocked before sending', () => {
  for (const name of ['GetPlaylistElements', 'GetTrackControlInfo', 'GetTrackControlBreakpoints', 'SetTrackControlBreakpoints',
    'BeginScrub', 'ContinueScrub', 'EndScrub', 'InstallMenuHandler', 'UninstallMenuHandler']) {
    assert.equal(commandPolicy(name).permission, 'blocked', name);
    assert.match(commandPolicy(name).reason, /Private API/);
  }
});

test('commands with non-session side effects still require their explicit state-changing category', () => {
  const cases = {
    Copy: 'editing', ClearUndoQueue: 'editing', UndoAll: 'editing',
    ExportSessionInfoAsText: 'export', Import: 'export', WriteSelectedTranscriptionToJSONFile: 'export',
    SetTrackInputMonitorState: 'recording', ToggleRecordEnable: 'recording',
    SelectMemoryLocation: 'navigation', SetTrackFrozenState: 'tracks',
    DeleteSignalPaths: 'routing',
    PollEvents: 'advanced', SubscribeToEvents: 'advanced',
    ClearAllMemoryLocations: 'markers', PlayHalfSpeed: 'transport', SaveSession: 'session',
  } as const;
  for (const [name, expected] of Object.entries(cases)) assert.equal(commandPolicy(name).permission, expected, name);
});

test('only session identity transitions carry changesSession, not ordinary content changes', () => {
  for (const name of ['CreateSession', 'OpenSession', 'CloseSession', 'SaveSessionAs']) {
    assert.equal(commandPolicy(name).changesSession, true, name);
  }
  for (const name of ['SaveSession', 'SetSessionStartTime', 'DeleteTracks', 'Cut', 'CreateMemoryLocation', 'GetSessionName']) {
    assert.notEqual(commandPolicy(name).changesSession, true, name);
  }
});

test('returned policy objects cannot mutate the registry', () => {
  const policy = commandPolicy('EnableAPI');
  policy.permission = 'read';
  assert.equal(commandPolicy('EnableAPI').permission, 'blocked');
});

// CommandId names from the independently extracted installed 2026.4 descriptor, plus the three
// commands added in the installed 2026.11 descriptor (extracted 2026-11-25 from Pro Tools 26.11.1).
// Keeping this snapshot catches forgotten classifications when editing the grouped registry.
const descriptorCommands = `
CreateSession OpenSession Import GetTrackList SelectAllClipsOnTrack ExtendSelectionToTargetTracks
TrimToSelection CreateFadesBasedOnPreset RenameTargetTrack ConsolidateClip ExportClipsAsFiles
ExportSelectedTracksAsAAFOMF GetTaskStatus HostReadyCheck RefreshTargetAudioFiles RefreshAllModifiedAudioFiles
GetFileLocation CloseSession SaveSession SaveSessionAs Cut Copy Paste Clear CutSpecial CopySpecial ClearSpecial
PasteSpecial ExportMix Spot ExportSessionInfoAsText GetDynamicProperties SetPlaybackMode SetRecordMode
GetSessionAudioFormat GetSessionSampleRate GetSessionBitDepth GetSessionInterleavedState GetSessionTimeCodeRate
GetSessionFeetFramesRate GetSessionAudioRatePullSettings GetSessionVideoRatePullSettings GetSessionName
GetSessionPath GetSessionStartTime GetSessionLength SetSessionAudioFormat SetSessionBitDepth SetSessionInterleavedState
SetSessionTimeCodeRate SetSessionFeetFramesRate SetSessionAudioRatePullSettings SetSessionVideoRatePullSettings
SetSessionStartTime SetSessionLength GetPTSLVersion GetPlaybackMode GetRecordMode GetTransportArmed GetTransportState
ClearMemoryLocation RenameSelectedClip RenameTargetClip TogglePlayState ToggleRecordEnable PlayHalfSpeed
RecordHalfSpeed EditMemoryLocation GetMemoryLocations RegisterConnection CreateMemoryLocation CreateNewTracks
SelectTracksByName GetEditMode SetEditMode GetEditTool SetEditTool RecallZoomPreset GetEditModeOptions SetEditModeOptions
SetTimelineSelection GetTimelineSelection ImportVideo SelectMemoryLocation SetTrackMuteState SetTrackSoloState
SetTrackSoloSafeState SetTrackRecordEnableState SetTrackRecordSafeEnableState SetTrackInputMonitorState
SetTrackSmartDspState SetTrackHiddenState SetTrackInactiveState SetTrackFrozenState SetTrackOnlineState
SetTrackOpenState GetSessionIDs GetMemoryLocationsManageMode SetMemoryLocationsManageMode SetMainCounterFormat
SetSubCounterFormat GetMainCounterFormat GetSubCounterFormat Undo Redo UndoAll RedoAll ClearUndoQueue
SetTrackDSPModeSafeState GetSessionSystemDelayInfo GroupClips UngroupClips UngroupAllClips RegroupClips RepeatSelection
DuplicateSelection ClearAllMemoryLocations GetTimeAsType SubtractLocations AddLengthToLocation SubtractPositions
AddLengthToPosition ImportAudioToClipList SpotClipsByID GetClipList GetMediaFileInfo CreateAudioClips GetExportMixSourceList
CreateBatchJob GetMonitorOutputPath GetEditSelection SubscribeToEvents GetBatchJobStatus BounceTrack PollEvents
UnsubscribeFromEvents CompleteBatchJob CancelBatchJob BeginScrub EndScrub ContinueScrub EnableCueProVideoPlugIn
UpdateVideo EnableAPI ExchangePublicKeys CreateSignalPath SetTrackMainOutputAssignments GetTrackControlInfo
GetTrackControlBreakpoints SetTrackControlBreakpoints InstallMenuHandler UninstallMenuHandler SetTrackColor
GetTrackPlaylists SetTrackTimebase GetColorPalette DeleteTracks GetPlaylistElements WriteSelectedTranscriptionToJSONFile
SetTrackHeight ClearTrackMainOutputAssignments ShowRendererWindow GetRendererOutSignalPath DeleteSignalPaths
GetTrackMainOutputAssignments
GetSessionTempoMode SetSessionTempoMode QuitProTools
`.trim().split(/\s+/);

test('every installed descriptor command has an explicit reviewed classification', () => {
  assert.equal(new Set(descriptorCommands).size, 168);
  for (const name of descriptorCommands) {
    assert.doesNotMatch(commandPolicy(name).reason, /Unclassified/, name);
    assert.deepEqual(commandPolicy(`CId_${name}`), commandPolicy(name));
  }
});

test('2026.11 additions: tempo mode is read/session-gated and quitting the host is blocked', () => {
  assert.equal(commandPolicy('GetSessionTempoMode').permission, 'read');
  assert.equal(commandPolicy('SetSessionTempoMode').permission, 'session');
  assert.equal(commandPolicy('QuitProTools').permission, 'blocked');
  assert.equal(commandPolicy('CId_QuitProTools').permission, 'blocked');
});
