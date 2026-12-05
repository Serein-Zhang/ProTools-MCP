import assert from 'node:assert/strict';
import test from 'node:test';
import { PtslCommandError } from '../src/ptsl.js';
import { TrackInsertionError, TrackTools, type TrackToolRow as Row, type TrackToolsContext } from '../src/tools/track-tools.js';

function track(id: string, name: string): Row {
  return { id, name, type: 'TType_Audio', format: 'TFormat_Mono', timebase: 'TTimebase_Samples', height: 'THeight_Small',
    color: '#aabbcc', parent_folder_id: '', parent_folder_name: '', track_attributes: { contains_clips: false, contains_automation: false, is_muted: false } };
}
class Fixture implements TrackToolsContext {
  rows = [track('existing', 'Existing')];
  routes: Record<string, string[]> = { existing: ['bus-1'] };
  palette = ['#aabbcc', '#ddeeff'];
  calls: Array<{ command: string; params: Row }> = [];
  reads = 0; identityChecks = 0; stoppedChecks = 0;
  identityStable = true; stopped = true; ignored = false;
  beforeSnapshot?: (read: number) => void;
  beforeRequest?: (command: string, params: Row) => void;
  afterRequest?: (command: string, params: Row, result: Row) => void;
  createResponseUnknown = false;
  sleeps: number[] = [];
  async sleep(ms: number): Promise<void> { this.sleeps.push(ms); }
  async tracks(): Promise<Row[]> {
    this.beforeSnapshot?.(++this.reads);
    return structuredClone(this.rows.map((row, index) => ({ ...row, index })));
  }
  async assertIdentity(): Promise<void> { this.identityChecks++; if (!this.identityStable) throw new Error('Session changed'); }
  async requireStopped(): Promise<void> { this.stoppedChecks++; if (!this.stopped) throw new Error('Transport must be stopped'); }
  async request(command: string, params: Row = {}): Promise<Row> {
    this.calls.push({ command, params }); this.beforeRequest?.(command, params);
    let result: Row = {};
    switch (command) {
      case 'CreateNewTracks': {
        const count = Number(params.number_of_tracks);
        const position = String(params.insertion_point_position ?? 'TIPoint_Last');
        let insertionIndex = this.rows.length;
        let parentId = '', parentName = '';
        if (position === 'TIPoint_First') insertionIndex = 0;
        else if (position === 'TIPoint_Before' || position === 'TIPoint_After') {
          const matches = this.rows.map((row, index) => ({ row, index }))
            .filter(({ row }) => row.name === params.insertion_point_track_name);
          if (matches.length !== 1) throw new Error('Insertion reference must match exactly one track');
          const { row: anchor, index: anchorIndex } = matches[0]!;
          parentId = String(anchor.parent_folder_id ?? '');
          parentName = String(anchor.parent_folder_name ?? '');
          insertionIndex = anchorIndex + (position === 'TIPoint_After' ? 1 : 0);
          if (position === 'TIPoint_After' && String(anchor.type).endsWith('Folder')) {
            while (insertionIndex < this.rows.length) {
              let ancestor = String(this.rows[insertionIndex]!.parent_folder_id ?? '');
              let descendant = false;
              while (ancestor) {
                if (ancestor === String(anchor.id)) { descendant = true; break; }
                ancestor = String(this.rows.find(row => String(row.id) === ancestor)?.parent_folder_id ?? '');
              }
              if (!descendant) break;
              insertionIndex++;
            }
          }
        }
        const created: Row[] = [];
        if (!this.ignored) for (let i = 0; i < count; i++) {
          const id = `created-${i}`; const name = `${params.track_name}${count === 1 ? '' : `.${i + 1}`}`;
          const row = { ...track(id, name), type: params.track_type, format: params.track_format, timebase: params.track_timebase,
            parent_folder_id: parentId, parent_folder_name: parentName };
          this.routes[id] = ['bus-1']; created.push(row);
        }
        if (created.length) this.rows.splice(insertionIndex, 0, ...created);
        result = { number_of_tracks: created.length, created_track_ids: created.map(t => t.id), created_track_names: created.map(t => t.name) }; break;
      }
      case 'DeleteTracks': {
        const ids = params.track_ids as string[];
        const count = this.rows.filter(t => ids.includes(String(t.id))).length;
        if (!this.ignored) {
          this.rows = this.rows.filter(t => !ids.includes(String(t.id)));
          for (const row of this.rows) if (ids.includes(String(row.parent_folder_id))) { row.parent_folder_id = ''; row.parent_folder_name = ''; }
        }
        result = { success_count: count }; break;
      }
      case 'SetTrackHeight': case 'SetTrackTimebase': case 'SetTrackColor': {
        const target = this.rows.find(t => t.id === (params.track_ids as string[])[0])!;
        if (!this.ignored) {
          if (command === 'SetTrackHeight') target.height = params.height;
          if (command === 'SetTrackTimebase') target.timebase = params.timebase;
          if (command === 'SetTrackColor') target.color = this.palette[Number(params.color_index) - 1];
        }
        result = { success_count: 1 }; break;
      }
      case 'GetExportMixSourceList':
        if (params.type === 'EMSType_Renderer') throw new PtslCommandError('Renderer inactive', { command, outcome: 'failed', header: { status: 3 } });
        result = { source_list: params.type === 'EMSType_Bus' ? ['DX Bus', 'AMB Bus'] : params.type === 'EMSType_Output' ? ['Main 7.1.2'] : [] }; break;
      case 'GetColorPalette': result = { color_list: this.palette }; break;
      case 'GetTrackMainOutputAssignments': {
        const ids = params.track_ids as string[];
        if (ids.length !== 1) throw new Error('Fixture expects one track per output read');
        if (!this.routes[ids[0]!]) throw new PtslCommandError('CEType_PT_CannotBeDone', { command, outcome: 'failed', header: { status: 3 } });
        result = { signalpath_ids: [...this.routes[ids[0]!]!] }; break;
      }
      case 'SetTrackInactiveState': {
        const target = this.rows.find(t => t.id === (params.track_ids as string[])[0])!;
        if (!this.ignored) (target.track_attributes as Row).is_inactive = params.enabled ? 'TAState_SetExplicitly' : 'TAState_None';
        result = { success_count: 1 }; break;
      }
      case 'SetTrackMainOutputAssignments': if (!this.ignored) this.routes[(params.track_ids as string[])[0]!] = [...params.signalpath_ids as string[]]; break;
      case 'ClearTrackMainOutputAssignments': if (!this.ignored) this.routes[(params.track_ids as string[])[0]!] = ['']; result = { success_count: 1 }; break;
      default: throw new Error(`Unexpected command: ${command}`);
    }
    this.afterRequest?.(command, params, result);
    if (command === 'CreateNewTracks' && this.createResponseUnknown) throw new Error('CreateNewTracks timed out; outcome unknown');
    return result;
  }
}
const createArgs = { count: 2, name: 'New', type: 'TType_Audio', format: 'TFormat_Mono', timebase: 'TTimebase_Samples' };
const deleteArgs = { track_ids: ['existing'], expected_track_names: ['Existing'], keep_alternate_playlists: false, coalesce_automation: false };
const writes = (f: Fixture) => f.calls.filter(c => !c.command.startsWith('Get'));

