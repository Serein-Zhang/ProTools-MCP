import test, { type TestContext } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { ProToolsService, type CatalogAccess } from '../src/service.js';
import { PtslCommandError, ptslErrorDetails, type PtslGateway, type PtslResult } from '../src/ptsl.js';
import type { HostProbe } from '../src/lib/host-probe.js';
import type { UiTools } from '../src/ui/ui-tools.js';

type Row = Record<string, unknown>;
type Command = Parameters<PtslGateway['request']>[0];
const sessionPath = '/Sessions/Test.ptx';
const general = { zoom_settings: false, pre_post_roll_times: false, track_visibility: false, track_heights: false, group_enables: false, window_configuration: false };
const selected = { play_start_marker_time: '01:00:00:00.00', in_time: '01:00:01:00.00', out_time: '01:00:02:00.00', pre_roll_start_time: '01:00:00:00.00', post_roll_stop_time: '01:00:03:00.00', pre_roll_enabled: true, post_roll_enabled: false };
const selectedSamples = { play_start_marker_time: '0', in_time: '48000', out_time: '96000', pre_roll_start_time: '0', post_roll_stop_time: '144000', pre_roll_enabled: true, post_roll_enabled: false };
const trackAttributes = () => ({ is_muted: false, is_soloed: false, is_hidden: 'TAState_None', is_inactive: 'TAState_None' });
class Fixture implements PtslGateway {
  close(): void {}
  calls: Array<{ command: Command; body: Row }> = [];
  name = 'Test'; path = sessionPath; rate = 'STCRate_Fps24'; pull = 'SRPull_None'; state = 'TState_TransportStopped'; armed = false;
  markers: Row[] = []; tracks: Row[] = [{ name: 'DX', id: '1', track_attributes: trackAttributes() }, { name: 'Foley', id: '2', track_attributes: trackAttributes() }]; selection: Row = { ...selected };
  clips: Row[] = []; clipAlias = 'clip_list'; pageSizeTotal = false;
  converted: Row = { location: '48000', time_type: 'TLType_Samples' };
  taskStatus: Row = { task_id: 'task-1', status: 'TStatus_InProgress', progress: 50 };
  sampleSelection: Row = { ...selectedSamples };
  failMutation = false; ignoreMutation = false;
  hook?: (command: Command, body: Row) => void;
  genericCalls: Array<{ command: { id: number; name: string; effect: string }; body: Row }> = [];
  genericHook?: (command: { id: number; name: string; effect: string }, body: Row) => void | Promise<void>;
  genericOptions: Array<{ timeoutMs?: number } | undefined> = [];
  async requestKnownCommand(command: { id: number; name: string; effect: string }, body: Row = {}, options?: { timeoutMs?: number }): Promise<PtslResult> {
    this.genericCalls.push({ command, body }); this.genericOptions.push(options);
    await this.genericHook?.(command, body);
    return { header: { status: 3 }, body: { received: body }, warnings: [{ message: 'Host warning' }] };
  }
  async request(command: Command, body: Row = {}): Promise<PslResultCompat> {
    this.calls.push({ command, body });
    this.hook?.(command, body);
    if (this.failMutation && ['SetTimelineSelection', 'CreateMemoryLocation', 'TogglePlayState'].includes(command)) throw new Error('Timed out; mutation outcome unknown');
    let value: Row = {};
    switch (command) {
      case 'GetSessionName': value = { session_name: this.name }; break;
      case 'HostReadyCheck': value = { is_host_ready: true }; break;
      case 'GetSessionPath': value = { session_path: { path: this.path } }; break;
      case 'GetSessionTimeCodeRate': value = { current_setting: this.rate }; break;
      case 'GetSessionAudioRatePullSettings': value = { current_setting: this.pull }; break;
      case 'GetSessionSampleRate': value = { sample_rate: 'SRate_48000' }; break;
      case 'GetSessionStartTime': value = { session_start_time: '01:00:00:00.00' }; break;
      case 'GetSessionLength': value = { session_length: '24:00:00:00' }; break;
      case 'GetTransportState': value = { current_setting: this.state }; break;
      case 'GetTransportArmed': value = { is_transport_armed: this.armed }; break;
      case 'GetTaskStatus': value = { ...this.taskStatus }; break;
      case 'GetTimeAsType': value = { converted_location: { ...this.converted } }; break;
      case 'RenameTargetTrack': if (!this.ignoreMutation) this.tracks.find(t => t.id === body.track_id)!.name = body.new_name; break;
      case 'SetTrackMuteState': case 'SetTrackHiddenState': case 'SetTrackInactiveState': if (!this.ignoreMutation) {
        const target = this.tracks.find(t => (body.track_ids as string[]).includes(String(t.id)))!;
        const key = command === 'SetTrackMuteState' ? 'is_muted' : command === 'SetTrackHiddenState' ? 'is_hidden' : 'is_inactive';
        (target.track_attributes as Row)[key] = key === 'is_muted' ? body.enabled : body.enabled ? 'TAState_SetExplicitly' : 'TAState_None';
      } break;
      case 'TogglePlayState': if (!this.ignoreMutation) this.state = this.state === 'TState_TransportStopped' ? 'TState_TransportPlaying' : 'TState_TransportStopped'; break;
      case 'GetTrackList': case 'GetMemoryLocations': case 'GetClipList': {
        const data = command === 'GetTrackList' ? this.tracks : command === 'GetMemoryLocations' ? this.markers : this.clips;
        const { offset, limit } = body.pagination_request as { offset: number; limit: number };
        const page = structuredClone(data.slice(offset, offset + limit));
        value = { [command === 'GetTrackList' ? 'track_list' : command === 'GetMemoryLocations' ? 'memory_locations' : this.clipAlias]: page, pagination_response: { total: this.pageSizeTotal ? page.length : data.length, offset, limit } }; break;
      }
      case 'GetTimelineSelection': value = { ...(body.location_type === 'TLType_Samples' ? this.sampleSelection : this.selection) }; break;
      case 'SetTimelineSelection': if (!this.ignoreMutation) for (const k of Object.keys(selected)) {
        if (body[k] !== undefined) {
          const target = body.location_type === 'TLType_Samples' ? this.sampleSelection : this.selection;
          target[k] = body[k] === 'TBool_True' ? true : body[k] === 'TBool_False' ? false : body[k];
          if (body.location_type === 'TLType_Samples') {
            if (typeof target[k] === 'boolean') this.selection[k] = target[k];
            else {
              const hundredthFrames = (BigInt(String(target[k])) * 2400n + 24000n) / 48000n;
              const totalSeconds = hundredthFrames / 2400n + 3600n;
              const pad = (n: bigint) => n.toString().padStart(2, '0');
              this.selection[k] = `${pad(totalSeconds / 3600n)}:${pad(totalSeconds / 60n % 60n)}:${pad(totalSeconds % 60n)}:${pad(hundredthFrames / 100n % 24n)}.${pad(hundredthFrames % 100n)}`;
            }
          }
        }
      } break;
      case 'CreateMemoryLocation': if (!this.ignoreMutation) {
        this.markers.push({ ...body, start_time: '0', end_time: '0', location: 'MarkerLocation_NamedRuler', track_name: 'Markers', color_index: 8 });
        this.selection = { ...this.selection, in_time: '01:00:00:00.00', out_time: '01:00:00:00.00' };
        this.sampleSelection = { ...this.sampleSelection, in_time: '0', out_time: '0' };
      } break;
      case 'EditMemoryLocation': if (!this.ignoreMutation) Object.assign(this.markers.find(r => r.number === body.number)!, body); break;
      case 'ClearMemoryLocation': if (!this.ignoreMutation) this.markers = this.markers.filter(r => !(body.location_list as number[]).includes(r.number as number)); break;
    }
    return { body: value, header: {}, warnings: [] };
  }
}
type PslResultCompat = PtslResult;
function fixtureMarker(): Row { return { number: 1, name: 'Mark', start_time: '0', end_time: '0', reference: 'MLReference_Absolute', time_properties: 'TProperties_Marker', location: 'MarkerLocation_NamedRuler', track_name: 'Markers', color_index: 5, general_properties: general, comments: 'Keep' }; }
function fixturePTSL2611CreatedMarker(): Row {
  return {
    number: 9800, name: 'MCP_TEST_PTSL_26',
    location: 'MarkerLocation_NamedRuler', track_name: '标记点 2',
    reference: 'MLReference_Absolute', start_time: '96000', end_time: '96000',
    time_properties: 'TProperties_Marker',
    general_properties: { ...general, window_configuration_index: 0, window_configuration_name: '（无）' },
    comments: '', color_index: 13,
    start_timecode: '01:00:02:00', end_timecode: '01:00:02:00',
  };
}


test('default service blocks every mutation before contacting Pro Tools', async () => {
  const f = new Fixture(); const s = new ProToolsService(f);
  for (const command of ['set_timeline_selection', 'create_marker', 'edit_marker', 'delete_marker', 'play', 'stop']) {
    await assert.rejects(s.execute(command, { expected_session_path: sessionPath }), /Permission denied/);
  }
  assert.equal(f.calls.length, 0);
});

test('writes require exact per-call and configured session identity', async () => {
  const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['navigation'], expectedSessionPath: sessionPath });
  await assert.rejects(s.execute('set_timeline_selection', { start_time: '01:00:00:00' }), /Invalid expected_session_path/);
  await assert.rejects(s.execute('set_timeline_selection', { expected_session_path: '/Sessions/Other.ptx' }), /server session restriction/);
  f.path = '/Sessions/Other.ptx';
  await assert.rejects(s.execute('set_timeline_selection', { expected_session_path: sessionPath }), /currently open session/);
  assert.ok(f.calls.every(c => c.command !== 'SetTimelineSelection'));
});

test('reads are uncached, filtered and bounded', async () => {
  const f = new Fixture(); const s = new ProToolsService(f);
  assert.equal((await s.execute('get_track_list', { query: 'fo', limit: 1 })).total, 1);
  f.tracks.push({ name: 'Foley 2' });
  const after = await s.execute('get_track_list', { query: 'fo', offset: 1, limit: 1 });
  assert.equal(after.total, 2); assert.deepEqual(after.tracks, [{ name: 'Foley 2' }]);
  assert.equal(f.calls.filter(c => c.command === 'GetTrackList').length, 2);
});

test('session switching invalidates a multiquery read', async () => {
  const f = new Fixture(); const s = new ProToolsService(f);
  f.hook = c => { if (c === 'GetSessionSampleRate') { f.path = '/Sessions/Other.ptx'; f.name = 'Other'; } };
  await assert.rejects(s.execute('get_session_info', {}), /Session changed/);
});

test('operations serialize complete guard/action/readback sequences', async () => {
  const f = new Fixture(); const s = new ProToolsService(f);
  await Promise.all([s.execute('get_track_list'), s.execute('get_markers')]);
  const commands = f.calls.map(c => c.command);
  assert.deepEqual(commands, ['GetSessionName', 'GetSessionPath', 'GetTrackList', 'GetSessionName', 'GetSessionPath', 'GetSessionName', 'GetSessionPath',
    'GetSessionTimeCodeRate', 'GetSessionStartTime', 'GetSessionSampleRate', 'GetSessionAudioRatePullSettings', 'GetMemoryLocations', 'GetSessionName', 'GetSessionPath']);
});

test('selection uses live rate, verifies actual selection and never retries failed mutation', async () => {
  const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['navigation'] });
  await assert.rejects(s.execute('set_timeline_selection', { expected_session_path: sessionPath, start_time: '01:00:00:24' }), /Invalid timecode/);
  f.rate = 'STCRate_Fps25';
  const args = { expected_session_path: sessionPath, start_time: '01:00:00:24', end_time: '01:00:01:00' };
  assert.equal((await s.execute('set_timeline_selection', args)).changed, true);
  f.ignoreMutation = true;
  await assert.rejects(s.execute('set_timeline_selection', { ...args, start_time: '01:00:00:00' }), /readback did not match/);
  f.failMutation = true;
  const count = f.calls.length;
  await assert.rejects(s.execute('set_timeline_selection', args), /outcome unknown/);
  assert.equal(f.calls.slice(count).filter(c => c.command === 'SetTimelineSelection').length, 1);
});

