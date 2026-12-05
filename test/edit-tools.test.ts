import test from 'node:test';
import assert from 'node:assert/strict';
import { EditTools, type EditContext } from '../src/tools/edit-tools.js';
import { PtslCommandError } from '../src/ptsl.js';
type Row = Record<string, unknown>;
function fixture() {
  const f = {
    tracks: [{ id: 't1', name: 'DX', type: 'TType_Audio', track_attributes: { is_selected: 'TAState_SetExplicitly', has_edit_selection: 'TAState_SetExplicitly' } },
      { id: 't2', name: 'FX', type: 'TType_Audio', track_attributes: { is_selected: 'TAState_None', has_edit_selection: 'TAState_None' } }] as Row[],
    clips: [{ clip_id: 'c1', clip_full_name: 'original', clip_root_name: 'original', file_id: 'file1' }] as Row[],
    selection: { in_time: '316511', out_time: '408009' },
    timeline: { play_start_marker_time: '0', in_time: '316511', out_time: '408009', pre_roll_start_time: '0', post_roll_stop_time: '500000', pre_roll_enabled: true, post_roll_enabled: false } as Row,
    calls: [] as { name: string; params: Row }[], ignore: false, fail: undefined as Error | undefined,
    hooks: undefined as ((name: string, params: Row) => void) | undefined,
  };
  const context: EditContext = {
    assertIdentity: async () => {}, requireStopped: async () => {},
    tracks: async () => structuredClone(f.tracks), clips: async () => structuredClone(f.clips),
    request: async (name, params = {}) => {
      f.calls.push({ name, params }); f.hooks?.(name, params);
      if (name === 'GetEditSelection') return { ...f.selection };
      if (name === 'GetTimelineSelection') return { ...f.timeline };
      if (f.fail) throw f.fail;
      if (!f.ignore) {
        if (name === 'SetTimelineSelection') for (const key of Object.keys(f.timeline)) f.timeline[key] = params[key] === 'TBool_True' ? true : params[key] === 'TBool_False' ? false : params[key];
        if (name === 'SelectTracksByName') for (const track of f.tracks) {
          const current = (track.track_attributes as Row).is_selected === 'TAState_SetExplicitly', target = (params.track_names as string[]).includes(String(track.name));
          const selected = params.selection_mode === 'SMode_Replace' ? target : params.selection_mode === 'SMode_Add' ? target || current : current && !target;
          (track.track_attributes as Row).is_selected = selected ? 'TAState_SetExplicitly' : 'TAState_None';
        }
        if (name === 'RenameTargetClip') Object.assign(f.clips.find(c => c.clip_full_name === params.clip_name)!, { clip_full_name: params.new_name, clip_root_name: params.new_name });
      }
      return {};
    },
  };
  return { f, context, tool: new EditTools(context) };
}
test('exact sample selection preserves roll/play fields and detects ignored writes', async () => {
  const { f, tool } = fixture();
  const r = await tool.execute('set_timeline_range', { start_sample: '316512', end_sample: '408010' });
  assert.equal(r.verified, true); assert.equal(f.timeline.play_start_marker_time, '0'); assert.equal(f.timeline.pre_roll_enabled, true);
  assert.equal((await tool.execute('set_timeline_range', { start_sample: '316512', end_sample: '408010' })).changed, false);
  f.ignore = true;
  await assert.rejects(tool.execute('set_timeline_range', { start_sample: '1', end_sample: '2' }), /readback mismatch/);
  assert.equal(f.calls.filter(c => c.name === 'SetTimelineSelection').length, 2);
});
test('sample range rejects fractional, unsafe and reversed values without writes', async () => {
  for (const [start_sample, end_sample] of [['1.5', '2'], ['9223372036854775808', '9223372036854775809'], ['5', '4']]) {
    const { f, tool } = fixture(); await assert.rejects(tool.execute('set_timeline_range', { start_sample, end_sample })); assert.equal(f.calls.length, 0);
  }
});
test('track selection is ID-bound and checks the explicit selected set', async () => {
  const { tool, f } = fixture();
  const r = await tool.execute('select_tracks', { track_ids: ['t2'], mode: 'replace' });
  assert.deepEqual(r.selected_track_ids, ['t2']);
  await assert.rejects(tool.execute('select_tracks', { track_ids: ['missing'], mode: 'replace' }), /Missing/);
  f.tracks[0]!.name = 'FX';
  await assert.rejects(tool.execute('select_tracks', { track_ids: ['t2'], mode: 'replace' }), /ambiguous/);
});
test('unknown selection attributes never become verified deselection or edit targets', async () => {
  for (const value of [0, undefined, 'TAState_Unknown']) {
    const { f, tool } = fixture();
    (f.tracks[0]!.track_attributes as Row).is_selected = value;
    await assert.rejects(tool.execute('select_tracks', { track_ids: ['t1'], mode: 'subtract' }), /Unknown track selection/);
    await assert.rejects(tool.execute('get_edit_selection', {}), /Unknown track selection/);
    assert.equal(f.calls.filter(c => c.name === 'SelectTracksByName').length, 0);
  }
});
test('clip rename resolves unique fresh name and never renames source files', async () => {
  const { f, tool } = fixture(); const r = await tool.execute('rename_clip', { clip_id: 'c1', expected_name: 'original', new_name: 'new' });
  assert.equal(r.verified, true);
  assert.deepEqual(f.calls.find(c => c.name === 'RenameTargetClip')?.params, { clip_name: 'original', new_name: 'new', rename_file: false });
  await assert.rejects(tool.execute('rename_clip', { clip_id: 'c1', expected_name: 'original', new_name: 'next' }), /changed/);
});
test('clip rename rejects ambiguous names, ignored changes and collateral metadata changes', async () => {
  for (const scenario of ['ambiguous', 'ignored', 'collateral']) {
    const { f, tool } = fixture();
    if (scenario === 'ambiguous') f.clips.push({ ...f.clips[0], clip_id: 'c2' });
    if (scenario === 'ignored') f.ignore = true;
    if (scenario === 'collateral') f.hooks = n => { if (n === 'RenameTargetClip') f.clips[0]!.file_id = 'other'; };
    await assert.rejects(tool.execute('rename_clip', { clip_id: 'c1', expected_name: 'original', new_name: 'new' }));
    assert.ok(f.calls.filter(c => c.name === 'RenameTargetClip').length <= 1);
  }
});
const expected = { in_sample: '316511', out_sample: '408009', track_ids: ['t1'] };
test('edits bind both sample range and edit-track IDs before any mutation', async () => {
  const { f, tool } = fixture();
  for (const expected_selection of [{ ...expected, in_sample: '316520' }, { ...expected, track_ids: ['t2'] }])
    await assert.rejects(tool.execute('edit_timeline', { action: 'clear', expected_selection }), /does not match/);
  assert.equal(f.calls.filter(c => c.name === 'Clear').length, 0);
  const result = await tool.execute('edit_timeline', { action: 'duplicate', expected_selection: expected });
  assert.equal(result.verified, false); assert.equal(result.command, 'DuplicateSelection');
});
test('repeat/fade parameters are explicit and cannot leak into other editing actions', async () => {
  const { f, tool } = fixture();
  await assert.rejects(tool.execute('edit_timeline', { action: 'repeat', expected_selection: expected }), /repeats/);
  await assert.rejects(tool.execute('edit_timeline', { action: 'clear', expected_selection: expected, repeats: 2 }), /only applies/);
  await assert.rejects(tool.execute('edit_timeline', { action: 'fades', expected_selection: expected, fade_preset_name: 'Default' }), /auto_adjust/);
  await tool.execute('edit_timeline', { action: 'repeat', expected_selection: expected, repeats: 2 });
  assert.deepEqual(f.calls.find(c => c.name === 'RepeatSelection')?.params, { num_repeats: 2 });
});
test('pending edits propagate their task handle and are never retried', async () => {
  const { f, tool } = fixture(); f.fail = new PtslCommandError('Pending', { command: 'ConsolidateClip', outcome: 'pending', header: { status: 2, task_id: 'a' } });
  await assert.rejects(tool.execute('edit_timeline', { action: 'consolidate', expected_selection: expected }), e => e === f.fail);
  assert.equal(f.calls.filter(c => c.name === 'ConsolidateClip').length, 1);
});
test('spot validates source IDs and destination audio track without claiming placement verification', async () => {
  const { f, tool } = fixture();
  await assert.rejects(tool.execute('spot_clips', { clip_ids: ['missing'], track_id: 't1', start_sample: '0' }), /source clip/);
  const r = await tool.execute('spot_clips', { clip_ids: ['c1'], track_id: 't1', start_sample: '316511' });
  assert.equal(r.verified, false);
  assert.deepEqual(f.calls.find(c => c.name === 'SpotClipsByID')?.params.dst_location_data, { location_type: 'SLType_Start', location: { location: '316511', time_type: 'TLType_Samples' } });
});