test('create validates count and native enums before touching the host', async () => {
  const f = new Fixture(); const tools = new TrackTools(f);
  for (const change of [{ count: 0 }, { count: 33 }, { count: 1.5 }, { name: ' ' }, { type: 'TType_Unknown' }, { format: 'TFormat_Unknown' }, { timebase: 'TTimebase_Unknown' }]) {
    await assert.rejects(tools.execute('create_tracks', { ...createArgs, ...change }));
  }
  assert.equal(f.calls.length, 0); assert.equal(f.reads, 0);
});

test('create appends tracks and verifies fresh IDs plus host-generated names', async () => {
  const f = new Fixture(); const result = await new TrackTools(f).execute('create_tracks', createArgs);
  assert.equal(result.verified, true); assert.equal(result.exact_names, false);
  assert.deepEqual((result.created_tracks as Row[]).map(t => t.name), ['New.1', 'New.2']);
  assert.deepEqual((result.created_tracks as Row[]).map(t => t.id), ['created-0', 'created-1']);
  assert.deepEqual(writes(f)[0]!.params, { number_of_tracks: 2, track_name: 'New', track_type: 'TType_Audio',
    track_format: 'TFormat_Mono', track_timebase: 'TTimebase_Samples', insertion_point_position: 'TIPoint_Last' });
});