test('stop sends from any active state, waits for stopped readback, and keeps play guarded while armed', async () => {
  const f = new Fixture(); const host = fakeHost(); const s = new ProToolsService(f, { permissions: ['transport'], host });
  const args = { expected_session_path: sessionPath };
  f.armed = true; await assert.rejects(s.execute('play', args), /record-armed/);
  assert.equal(f.calls.filter(c => c.command === 'TogglePlayState').length, 0);
  f.state = 'TState_TransportRecording';
  let stopSent = false; let postStopReads = 0;
  f.hook = command => {
    if (command === 'TogglePlayState') stopSent = true;
    if (command === 'GetTransportState' && stopSent) {
      postStopReads++;
      f.state = postStopReads < 3 ? 'TState_TransportIsCued' : 'TState_TransportStopped';
    }
  };
  const recordingStop = await s.execute('stop', args);
  assert.equal(recordingStop.changed, true);
  assert.equal((recordingStop.transport as Row).state, 'TState_TransportStopped');
  assert.equal(host.t, 200);
  assert.equal(f.calls.filter(c => c.command === 'TogglePlayState').length, 1);
  f.hook = undefined;
  for (const state of ['TState_TransportIsCued', 'TState_TransportPlayingHalfSpeed', 'TState_TransportScrub']) {
    f.state = state;
    const result = await s.execute('stop', args);
    assert.equal(result.changed, true);
    assert.equal((result.transport as Row).state, 'TState_TransportStopped');
  }
  assert.equal((await s.execute('stop', args)).changed, false);
  await assert.rejects(s.execute('play', args), /record-armed/);
  f.armed = false;
  assert.equal((await s.execute('play', args)).changed, true);
  assert.equal((await s.execute('play', args)).changed, false);
  const beforeUnconfirmedStop = f.calls.filter(c => c.command === 'TogglePlayState').length;
  f.ignoreMutation = true;
  await assert.rejects(s.execute('stop', args), /Stop was sent.*unconfirmed/);
  assert.equal(f.calls.filter(c => c.command === 'TogglePlayState').length, beforeUnconfirmedStop + 1);
  assert.equal(host.t, 2700);
});

test('transport writes poll until record-arm and half-speed states settle', async () => {
  const f = new Fixture(); const host = fakeHost();
  const s = new ProToolsService(f, { permissions: ['recording', 'transport'], host });
  let toggleCount = 0; let expectedArmed = false; let armedReads = 0;
  let halfSpeedSent = false; let halfSpeedReads = 0;
  f.genericHook = command => {
    if (command.name === 'ToggleRecordEnable') {
      toggleCount++;
      expectedArmed = toggleCount % 2 === 1;
      armedReads = 0;
    }
    if (command.name === 'PlayHalfSpeed') {
      halfSpeedSent = true;
      halfSpeedReads = 0;
    }
  };
  f.hook = command => {
    if (command === 'GetTransportArmed' && toggleCount > 0 && toggleCount <= 2) {
      armedReads++;
      f.armed = armedReads >= 2 ? expectedArmed : !expectedArmed;
    }
    if (command === 'GetTransportState' && halfSpeedSent) {
      halfSpeedReads++;
      f.state = halfSpeedReads >= 2 ? 'TState_TransportPlayingHalfSpeed' : 'TState_TransportIsCued';
    }
  };
  const expected_session_path = sessionPath;
  const arm = await s.execute('transport_command', { action: 'toggle_record_enable', params: {}, confirm: true, expected_session_path });
  assert.equal(arm.verified, true);
  assert.equal((arm.readback as Row).record_armed, true);
  assert.equal(host.t, 100);
  const disarm = await s.execute('transport_command', { action: 'toggle_record_enable', params: {}, confirm: true, expected_session_path });
  assert.equal(disarm.verified, true);
  assert.equal((disarm.readback as Row).record_armed, false);
  assert.equal(host.t, 200);
  const halfSpeed = await s.execute('transport_command', { action: 'play_half_speed', params: {}, expected_session_path });
  assert.equal(halfSpeed.verified, true);
  assert.equal((halfSpeed.readback as Row).state, 'TState_TransportPlayingHalfSpeed');
  assert.equal(host.t, 300);
  assert.deepEqual(f.genericCalls.map(c => c.command.name), ['ToggleRecordEnable', 'ToggleRecordEnable', 'PlayHalfSpeed']);
});

test('marker creation avoids collisions, verifies samples from session origin and restores selection', async () => {
  const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['markers'] });
  const args = { expected_session_path: sessionPath, number: 1, name: 'Marker 01', start_time: '01:00:00:00' };
  assert.equal((await s.execute('create_marker', args)).timeline_selection_restored, true);
  assert.deepEqual(f.selection, selected);
  assert.equal(f.markers[0]!.start_time, '0');
  await assert.rejects(s.execute('create_marker', args), /already exists/);
  assert.equal(f.calls.filter(c => c.command === 'CreateMemoryLocation').length, 1);
});

test('marker position writes reject DF and audio pull before mutation', async () => {
  const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['markers'] });
  const args = { expected_session_path: sessionPath, number: 1, name: 'Marker', start_time: '01:00:00:00' };
  f.rate = 'STCRate_Fps2997Drop'; await assert.rejects(s.execute('create_marker', args), /Drop-frame/);
  f.rate = 'STCRate_Fps24'; f.pull = 'SRPull_Down01'; await assert.rejects(s.execute('create_marker', args), /no audio rate pull/);
  assert.ok(f.calls.every(c => c.command !== 'CreateMemoryLocation'));
});

test('marker restoration preserves sample positions between timecode hundredth-frame boundaries', async () => {
  const f = new Fixture();
  f.sampleSelection = { ...selectedSamples, in_time: '316511', out_time: '408009', pre_roll_start_time: '297001' };
  const baseline = { ...f.sampleSelection };
  await new ProToolsService(f, { permissions: ['markers'] }).execute('create_marker', {
    expected_session_path: sessionPath, number: 1, name: 'Exact samples', start_time: '01:00:00:00',
  });
  assert.deepEqual(f.sampleSelection, baseline);
  const restore = f.calls.find(c => c.command === 'SetTimelineSelection')!.body;
  assert.equal(restore.location_type, 'TLType_Samples');
  assert.equal(restore.in_time, '316511');
  assert.equal(restore.out_time, '408009');
  assert.equal(restore.pre_roll_start_time, '297001');
});

test('marker comments longer than 999 characters fail before mutation', async () => {
  const f = new Fixture();
  await assert.rejects(new ProToolsService(f, { permissions: ['markers'] }).execute('create_marker', {
    expected_session_path: sessionPath, number: 1, name: 'Marker', start_time: '01:00:00:00', comments: 'x'.repeat(1000),
  }), /999 characters/);
  assert.ok(f.calls.every(c => c.command !== 'CreateMemoryLocation'));
});

test('marker metadata edit preserves unspecified fields and deletion verifies absence', async () => {
  const f = new Fixture(); f.markers = [fixtureMarker()]; const s = new ProToolsService(f, { permissions: ['markers'] });
  const args = { expected_session_path: sessionPath, number: 1 };
  assert.equal((await s.execute('edit_marker', { ...args, name: 'Updated' })).changed, true);
  assert.equal(f.markers[0]!.comments, 'Keep');
  const edit = f.calls.find(c => c.command === 'EditMemoryLocation')!.body;
  assert.equal(edit.start_time, '0', 'Host requires unchanged start_time even for a name/comment edit');
  assert.equal(edit.end_time, '0');
  assert.equal(edit.location, 'MarkerLocation_NamedRuler');
  assert.deepEqual(edit.general_properties, general);
  f.ignoreMutation = true; await assert.rejects(s.execute('delete_marker', args), /could not be verified/);
  f.ignoreMutation = false; assert.equal((await s.execute('delete_marker', args)).deleted_number, 1);
});

test('marker mutation refuses track markers and detects concurrent target changes', async () => {
  const f = new Fixture(); f.markers = [{ ...fixtureMarker(), location: 'MarkerLocation_Track' }]; const s = new ProToolsService(f, { permissions: ['markers'] });
  const args = { expected_session_path: sessionPath, number: 1, name: 'Updated' };
  await assert.rejects(s.execute('edit_marker', args), /track markers are excluded/);
  for (const change of [{ name: 'User changed' }, { start_time: '1' }]) {
    const changed = new Fixture(); changed.markers = [fixtureMarker()]; let reads = 0;
    changed.hook = c => { if (c === 'GetMemoryLocations' && ++reads === 2) Object.assign(changed.markers[0]!, change); };
    await assert.rejects(new ProToolsService(changed, { permissions: ['markers'] }).execute('edit_marker', args), /changed during preflight/);
    assert.ok(changed.calls.every(c => c.command !== 'EditMemoryLocation'));
  }
});
test('Pro Tools 26.11 named-ruler snapshots support exact-number edit and delete', async () => {
  const f = new Fixture();
  const unrelated = { ...fixtureMarker(), name: 'Unchanged' };
  const unrelatedSnapshot = structuredClone(unrelated);
  f.markers = [fixturePTSL2611CreatedMarker(), unrelated];
  const s = new ProToolsService(f, { permissions: ['markers'] });
  const args = { expected_session_path: sessionPath, number: 9800 };
  assert.equal((await s.execute('edit_marker', { ...args, name: 'Renamed' })).changed, true);
  const edit = f.calls.find(c => c.command === 'EditMemoryLocation')!.body;
  assert.equal(edit.number, 9800);
  assert.equal(edit.name, 'Renamed');
  assert.equal(edit.start_time, '96000');
  assert.equal(edit.end_time, '96000');
  assert.equal(edit.location, 'MarkerLocation_NamedRuler');
  assert.equal(edit.track_name, '标记点 2');
  assert.deepEqual(f.markers[1], unrelatedSnapshot);
  assert.equal((await s.execute('delete_marker', args)).deleted_number, 9800);
  const clear = f.calls.find(c => c.command === 'ClearMemoryLocation')!.body;
  assert.deepEqual(clear.location_list, [9800]);
  assert.deepEqual(f.markers, [unrelatedSnapshot]);
});


test('malformed or truncated paging cannot claim complete results', async () => {
  const f = new Fixture(); const base = f.request.bind(f);
  f.request = async (command, body) => {
    const result = await base(command, body);
    if (command === 'GetTrackList') result.body.pagination_response = { total: 99, offset: 0, limit: 500 };
    return result;
  };
  await assert.rejects(new ProToolsService(f).execute('get_track_list'), /unexpected page|empty page/);
});

test('edit readback detects unexpected changes to omitted fields and general properties', async () => {
  for (const corruption of [{ comments: 'Lost' }, { start_time: '100' }, { general_properties: { ...general, zoom_settings: true } }]) {
    const f = new Fixture(); f.markers = [fixtureMarker()]; const base = f.request.bind(f);
    f.request = async (command, body) => {
      const result = await base(command, body);
      if (command === 'EditMemoryLocation') Object.assign(f.markers[0]!, corruption);
      return result;
    };
    await assert.rejects(new ProToolsService(f, { permissions: ['markers'] }).execute('edit_marker', {
      expected_session_path: sessionPath, number: 1, name: 'Updated',
    }), /Marker readback did not match/);
  }
});

test('create readback accepts Pro Tools 26.11 marker-ruler normalization', async () => {
  const f = new Fixture(); const base = f.request.bind(f);
  f.request = async (command, body) => {
    const result = await base(command, body);
    if (command === 'CreateMemoryLocation') Object.assign(f.markers[0]!, {
      location: 'MarkerLocation_NamedRuler',
      track_name: '标记点 2',
      reference: 'MLReference_Absolute',
      start_time: '96000',
      end_time: '96000',
      time_properties: 'TProperties_Marker',
      general_properties: { ...general, window_configuration_index: 0, window_configuration_name: '（无）' },
      comments: '',
      color_index: 13,
      start_timecode: '01:00:02:00',
      end_timecode: '01:00:02:00',
    });
    return result;
  };
  const result = await new ProToolsService(f, { permissions: ['markers'] }).execute('create_marker', {
    expected_session_path: sessionPath, number: 9800, name: 'MCP_TEST_PTSL_26', start_time: '01:00:02:00',
  });
  assert.equal(result.changed, true);
  assert.equal(result.timeline_selection_restored, true);
  assert.deepEqual(result.marker, f.markers[0]);
  assert.equal(f.markers[0]!.location, 'MarkerLocation_NamedRuler');
  assert.equal(f.markers[0]!.track_name, '标记点 2');
  assert.equal(f.markers[0]!.start_time, '96000');
  assert.equal(f.markers[0]!.end_time, '96000');
  assert.deepEqual(f.selection, selected);
});

test('create readback rejects mismatches in caller-specified fields', async () => {
  const cases: Array<{ args: Row; corruption: Row }> = [
    { args: { number: 1, name: 'Marker', start_time: '01:00:00:00' }, corruption: { name: 'Wrong name' } },
    { args: { number: 1, name: 'Marker', start_time: '01:00:00:00' }, corruption: { end_time: '1' } },
    { args: { number: 1, name: 'Marker', comments: 'Expected', start_time: '01:00:00:00' }, corruption: { comments: 'Lost' } },
  ];
  for (const { args, corruption } of cases) {
    const f = new Fixture(); const base = f.request.bind(f);
    f.request = async (command, body) => {
      const result = await base(command, body);
      if (command === 'CreateMemoryLocation') Object.assign(f.markers[0]!, corruption);
      return result;
    };
    await assert.rejects(new ProToolsService(f, { permissions: ['markers'] }).execute('create_marker', {
      expected_session_path: sessionPath, ...args,
    }), /Marker readback did not match/);
    assert.deepEqual(f.selection, selected);
  }
});

