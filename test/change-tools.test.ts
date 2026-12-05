import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionChangeTracker, type ChangeContext } from '../src/tools/change-tools.js';
import { ProToolsService } from '../src/service.js';
import type { PtslGateway, PtslResult } from '../src/ptsl.js';
import type { TimelineClip } from '../src/lib/timeline.js';

type Row = Record<string, unknown>;
const attributes = (extra: Row = {}): Row => ({ is_muted: false, is_soloed: false, is_selected: 'TAState_None', ...extra });
const clip = (track: string, name: string, start: number, duration: number, extra: Partial<TimelineClip> = {}): TimelineClip => ({
  track_name: track, channel: null, event: '1', name, start_sample: String(start), end_sample: String(start + duration), duration_samples: String(duration), state: 'Unmuted', kind: 'clip', muted: false, ...extra });

class Session implements ChangeContext {
  state: Row = { state: 'TState_TransportStopped', record_armed: false };
  range: Row = { in_time: '0', out_time: '48000', play_start_marker_time: '0', pre_roll_enabled: false };
  tracks: Row[] = [{ id: 'a', name: 'DX', type: 'TType_Audio', index: 1, track_attributes: attributes() }, { id: 'b', name: 'FX', type: 'TType_Audio', index: 2, track_attributes: attributes() }];
  markers: Row[] = [{ number: 1, name: 'Start', start_time: '0' }];
  clips: Row[] = [{ clip_id: 'c1', clip_full_name: 'Door' }];
  placed: TimelineClip[] = [clip('DX', 'Line', 1000, 500), clip('DX', 'Line', 5000, 500), clip('FX', 'Door', 2000, 300)];
  reads: string[] = [];
  clock = Date.UTC(2026, 11, 1);
  transport = async (): Promise<Row> => { this.reads.push('transport'); return structuredClone(this.state); };
  selection = async (): Promise<Row> => { this.reads.push('selection'); return structuredClone(this.range); };
  list = async (kind: 'tracks' | 'markers' | 'clips'): Promise<Row[]> => { this.reads.push(kind); return structuredClone(this[kind]); };
  timeline = async (): Promise<TimelineClip[]> => { this.reads.push('timeline'); return structuredClone(this.placed); };
  now = (): Date => new Date(this.clock += 1000);
}

test('the first call records a baseline and the next reports only what differs', async () => {
  const session = new Session(), tracker = new SessionChangeTracker();
  const first = await tracker.run({}, '/S/A.ptx', session);
  assert.deepEqual([first.baseline, first.change_count, first.sections, first.counts], ['first_call', null, ['transport', 'selection', 'tracks', 'markers', 'clips'], { tracks: 2, markers: 1, clips: 1 }]);
  // The session text export is only run when asked for.
  assert.equal(session.reads.includes('timeline'), false);

  const quiet = await tracker.run({}, '/S/A.ptx', session);
  assert.deepEqual([quiet.baseline, quiet.change_count, quiet.changes, quiet.unchanged_sections], ['advanced', 0, {}, ['transport', 'selection', 'tracks', 'markers', 'clips']]);

  session.state.state = 'TState_TransportPlaying';
  session.range.in_time = '96000';
  session.tracks[0]!.name = 'DX_Boom';
  (session.tracks[1]!.track_attributes as Row).is_muted = true;
  session.tracks.push({ id: 'c', name: 'MX', type: 'TType_Aux', index: 3, track_attributes: attributes() });
  session.markers = [{ number: 1, name: 'Start', start_time: '480' }, { number: 2, name: 'New', start_time: '9' }];
  session.clips = [{ clip_id: 'c2', clip_full_name: 'Step' }];
  const changed = await tracker.run({}, '/S/A.ptx', session);
  assert.equal(changed.change_count, 9);
  const changes = changed.changes as Record<string, Row>;
  assert.deepEqual(changes.transport, { state: { old: 'TState_TransportStopped', new: 'TState_TransportPlaying' } });
  assert.deepEqual(changes.selection, { in_time: { old: '0', new: '96000' } });
  assert.deepEqual(changes.tracks, {
    added: { total: 1, items: [{ id: 'c', name: 'MX', type: 'TType_Aux' }] },
    changed: { total: 2, items: [{ id: 'a', name: 'DX_Boom', type: 'TType_Audio', changes: { name: { old: 'DX', new: 'DX_Boom' } } },
      { id: 'b', name: 'FX', type: 'TType_Audio', changes: { 'track_attributes.is_muted': { old: false, new: true } } }] } });
  assert.deepEqual(changes.markers, { added: { total: 1, items: [{ number: 2, name: 'New', start_time: '9' }] },
    changed: { total: 1, items: [{ number: 1, name: 'Start', start_time: '480', changes: { start_time: { old: '0', new: '480' } } }] } });
  assert.deepEqual(changes.clips, { added: { total: 1, items: [{ clip_id: 'c2', name: 'Step' }] }, removed: { total: 1, items: [{ clip_id: 'c1', name: 'Door' }] } });
  assert.deepEqual(changed.unchanged_sections, []);
  assert.deepEqual(Object.keys(changed.compared_since as Row), ['transport', 'selection', 'tracks', 'markers', 'clips']);
  // The baseline moved, so the same state is quiet again.
  assert.equal((await tracker.run({}, '/S/A.ptx', session)).change_count, 0);
});

