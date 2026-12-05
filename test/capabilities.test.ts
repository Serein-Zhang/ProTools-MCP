import test from 'node:test';
import assert from 'node:assert/strict';
import { CAPABILITY_FAMILIES, getCapabilityForCommand } from '../src/ptsl/capabilities.js';
import { commandPolicy } from '../src/policy.js';

const expectedReads = [
  'HostReadyCheck', 'GetPTSLVersion', 'GetTaskStatus', 'GetBatchJobStatus',
  'GetSessionAudioFormat', 'GetSessionSampleRate', 'GetSessionBitDepth', 'GetSessionInterleavedState',
  'GetSessionTimeCodeRate', 'GetSessionFeetFramesRate', 'GetSessionAudioRatePullSettings', 'GetSessionVideoRatePullSettings',
  'GetSessionName', 'GetSessionPath', 'GetSessionStartTime', 'GetSessionLength', 'GetSessionIDs', 'GetSessionSystemDelayInfo', 'GetSessionTempoMode',
  'GetPlaybackMode', 'GetRecordMode', 'GetTransportArmed', 'GetTransportState',
  'GetEditMode', 'GetEditTool', 'GetEditModeOptions', 'GetTimelineSelection', 'GetEditSelection', 'GetMainCounterFormat', 'GetSubCounterFormat',
  'GetMemoryLocations', 'GetMemoryLocationsManageMode', 'GetTrackList', 'GetTrackPlaylists', 'GetPlaylistElements',
  'GetClipList', 'GetMediaFileInfo', 'GetFileLocation', 'GetTrackControlInfo', 'GetTrackControlBreakpoints', 'GetColorPalette',
  'GetExportMixSourceList', 'GetMonitorOutputPath', 'GetRendererOutSignalPath', 'GetTrackMainOutputAssignments', 'GetDynamicProperties',
  'GetTimeAsType', 'SubtractLocations', 'AddLengthToLocation', 'SubtractPositions', 'AddLengthToPosition',
];

test('capability families uniquely cover the reviewed 168 commands and all 51 explicit reads', () => {
  const commands = CAPABILITY_FAMILIES.flatMap(f => [...f.reads, ...f.writes, ...f.deletes]);
  assert.equal(commands.length, 168);
  assert.equal(new Set(commands).size, commands.length);
  assert.equal(new Set(CAPABILITY_FAMILIES.map(f => f.id)).size, CAPABILITY_FAMILIES.length);
  assert.deepEqual(CAPABILITY_FAMILIES.flatMap(f => f.reads).sort(), [...expectedReads].sort());
  for (const family of CAPABILITY_FAMILIES) {
    for (const [key, operation] of [['reads', 'read'], ['writes', 'write'], ['deletes', 'delete']] as const) {
      for (const name of family[key]) {
        const result = getCapabilityForCommand(name)!;
        assert.equal(result.command, name);
        assert.equal(result.family_id, family.id);
        assert.equal(result.operation, operation);
        assert.equal(result.permission, commandPolicy(name).permission);
        assert.equal(result.read_only, operation === 'read', name);
      }
    }
  }
});

test('every read has an explicit relationship with valid separately authorized counterparts', () => {
  for (const name of expectedReads) {
    const result = getCapabilityForCommand(name)!;
    assert.ok(['read-only-by-nature', 'writable-counterpart', 'no-public-counterpart'].includes(result.relationship), name);
    assert.equal(result.read_only, true, name);
    assert.equal(result.permission, 'read', name);
    const writes = [...result.write_counterparts, ...result.delete_counterparts];
    assert.equal(writes.length > 0, result.relationship === 'writable-counterpart', name);
    for (const mutation of writes) {
      const counterpart = getCapabilityForCommand(mutation);
      assert.ok(counterpart, mutation);
      assert.equal(counterpart.read_only, false, mutation);
      assert.notEqual(counterpart.permission, 'blocked', mutation);
      assert.ok(counterpart.read_counterparts.includes(name), `${name} -> ${mutation}`);
    }
    for (const deletion of result.delete_counterparts) assert.equal(getCapabilityForCommand(deletion)?.operation, 'delete');
  }
});