test('selection is restored after failed marker readback only when command had a successful reply', async () => {
  const f = new Fixture(); const base = f.request.bind(f); let created = false;
  f.request = async (command, body) => {
    if (command === 'GetMemoryLocations' && created) throw new Error('Readback unavailable');
    const result = await base(command, body);
    if (command === 'CreateMemoryLocation') created = true;
    return result;
  };
  await assert.rejects(new ProToolsService(f, { permissions: ['markers'] }).execute('create_marker', {
    expected_session_path: sessionPath, number: 1, name: 'Marker', start_time: '01:00:00:00',
  }), /Readback unavailable/);
  assert.deepEqual(f.selection, selected);
  const timeout = new Fixture(); timeout.failMutation = true;
  await assert.rejects(new ProToolsService(timeout, { permissions: ['markers'] }).execute('create_marker', {
    expected_session_path: sessionPath, number: 1, name: 'Marker', start_time: '01:00:00:00',
  }), /outcome unknown/);
  assert.equal(timeout.calls.filter(c => c.command === 'CreateMemoryLocation').length, 1);
  assert.equal(timeout.calls.filter(c => c.command === 'SetTimelineSelection').length, 0);
});

function catalogFixture(idOverrides: Record<string, number> = {}): CatalogAccess {
  const names = ['GetTrackList', 'SetTrackMuteState', 'UpdateVideo', 'OpaqueFutureCommand', 'EnableAPI', 'CreateBatchJob', 'CreateSession', 'CloseSession', 'TogglePlayState', 'OpenSession', 'HostReadyCheck', 'GetPTSLVersion', 'QuitProTools', 'CompleteBatchJob', 'CancelBatchJob', 'GetTrackControlInfo'];
  const commands = names.map((name, index) => ({ id: idOverrides[name] ?? 1000 + index, name, aliases: [`CId_${name}`], requestType: `${name}RequestBody`, evidence: 'descriptor-only' as const }));
  function getCommand(name: string) {
    const command = commands.find(c => c.name === name || c.aliases.includes(name));
    if (!command) throw new Error('Unknown catalog command');
    return command;
  }
  return {
    getCommand,
    search(query = '', limit = 25, offset = 0) {
      const matched = commands.filter(c => c.name.includes(query));
      return { total: matched.length, offset, limit, commands: matched.slice(offset, offset + limit) };
    },
    describe(name: string) { return { command: getCommand(name), fields: { enabled: 'bool' } }; },
    describeType(name: string) {
      if (name !== 'NestedType') throw new Error('Unknown PTSL type');
      return { kind: 'message', schema: { name, fields: [{ name: 'enabled', type: 'bool' }], totalFields: 1 } };
    },
    validateRequest(name: string, body: Row) {
      getCommand(name);
      for (const key of Object.keys(body)) if (key !== 'enabled') throw new Error(`Unknown field: ${key}`);
      if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new Error('enabled must be boolean');
      return body;
    },
  };
}
function unknownOutcomeError(command: string, taskId?: string): PtslCommandError {
  return new PtslCommandError('Timed out; write outcome unknown', {
    command, outcome: 'unknown', header: taskId ? { task_id: taskId } : {},
  });
}

test('catalog discovery works offline and never implies host verification', async () => {
  const f = new Fixture(); const service = new ProToolsService(f, { catalog: catalogFixture() });
  const listed = await service.execute('list_commands', { query: 'GetTrackList', limit: 1 });
  assert.equal(listed.capability_status, 'schema_only');
  assert.equal(listed.total, 1);
  const described = await service.execute('describe_command', { command: 'CId_GetTrackList' });
  assert.equal(described.capability_status, 'schema_only');
  const nested = await service.execute('describe_command', { command: 'GetTrackList', type_name: 'NestedType' });
  assert.equal(nested.capability_status, 'schema_only');
  assert.equal((nested.type_schema as Row).kind, 'message');
  const secondPage = await service.execute('list_commands', { offset: 1, limit: 1 });
  assert.equal(secondPage.offset, 1);
  assert.equal(((secondPage.commands as Row[])[0]!).name, 'SetTrackMuteState');
  assert.equal(f.calls.length, 0);
  assert.equal(f.genericCalls.length, 0);
  await assert.rejects(new ProToolsService(f).execute('list_commands'), /catalog is unavailable/);
});

test('generic request schema validation runs before any RPC', async () => {
  const f = new Fixture(); const service = new ProToolsService(f, { catalog: catalogFixture() });
  await assert.rejects(service.execute('execute_command', { command: 'GetTrackList', params: { arbitrary: true } }), /Unknown field/);
  await assert.rejects(service.execute('execute_command', { command: 'GetTrackList', params: { enabled: 'false' } }), /must be boolean/);
  await assert.rejects(service.execute('execute_command', { command: 'GetTrackList', params: [] }), /JSON object/);
  assert.equal(f.calls.length, 0); assert.equal(f.genericCalls.length, 0);
});
test('execute_command rejects an innocent name mapped to a release-pinned quit or batch ID before dispatch', async () => {
  for (const [id, name] of [[168, /QuitProTools/], [129, /CreateBatchJob/], [137, /CompleteBatchJob/], [138, /CancelBatchJob/]] as const) {
    const f = new Fixture();
    const service = new ProToolsService(f, { catalog: catalogFixture({ GetTrackList: id }) });
    await assert.rejects(service.execute('execute_command', { command: 'GetTrackList' }), name);
    assert.equal(f.genericCalls.length, 0);
    assert.equal(f.calls.length, 0);
  }
});
test('generic reads report actual responses with unverified semantics and preserve warnings', async () => {
  const f = new Fixture(); const service = new ProToolsService(f, { catalog: catalogFixture() });
  const result = await service.execute('execute_command', { command: 'CId_GetTrackList', params: { enabled: false } });
  assert.equal(result.capability_status, 'executed'); assert.equal(result.verified, false);
  assert.deepEqual(result.response, { header: { status: 3 }, body: { received: { enabled: false } } });
  assert.deepEqual(result.warnings, [{ message: 'Host warning' }]);
  assert.equal(f.genericCalls[0]!.command.name, 'GetTrackList');
  assert.equal(f.genericCalls[0]!.command.effect, 'read');
});

test('generic advanced writes require permission and path, and never bypass hard blocks', async () => {
  const f = new Fixture(); const catalog = catalogFixture();
  await assert.rejects(new ProToolsService(f, { catalog }).execute('execute_command', { command: 'OpaqueFutureCommand' }), /Permission denied: advanced/);
  const service = new ProToolsService(f, { catalog, permissions: ['advanced'], expectedSessionPath: sessionPath });
  await assert.rejects(service.execute('execute_command', { command: 'OpaqueFutureCommand' }), /expected_session_path/);
  const unknown = { command: 'OpaqueFutureCommand', expected_session_path: sessionPath };
  await assert.rejects(new ProToolsService(f, { catalog }).execute('execute_command', unknown), /Permission denied: advanced; Unclassified/);
  f.armed = true;
  await assert.rejects(service.execute('execute_command', unknown), /stopped, unarmed/);
  f.armed = false;
  for (const name of ['EnableAPI', 'CId_EnableAPI', 'QuitProTools', 'CreateBatchJob', 'CompleteBatchJob', 'CancelBatchJob']) {
    await assert.rejects(service.execute('execute_command', { command: name, expected_session_path: sessionPath }), /blocked/);
  }
  assert.equal(f.genericCalls.length, 0);
  const result = await service.execute('execute_command', unknown);
  assert.equal(result.verified, false);
  assert.equal((result.policy as Row).unclassified, true);
  assert.equal((result.policy as Row).permission, 'advanced');
  assert.deepEqual(f.genericCalls.map(({ command }) => [command.name, command.effect]), [['OpaqueFutureCommand', 'advanced']]);
});

test('raw command names or configured aliases cannot bypass newly dedicated mutation guards', async () => {
  const f = new Fixture();
  const service = new ProToolsService(f, { catalog: catalogFixture({ OpaqueFutureCommand: 143 }), permissions: ['advanced'] });
  for (const command of ['UpdateVideo', 'CId_UpdateVideo', 'OpaqueFutureCommand']) {
    await assert.rejects(service.execute('execute_command', { command, expected_session_path: sessionPath }), /media_command action update_video/);
  }
  assert.equal(f.genericCalls.length, 0);
});

test('generic private reads are sent once and surface the host entitlement decision', async () => {
  const f = new Fixture();
  const service = new ProToolsService(f, { catalog: catalogFixture() });
  f.genericHook = command => {
    throw new PtslCommandError('Pro Tools rejected the request', {
      command: command.name, outcome: 'failed',
      commandErrors: [{ command_error_type: 135, command_error_message: 'Private API has not been enabled in this session.' }],
    });
  };
  await assert.rejects(service.execute('execute_command', { command: 'GetTrackControlInfo' }), error =>
    ptslErrorDetails(error)?.error_code === 'private_api_not_enabled');
  assert.deepEqual(f.genericCalls.map(({ command }) => [command.name, command.effect]), [['GetTrackControlInfo', 'read']]);
});

test('generic session changes return new identity without granting future writes there', async () => {
  const f = new Fixture(); const service = new ProToolsService(f, { catalog: catalogFixture(), permissions: ['session', 'advanced'], expectedSessionPath: sessionPath });
  f.genericHook = command => { if (command.name === 'CreateSession') { f.path = '/Sessions/New.ptx'; f.name = 'New'; } };
  const result = await service.execute('execute_command', { command: 'CreateSession', expected_session_path: sessionPath });
  assert.deepEqual(result.session_after, { path: '/Sessions/New.ptx', name: 'New' });
  await assert.rejects(service.execute('execute_command', { command: 'OpaqueFutureCommand', expected_session_path: '/Sessions/New.ptx' }), /server session restriction/);
  await assert.rejects(service.execute('execute_command', { command: 'OpaqueFutureCommand', expected_session_path: sessionPath }), /currently open session/);
});

test('generic unexpected session switch invalidates result; Close needs confirmed ready host', async () => {
  const f = new Fixture(); const service = new ProToolsService(f, { catalog: catalogFixture(), permissions: ['session'] });
  f.genericHook = () => { f.path = '/Sessions/Other.ptx'; f.name = 'Other'; };
  await assert.rejects(service.execute('execute_command', { command: 'GetTrackList' }), /Session changed/);
  f.path = sessionPath; f.name = 'Test';
  f.genericHook = () => { f.path = ''; f.name = ''; };
  const result = await service.execute('execute_command', { command: 'CloseSession', expected_session_path: sessionPath });
  assert.equal(result.session_after, null);
  const base = f.request.bind(f); f.path = sessionPath; f.name = 'Test';
  f.request = async (command, body) => command === 'HostReadyCheck' ? { body: { is_host_ready: false }, header: {}, warnings: [] } : base(command, body);
  await assert.rejects(service.execute('execute_command', { command: 'CloseSession', expected_session_path: sessionPath }), /host is not ready/);
});