test('create verifies all explicit insertion positions and the unique reference mapping', async () => {
  const cases = [
    { position: 'TIPoint_Before', reference: 'Existing', order: ['created-0', 'created-1', 'existing'], indices: [0, 1] },
    { position: 'TIPoint_After', reference: 'Existing', order: ['existing', 'created-0', 'created-1'], indices: [1, 2] },
    { position: 'TIPoint_First', reference: undefined, order: ['created-0', 'created-1', 'existing'], indices: [0, 1] },
    { position: 'TIPoint_Last', reference: undefined, order: ['existing', 'created-0', 'created-1'], indices: [1, 2] },
  ] as const;
  for (const scenario of cases) {
    const f = new Fixture();
    const args = { ...createArgs, insertion_point_position: scenario.position,
      ...(scenario.reference ? { insertion_point_track_name: scenario.reference } : {}) };
    const result = await new TrackTools(f).execute('create_tracks', args);
    const command = writes(f)[0]!;
    assert.equal(writes(f).length, 1, scenario.position);
    assert.equal(command.params.insertion_point_position, scenario.position);
    if (scenario.reference) {
      assert.equal(command.params.insertion_point_track_name, scenario.reference);
      assert.deepEqual(result.insertion, { insertion_point_position: scenario.position,
        insertion_point_track_id: 'existing', insertion_point_track_name: scenario.reference });
    } else {
      assert.equal(Object.hasOwn(command.params, 'insertion_point_track_name'), false);
      assert.deepEqual(result.insertion, { insertion_point_position: scenario.position });
    }
    assert.deepEqual((result.created_tracks as Row[]).map(t => t.index), scenario.indices);
    assert.deepEqual((await f.tracks()).map(t => t.id), scenario.order);
  }
});

test('create rejects an ambiguous insertion reference before sending', async () => {
  const f = new Fixture();
  f.rows = [track('first', 'Duplicate'), track('second', 'Duplicate')];
  await assert.rejects(new TrackTools(f).execute('create_tracks', { ...createArgs,
    insertion_point_position: 'TIPoint_Before', insertion_point_track_name: 'Duplicate' }), (error: unknown) => {
    assert.ok(error instanceof TrackInsertionError);
    assert.equal(error.errorCode, 'ambiguous_reference_track');
    return true;
  });
  assert.equal(writes(f).length, 0);
});

test('explicit insertion rejects missing or duplicate track indices before sending', async () => {
  for (const defect of ['missing', 'duplicate'] as const) {
    const f = new Fixture();
    f.rows = [track('existing', 'Existing'), track('other', 'Other')];
    const readTracks = f.tracks.bind(f);
    f.tracks = async () => {
      const rows = await readTracks();
      if (defect === 'missing') delete rows[0]!.index;
      else rows[1]!.index = rows[0]!.index;
      return rows;
    };
    for (const insertion of [
      { insertion_point_position: 'TIPoint_Before', insertion_point_track_name: 'Existing' },
      { insertion_point_position: 'TIPoint_After', insertion_point_track_name: 'Existing' },
      { insertion_point_position: 'TIPoint_First' },
      { insertion_point_position: 'TIPoint_Last' },
    ]) {
      await assert.rejects(new TrackTools(f).execute('create_tracks', { ...createArgs, ...insertion }), (error: unknown) => {
        assert.ok(error instanceof TrackInsertionError);
        assert.equal(error.errorCode, 'invalid_insertion');
        return true;
      });
      assert.equal(writes(f).length, 0, `${defect}: ${insertion.insertion_point_position}`);
    }
    const result = await new TrackTools(f).execute('create_tracks', createArgs);
    assert.equal(result.verified, true, defect);
    assert.equal(writes(f).length, 1, defect);
  }
});

test('create verifies folder-member placement and keeps placement beside a folder itself', async () => {
  const memberFixture = new Fixture();
  const folder = track('folder', 'Folder'); folder.type = 'TType_BasicFolder';
  const member = track('member', 'Member'); member.parent_folder_id = 'folder'; member.parent_folder_name = 'Folder';
  const sibling = track('sibling', 'Sibling'); sibling.parent_folder_id = 'folder'; sibling.parent_folder_name = 'Folder';
  memberFixture.rows = [folder, member, sibling, track('root', 'Root')];
  const memberResult = await new TrackTools(memberFixture).execute('create_tracks', { ...createArgs,
    insertion_point_position: 'TIPoint_After', insertion_point_track_name: 'Member' });
  assert.deepEqual((memberResult.created_tracks as Row[]).map(t => [t.index, t.parent_folder_id, t.parent_folder_name]),
    [[2, 'folder', 'Folder'], [3, 'folder', 'Folder']]);
  assert.deepEqual(memberFixture.rows.map(t => t.id), ['folder', 'member', 'created-0', 'created-1', 'sibling', 'root']);
  assert.equal(writes(memberFixture).length, 1);

  const folderFixture = new Fixture();
  const outer = track('outer', 'Outer'); outer.type = 'TType_BasicFolder';
  const child = track('child', 'Child'); child.parent_folder_id = 'outer'; child.parent_folder_name = 'Outer';
  const nextChild = track('next-child', 'Next Child'); nextChild.parent_folder_id = 'outer'; nextChild.parent_folder_name = 'Outer';
  folderFixture.rows = [outer, child, nextChild, track('root', 'Root')];
  const folderResult = await new TrackTools(folderFixture).execute('create_tracks', { ...createArgs,
    insertion_point_position: 'TIPoint_After', insertion_point_track_name: 'Outer' });
  assert.deepEqual((folderResult.created_tracks as Row[]).map(t => [t.index, t.parent_folder_id, t.parent_folder_name]),
    [[3, '', ''], [4, '', '']]);
  assert.deepEqual(folderFixture.rows.map(t => t.id), ['outer', 'child', 'next-child', 'created-0', 'created-1', 'root']);
  assert.equal(writes(folderFixture).length, 1);
});