test('host state and arithmetic are intrinsically read-only, rather than missing setters', () => {
  for (const name of ['HostReadyCheck', 'GetPTSLVersion', 'GetTaskStatus', 'GetBatchJobStatus',
    'GetTimeAsType', 'SubtractLocations', 'AddLengthToLocation', 'SubtractPositions', 'AddLengthToPosition']) {
    const result = getCapabilityForCommand(name)!;
    assert.equal(result.relationship, 'read-only-by-nature');
    assert.deepEqual(result.write_counterparts, []);
    assert.deepEqual(result.delete_counterparts, []);
  }
});

test('private and limited host observations remain scoped to the tested versions', () => {
  const gated = expectedReads.filter(n => getCapabilityForCommand(n)!.availability === 'known-host-private-gate');
  assert.deepEqual(gated.sort(), ['GetPlaylistElements', 'GetTrackControlInfo', 'GetTrackControlBreakpoints'].sort());
  for (const name of gated) {
    const result = getCapabilityForCommand(name)!;
    assert.equal(result.read_only, true);
    assert.equal(result.permission, 'read');
    assert.match(result.notes.join(' '), /observed 2026\.4 and 2026\.11 hosts/);
    assert.match(result.notes.join(' '), /does not claim every version/);
  }
  assert.equal(getCapabilityForCommand('SetTrackControlBreakpoints')!.availability, 'notverified');
  const unsupported = getCapabilityForCommand('GetDynamicProperties')!;
  assert.equal(unsupported.availability, 'known-host-limitation');
  assert.match(unsupported.notes.join(' '), /Pro Tools 26\.11\.1 \(PTSL 2026\.11\).*CEType_PT_UnsupportedCommand/);
  for (const name of ['InstallMenuHandler', 'UninstallMenuHandler', 'GetBatchJobStatus', 'ShowRendererWindow']) {
    const result = getCapabilityForCommand(name)!;
    assert.equal(result.availability, 'known-host-limitation');
    assert.match(result.notes.join(' '), /Pro Tools 26\.11\.1 \(PTSL 2026\.11\)/);
  }
  for (const name of ['InstallMenuHandler', 'UninstallMenuHandler']) {
    assert.match(getCapabilityForCommand(name)!.notes.join(' '),
      /CEType_PT_CannotBeDone: Private API has not been enabled in this session\./);
  }
  assert.match(getCapabilityForCommand('GetBatchJobStatus')!.notes.join(' '), /CEType_PT_InvalidParameter/);
  assert.match(getCapabilityForCommand('ShowRendererWindow')!.notes.join(' '),
    /external Dolby Atmos Renderer is not connected.*modal I\/O Setup.*Renderer page.*Renderer Host.*Connection Status.*Monitor Path.*runModalForWindow.*timeout leaves the result unknown.*Cancel.*not Esc.*GetRendererOutSignalPath.*does not report Renderer connection state/i);
});

test('clip mappings preserve name targeting and do not invent ID rename or clip-library deletion', () => {
  const clips = getCapabilityForCommand('GetClipList')!;
  assert.deepEqual(clips.write_counterparts, ['RenameTargetClip', 'CreateAudioClips', 'ImportAudioToClipList']);
  assert.deepEqual(clips.delete_counterparts, []);
  assert.match(clips.notes.join(' '), /accepts a name, not a clip ID/);
  assert.equal(getCapabilityForCommand('RenameClipByID'), undefined);
  assert.equal(getCapabilityForCommand('DeleteClipByID'), undefined);
  assert.equal(getCapabilityForCommand('Clear')!.family_id, 'clip-editing');
});

test('absent direct setters are explicit and blocked controls remain blocked', () => {
  for (const name of ['GetSessionSampleRate', 'GetSessionIDs', 'GetEditSelection', 'GetMonitorOutputPath',
    'GetRendererOutSignalPath', 'GetMediaFileInfo', 'GetTrackPlaylists']) {
    assert.equal(getCapabilityForCommand(name)!.relationship, 'no-public-counterpart');
  }
  for (const name of ['RegisterConnection', 'EnableAPI', 'ExchangePublicKeys', 'CreateBatchJob', 'CompleteBatchJob', 'CancelBatchJob']) {
    const result = getCapabilityForCommand(name)!;
    assert.equal(result.permission, 'blocked');
    assert.equal(result.relationship, 'internal-control');
    assert.equal(result.read_only, false);
  }
});