test('generic writes never retry; armed transport cannot start, but active TogglePlayState can stop', async () => {
  const f = new Fixture(); const service = new ProToolsService(f, { catalog: catalogFixture(), permissions: ['advanced', 'transport'], host: fakeHost() });
  f.genericHook = () => { throw new Error('Timeout: write outcome unknown'); };
  await assert.rejects(service.execute('execute_command', { command: 'OpaqueFutureCommand', expected_session_path: sessionPath }), /outcome unknown/);
  assert.equal(f.genericCalls.length, 1);
  f.armed = true;
  await assert.rejects(service.execute('execute_command', { command: 'TogglePlayState', expected_session_path: sessionPath }), /record-armed/);
  assert.equal(f.genericCalls.length, 1);
  f.state = 'TState_TransportRecording';
  f.genericHook = command => { if (command.name === 'TogglePlayState') f.state = 'TState_TransportStopped'; };
  const stop = await service.execute('execute_command', { command: 'TogglePlayState', expected_session_path: sessionPath });
  assert.equal(stop.verified, true);
  assert.equal((stop.transport as Row).state, 'TState_TransportStopped');
  assert.equal(f.genericCalls.filter(c => c.command.name === 'TogglePlayState').length, 1);
});
test('generic unknown write timeout blocks retries but allows reads and exact task completion to release', async () => {
  const f = new Fixture();
  const service = new ProToolsService(f, { catalog: catalogFixture(), permissions: ['advanced'] });
  f.genericHook = command => {
    if (command.name === 'OpaqueFutureCommand') throw unknownOutcomeError(command.name, 'write-task');
  };
  const args = { command: 'OpaqueFutureCommand', expected_session_path: sessionPath };
  await assert.rejects(service.execute('execute_command', args), /Timed out/);
  assert.equal(f.genericCalls.filter(c => c.command.name === 'OpaqueFutureCommand').length, 1);
  await assert.rejects(service.execute('execute_command', args), /Mutations blocked/);
  assert.equal(f.genericCalls.filter(c => c.command.name === 'OpaqueFutureCommand').length, 1);

  const read = await service.execute('execute_command', { command: 'GetTrackList' });
  assert.equal(read.capability_status, 'executed');
  assert.equal(f.genericCalls.filter(c => c.command.name === 'GetTrackList').length, 1);

  f.taskStatus = { task_id: 'unrelated-task', status: 'TStatus_Completed', progress: 100 };
  assert.equal((await service.execute('get_task_status', { task_id: 'unrelated-task' })).mutation_blocked, true);
  await assert.rejects(service.execute('execute_command', args), /Mutations blocked/);
  f.taskStatus = { task_id: 'write-task', status: 'TStatus_InProgress', progress: 50 };
  assert.equal((await service.execute('get_task_status', { task_id: 'write-task' })).mutation_blocked, true);
  f.taskStatus = { task_id: 'write-task', status: 'TStatus_Completed', progress: 100 };
  const terminal = await service.execute('get_task_status', { task_id: 'write-task' });
  assert.equal(terminal.pending_write_released, true);
  assert.equal(terminal.mutation_blocked, false);

  f.genericHook = undefined;
  assert.equal((await service.execute('execute_command', args)).capability_status, 'executed');
  assert.equal(f.genericCalls.filter(c => c.command.name === 'OpaqueFutureCommand').length, 2);
});

test('generic unknown write timeout without task ID stays blocked after an unrelated completed task', async () => {
  const f = new Fixture();
  const service = new ProToolsService(f, { catalog: catalogFixture(), permissions: ['advanced'] });
  f.genericHook = command => {
    if (command.name === 'OpaqueFutureCommand') throw unknownOutcomeError(command.name);
  };
  const args = { command: 'OpaqueFutureCommand', expected_session_path: sessionPath };
  await assert.rejects(service.execute('execute_command', args), /Timed out/);
  assert.equal(f.genericCalls.filter(c => c.command.name === 'OpaqueFutureCommand').length, 1);

  f.taskStatus = { task_id: 'unrelated-task', status: 'TStatus_Completed', progress: 100 };
  const status = await service.execute('get_task_status', { task_id: 'unrelated-task' });
  assert.equal(status.pending_write_released, false);
  assert.equal(status.mutation_blocked, true);
  await assert.rejects(service.execute('execute_command', args), /Mutations blocked/);
  assert.equal(f.genericCalls.filter(c => c.command.name === 'OpaqueFutureCommand').length, 1);
});

test('Close then explicit-null Open serialize and bind the new session without a wildcard', async () => {
  const f = new Fixture(); const service = new ProToolsService(f, { catalog: catalogFixture(), permissions: ['session'] });
  f.genericHook = command => {
    if (command.name === 'CloseSession') { f.name = ''; f.path = ''; }
    if (command.name === 'OpenSession') { f.name = 'New'; f.path = '/Sessions/New.ptx'; }
  };
  const [closed, opened] = await Promise.all([
    service.execute('execute_command', { command: 'CloseSession', expected_session_path: sessionPath }),
    service.execute('execute_command', { command: 'OpenSession', expected_session_path: null }),
  ]);
  assert.equal(closed.session_after, null);
  assert.equal(opened.session_before, null);
  assert.deepEqual(opened.session_after, { name: 'New', path: '/Sessions/New.ptx' });
  assert.equal(opened.verified, false);
  assert.deepEqual(f.genericCalls.map(c => c.command.name), ['CloseSession', 'OpenSession']);
  await assert.rejects(service.execute('execute_command', { command: 'CreateSession', expected_session_path: null }), /requires no open session/);
});

test('no-session writes require explicit null and are disabled by a fixed session path', async () => {
  const f = new Fixture(); f.name = ''; f.path = '';
  const service = new ProToolsService(f, { catalog: catalogFixture(), permissions: ['session', 'advanced'] });
  await assert.rejects(service.execute('execute_command', { command: 'OpenSession' }), /expected_session_path/);
  await assert.rejects(service.execute('execute_command', { command: 'OpaqueFutureCommand', expected_session_path: null }), /null expected_session_path/);
  await assert.rejects(service.execute('execute_command', { command: 'GetTrackList', expected_session_path: null }), /null expected_session_path/);
  await assert.rejects(new ProToolsService(f, { catalog: catalogFixture(), permissions: ['session'], expectedSessionPath: sessionPath })
    .execute('execute_command', { command: 'OpenSession', expected_session_path: null }), /fixed session restriction/);
  assert.equal(f.genericCalls.length, 0);
});

test('session-independent host reads work with confirmed no session; other reads require a saved session', async () => {
  const f = new Fixture(); f.name = ''; f.path = '';
  const service = new ProToolsService(f, { catalog: catalogFixture() });
  for (const command of ['HostReadyCheck', 'GetPTSLVersion']) {
    const result = await service.execute('execute_command', { command });
    assert.equal(result.session_before, null); assert.equal(result.session_after, null);
  }
  await assert.rejects(service.execute('execute_command', { command: 'GetTrackList' }), /open session name/);
  assert.equal(f.genericCalls.length, 2);
});

test('unknown, unsaved, offline and not-ready identity cannot authorize no-session writes', async () => {
  for (const scenario of ['missing_name', 'unsaved', 'offline', 'not_ready']) {
    const f = new Fixture(); f.name = ''; f.path = '';
    const base = f.request.bind(f);
    if (scenario === 'unsaved') f.name = 'Untitled';
    f.request = async (command, body) => {
      if (command === 'GetSessionName' && scenario === 'missing_name') return { body: {}, header: {}, warnings: [] };
      if (command === 'GetSessionName' && scenario === 'offline') throw new Error('PTSL gRPC deadline exceeded');
      if (command === 'HostReadyCheck' && scenario === 'not_ready') return { body: { is_host_ready: false }, header: {}, warnings: [] };
      return base(command, body);
    };
    const service = new ProToolsService(f, { catalog: catalogFixture(), permissions: ['session'] });
    await assert.rejects(service.execute('execute_command', { command: 'OpenSession', expected_session_path: null }));
    assert.equal(f.genericCalls.length, 0, scenario);
  }
});

test('explicit no-open-session error is accepted only with positive host readiness', async () => {
  const f = new Fixture(); f.name = ''; f.path = ''; const base = f.request.bind(f);
  f.request = async (command, body) => {
    if (command === 'GetSessionName' && f.name === '') throw new Error('PTSL GetSessionName failed: CEType_PT_NoOpenedSession');
    return base(command, body);
  };
  f.genericHook = () => { f.name = 'Created'; f.path = '/Sessions/Created.ptx'; };
  const result = await new ProToolsService(f, { catalog: catalogFixture(), permissions: ['session'] }).execute('execute_command', {
    command: 'CreateSession', expected_session_path: null,
  });
  assert.equal(result.session_before, null);
  assert.deepEqual(result.session_after, { name: 'Created', path: '/Sessions/Created.ptx' });
});

test('clip paging reads beyond a full page whose reported total is only its page size', async () => {
  const f = new Fixture(); f.pageSizeTotal = true;
  f.clips = Array.from({ length: 501 }, (_, i) => ({ clip_id: String(i), clip_full_name: `Original clip ${i}`, clip_root_name: 'Original' }));
  const s = new ProToolsService(f);
  const result = await s.execute('get_clip_list', { query: 'clip 500', limit: 1 });
  assert.equal(result.total, 1); assert.equal(result.source_total, 501); assert.equal(result.complete, true);
  assert.equal((result.clips as Row[])[0]!.clip_id, '500');
  assert.deepEqual(f.calls.filter(c => c.command === 'GetClipList').map(c => (c.body.pagination_request as Row).offset), [0, 500]);
  f.clips[500]!.clip_full_name = 'Changed';
  assert.equal((await s.execute('get_clip_list', { query: 'clip 500' })).total, 0, 'Reads must not reuse a prior clip cache');
});

test('clip list supports both response aliases but rejects conflicting arrays', async () => {
  for (const alias of ['clip_list', 'clips']) {
    const f = new Fixture(); f.clipAlias = alias; f.clips = [{ clip_id: 'A', clip_full_name: 'Take 12' }];
    assert.deepEqual((await new ProToolsService(f).execute('get_clip_list')).clips, f.clips);
  }
  const f = new Fixture(); f.clips = [{ clip_id: 'A' }]; const base = f.request.bind(f);
  let conflict = false;
  f.request = async (command, body) => {
    const result = await base(command, body);
    if (command === 'GetClipList') result.body.clips = conflict ? [{ clip_id: 'B' }] : result.body.clip_list;
    return result;
  };
  const s = new ProToolsService(f);
  assert.equal((await s.execute('get_clip_list')).total, 1);
  conflict = true;
  await assert.rejects(s.execute('get_clip_list'), /conflicting/);
});

test('empty final clip page ignores obsolete page count; repeated IDs fail visibly', async () => {
  const f = new Fixture(); f.pageSizeTotal = true;
  f.clips = Array.from({ length: 500 }, (_, i) => ({ clip_id: String(i) }));
  const base = f.request.bind(f);
  f.request = async (command, body) => {
    const result = await base(command, body);
    if (command === 'GetClipList') (result.body.pagination_response as Row).total = 500;
    return result;
  };
  assert.equal((await new ProToolsService(f).execute('get_clip_list', { query: 'absent' })).source_total, 500);
  f.request = async (command, body) => {
    const result = await base(command, body);
    if (command === 'GetClipList') { result.body.clip_list = f.clips; (result.body.pagination_response as Row).total = 500; }
    return result;
  };
  await assert.rejects(new ProToolsService(f).execute('get_clip_list', { query: 'absent' }), /repeated item IDs/);
});

test('unfiltered and filtered callers can page past 10,000 clips with page-size-only host totals', async () => {
  const f = new Fixture();
  f.pageSizeTotal = true;
  f.clips = Array.from({ length: 10001 }, (_, i) => ({ clip_id: String(i), clip_full_name: 'A' }));
  const service = new ProToolsService(f);
  const first = await service.execute('get_clip_list', { limit: 1 });
  assert.deepEqual([first.loaded_count, first.has_more, first.next_offset, first.total], [2, true, 1, null]);
  assert.deepEqual(f.calls.filter(call => call.command === 'GetClipList').map(call => call.body.pagination_request), [{ offset: 0, limit: 2 }]);
  for (const query of [undefined, 'A']) {
    const page = await service.execute('get_clip_list', { query, offset: 9999, limit: 1 });
    assert.deepEqual([page.next_offset, page.has_more, (page.clips as Row[])[0]?.clip_id], [10000, true, '9999']);
    const last = await service.execute('get_clip_list', { query, offset: page.next_offset, limit: 1 });
    assert.deepEqual([last.next_offset, last.has_more, last.total, (last.clips as Row[])[0]?.clip_id], [null, false, 10001, '10000']);
  }
});

test('native conversion preserves huge sample strings and validates returned unit', async () => {
  const f = new Fixture(); f.converted = { location: '9007199254740993123', time_type: 'TLType_Samples' };
  const s = new ProToolsService(f);
  const result = await s.execute('convert_time', { location: '1.5', from_type: 'seconds', to_type: 'samples' });
  assert.deepEqual(result.converted_location, f.converted); assert.equal(result.verified, false);
  assert.deepEqual(f.calls.find(c => c.command === 'GetTimeAsType')!.body, { location: { location: '1.5', time_type: 'TLType_Seconds' }, time_type: 'TLType_Samples' });
  for (const invalid of [{ location: '1', time_type: 'TLType_Seconds' }, { location: '1.5', time_type: 'TLType_Samples' },
    { location: Number.MAX_SAFE_INTEGER + 1, time_type: 'TLType_Samples' }, { location: 'NaN', time_type: 'TLType_Samples' }, { location: '1' }]) {
    f.converted = invalid;
    await assert.rejects(s.execute('convert_time', { location: '0', from_type: 'samples', to_type: 'samples' }), /location|time unit/);
  }
  f.converted = { location: 48000, time_type: 1 };
  assert.equal(((await s.execute('convert_time', { location: '1', from_type: 'seconds', to_type: 'samples' })).converted_location as Row).location, '48000');
});