test('create reports mismatched insertion readback without resending', async () => {
  const f = new Fixture();
  f.afterRequest = command => {
    if (command !== 'CreateNewTracks') return;
    const created = f.rows.filter(row => String(row.id).startsWith('created-'));
    f.rows = [...f.rows.filter(row => !String(row.id).startsWith('created-')), ...created];
  };
  await assert.rejects(new TrackTools(f).execute('create_tracks', { ...createArgs,
    insertion_point_position: 'TIPoint_Before', insertion_point_track_name: 'Existing' }), (error: unknown) => {
    assert.ok(error instanceof TrackInsertionError);
    assert.equal(error.errorCode, 'insertion_unverified');
    assert.match(error.message, /do not resubmit automatically/i);
    return true;
  });
  assert.equal(writes(f).length, 1);
});

test('create does not resend when the write response is unknown', async () => {
  const f = new Fixture(); f.createResponseUnknown = true;
  await assert.rejects(new TrackTools(f).execute('create_tracks', { ...createArgs,
    insertion_point_position: 'TIPoint_After', insertion_point_track_name: 'Existing' }), /timed out|outcome unknown/i);
  assert.equal(writes(f).length, 1);
  assert.equal(f.rows.filter(row => String(row.id).startsWith('created-')).length, createArgs.count);
});

test('create checks count, response-ID mapping and actual properties rather than trusting completion', async () => {
  for (const scenario of ['ignored', 'partial', 'wrong-id', 'wrong-name', 'wrong-type', 'lost-original']) {
    const f = new Fixture(); if (scenario === 'ignored') f.ignored = true;
    f.afterRequest = (command, _params, result) => {
      if (command !== 'CreateNewTracks') return;
      if (scenario === 'partial') f.rows.pop();
      if (scenario === 'wrong-id') result.created_track_ids = ['existing', 'created-1'];
      if (scenario === 'wrong-name') f.rows[1]!.name = 'Unrelated';
      if (scenario === 'wrong-type') f.rows[1]!.type = 'TType_Midi';
      if (scenario === 'lost-original') f.rows.shift();
    };
    await assert.rejects(new TrackTools(f).execute('create_tracks', createArgs), /readback|Collateral/);
    assert.equal(writes(f).length, 1, scenario);
  }
});

test('create refuses a changed snapshot or active transport before mutation', async () => {
  for (const scenario of ['renamed', 'switched', 'playing']) {
    const f = new Fixture();
    if (scenario === 'renamed') f.beforeSnapshot = n => { if (n === 2) f.rows[0]!.name = 'Changed'; };
    if (scenario === 'switched') f.identityStable = false;
    if (scenario === 'playing') f.stopped = false;
    const args = scenario === 'renamed' ? { ...createArgs, insertion_point_position: 'TIPoint_Before', insertion_point_track_name: 'Existing' } : createArgs;
    await assert.rejects(new TrackTools(f).execute('create_tracks', args), /preflight|Session changed|stopped/);
    assert.equal(writes(f).length, 0);
  }
});

test('delete requires exact ID/name mapping, bounded targets and explicit behavior options', async () => {
  for (const change of [{ track_ids: [] }, { track_ids: Array.from({ length: 33 }, (_, i) => String(i)) },
    { track_ids: ['existing', 'existing'], expected_track_names: ['Existing', 'Existing'] }, { expected_track_names: ['wrong'] },
    { expected_track_names: ['Existing', 'Extra'] }, { track_ids: ['missing'] }, { keep_folder_members: false },
    { keep_alternate_playlists: undefined }, { coalesce_automation: undefined }]) {
    const f = new Fixture(); await assert.rejects(new TrackTools(f).execute('delete_tracks', { ...deleteArgs, ...change }));
    assert.equal(writes(f).length, 0);
  }
});