test('canonical aliases work, unknown names are not invented, and returned metadata is detached', () => {
  assert.deepEqual(getCapabilityForCommand('CId_GetClipList'), getCapabilityForCommand('GetClipList'));
  assert.equal(getCapabilityForCommand('GetFutureMagic'), undefined);
  assert.equal(getCapabilityForCommand(''), undefined);
  const result = getCapabilityForCommand('GetMemoryLocations')!;
  result.write_counterparts.length = 0;
  result.notes.push('caller modification');
  assert.ok(getCapabilityForCommand('GetMemoryLocations')!.write_counterparts.length);
  assert.ok(!getCapabilityForCommand('GetMemoryLocations')!.notes.includes('caller modification'));
});

test('static discovery data does not embed session paths, user paths or SDK descriptor payloads', () => {
  const data = JSON.stringify({ families: CAPABILITY_FAMILIES,
    commands: CAPABILITY_FAMILIES.flatMap(f => [...f.reads, ...f.writes, ...f.deletes]).map(getCapabilityForCommand) });
  assert.doesNotMatch(data, /\/Users\/|\/Volumes\/|\.ptx\b|\.local\/|requestType|responseType|typeName|client_key_string/);
});

test('CreateSignalPath carries the observed 26.11.1 host limitation and points to the UI route', () => {
  const capability = getCapabilityForCommand('CreateSignalPath')!;
  assert.equal(capability.availability, 'known-host-limitation');
  const notes = capability.notes.join(' ');
  assert.match(notes, /Pro Tools 26\.11\.1 \(PTSL 2026\.11\)/);
  assert.match(notes, /SPType_Bus.*CEType_PT_UnsupportedCommand/);
  assert.match(notes, /SPType_RendererObject\/RendererBed.*internal global renderer/);
  assert.match(notes, /New Track/);
  assert.match(notes, /create_signal_path_experimental/);
  assert.match(getCapabilityForCommand('SetTrackControlBreakpoints')!.notes.join(' '), /set_track_automation_curve_experimental/);
});

test('Pro Tools 26.11.1 host observations include scoped outcomes and safe next steps', () => {
  const notesFor = (command: string): string => {
    const capability = getCapabilityForCommand(command)!;
    assert.equal(capability.availability, 'known-host-limitation', command);
    return capability.notes.join(' ');
  };
  assert.match(notesFor('BeginScrub'), /CEType_PT_CannotBeDone.*Private API.*ContinueScrub and EndScrub were not measured/);
  assert.match(notesFor('ClearSpecial'), /complete clip.*Slip mode.*CEType_PT_Forbidden.*Use Clear/);
  assert.match(notesFor('RefreshTargetAudioFiles'), /success_count 0.*failure_count 1.*no per-item error code/);
  assert.match(notesFor('DeleteSignalPaths'), /CEType_PT_CannotBeDone.*CEType_PT_InvalidParameter warning.*verify the exact current name/);
  assert.match(notesFor('ClearUndoQueue'), /Nothing to clear.*entire undo history.*tell the user/);
  assert.match(notesFor('Undo'), /Nothing to undo/);
  assert.match(notesFor('CreateAudioClips'), /do not enter the undo history.*Nothing to undo.*no command to delete a clip by ID.*Warn the user before creation/);
  assert.match(notesFor('UndoAll'), /removes the entire undo queue.*recoverable pair.*tell the user/);
  assert.match(notesFor('RedoAll'), /recoverable pair/);
  for (const command of ['EnableCueProVideoPlugIn', 'UpdateVideo', 'RefreshAllModifiedAudioFiles']) {
    assert.match(notesFor(command), /host accepted.*effect cannot be read back through PTSL/);
  }
  for (const command of ['SubscribeToEvents', 'PollEvents']) {
    assert.match(notesFor(command), /subscription was accepted|after subscription/);
    assert.match(notesFor(command), /renaming or deleting a subscribed track.*no event.*polling or streaming channel|renaming or deleting a subscribed track.*no event on either the PollEvents or streaming channel/);
    assert.match(notesFor(command), /Event delivery was not observed.*query current state directly/);
  }
});