test('native conversion validates SMPTE labels at live frame rate without assuming 30', async () => {
  const f = new Fixture(); const s = new ProToolsService(f);
  f.converted = { location: '01:00:00:24', time_type: 'TLType_TimeCode' };
  await assert.rejects(s.execute('convert_time', { location: '0', from_type: 'samples', to_type: 'timecode' }), /Invalid timecode/);
  f.rate = 'STCRate_Fps25';
  assert.equal(((await s.execute('convert_time', { location: '0', from_type: 'samples', to_type: 'timecode' })).converted_location as Row).location, '01:00:00:24');
  f.rate = 'STCRate_Fps2997Drop';
  await assert.rejects(s.execute('convert_time', { location: '0', from_type: 'samples', to_type: 'timecode' }), /Drop-frame/);
});

test('native conversion accepts host-padded ruler formats and preserves raw response', async () => {
  const cases = [
    ['bars_beats', 'TLType_BarsBeats', '    1| 1| 000', '1|1|000'],
    ['min_secs', 'TLType_MinSecs', '   0:00.000', '0:00.000'],
    ['feet_frames', 'TLType_FeetFrames', '     0+00.00', '0+00.00'],
  ];
  for (const [type, unit, raw, normalized] of cases) {
    const f = new Fixture(); f.converted = { time_type: unit, location: raw };
    const result = await new ProToolsService(f).execute('convert_time', { location: '0', from_type: 'samples', to_type: type });
    assert.equal(result.normalized, true);
    assert.deepEqual(result.converted_location, { time_type: unit, location: normalized });
    assert.deepEqual(result.native_response, { converted_location: { time_type: unit, location: raw } });
  }
});

test('track state tools enforce permission by requested property before RPC', async () => {
  const f = new Fixture();
  for (const [state, permission] of [['mute', 'mix'], ['solo', 'mix'], ['solo_safe', 'mix'], ['hidden', 'navigation'], ['open', 'navigation'], ['inactive', 'tracks'], ['frozen', 'tracks'], ['online', 'tracks'], ['smart_dsp', 'tracks'], ['dsp_safe', 'tracks'], ['record_enabled', 'recording'], ['record_safe', 'recording'], ['input_monitor', 'recording']]) {
    await assert.rejects(new ProToolsService(f).execute('set_track_state', { state, enabled: true, track_id: '1', expected_session_path: sessionPath }), new RegExp(`Permission denied: ${permission}`));
  }
  await assert.rejects(new ProToolsService(f).execute('rename_track', { track_id: '1', new_name: 'New', expected_session_path: sessionPath }), /Permission denied: tracks/);
  await assert.rejects(new ProToolsService(f, { permissions: ['mix'] }).execute('set_track_state', { state: 'invented', enabled: true }), /Unsupported track state/);
  assert.equal(f.calls.length, 0);
});

test('record-enabling a track accepts the input monitoring Pro Tools switches on with it', async () => {
  // 26.11.2 实机：轨道待录时 Pro Tools 自己把 is_input_monitoring_on 置为 TAState_SetImplicitly。
  const f = new Fixture();
  const catalog: CatalogAccess = { ...catalogFixture(), getCommand: () => ({ id: 98, name: 'SetTrackRecordEnableState', aliases: [], evidence: 'descriptor-only' as const }), validateRequest: (_name: string, body: Row) => body };
  const s = new ProToolsService(f, { catalog, permissions: ['recording', 'mix'] });
  const attributes = f.tracks[0]!.track_attributes as Row;
  attributes.is_record_enabled = false; attributes.is_input_monitoring_on = 'TAState_None';
  f.genericHook = command => {
    if (command.name === 'SetTrackRecordEnableState') { attributes.is_record_enabled = true; attributes.is_input_monitoring_on = 'TAState_SetImplicitly'; }
  };
  const args = { expected_session_path: sessionPath, track_id: '1', state: 'record_enabled', enabled: true };
  assert.equal((await s.execute('set_track_state', args)).verified, true);
  // 其他状态不享受这个豁免：静音时输入监听跟着变仍然算连带改动。
  attributes.is_input_monitoring_on = 'TAState_None';
  f.hook = command => { if (command === 'SetTrackMuteState') attributes.is_input_monitoring_on = 'TAState_SetImplicitly'; };
  await assert.rejects(s.execute('set_track_state', { ...args, state: 'mute' }), /Collateral changes detected in other attributes/);
});

test('all added mutation families reject missing permissions before RPC', async () => {
  const f = new Fixture(), s = new ProToolsService(f);
  for (const [name, args] of [
    ['create_tracks', {}], ['delete_tracks', {}], ['set_track_properties', { height: 'THeight_Mini' }],
    ['set_track_properties', { color_index: 1 }], ['set_track_outputs', {}], ['clear_track_outputs', {}],
    ['set_editor_settings', {}], ['set_session_settings', {}], ['set_transport_modes', { setting: 'record_mode' }],
    ['set_transport_modes', { setting: 'playback_mode' }], ['select_tracks', {}], ['set_timeline_range', {}],
    ['rename_clip', {}], ['edit_timeline', {}], ['spot_clips', {}],
    ['session_command', { action: 'save' }], ['media_command', { action: 'export_mix' }], ['history_command', { action: 'undo' }],
  ] as const) await assert.rejects(s.execute(name, { ...args, expected_session_path: sessionPath }), /Permission denied/);
  assert.equal(f.calls.length, 0); assert.equal(f.genericCalls.length, 0);
});

test('track state changes are ID-bound, idempotent and read back including enum numeric states', async () => {
  const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['mix', 'navigation', 'tracks'] });
  const args = { expected_session_path: sessionPath, track_id: '1', state: 'mute', enabled: true };
  assert.equal((await s.execute('set_track_state', args)).verified, true);
  assert.deepEqual(f.calls.find(c => c.command === 'SetTrackMuteState')!.body, { track_ids: ['1'], enabled: true });
  assert.equal((await s.execute('set_track_state', args)).changed, false);
  assert.equal(f.calls.filter(c => c.command === 'SetTrackMuteState').length, 1);
  for (const [raw, enabled] of [[1, false], [2, true], [3, true], [4, true], ['SetExplicitlyAndImplicitly', true]] as const) {
    (f.tracks[0]!.track_attributes as Row).is_hidden = raw;
    assert.equal((await s.execute('set_track_state', { ...args, state: 'hidden', enabled })).changed, false, `enum ${raw}`);
  }
  (f.tracks[0]!.track_attributes as Row).is_hidden = 0;
  await assert.rejects(s.execute('set_track_state', { ...args, state: 'hidden' }), /unknown is_hidden/);
  delete (f.tracks[0]!.track_attributes as Row).is_inactive;
  await assert.rejects(s.execute('set_track_state', { ...args, state: 'inactive' }), /unknown is_inactive/);
});

test('track write refuses active or armed transport, malformed targets and preflight switches', async () => {
  const args = { expected_session_path: sessionPath, track_id: '1', state: 'mute', enabled: true };
  for (const scenario of ['playing', 'armed', 'duplicate-name', 'missing-id', 'preflight-switch']) {
    const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['mix'] });
    if (scenario === 'playing') f.state = 'TState_TransportPlaying';
    if (scenario === 'armed') f.armed = true;
    if (scenario === 'duplicate-name') f.tracks[1]!.name = 'DX';
    if (scenario === 'missing-id') delete f.tracks[1]!.id;
    if (scenario === 'preflight-switch') { let reads = 0; f.hook = c => { if (c === 'GetTrackList' && ++reads === 2) f.tracks[0]!.id = 'changed'; }; }
    await assert.rejects(s.execute('set_track_state', args), /stopped, unarmed|ambiguous|Invalid track ID|changed during preflight/);
    assert.ok(f.calls.every(c => c.command !== 'SetTrackMuteState'), scenario);
  }
});

test('track readback rejects ignored and collateral changes without automatic rollback', async () => {
  for (const scenario of ['ignored', 'other-track', 'target-solo']) {
    const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['mix'] });
    if (scenario === 'ignored') f.ignoreMutation = true;
    else f.hook = c => { if (c === 'SetTrackMuteState') (f.tracks[scenario === 'other-track' ? 1 : 0]!.track_attributes as Row).is_soloed = true; };
    await assert.rejects(s.execute('set_track_state', { expected_session_path: sessionPath, track_id: '1', state: 'mute', enabled: true }),
      scenario === 'other-track' ? /Collateral changes detected on 1 other track.*ui_invoke command "track_suspend_groups"/ : /readback did not match|Collateral changes/);
    assert.equal(f.calls.filter(c => c.command === 'SetTrackMuteState').length, 1, 'No rollback/replay mutation');
  }
});

test('renaming guards collisions and verifies stable ID and untouched properties', async () => {
  const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['tracks'] });
  const args = { expected_session_path: sessionPath, track_id: '1' };
  await assert.rejects(s.execute('rename_track', { ...args, new_name: 'foLEY' }), /collision/);
  assert.equal((await s.execute('rename_track', { ...args, new_name: 'DX' })).changed, false);
  const result = await s.execute('rename_track', { ...args, new_name: 'Dialogue' });
  assert.equal((result.track as Row).id, '1'); assert.equal((result.track as Row).name, 'Dialogue');
  assert.deepEqual(f.calls.find(c => c.command === 'RenameTargetTrack')!.body, { track_id: '1', current_name: 'DX', new_name: 'Dialogue' });
  f.ignoreMutation = true;
  await assert.rejects(s.execute('rename_track', { ...args, new_name: 'Ignored' }), /readback did not match/);
  f.state = 'TState_TransportPlaying';
  await assert.rejects(s.execute('rename_track', { ...args, new_name: 'Playing' }), /stopped, unarmed/);
});

function pendingError(command: string, taskId: string | undefined = 'task-1', outcome: 'pending' | 'waiting_for_user_input' = 'pending'): PtslCommandError {
  return new PtslCommandError('Host task is pending', { command, outcome, header: taskId ? { task_id: taskId, status: 2 } : { status: 2 } });
}

test('pending typed mutation blocks queued writes while reads and exact task status remain available', async () => {
  const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['mix'] });
  f.hook = c => { if (c === 'SetTrackMuteState') throw pendingError(c); };
  const args = { expected_session_path: sessionPath, track_id: '1', state: 'mute', enabled: true };
  const results = await Promise.allSettled([s.execute('set_track_state', args), s.execute('set_track_state', args)]);
  assert.equal(results[0]!.status, 'rejected');
  assert.match(String((results[1] as PromiseRejectedResult).reason), /Mutations blocked/);
  assert.equal(f.calls.filter(c => c.command === 'SetTrackMuteState').length, 1);
  assert.equal((await s.execute('get_track_list')).total, 2);
  f.name = ''; f.path = ''; // status must remain queryable after a closing/changing session
  const pending = await s.execute('get_task_status', { task_id: 'task-1' });
  assert.equal(pending.status_code, 2); assert.equal(pending.terminal, false); assert.equal(pending.mutation_blocked, true);
  f.taskStatus = { task_id: 'unrelated', status: 'Completed', progress: 100 };
  assert.equal((await s.execute('get_task_status', { task_id: 'unrelated' })).mutation_blocked, true);
  f.taskStatus = { task_id: 'task-1', status: 'TStatus_Completed', progress: 100 };
  const done = await s.execute('get_task_status', { task_id: 'task-1' });
  assert.equal(done.pending_write_released, true); assert.equal(done.mutation_blocked, false); assert.equal(done.verified, false);
  f.hook = undefined; f.name = 'Test'; f.path = sessionPath;
  assert.equal((await s.execute('set_track_state', args)).changed, true);
  assert.equal(f.calls.filter(c => c.command === 'SetTrackMuteState').length, 2, 'Only the explicit second request is executed after release');
});

test('task status body controls blocking; malformed, absent, bad terminal or failed polls cannot release it', async () => {
  const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['mix'] });
  f.hook = c => { if (c === 'SetTrackMuteState') throw pendingError(c, 'task-1', 'waiting_for_user_input'); };
  const args = { expected_session_path: sessionPath, track_id: '1', state: 'mute', enabled: true };
  await assert.rejects(s.execute('set_track_state', args));
  const base = f.request.bind(f);
  f.request = async (command, body) => { const result = await base(command, body); result.header = { status: 'Completed' }; return result; };
  for (const status of [0, 1, 2, 5, 6, 7, 'TStatus_WaitingForUserInput']) {
    f.taskStatus = { task_id: 'task-1', status, progress: 50 };
    assert.equal((await s.execute('get_task_status', { task_id: 'task-1' })).mutation_blocked, true);
  }
  for (const body of [{ task_id: 'task-1', status: 'nonsense' }, { task_id: 'task-1', status: 3, progress: 999 }, { task_id: 'wrong-task', status: 3 }]) {
    f.taskStatus = body;
    await assert.rejects(s.execute('get_task_status', { task_id: 'task-1' }));
    await assert.rejects(s.execute('set_track_state', args), /Mutations blocked/);
  }
  f.taskStatus = { status: 3 };
  const missing = await s.execute('get_task_status', { task_id: 'task-1' });
  assert.equal(missing.task_found, false); assert.equal(missing.completed, false); assert.equal(missing.mutation_blocked, true);
  f.hook = c => { if (c === 'GetTaskStatus') throw new Error('Deadline exceeded'); };
  await assert.rejects(s.execute('get_task_status', { task_id: 'task-1' }), /Deadline/);
  await assert.rejects(s.execute('set_track_state', args), /Mutations blocked/);
  f.hook = undefined; f.taskStatus = { task_id: 'task-1', status: 'Failed', progress: 40 };
  const failed = await s.execute('get_task_status', { task_id: 'task-1' });
  assert.equal(failed.terminal, true); assert.equal(failed.completed, false); assert.equal(failed.mutation_blocked, false);
});