test('delete retains folder members, and duplicate names are safe with distinct exact IDs', async () => {
  const f = new Fixture(); f.rows = [track('folder', 'Folder'), track('member', 'Same'), track('other', 'Same')];
  f.rows[0]!.type = 'TType_BasicFolder'; f.rows[1]!.parent_folder_id = 'folder'; f.rows[1]!.parent_folder_name = 'Folder';
  const tools = new TrackTools(f);
  const result = await tools.execute('delete_tracks', { ...deleteArgs, track_ids: ['folder'], expected_track_names: ['Folder'] });
  assert.equal(result.verified, true); assert.deepEqual(f.rows.map(t => t.id), ['member', 'other']);
  assert.deepEqual(writes(f)[0]!.params, { track_ids: ['folder'], delete_track_behavior_options: {
    keep_folder_members: true, keep_alternate_playlists: false, coalesce_automation: false } });
  assert.equal((await tools.execute('delete_tracks', { ...deleteArgs, track_ids: ['member', 'other'], expected_track_names: ['Same', 'Same'] })).verified, true);
});

test('partial or collateral deletion is reported and never retried', async () => {
  for (const scenario of ['ignored', 'partial', 'collateral', 'wrong-count']) {
    const f = new Fixture(); f.rows.push(track('second', 'Second'), track('survivor', 'Survivor'));
    if (scenario === 'ignored') f.ignored = true;
    f.afterRequest = (command, _params, result) => {
      if (command !== 'DeleteTracks') return;
      if (scenario === 'partial') f.rows.push(track('second', 'Second'));
      if (scenario === 'collateral') f.rows = [];
      if (scenario === 'wrong-count') result.success_count = 1;
    };
    await assert.rejects(new TrackTools(f).execute('delete_tracks', { ...deleteArgs, track_ids: ['existing', 'second'], expected_track_names: ['Existing', 'Second'] }), /partial|unverified|Collateral/);
    assert.equal(writes(f).length, 1);
  }
});

test('set properties accepts exactly one property and reads back native enum aliases', async () => {
  const f = new Fixture(); const tools = new TrackTools(f);
  for (const args of [{ track_id: 'existing' }, { track_id: 'existing', height: 'THeight_Mini', timebase: 'TTimebase_Ticks' }]) {
    await assert.rejects(tools.execute('set_track_properties', args), /exactly one/);
  }
  assert.equal((await tools.execute('set_track_properties', { track_id: 'existing', height: 'THeight_Small' })).changed, false);
  const changed = await tools.execute('set_track_properties', { track_id: 'existing', height: 'THeight_Mini' });
  assert.equal(changed.verified, true); assert.equal((changed.track as Row).height, 'THeight_Mini');
  f.rows[0]!.timebase = 2;
  assert.equal((await tools.execute('set_track_properties', { track_id: 'existing', timebase: 'TTimebase_Ticks' })).changed, false);
  assert.equal(writes(f).length, 1);
});

test('color index is one-based and limited by the current palette', async () => {
  const f = new Fixture(); const tools = new TrackTools(f);
  for (const color_index of [0, 3, 1.5]) await assert.rejects(tools.execute('set_track_properties', { track_id: 'existing', color_index }), /color_index/);
  assert.equal(writes(f).length, 0);
  const result = await tools.execute('set_track_properties', { track_id: 'existing', color_index: 2 });
  assert.equal((result.track as Row).color, '#ddeeff');
  assert.deepEqual(writes(f)[0]!.params, { track_ids: ['existing'], color_index: 2 });
});

test('property writes detect ignored responses, wrong counts and collateral track changes', async () => {
  for (const scenario of ['ignored', 'wrong-count', 'collateral', 'target-other-property']) {
    const f = new Fixture(); f.rows.push(track('other', 'Other')); if (scenario === 'ignored') f.ignored = true;
    f.afterRequest = (command, _params, result) => {
      if (command !== 'SetTrackHeight') return;
      if (scenario === 'wrong-count') result.success_count = 0;
      if (scenario === 'collateral') f.rows[1]!.height = 'THeight_Jumbo';
      if (scenario === 'target-other-property') (f.rows[0]!.track_attributes as Row).is_muted = true;
    };
    await assert.rejects(new TrackTools(f).execute('set_track_properties', { track_id: 'existing', height: 'THeight_Mini' }), /readback|Collateral/);
    assert.equal(writes(f).length, 1);
  }
});

test('output reads normalize unassigned sentinel but retain raw response and use only IDs', async () => {
  const f = new Fixture(); f.routes.existing = ['']; const tools = new TrackTools(f);
  const result = await tools.execute('get_track_outputs', { track_id: 'existing' });
  assert.deepEqual(result.signalpath_ids, []); assert.deepEqual(result.native_response, { signalpath_ids: [''] });
  assert.deepEqual(f.calls[0]!.params, { track_ids: ['existing'] });
  assert.equal(f.stoppedChecks, 0);
  await assert.rejects(tools.execute('get_track_outputs', { track_name: 'Existing' }), /track_id/);
});