test('adding or removing a track is not reported as a reorder, but swapping two tracks is', async () => {
  const session = new Session(), tracker = new SessionChangeTracker();
  await tracker.run({ sections: ['tracks'] }, '/S/A.ptx', session);
  session.tracks = [{ id: 'n', name: 'New', type: 'TType_Audio', index: 1, track_attributes: attributes() }, { ...session.tracks[0]!, index: 2 }, { ...session.tracks[1]!, index: 3 }];
  const inserted = (await tracker.run({ sections: ['tracks'] }, '/S/A.ptx', session)).changes as Record<string, Row>;
  assert.deepEqual([Object.keys(inserted.tracks!), (inserted.tracks!.added as Row).total], [['added'], 1]);
  session.tracks = [session.tracks[0]!, { ...session.tracks[2]!, index: 2 }, { ...session.tracks[1]!, index: 3 }];
  const swapped = await tracker.run({ sections: ['tracks'] }, '/S/A.ptx', session);
  assert.deepEqual([swapped.changes, swapped.change_count], [{ tracks: { reordered: true } }, 1]);
});

test('timeline comparison tells moved, added, removed and muted placements apart', async () => {
  const session = new Session(), tracker = new SessionChangeTracker();
  const first = await tracker.run({ sections: ['timeline'] }, '/S/A.ptx', session);
  assert.deepEqual([first.baseline, first.counts], ['first_call', { timeline: 3 }]);
  // The second "Line" moves a little; pairing by nearest position must not report the first one as moved.
  session.placed = [clip('DX', 'Line', 1000, 500, { muted: true, state: 'Muted' }), clip('DX', 'Line', 5200, 500), clip('FX', 'Step', 100, 50)];
  const result = await tracker.run({ sections: ['timeline'] }, '/S/A.ptx', session);
  assert.deepEqual((result.changes as Record<string, Row>).timeline, {
    added: { total: 1, items: [{ track_name: 'FX', kind: 'clip', name: 'Step', start_sample: '100', end_sample: '150' }] },
    removed: { total: 1, items: [{ track_name: 'FX', kind: 'clip', name: 'Door', start_sample: '2000', end_sample: '2300' }] },
    moved: { total: 1, items: [{ track_name: 'DX', kind: 'clip', name: 'Line', old_start_sample: '5000', new_start_sample: '5200', offset_samples: '200', duration_samples: '500' }] },
    mute_changed: { total: 1, items: [{ track_name: 'DX', name: 'Line', start_sample: '1000', muted: { old: false, new: true } }] } });
  assert.equal(result.change_count, 4);
});

test('a different session, reset and keep_baseline control what the next call compares against', async () => {
  const session = new Session(), tracker = new SessionChangeTracker();
  await tracker.run({ sections: ['markers'] }, '/S/A.ptx', session);
  session.markers.push({ number: 2, name: 'B', start_time: '5' });
  const kept = await tracker.run({ sections: ['markers'], keep_baseline: true }, '/S/A.ptx', session);
  assert.deepEqual([kept.baseline, kept.change_count], ['kept', 1]);
  // Still compared with the first read.
  assert.equal((await tracker.run({ sections: ['markers'], keep_baseline: true }, '/S/A.ptx', session)).change_count, 1);
  // A section that had no baseline starts one and is not compared.
  const widened = await tracker.run({ sections: ['markers', 'transport'] }, '/S/A.ptx', session);
  assert.deepEqual([widened.baseline_started_for, widened.change_count, Object.keys(widened.compared_since as Row)], [['transport'], 1, ['markers']]);

  const other = await tracker.run({ sections: ['markers'] }, '/S/B.ptx', session);
  assert.deepEqual([other.baseline, other.previous_session_path, other.change_count], ['session_changed', '/S/A.ptx', null]);
  session.markers.pop();
  const reset = await tracker.run({ sections: ['markers'], reset: true }, '/S/B.ptx', session);
  assert.deepEqual([reset.baseline, reset.change_count], ['reset', null]);
  assert.equal((await tracker.run({ sections: ['markers'] }, '/S/B.ptx', session)).change_count, 0);
});