test('pending write without task ID remains blocked even after unrelated completed task query', async () => {
  const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['mix'] });
  f.hook = c => { if (c === 'SetTrackMuteState') throw pendingError(c, ''); };
  const args = { expected_session_path: sessionPath, track_id: '1', state: 'mute', enabled: true };
  await assert.rejects(s.execute('set_track_state', args));
  f.taskStatus.status = 3;
  assert.equal((await s.execute('get_task_status', { task_id: 'task-1' })).mutation_blocked, true);
  await assert.rejects(s.execute('set_track_state', args), /No task_id.*until restart/);
});

test('pending generic Open from no session can be inspected and released without a saved session', async () => {
  const f = new Fixture(); f.name = ''; f.path = '';
  const s = new ProToolsService(f, { catalog: catalogFixture(), permissions: ['session', 'mix'] });
  f.genericHook = c => { throw pendingError(c.name, 'open-task'); };
  await assert.rejects(s.execute('execute_command', { command: 'OpenSession', expected_session_path: null }), /pending/);
  await assert.rejects(s.execute('execute_command', { command: 'CreateSession', expected_session_path: null }), /Mutations blocked/);
  await assert.rejects(s.execute('set_track_state', { expected_session_path: sessionPath, track_id: '1', state: 'mute', enabled: true }), /Mutations blocked/);
  f.taskStatus = { task_id: 'open-task', status: 5, progress: 0 };
  assert.equal((await s.execute('get_task_status', { task_id: 'open-task' })).mutation_blocked, true);
  f.name = 'Test'; f.path = sessionPath; f.taskStatus = { task_id: 'open-task', status: 3, progress: 100 };
  assert.equal((await s.execute('get_task_status', { task_id: 'open-task' })).mutation_blocked, false);
  assert.equal((await s.execute('set_track_state', { expected_session_path: sessionPath, track_id: '1', state: 'mute', enabled: true })).changed, true);
  assert.equal(f.genericCalls.length, 1);
});

test('running mutation envelope blocks writes even when its malformed body makes outcome unknown', async () => {
  const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['mix'] });
  f.hook = c => { if (c === 'SetTrackMuteState') throw new PtslCommandError('Malformed body', { command: c, outcome: 'unknown', header: { status: 'TStatus_InProgress', task_id: 'task-1' } }); };
  const args = { expected_session_path: sessionPath, track_id: '1', state: 'mute', enabled: true };
  await assert.rejects(s.execute('set_track_state', args), /Malformed body/);
  await assert.rejects(s.execute('set_track_state', args), /Mutations blocked/);
  assert.equal(f.calls.filter(c => c.command === 'SetTrackMuteState').length, 1);
});

test('pre-dispatch registration pending does not misattribute a target mutation task', async () => {
  const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['mix'] });
  f.hook = c => { if (c === 'SetTrackMuteState') throw pendingError('RegisterConnection', 'registration-task'); };
  const args = { expected_session_path: sessionPath, track_id: '1', state: 'mute', enabled: true };
  await assert.rejects(s.execute('set_track_state', args));
  f.hook = undefined;
  assert.equal((await s.execute('set_track_state', args)).changed, true);
});

test('session info returns the working context in one call and can be reduced to identity', async () => {
  const f = new Fixture(); const s = new ProToolsService(f);
  (f.tracks[1]!.track_attributes as Row).is_selected = 'TAState_SetExplicitly';
  (f.tracks[0]!.track_attributes as Row).is_selected = 'TAState_None';
  f.markers = [{ number: 1, name: 'A', start_time: '48000', end_time: '48000' }, { number: 2, name: 'B', start_time: '96000', end_time: '96000' }];
  const info = await s.execute('get_session_info', {});
  assert.deepEqual(info.context, { transport: { state: 'TState_TransportStopped', record_armed: false },
    timeline_selection: { in_sample: '48000', out_sample: '96000', in_timecode: '01:00:01:00', out_timecode: '01:00:02:00', play_start_sample: '0' },
    selected_tracks: [{ id: '2', name: 'Foley' }], selected_track_count: 1, track_count: 2, marker_count: 2 });
  assert.deepEqual([(info.session as Row).path, info.timecode_rate], [sessionPath, 'STCRate_Fps24']);
  for (const command of ['GetSessionTimeCodeRate', 'GetSessionSampleRate', 'GetSessionStartTime']) {
    assert.equal(f.calls.filter(call => call.command === command).length, 1);
  }
  assert.equal(f.calls.filter(call => call.command === 'GetSessionName').length, 2, 'initial identity and final guard');
  const before = f.calls.length;
  const bare = await s.execute('get_session_info', { context: false });
  assert.equal(Object.hasOwn(bare, 'context'), false);
  assert.ok(!f.calls.slice(before).some(c => ['GetTrackList', 'GetMemoryLocations', 'GetTransportState'].includes(c.command)));
  // An unrecognized selection state is reported as unknown, never guessed.
  delete (f.tracks[0]!.track_attributes as Row).is_selected;
  const unknown = await s.execute('get_session_info', {});
  assert.equal((unknown.context as Row).selected_tracks, null);
  assert.match(JSON.stringify(unknown.warnings), /SELECTION_UNKNOWN/);
  // Sessions whose timing cannot be converted exactly return null labels and say why.
  f.pull = 'SRPull_Up01';
  const pulled = (await s.execute('get_session_info', {})).context as Row;
  assert.deepEqual([(pulled.timeline_selection as Row).in_timecode, (pulled.timeline_selection as Row).in_sample], [null, '48000']);
  assert.match(String(pulled.timecode_note), /pull rate/);
});

test('lists default to 50 rows, project requested fields and say where to continue', async () => {
  const f = new Fixture(); const s = new ProToolsService(f);
  f.tracks = Array.from({ length: 120 }, (_, i) => ({ id: `t${i}`, name: `Track ${i}`, type: 'TType_Audio', track_attributes: trackAttributes() }));
  const first = await s.execute('get_track_list', {});
  assert.deepEqual([(first.tracks as Row[]).length, first.total, first.limit, first.next_offset, first.has_more], [50, 120, 50, 50, true]);
  const slim = await s.execute('get_track_list', { offset: 100, fields: ['id', 'name', 'colour'] });
  assert.deepEqual([(slim.tracks as Row[]).length, slim.next_offset, slim.has_more, slim.unknown_fields], [20, null, false, ['colour']]);
  assert.deepEqual((slim.tracks as Row[])[0], { id: 't100', name: 'Track 100' });
  f.markers = [{ number: 7, name: 'Hit', start_time: '72000', end_time: '72000', general_properties: { zoom_settings: false }, comments: '' }];
  const markers = await s.execute('get_markers', { fields: ['number', 'name', 'start_timecode'] });
  assert.deepEqual(markers.markers, [{ number: 7, name: 'Hit', start_timecode: '01:00:01:12' }]);
  for (const fields of [[], 'id', ['id', 5], Array.from({ length: 33 }, (_, i) => `f${i}`)]) await assert.rejects(s.execute('get_track_list', { fields }), /fields must be/);
});

test('timeline selection reads both units and can be set in samples through the exact-range writer', async () => {
  const f = new Fixture(); const catalog = catalogFixture();
  const reader = new ProToolsService(f, { catalog });
  const read = await reader.execute('get_timeline_selection', {});
  assert.deepEqual([(read.selection as Row).in_time, (read.samples as Row).in_sample, (read.samples as Row).out_sample, read.time_unit], ['01:00:01:00.00', '48000', '96000', 'timecode']);
  const s = new ProToolsService(f, { catalog, permissions: ['navigation'] });
  for (const bad of [{}, { start_time: '01:00:01:00', start_sample: '48000' }, { end_sample: '100' }, { end_time: '01:00:02:00' }]) {
    await assert.rejects(s.execute('set_timeline_selection', { expected_session_path: sessionPath, ...bad }), /Give either start_time/);
  }
  assert.equal(f.calls.filter(c => c.command === 'SetTimelineSelection').length + f.genericCalls.length, 0);
});

test('a failed write reports the session that is actually open', async () => {
  const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['navigation'] });
  const error = await s.execute('set_timeline_selection', { expected_session_path: '/Sessions/Old.ptx', start_time: '01:00:01:00' }).then(() => null, e => e as Error & { currentSession?: Row });
  assert.match(error!.message, /does not match the currently open session/);
  assert.deepEqual(error!.currentSession, { name: 'Test', path: sessionPath });
  // Nothing is attached when the session could not be read at all.
  f.hook = command => { if (command === 'GetSessionName') throw new Error('PTSL unavailable'); };
  const offline = await s.execute('get_session_info', {}).then(() => null, e => e as Error & { currentSession?: Row });
  assert.equal(offline!.currentSession, undefined);
});

test('marker deletion supports default and secondary named rulers', async () => {
  const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['markers'] });
  f.markers = [
    { ...fixtureMarker(), track_name: '标记点' },
    { ...fixtureMarker(), number: 2, track_name: '标记点 2' },
    { ...fixtureMarker(), number: 3, track_name: '标记点 3' },
  ];
  for (const number of [1, 2, 3]) {
    assert.equal((await s.execute('delete_marker', { expected_session_path: sessionPath, number })).deleted_number, number);
  }
  assert.deepEqual(f.markers, []);
});

function folderFixture(): Fixture {
  const f = new Fixture();
  const attrs = (selected = 'TAState_None') => ({ ...trackAttributes(), is_selected: selected, has_edit_selection: selected, is_open: true });
  f.tracks = [
    { id: 'f', name: 'DX.1', type: 'TType_RoutingFolder', parent_folder_id: '', parent_folder_name: '', track_attributes: attrs() },
    { id: 'c1', name: 'DX_A', type: 'TType_Audio', parent_folder_id: 'f', parent_folder_name: 'DX.1', track_attributes: attrs('TAState_SetExplicitly') },
    { id: 'sub', name: 'DX_Sub', type: 'TType_BasicFolder', parent_folder_id: 'f', parent_folder_name: 'DX.1', track_attributes: attrs() },
    { id: 'c2', name: 'DX_B', type: 'TType_Audio', parent_folder_id: 'sub', parent_folder_name: 'DX_Sub', track_attributes: attrs() },
    { id: 'o', name: 'FX', type: 'TType_Audio', parent_folder_id: '', parent_folder_name: '', track_attributes: attrs() },
  ];
  return f;
}

test('folder rename accepts members reporting the new parent name, but not other changes', async () => {
  const f = folderFixture(); const s = new ProToolsService(f, { permissions: ['tracks'] });
  f.hook = c => { if (c === 'RenameTargetTrack') for (const t of f.tracks) if (t.parent_folder_id === 'f') t.parent_folder_name = 'DX'; };
  const result = await s.execute('rename_track', { expected_session_path: sessionPath, track_id: 'f', new_name: 'DX' });
  assert.equal(result.verified, true);
  assert.deepEqual((result.warnings as Row[]).map(w => [w.code, w.track_ids]), [['FOLDER_MEMBERS_UPDATED', ['c1', 'sub']]]);
  const g = folderFixture(); const t = new ProToolsService(g, { permissions: ['tracks'] });
  g.hook = c => { if (c === 'RenameTargetTrack') { g.tracks[1]!.parent_folder_name = 'DX'; (g.tracks[1]!.track_attributes as Row).is_muted = true; } };
  await assert.rejects(t.execute('rename_track', { expected_session_path: sessionPath, track_id: 'f', new_name: 'DX' }), /Collateral changes detected on 1 other track\(s\): \[\{"id":"c1","fields":\["parent_folder_name","track_attributes.is_muted"\]\}\]/);
  const h = folderFixture(); const u = new ProToolsService(h, { permissions: ['tracks'] });
  h.hook = c => { if (c === 'RenameTargetTrack') h.tracks[4]!.parent_folder_name = 'DX'; };
  await assert.rejects(u.execute('rename_track', { expected_session_path: sessionPath, track_id: 'f', new_name: 'DX' }), /Collateral changes detected on 1 other track/);
});