test('output set and clear are idempotent with target readback and never delete signal paths', async () => {
  const f = new Fixture(); const tools = new TrackTools(f);
  assert.equal((await tools.execute('set_track_outputs', { track_id: 'existing', signalpath_ids: ['bus-1'] })).changed, false);
  assert.equal((await tools.execute('set_track_outputs', { track_id: 'existing', signalpath_ids: ['bus-2'] })).verified, true);
  assert.deepEqual(writes(f)[0]!.params, { track_ids: ['existing'], signalpath_ids: ['bus-2'] });
  const cleared = await tools.execute('clear_track_outputs', { track_id: 'existing' });
  assert.equal(cleared.verified, true); assert.deepEqual(cleared.signalpath_ids, []); assert.deepEqual(cleared.native_response, { signalpath_ids: [''] });
  assert.equal((await tools.execute('clear_track_outputs', { track_id: 'existing' })).changed, false);
  assert.deepEqual(writes(f).map(c => c.command), ['SetTrackMainOutputAssignments', 'ClearTrackMainOutputAssignments']);
});

test('output writes refuse ambiguous requests, missing tracks and concurrent route changes', async () => {
  for (const change of [{ signalpath_ids: [] }, { signalpath_ids: [''] }, { signalpath_ids: ['bus-2', 'bus-2'] }, { track_id: 'missing' }]) {
    const f = new Fixture(); await assert.rejects(new TrackTools(f).execute('set_track_outputs', { track_id: 'existing', signalpath_ids: ['bus-2'], ...change }));
    assert.equal(writes(f).length, 0);
  }
  const f = new Fixture(); let reads = 0;
  f.beforeRequest = command => { if (command === 'GetTrackMainOutputAssignments' && ++reads === 2) f.routes.existing = ['changed-by-user']; };
  await assert.rejects(new TrackTools(f).execute('set_track_outputs', { track_id: 'existing', signalpath_ids: ['bus-2'] }), /changed during preflight/);
  assert.equal(writes(f).length, 0);
});

test('output readback fails visibly on ignored mutation or malformed returned assignment', async () => {
  const f = new Fixture(); const tools = new TrackTools(f); f.ignored = true;
  await assert.rejects(tools.execute('set_track_outputs', { track_id: 'existing', signalpath_ids: ['bus-2'] }), /readback/);
  assert.equal(writes(f).length, 1);
  f.routes.existing = ['', 'bus-1'];
  await assert.rejects(tools.execute('get_track_outputs', { track_id: 'existing' }), /Ambiguous/);
});

test('pending and failed mutations preserve original error and never retry or run automatic readback', async () => {
  const cases: Array<[string, Row, string]> = [
    ['create_tracks', createArgs, 'CreateNewTracks'], ['delete_tracks', deleteArgs, 'DeleteTracks'],
    ['set_track_properties', { track_id: 'existing', height: 'THeight_Mini' }, 'SetTrackHeight'],
    ['set_track_outputs', { track_id: 'existing', signalpath_ids: ['bus-2'] }, 'SetTrackMainOutputAssignments'],
    ['clear_track_outputs', { track_id: 'existing' }, 'ClearTrackMainOutputAssignments'],
  ];
  for (const [tool, args, native] of cases) {
    const f = new Fixture(); let readsAtWrite = -1;
    const pending = new PtslCommandError('Waiting for user input', { command: native, outcome: 'waiting_for_user_input', header: { task_id: 'pending-1', status: 5 } });
    f.beforeRequest = command => { if (command === native) { readsAtWrite = f.reads; throw pending; } };
    await assert.rejects(new TrackTools(f).execute(tool, args), error => error === pending);
    assert.equal(writes(f).length, 1, tool); assert.equal(f.reads, readsAtWrite, tool);
    assert.equal(f.calls.at(-1)!.command, native);
  }
});

test('malformed track IDs and session switches cannot be reported as verified', async () => {
  const duplicate = new Fixture(); duplicate.rows.push(track('existing', 'Duplicate'));
  await assert.rejects(new TrackTools(duplicate).execute('get_track_outputs', { track_id: 'existing' }), /Duplicate track IDs/);
  assert.equal(duplicate.calls.length, 0);
  const f = new Fixture(); f.afterRequest = command => { if (command === 'SetTrackHeight') f.identityStable = false; };
  await assert.rejects(new TrackTools(f).execute('set_track_properties', { track_id: 'existing', height: 'THeight_Mini' }), /Session changed/);
  assert.equal(writes(f).length, 1);
});