test('lists are capped with exact totals, and invalid arguments or unidentified rows are refused', async () => {
  const session = new Session(), tracker = new SessionChangeTracker();
  await tracker.run({ sections: ['markers'] }, '/S/A.ptx', session);
  session.markers = Array.from({ length: 8 }, (_, i) => ({ number: i + 10, name: `M${i}`, start_time: String(i) }));
  const capped = ((await tracker.run({ sections: ['markers'], limit: 3 }, '/S/A.ptx', session)).changes as Record<string, Row>).markers!.added as Row;
  assert.deepEqual([capped.total, (capped.items as Row[]).length, capped.truncated], [8, 3, true]);
  await assert.rejects(tracker.run({ sections: [] }, '/S/A.ptx', session), /sections must list distinct values/);
  await assert.rejects(tracker.run({ sections: ['tracks', 'tracks'] }, '/S/A.ptx', session), /distinct values/);
  await assert.rejects(tracker.run({ sections: ['automation'] }, '/S/A.ptx', session), /sections must list/);
  await assert.rejects(tracker.run({ limit: 0 }, '/S/A.ptx', session), /limit must be an integer from 1 to 500/);
  await assert.rejects(tracker.run({ reset: true, keep_baseline: true }, '/S/A.ptx', session), /cannot be combined/);
  session.tracks = [{ name: 'No id', track_attributes: attributes() }];
  await tracker.run({ sections: ['tracks'], reset: true }, '/S/A.ptx', session);
  await assert.rejects(tracker.run({ sections: ['tracks'] }, '/S/A.ptx', session), /no usable identifier/);
});

class Gateway implements PtslGateway {
  commands: string[] = [];
  path = '/Sessions/Live.ptx';
  tracks: Row[] = [{ id: '1', name: 'DX', type: 'TType_Audio', track_attributes: attributes() }];
  state = 'TState_TransportStopped';
  close(): void {}
  async request(command: string, body: Row = {}): Promise<PtslResult> {
    this.commands.push(command);
    const page = (key: string, rows: Row[]): Row => ({ [key]: structuredClone(rows), pagination_response: { total: rows.length, offset: (body.pagination_request as Row).offset } });
    const value: Row = command === 'GetSessionName' ? { session_name: 'Live' } : command === 'GetSessionPath' ? { session_path: { path: this.path } }
      : command === 'GetTransportState' ? { current_setting: this.state } : command === 'GetTransportArmed' ? { is_transport_armed: false }
        : command === 'GetTimelineSelection' ? { play_start_marker_time: '0', in_time: '0', out_time: '0', pre_roll_start_time: '0', post_roll_stop_time: '0', pre_roll_enabled: false, post_roll_enabled: false }
          : command === 'GetTrackList' ? page('track_list', this.tracks) : command === 'GetMemoryLocations' ? page('memory_locations', []) : command === 'GetClipList' ? page('clip_list', []) : {};
    return { header: { status: 3 }, body: value, warnings: [] };
  }
}

test('get_session_changes runs read-only through the service and follows the open session', async () => {
  const gateway = new Gateway(), service = new ProToolsService(gateway as unknown as PtslGateway);
  const first = await service.execute('get_session_changes', {});
  assert.deepEqual([first.baseline, (first.session as Row).path], ['first_call', '/Sessions/Live.ptx']);
  gateway.tracks[0]!.name = 'DX 2';
  gateway.state = 'TState_TransportPlaying';
  const second = await service.execute('get_session_changes', {});
  assert.deepEqual([second.change_count, Object.keys(second.changes as Row)], [2, ['transport', 'tracks']]);
  // No permission was configured, and nothing but reads was sent.
  assert.deepEqual([...new Set(gateway.commands)].sort(), ['GetClipList', 'GetMemoryLocations', 'GetSessionName', 'GetSessionPath', 'GetTimelineSelection', 'GetTrackList', 'GetTransportArmed', 'GetTransportState']);
  gateway.path = '/Sessions/Other.ptx';
  const switched = await service.execute('get_session_changes', {});
  assert.deepEqual([switched.baseline, switched.previous_session_path], ['session_changed', '/Sessions/Live.ptx']);
});