test('closing a folder tolerates derived member selection but still catches mute spread', async () => {
  const catalog: CatalogAccess = { ...catalogFixture(), getCommand: () => ({ id: 99, name: 'SetTrackOpenState', aliases: [], evidence: 'descriptor-only' as const }), validateRequest: (_name: string, body: Row) => body };
  const close = (f: Fixture, spread: boolean) => {
    f.genericHook = command => {
      if (command.name !== 'SetTrackOpenState') return;
      const attrs = (id: string) => f.tracks.find(t => t.id === id)!.track_attributes as Row;
      attrs('f').is_open = false; attrs('f').is_selected = 'TAState_SetExplicitly';
      for (const id of ['c1', 'sub', 'c2']) { attrs(id).is_selected = 'TAState_SetImplicitly'; attrs(id).has_edit_selection = 'TAState_SetImplicitly'; }
      if (spread) attrs('c2').is_muted = true;
    };
  };
  const args = { expected_session_path: sessionPath, track_id: 'f', state: 'open', enabled: false };
  const f = folderFixture(); close(f, false);
  const result = await new ProToolsService(f, { permissions: ['navigation'], catalog }).execute('set_track_state', args);
  assert.equal(result.verified, true);
  assert.deepEqual((result.warnings as Row[]).filter(w => w.code).map(w => [w.code, w.track_ids]), [['FOLDER_SELECTION_CHANGED', ['c1', 'sub', 'c2']], ['FOLDER_SELECTION_CHANGED', ['f']]]);
  const g = folderFixture(); close(g, true);
  await assert.rejects(new ProToolsService(g, { permissions: ['navigation'], catalog }).execute('set_track_state', args), /Collateral changes detected on 1 other track\(s\): \[\{"id":"c2","fields":\[[^\]]*"track_attributes.is_muted"/);
  // Selection changes outside the folder are still collateral.
  const h = folderFixture(); close(h, false);
  const inner = h.genericHook!; h.genericHook = (c, b) => { inner(c, b); (h.tracks[4]!.track_attributes as Row).is_selected = 'TAState_SetImplicitly'; };
  await assert.rejects(new ProToolsService(h, { permissions: ['navigation'], catalog }).execute('set_track_state', args), /Collateral changes detected on 1 other track\(s\): \[\{"id":"o"/);
});

test('track list fields reach nested track attributes by bare name or dotted path', async () => {
  const f = new Fixture(); (f.tracks[1]!.track_attributes as Row).is_muted = true;
  const result = await new ProToolsService(f).execute('get_track_list', { fields: ['name', 'is_muted', 'track_attributes.is_hidden', 'is_soloed', 'is_inactive', 'nope'] });
  assert.deepEqual(result.tracks, [
    { name: 'DX', is_muted: false, 'track_attributes.is_hidden': 'TAState_None', is_soloed: false, is_inactive: 'TAState_None' },
    { name: 'Foley', is_muted: true, 'track_attributes.is_hidden': 'TAState_None', is_soloed: false, is_inactive: 'TAState_None' }]);
  assert.deepEqual(result.unknown_fields, ['nope']);
});

test('list_commands is compact by default and pages full detail in twenties', async () => {
  const s = new ProToolsService(new Fixture(), { catalog: catalogFixture() });
  const compact = await s.execute('list_commands', { limit: 100 });
  assert.deepEqual((compact.commands as Row[])[0], { name: 'GetTrackList', permission: 'read', read_only: true });
  assert.equal(compact.detail, 'compact'); assert.equal(compact.next_offset, null);
  const full = await s.execute('list_commands', { limit: 100, detail: 'full' });
  assert.equal(full.limit, 20); assert.equal(full.next_offset, null);
  assert.ok(((full.commands as Row[])[0]!.policy as Row).permission === 'read' && (full.commands as Row[])[0]!.requestType);
  const paged = await s.execute('list_commands', { limit: 5 });
  assert.equal(paged.next_offset, 5);
  await assert.rejects(s.execute('list_commands', { detail: 'all' }), /detail must be/);
});

test('activate_temporarily needs tracks permission before anything is sent', async () => {
  const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['routing'] });
  await assert.rejects(s.execute('set_track_outputs', { expected_session_path: sessionPath, track_id: '1', signalpath_ids: ['bus'], activate_temporarily: true }), /Permission denied: tracks/);
  assert.equal(f.calls.length, 0);
});

test('export_mix waits for the offline export, then lists the files it wrote', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'pt-export-'));
  const wav = (channels: number, frames: number) => {
    const data = channels * 3 * frames, b = Buffer.alloc(44 + data);
    b.write('RIFF', 0); b.writeUInt32LE(36 + data, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20);
    b.writeUInt16LE(channels, 22); b.writeUInt32LE(48000, 24); b.writeUInt32LE(48000 * channels * 3, 28); b.writeUInt16LE(channels * 3, 32); b.writeUInt16LE(24, 34);
    b.write('data', 36); b.writeUInt32LE(data, 40); return b;
  };
  try {
    const catalog: CatalogAccess = { ...catalogFixture(), getCommand: (name: string) => ({ id: name === 'ExportMix' ? 51 : 52, name: name.replace(/^CId_/, ''), aliases: [], evidence: 'descriptor-only' as const }), validateRequest: (_name: string, body: Row) => body };
    const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['export'], catalog });
    f.genericHook = async command => { if (command.name === 'ExportMix') await writeFile(join(dir, 'Mix_7.1.2.wav'), wav(10, 4800)); };
    const params = { file_name: 'Mix', location_info: { directory: dir } };
    const result = await s.execute('media_command', { expected_session_path: sessionPath, action: 'export_mix', params });
    assert.deepEqual(f.genericOptions.at(-1), { timeoutMs: 3_600_000 });
    const check = result.output_check as Row;
    assert.equal(check.checked, true);
    assert.deepEqual(check.files, [{ name: 'Mix_7.1.2.wav', bytes: 44 + 10 * 3 * 4800, audio: { channels: 10, sample_rate: 48000, bit_depth: 24, duration_seconds: 0.1 } }]);
    await s.execute('media_command', { expected_session_path: sessionPath, action: 'export_mix', params, wait_seconds: 20 });
    assert.deepEqual(f.genericOptions.at(-1), { timeoutMs: 20_000 });
    assert.equal(((await s.execute('media_command', { expected_session_path: sessionPath, action: 'export_mix', params: {} })).output_check as Row).checked, false);
    f.genericHook = () => { throw new PtslCommandError('PTSL ExportMix: deadline exceeded. Operation result is unknown; inspect Pro Tools before any retry.', { command: 'ExportMix', outcome: 'unknown' }); };
    await assert.rejects(s.execute('media_command', { expected_session_path: sessionPath, action: 'export_mix', params, wait_seconds: 10 }), /may still be exporting after the 10 s wait.*Do not resubmit/);
    await assert.rejects(new ProToolsService(f, { permissions: ['editing'], catalog }).execute('history_command', { expected_session_path: sessionPath, action: 'undo', wait_seconds: 30 }), /media_command and session_command open only/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});


/** Clock that advances only when the service sleeps or polls, and a process list to report. */
function fakeHost(processes: string[] = []): HostProbe & { t: number; processes_: string[] } {
  const host = { t: 0, processes_: processes, processes: async () => host.processes_, sleep: async (ms: number) => { host.t += ms; }, now: () => host.t };
  return host;
}
const passthroughCatalog = (): CatalogAccess => ({ ...catalogFixture(), validateRequest: (_name: string, body: Row) => body,
  getCommand: (name: string) => ({ id: ['OpenSession', 'CloseSession', 'Import'].indexOf(name.replace(/^CId_/, '')) + 1, name: name.replace(/^CId_/, ''), aliases: [], evidence: 'descriptor-only' as const }) });
const deadline = (command: string) => new PtslCommandError(`PTSL ${command}: deadline exceeded.`, { command, outcome: 'unknown' });

test('open closes the current session without saving unless save_current, and reports what was written', async () => {
  const { mkdtemp, writeFile, mkdir, utimes, rm } = await import('node:fs/promises'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'pt-open-'));
  try {
    const current = join(dir, 'Main_261031.ptx'), target = join(dir, 'Other.ptx');
    await writeFile(current, 'ptx'); await writeFile(target, 'ptx'); await utimes(current, 1000, 1000);
    const f = new Fixture(); f.name = 'Main_261031'; f.path = current;
    const s = new ProToolsService(f, { permissions: ['session'], catalog: passthroughCatalog(), host: fakeHost() });
    f.genericHook = async (command, body) => {
      if (command.name === 'CloseSession') { if (body.save_on_close === true) await writeFile(current, 'saved'); f.name = ''; f.path = ''; }
      if (command.name === 'OpenSession') { f.name = 'Other'; f.path = String(body.session_path); }
    };
    const result = await s.execute('session_command', { expected_session_path: current, action: 'open', params: { session_path: target } });
    assert.deepEqual(f.genericCalls.map(c => [c.command.name, c.body]), [['CloseSession', { save_on_close: false }], ['OpenSession', { session_path: target }]]);
    assert.equal(result.verified, true);
    assert.deepEqual(result.session_after, { name: 'Other', path: target });
    assert.deepEqual(result.previous_session, { name: 'Main_261031', path: current, closed: true, save_requested: false, file_modified: false, ptx_written: [] });
    assert.deepEqual(f.genericOptions.at(-1), { timeoutMs: 15_000 });

    f.genericCalls = [];
    const saved = await s.execute('session_command', { expected_session_path: target, action: 'open', params: { session_path: current }, save_current: true });
    assert.deepEqual(f.genericCalls[0]!.body, { save_on_close: true });
    assert.equal((saved.previous_session as Row).save_requested, true);

    // A backup opened from Session File Backups: Pro Tools' Save As would write X.恢复.ptx into the session folder.
    const backups = join(dir, 'Session File Backups'); await mkdir(backups);
    const backup = join(backups, 'Main_261031.恢复.ptx'); await writeFile(backup, 'ptx');
    f.name = 'Main_261031.恢复'; f.path = backup;
    f.genericHook = async (command, body) => {
      if (command.name === 'CloseSession') { await writeFile(join(dir, 'Main_261031.恢复.ptx'), 'save as'); f.name = ''; f.path = ''; }
      if (command.name === 'OpenSession') { f.name = 'Other'; f.path = String(body.session_path); }
    };
    const fromBackup = await s.execute('session_command', { expected_session_path: backup, action: 'open', params: { session_path: target } });
    assert.deepEqual((fromBackup.previous_session as Row).ptx_written, [join(dir, 'Main_261031.恢复.ptx')]);

    await assert.rejects(s.execute('session_command', { expected_session_path: target, action: 'open', params: { session_path: target } }), /already open; nothing was sent/);
    await assert.rejects(s.execute('session_command', { expected_session_path: target, action: 'save', save_current: true }), /save_current is a boolean for session_command open only/);
    await assert.rejects(s.execute('session_command', { expected_session_path: target, action: 'open', params: { session_path: current }, save_current: 'yes' }), /save_current is a boolean/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('generic OpenSession over an open session is refused because Pro Tools would save it silently', async () => {
  const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['session'], catalog: catalogFixture() });
  await assert.rejects(s.execute('execute_command', { command: 'OpenSession', expected_session_path: sessionPath }), /save that session without asking/);
  assert.equal(f.genericCalls.length, 0);
});

async function readableTarget(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pt-load-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, 'Main.ptx');
  await writeFile(target, 'fixture');
  return target;
}

test('open that outlasts the PTSL deadline is confirmed by polling the session path', async t => {
  const target = await readableTarget(t);
  const f = new Fixture(); f.name = ''; f.path = ''; const host = fakeHost(); const base = f.request.bind(f);
  let loading = 0;
  f.request = async (command, body) => {
    if (command === 'GetSessionName' && loading > 0) { if (--loading === 0) { f.name = 'Main'; f.path = target; } throw deadline('RegisterConnection'); }
    return base(command, body);
  };
  f.genericHook = command => { if (command.name === 'OpenSession') { loading = 3; host.t += 15_000; throw deadline('OpenSession'); } };
  const s = new ProToolsService(f, { permissions: ['session'], catalog: passthroughCatalog(), host });
  const result = await s.execute('session_command', { expected_session_path: null, action: 'open', params: { session_path: target } });
  assert.equal(result.verified, true); assert.equal(result.response, null); assert.equal(result.previous_session, null);
  assert.deepEqual(result.session_after, { name: 'Main', path: target });
  assert.equal(result.waited_seconds, 24);
  assert.match(String(result.verification_note), /confirmed by polling/);
});