test('batch output read returns per-track IDs and skips tracks without an output section', async () => {
  const f = new Fixture();
  f.rows.push({ ...track('folder', 'AMB'), type: 'TType_BasicFolder' }, { ...track('video', 'V1'), type: 'TType_Video' }, track('vca', 'VCA'), track('second', 'Second'));
  f.routes.second = [''];
  const result = await new TrackTools(f).execute('get_track_outputs', { track_ids: ['existing', 'folder', 'video', 'gone', 'vca', 'second'] });
  assert.deepEqual(result.tracks, [{ track_id: 'existing', track_name: 'Existing', signalpath_ids: ['bus-1'] }, { track_id: 'second', track_name: 'Second', signalpath_ids: [] }]);
  assert.deepEqual((result.skipped as Row[]).map(s => [s.track_id, s.reason]), [['folder', 'no_output_section'], ['video', 'no_output_section'], ['gone', 'not_found'], ['vca', 'read_failed']]);
  assert.match(String((result.skipped as Row[])[3]!.message), /CannotBeDone/);
  assert.deepEqual(f.calls.map(c => c.params.track_ids), [['existing'], ['vca'], ['second']]);
  assert.equal(result.verified, true);
  await assert.rejects(new TrackTools(f).execute('get_track_outputs', { track_id: 'existing', track_ids: ['existing'] }), /either track_id or track_ids/);
  const g = new Fixture(); g.rows.push(track('second', 'Second')); g.routes.second = ['bus-1'];
  g.afterRequest = () => { g.rows[1]!.name = 'Renamed'; };
  await assert.rejects(new TrackTools(g).execute('get_track_outputs', { track_ids: ['existing', 'second'] }), /changed while reading/);
});

test('inactive tracks are refused before sending unless temporary activation is requested', async () => {
  const inactive = () => { const f = new Fixture(); (f.rows[0]!.track_attributes as Row).is_inactive = 'TAState_SetExplicitly'; return f; };
  const f = inactive();
  await assert.rejects(new TrackTools(f).execute('set_track_outputs', { track_id: 'existing', signalpath_ids: ['bus-2'] }), /is inactive.*activate_temporarily:true/);
  await assert.rejects(new TrackTools(f).execute('clear_track_outputs', { track_id: 'existing' }), /is inactive/);
  assert.equal(f.calls.length, 0);
  await assert.rejects(new TrackTools(f).execute('get_track_outputs', { track_id: 'existing', activate_temporarily: true }), /activate_temporarily/);

  const g = inactive();
  const result = await new TrackTools(g).execute('set_track_outputs', { track_id: 'existing', signalpath_ids: ['bus-2'], activate_temporarily: true });
  assert.equal(result.verified, true); assert.equal(result.temporarily_activated, true); assert.equal(result.restored_inactive, true);
  assert.deepEqual(writes(g).map(c => [c.command, c.params.enabled]), [['SetTrackInactiveState', false], ['SetTrackMainOutputAssignments', undefined], ['SetTrackInactiveState', true]]);
  assert.deepEqual(g.routes.existing, ['bus-2']);
  assert.equal((g.rows[0]!.track_attributes as Row).is_inactive, 'TAState_SetExplicitly');

  // Output step fails after activation: no further writes, and the error says the track was left active.
  const h = inactive(); h.afterRequest = command => { if (command === 'SetTrackMainOutputAssignments') h.routes.existing = ['wrong']; };
  await assert.rejects(new TrackTools(h).execute('set_track_outputs', { track_id: 'existing', signalpath_ids: ['bus-2'], activate_temporarily: true }), /readback did not match.*left ACTIVE/);
  assert.deepEqual(writes(h).map(c => c.command), ['SetTrackInactiveState', 'SetTrackMainOutputAssignments']);

  // Activation that does not read back stops before any output change.
  const k = inactive(); k.ignored = true;
  await assert.rejects(new TrackTools(k).execute('set_track_outputs', { track_id: 'existing', signalpath_ids: ['bus-2'], activate_temporarily: true }), /activation readback/);
  assert.deepEqual(writes(k).map(c => c.command), ['SetTrackInactiveState']);
});

function folderRows(f: Fixture): void {
  f.rows = [{ ...track('F', 'AMB'), type: 'TType_RoutingFolder' }, { ...track('m1', 'AMB_1'), parent_folder_id: 'F', parent_folder_name: 'AMB' },
    { ...track('m2', 'AMB_2'), parent_folder_id: 'F', parent_folder_name: 'AMB' }, { ...track('b', 'Notes'), type: 'TType_BasicFolder' }, track('existing', 'Existing')];
  f.routes = { F: ['out-main'], m1: ['bus-amb'], m2: ['bus-amb'], existing: ['out-main'] };
}