test('a moved range carries its roll lengths along, and host-placed roll boundaries are not a failure', async () => {
  const { f, tool } = fixture();
  // Pre-roll starts 5,040,058 samples before the range, as observed on a real session.
  f.timeline = { play_start_marker_time: '0', in_time: '12438189', out_time: '13052000', pre_roll_start_time: '7398131', post_roll_stop_time: '13084089', pre_roll_enabled: false, post_roll_enabled: false };
  await tool.execute('set_timeline_range', { start_sample: '48000', end_sample: '96000' });
  const sent = f.calls.find(c => c.name === 'SetTimelineSelection')!.params;
  // The old absolute pre-roll position (7,398,131) lies after the new start; the length is kept and clamped at zero.
  assert.deepEqual([sent.in_time, sent.out_time, sent.pre_roll_start_time, sent.post_roll_stop_time, sent.play_start_marker_time], ['48000', '96000', '0', '128089', '0']);
  const back = await tool.execute('set_timeline_range', { start_sample: '12438189', end_sample: '13052000' });
  assert.deepEqual([(back.selection as Row).pre_roll_start_time, (back.selection as Row).post_roll_stop_time, back.verified], ['12390189', '13084089', true]);
  // A host that repositions the roll boundaries still satisfied the request...
  f.hooks = (name, params) => { if (name === 'SetTimelineSelection') queueMicrotask(() => { f.timeline.pre_roll_start_time = '11'; }); void params; };
  const adjusted = await tool.execute('set_timeline_range', { start_sample: '200000', end_sample: '300000' });
  assert.deepEqual([adjusted.verified, adjusted.roll_positions_set_by_host, (adjusted.selection as Row).in_time], [true, true, '200000']);
  // ...but one that changes the range, play start or roll switches did not, and the error names the field.
  f.hooks = name => { if (name === 'SetTimelineSelection') queueMicrotask(() => { f.timeline.play_start_marker_time = '77'; }); };
  await assert.rejects(tool.execute('set_timeline_range', { start_sample: '400000', end_sample: '500000' }), /readback mismatch in play_start_marker_time \(wanted 0, host has 77\)/);
});
test('edits on tracks inside a closed folder are refused before sending; selecting them warns', async () => {
  const { f, tool } = fixture();
  f.tracks.push({ id: 'f1', name: 'DX_角色A', type: 'TType_RoutingFolder', track_attributes: { is_selected: 'TAState_None', has_edit_selection: 'TAState_None', is_open: false } });
  f.tracks[0]!.parent_folder_id = 'f1';
  await assert.rejects(tool.execute('edit_timeline', { action: 'paste', expected_selection: expected }),
    /Edit refused; nothing was sent\. "DX" is inside closed folder "DX_角色A" \(f1\).*set_track_state state:"open"/);
  assert.equal(f.calls.filter(c => c.name === 'Paste').length, 0);
  const selected = await tool.execute('select_tracks', { track_ids: ['t1'], mode: 'replace' });
  assert.deepEqual(selected.collapsed_folders, [{ track_id: 't1', track_name: 'DX', folder_id: 'f1', folder_name: 'DX_角色A' }]);
  assert.match(String(selected.collapsed_folder_warning), /edits will not apply/);
  // An open folder inside a closed one still hides the track.
  f.tracks.push({ id: 'f0', name: 'DIALOG', type: 'TType_BasicFolder', track_attributes: { is_selected: 'TAState_None', has_edit_selection: 'TAState_None', is_open: false } });
  Object.assign(f.tracks.find(t => t.id === 'f1')!, { parent_folder_id: 'f0' }); (f.tracks.find(t => t.id === 'f1')!.track_attributes as Row).is_open = true;
  await assert.rejects(tool.execute('edit_timeline', { action: 'clear', expected_selection: expected }), /closed folder "DIALOG" \(f0\)/);
  (f.tracks.find(t => t.id === 'f0')!.track_attributes as Row).is_open = true;
  await tool.execute('edit_timeline', { action: 'clear', expected_selection: expected });
  assert.equal(f.calls.filter(c => c.name === 'Clear').length, 1);
});
test('an edit that empties the edit selection is reported as failed, not success', async () => {
  const { f, tool } = fixture();
  f.hooks = name => { if (name === 'Paste') (f.tracks[0]!.track_attributes as Row).has_edit_selection = 'TAState_None'; };
  await assert.rejects(tool.execute('edit_timeline', { action: 'paste', expected_selection: expected }), /Paste was accepted, but the edit selection lost all its tracks \(before \["t1"\], after none\)/);
  assert.equal(f.calls.filter(c => c.name === 'Paste').length, 1);
});
test('paste reports layered editing and can clear the range first', async () => {
  const { f, tool, context } = fixture();
  let layered: unknown = true; const base = context.request;
  context.request = async (name, params) => name === 'GetEditModeOptions' ? { edit_mode_options: { layered_editing: layered } } : base(name, params);
  assert.match(String((await tool.execute('edit_timeline', { action: 'paste', expected_selection: expected })).layered_editing_note), /Layered editing is on.*clear_first:true/);
  layered = false;
  assert.equal((await tool.execute('edit_timeline', { action: 'paste', expected_selection: expected })).layered_editing_note, undefined);
  f.calls = [];
  const cleared = await tool.execute('edit_timeline', { action: 'paste', expected_selection: expected, clear_first: true });
  assert.equal(cleared.cleared_first, true);
  assert.deepEqual(f.calls.filter(c => ['Clear', 'Paste', 'GetEditModeOptions'].includes(c.name)).map(c => c.name), ['Clear', 'Paste']);
  await assert.rejects(tool.execute('edit_timeline', { action: 'cut', expected_selection: expected, clear_first: true }), /clear_first is a boolean for paste only/);
  f.calls = []; f.hooks = name => { if (name === 'Clear') f.selection.in_time = '316520'; };
  await assert.rejects(tool.execute('edit_timeline', { action: 'paste', expected_selection: expected, clear_first: true }), /Clear was done, but .*does not match.*Paste was not sent/);
  assert.equal(f.calls.filter(c => c.name === 'Paste').length, 0);
});
test('paste with clear_first accepts the selection collapsing to its start after Clear', async () => {
  // Pro Tools 26.11.1 实机：Clear 之后范围选区收成起点处的插入点。
  const { f, tool } = fixture();
  const original = { in_time: f.selection.in_time, out_time: f.selection.out_time };
  f.hooks = name => { if (name === 'Clear') f.selection.out_time = f.selection.in_time; };
  const pasted = await tool.execute('edit_timeline', { action: 'paste', expected_selection: expected, clear_first: true });
  assert.equal(pasted.cleared_first, true);
  assert.deepEqual(f.calls.filter(c => ['Clear', 'Paste'].includes(c.name)).map(c => c.name), ['Clear', 'Paste']);
  Object.assign(f.selection, original); f.calls = [];
  f.hooks = name => { if (name === 'Clear') f.selection.in_time = f.selection.out_time; };
  await assert.rejects(tool.execute('edit_timeline', { action: 'paste', expected_selection: expected, clear_first: true }), /Clear was done, but .*Paste was not sent/);
});