test('open blocked by the PACE activation window stops early, blocks changes, and get_session_info settles it', async t => {
  const target = await readableTarget(t);
  const f = new Fixture(); f.name = ''; f.path = ''; const host = fakeHost(['/usr/sbin/cfprefsd']); const base = f.request.bind(f);
  let loading = false;
  f.request = async (command, body) => { if (command === 'GetSessionName' && loading) throw deadline('RegisterConnection'); return base(command, body); };
  f.genericHook = command => { if (command.name === 'OpenSession') { loading = true; host.processes_ = ['/Library/Frameworks/PACEEdenExperience.framework/Versions/A/Resources/Software Activation.app/Contents/MacOS/Software Activation']; throw deadline('OpenSession'); } };
  const s = new ProToolsService(f, { permissions: ['session', 'markers'], catalog: passthroughCatalog(), host });
  await assert.rejects(s.execute('session_command', { expected_session_path: null, action: 'open', params: { session_path: target } }),
    /Main\.ptx is not open after 0 s\. The PACE\/iLok "Software Activation" window is open.*Do not send open again.*get_session_info/);
  await assert.rejects(s.execute('get_session_info'), /deadline exceeded\. Pro Tools is probably still opening .*Main\.ptx/);
  loading = false; f.name = 'Main'; f.path = target;
  await assert.rejects(s.execute('create_marker', { expected_session_path: target, name: 'A', start_time: '01:00:00:00' }), /may still be opening .*Main\.ptx/);
  const info = await s.execute('get_session_info', { context: false });
  assert.deepEqual(info.pending_open, { path: target, status: 'opened' });
  assert.equal((await s.execute('get_session_info', { context: false })).pending_open, undefined);
});

test('open that runs out of time reports the Pro Tools dialog; a closed dialog with no session releases the block', async t => {
  const target = await readableTarget(t);
  const f = new Fixture(); f.name = ''; f.path = ''; const host = fakeHost(); const base = f.request.bind(f);
  let loading = false;
  f.request = async (command, body) => { if (command === 'GetSessionName' && loading) throw deadline('RegisterConnection'); return base(command, body); };
  f.genericHook = command => { if (command.name === 'OpenSession') { loading = true; throw deadline('OpenSession'); } };
  let dialog: { modal: boolean | null; titles: string[] | null } = { modal: true, titles: ['Missing Files'] };
  const ui = { dialogs: async () => ({ ...dialog, running: true }) } as unknown as UiTools;
  const s = new ProToolsService(f, { permissions: ['session'], catalog: passthroughCatalog(), host, ui });
  await assert.rejects(s.execute('session_command', { expected_session_path: null, action: 'open', params: { session_path: target }, wait_seconds: 30 }),
    /not open after 30 s\. Pro Tools shows a dialog \(Missing Files\); loading waits until it is answered/);
  loading = false;
  const blocked = await s.execute('get_session_info');
  assert.equal(blocked.session, null); assert.equal((blocked.pending_open as Row).status, 'blocked');
  dialog = { modal: false, titles: [] };
  const ended = await s.execute('get_session_info');
  assert.equal((ended.pending_open as Row).status, 'not_open');
  await assert.rejects(new ProToolsService(f, { permissions: ['session'], catalog: passthroughCatalog(), host }).execute('session_command',
    { expected_session_path: null, action: 'open', params: { session_path: 'Main.ptx' } }), /absolute path of the \.ptx/);
});

test('get_session_info answers session:null when nothing is open', async () => {
  const f = new Fixture(); f.name = ''; f.path = ''; const base = f.request.bind(f);
  f.request = async (command, body) => { if (command === 'GetSessionName') throw new Error('PTSL GetSessionName failed: CEType_PT_NoOpenedSession'); return base(command, body); };
  const result = await new ProToolsService(f).execute('get_session_info');
  assert.equal(result.session, null); assert.equal(result.note, 'No session is open in Pro Tools.');
  assert.ok(!f.calls.some(c => c.command === 'GetSessionSampleRate'));
});

test('close reports whether the session file was written', async () => {
  const { mkdtemp, writeFile, utimes, rm } = await import('node:fs/promises'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'pt-close-'));
  try {
    const file = join(dir, 'Main.ptx'); await writeFile(file, 'ptx'); await utimes(file, 1000, 1000);
    const f = new Fixture(); f.name = 'Main'; f.path = file;
    f.genericHook = async (_c, body) => { if (body.save_on_close) await writeFile(file, 'saved'); f.name = ''; f.path = ''; };
    const result = await new ProToolsService(f, { permissions: ['session'], catalog: passthroughCatalog() }).execute('session_command', { expected_session_path: file, action: 'close', params: { save_on_close: true } });
    assert.equal((result.disk_check as Row).file_modified, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('audio import to new tracks needs location_data and notes multichannel WAVs without a layout', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'pt-audio-import-'));
  const wav = (channels: number, mask?: number) => {
    const extensible = mask !== undefined, fmt = Buffer.alloc(extensible ? 40 : 16);
    fmt.writeUInt16LE(extensible ? 0xfffe : 1, 0); fmt.writeUInt16LE(channels, 2); fmt.writeUInt32LE(48000, 4);
    fmt.writeUInt32LE(48000 * channels * 3, 8); fmt.writeUInt16LE(channels * 3, 12); fmt.writeUInt16LE(24, 14);
    if (extensible) { fmt.writeUInt16LE(22, 16); fmt.writeUInt16LE(24, 18); fmt.writeUInt32LE(mask, 20); }
    const chunk = (id: string, body: Buffer) => { const h = Buffer.alloc(8); h.write(id, 0, 'latin1'); h.writeUInt32LE(body.length, 4); return Buffer.concat([h, body]); };
    const body = Buffer.concat([Buffer.from('WAVE', 'latin1'), chunk('fmt ', fmt), chunk('data', Buffer.alloc(channels * 3))]);
    const riff = Buffer.alloc(8); riff.write('RIFF', 0, 'latin1'); riff.writeUInt32LE(body.length, 4);
    return Buffer.concat([riff, body]);
  };
  try {
    const bare = join(dir, 'stem_712.wav'), laid = join(dir, 'stem_51.wav'), stereo = join(dir, 'music.wav');
    await writeFile(bare, wav(10)); await writeFile(laid, wav(6, 0x3f)); await writeFile(stereo, wav(2));
    const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['export'], catalog: passthroughCatalog() });
    const run = (audio_data: Row) => s.execute('media_command', { expected_session_path: sessionPath, action: 'import_data', params: { import_type: 'IType_Audio', audio_data } });
    const base = { file_list: [bare, laid, stereo], audio_operations: 'AOperations_CopyAudio', audio_destination: 'MDestination_NewTrack', audio_location: 'MLocation_SessionStart' };
    await assert.rejects(run(base), error => { assert.match((error as Error).message, /audio_data\.location_data: missing/); assert.match((error as Error).message, /SLType_Start/); return true; });
    await assert.rejects(run({ ...base, file_list: ['relative.wav'], location_data: {} }), /not an absolute path/);
    assert.equal(f.genericCalls.length, 0);
    const result = await run({ ...base, location_data: { location_type: 'SLType_Start', location: { location: '0', time_type: 'TLType_Samples' } } });
    assert.equal(f.genericCalls.length, 1);
    const notes = result.import_notes as string[];
    assert.equal(notes.length, 1);
    assert.match(notes[0] ?? '', /stem_712\.wav has 10 channels/);
    assert.match(notes[0] ?? '', /stem_712\.A1…A10/);
    await run({ ...base, audio_destination: 'MDestination_ClipList', file_list: [stereo] }).then(r => assert.equal(r.import_notes, undefined));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('session-data import lists every missing field at once and sends nothing', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'pt-import-'));
  try {
    const source = join(dir, 'Main_261031.ptx'), json = join(dir, 'hand-written.ptpreset'), preset = join(dir, 'Clips.ptpreset');
    await writeFile(source, 'ptx'); await writeFile(json, ' {"clips_and_media": true}'); await writeFile(preset, Buffer.from([3, 0x30, 0x30, 0x31]));
    const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['export'], catalog: passthroughCatalog() });
    const run = (params: Row) => s.execute('media_command', { expected_session_path: sessionPath, action: 'import_data', params });
    await assert.rejects(run({ import_type: 'IType_Session', session_path: source, session_data: { audio_options: 'AMOptions_LinkToSourceAudio', track_data_to_import: { clips_and_media: true } } }), error => {
      const message = (error as Error).message;
      for (const field of ['audio_handle_size', 'video_options', 'match_options', 'playlist_options', 'timecode_mapping_units', 'adjust_session_start_time_to_match_source',
        'track_data_preset_path: missing', 'clip_gain: missing', 'volume_automation: missing']) assert.match(message, new RegExp(field), field);
      assert.doesNotMatch(message, /audio_options|clips_and_media: missing|session_path:/);
      assert.match(message, /Librarian/);
      return true;
    });
    const complete = (presetPath: string) => ({ import_type: 'IType_Session', session_path: source, session_data: {
      audio_options: 'AMOptions_LinkToSourceAudio', audio_handle_size: 1000, video_options: 'VMOptions_LinkToSourceVideo', match_options: 'MTOptions_ImportAsNewTrack',
      playlist_options: 'MPOptions_ImportOverlayNewOnExistingPlaylists', timecode_mapping_units: 'TCMOptions_MaintainAbsoluteTimeCodeValues', adjust_session_start_time_to_match_source: false,
      track_data_to_import: { track_data_preset_path: presetPath, clips_and_media: true, clip_gain: true, volume_automation: false } } });
    await assert.rejects(run(complete(json)), /this file is JSON/);
    await assert.rejects(run({ ...complete(preset), session_path: join(dir, 'Missing.ptx') }), /session_path: no file at/);
    assert.equal(f.genericCalls.length, 0);
    await run(complete(preset));
    assert.equal(f.genericCalls.length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('marker labels preserve a subframe session start and writes accept SDK timing aliases', async () => {
  const f = new Fixture();
  f.rate = 'STCR_Fps24';
  f.pull = 'SRP_None';
  const base = f.request.bind(f);
  f.request = async (command, body) => {
    const result = await base(command, body);
    if (command === 'GetSessionStartTime') result.body.session_start_time = '01:00:00:00.50';
    if (command === 'GetSessionSampleRate') result.body.sample_rate = 'SR_48000';
    return result;
  };
  const s = new ProToolsService(f, { permissions: ['markers'] });
  await s.execute('create_marker', { expected_session_path: sessionPath, name: 'Start', number: 1, start_time: '01:00:00:00.50' });
  const markers = await s.execute('get_markers', { fields: ['start_time', 'start_timecode'] });
  assert.deepEqual(markers.markers, [{ start_time: '0', start_timecode: '01:00:00:00.50' }]);
});

test('cancelling a write during preflight suppresses the first mutation; after dispatch readback still completes', async () => {
  const f = new Fixture();
  const service = new ProToolsService(f, { permissions: ['transport'] });
  for (const stopAt of ['GetTransportArmed', 'TogglePlayState']) {
    const controller = new AbortController();
    f.hook = command => { if (command === stopAt) controller.abort(); };
    const request = service.execute('play', { expected_session_path: sessionPath }, controller.signal);
    if (stopAt === 'TogglePlayState') assert.equal((await request).changed, true);
    else {
      await assert.rejects(request, { name: 'AbortError' });
      assert.equal(f.calls.some(call => call.command === 'TogglePlayState'), false);
    }
  }
});

test('a full snapshot at the safety limit distinguishes exactly 10,000 rows from overflow', async () => {
  const f = new Fixture();
  f.pageSizeTotal = true;
  f.markers = Array.from({ length: 10000 }, (_, number) => ({ number }));
  const service = new ProToolsService(f);
  const exact = await service.execute('get_session_info');
  assert.equal((exact.context as Row).marker_count, 10000);
  assert.ok(!(exact.warnings as Row[]).some(warning => warning.code === 'READ_LIMIT'));
  f.markers.push({ number: 10000 });
  const overflow = await service.execute('get_session_info');
  assert.equal((overflow.context as Row).marker_count, 10001);
  assert.ok((overflow.warnings as Row[]).some(warning => warning.code === 'READ_LIMIT'));
});

test('play waits for the transport to reach the playing state instead of reading once', async () => {
  // Pro Tools 26.11.2 实机：TogglePlayState 返回后立刻读，走带还是停止。
  const f = new Fixture(); const s = new ProToolsService(f, { permissions: ['transport'] });
  let toggled = false, readsAfterToggle = 0;
  f.ignoreMutation = true;
  f.hook = command => {
    if (command === 'TogglePlayState') toggled = true;
    else if (toggled && command === 'GetTransportState' && ++readsAfterToggle === 2) f.state = 'TState_TransportPlaying';
  };
  const result = await s.execute('play', { expected_session_path: sessionPath });
  assert.equal(result.changed, true);
  assert.equal((result.transport as Row).state, 'TState_TransportPlaying');
  assert.equal(f.calls.filter(c => c.command === 'TogglePlayState').length, 1);
});