test('output readback is re-read while it is stale, and fails only after the last read', async () => {
  const f = new Fixture(); let stale = 0;
  f.afterRequest = (command, _params, result) => {
    if (command === 'SetTrackMainOutputAssignments') stale = 2;
    else if (command === 'GetTrackMainOutputAssignments' && stale > 0) { stale--; result.signalpath_ids = ['bus-1']; }
  };
  const result = await new TrackTools(f).execute('set_track_outputs', { track_id: 'existing', signalpath_ids: ['bus-2'] });
  assert.equal(result.verified, true); assert.equal(result.readback_attempts, 3); assert.deepEqual(f.sleeps, [800, 800]);
  const g = new Fixture(); g.ignored = true;
  await assert.rejects(new TrackTools(g).execute('set_track_outputs', { track_id: 'existing', signalpath_ids: ['bus-2'] }), /after 5 reads over 3\.2 s \(now \["bus-1"\]\)/);
  assert.equal(writes(g).length, 1);
});

test('signal paths report names and used IDs side by side and infer folder buses', async () => {
  const f = new Fixture(); folderRows(f);
  const result = await new TrackTools(f).execute('get_signal_paths', {});
  assert.deepEqual(result.names, { bus: ['DX Bus', 'AMB Bus'], output: ['Main 7.1.2'], physical_out: [] });
  assert.match(String((result.name_errors as Row).renderer), /Renderer inactive/);
  assert.deepEqual(result.in_use, [
    { signalpath_id: 'out-main', track_count: 2, tracks: [{ track_id: 'F', track_name: 'AMB' }, { track_id: 'existing', track_name: 'Existing' }], likely_folder_input: null },
    { signalpath_id: 'bus-amb', track_count: 2, tracks: [{ track_id: 'm1', track_name: 'AMB_1' }, { track_id: 'm2', track_name: 'AMB_2' }], likely_folder_input: { track_id: 'F', track_name: 'AMB' } }]);
  assert.ok(f.calls.every(c => !(c.command === 'GetTrackMainOutputAssignments' && (c.params.track_ids as string[])[0] === 'b')));
  assert.equal(writes(f).length, 0);
});

test('create reports default outputs and warns when they land on another folder bus', async () => {
  const f = new Fixture(); folderRows(f);
  f.afterRequest = (command, _params, result) => { if (command === 'CreateNewTracks') for (const id of result.created_track_ids as string[]) f.routes[id] = ['bus-amb']; };
  const result = await new TrackTools(f).execute('create_tracks', { ...createArgs, count: 1, type: 'TType_RoutingFolder', format: 'TFormat_7_1_2' });
  assert.equal(result.verified, true);
  assert.deepEqual(result.default_outputs, [{ track_id: 'created-0', track_name: 'New', signalpath_ids: ['bus-amb'] }]);
  assert.equal((result.routing_warnings as string[]).length, 1);
  assert.match((result.routing_warnings as string[])[0]!, /"New" outputs to bus-amb.*routing folder "AMB".*feedback loop.*set_track_outputs/);
  assert.match(String(result.routing_note), /not routed to its bus/);
  // Plain tracks on the main output get no warning; a failing read never undoes a verified create.
  const g = new Fixture(); const plain = await new TrackTools(g).execute('create_tracks', createArgs);
  assert.equal(plain.routing_warnings, undefined); assert.equal((plain.default_outputs as Row[]).length, 2);
  assert.deepEqual(g.calls.filter(c => c.command === 'GetTrackMainOutputAssignments').map(c => c.params.track_ids), [['created-0'], ['created-1']]);
  const h = new Fixture(); h.afterRequest = (command, _params, result) => { if (command === 'CreateNewTracks') delete h.routes[(result.created_track_ids as string[])[0]!]; };
  const failed = await new TrackTools(h).execute('create_tracks', createArgs);
  assert.equal(failed.verified, true); assert.equal(failed.default_outputs, null); assert.match(String(failed.routing_note), /could not be read/);
});

test('create accepts the None format and timebase a basic folder reads back with', async () => {
  // Pro Tools 26.11.2 实机：基础文件夹读回 TFormat_None / TTimebase_None，与请求值无关。
  const asHostReports = (f: Fixture) => {
    f.afterRequest = command => {
      if (command !== 'CreateNewTracks') return;
      for (const row of f.rows) if (String(row.id).startsWith('created-')) { row.format = 'TFormat_None'; row.timebase = 'TTimebase_None'; }
    };
  };
  const folder = new Fixture(); asHostReports(folder);
  const result = await new TrackTools(folder).execute('create_tracks', { ...createArgs, count: 1, type: 'TType_BasicFolder', insertion_point_position: 'TIPoint_Last' });
  assert.equal(result.verified, true);
  assert.equal((result.created_tracks as Row[])[0]!.type, 'TType_BasicFolder');
  // 音频轨读回 None 仍然算不符。
  const audio = new Fixture(); asHostReports(audio);
  await assert.rejects(new TrackTools(audio).execute('create_tracks', { ...createArgs, count: 1 }), /readback did not match/);
});
