import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Explicit live integration check. Mutates only one uniquely named, empty track.
// It does not save, play, record, import media, or edit existing tracks/clips.
const expectedPath = process.argv[2];
if (!expectedPath?.startsWith('/') || !expectedPath.endsWith('.ptx') || process.argv[3] !== '--temporary-track') {
  throw new Error('Usage: tsx scripts/live/verify-tracks.ts /absolute/path/to/working.ptx --temporary-track');
}
type Row = Record<string, unknown>;
const client = new Client({ name: 'protools-mcp-control-track-verification', version: '0.3.0' });
const transport = new StdioClientTransport({ command: process.execPath,
  args: [fileURLToPath(new URL('../../dist/src/index.js', import.meta.url))],
  env: { PT_MCP_PERMISSIONS: 'navigation,tracks,mix,routing', PT_MCP_EXPECTED_SESSION_PATH: expectedPath }, stderr: 'inherit' });
const guard = { expected_session_path: expectedPath };
const prefix = `__MCP_TEST_${Date.now()}`;
const report: Row = { observed_at: new Date().toISOString(), expected_session_path: expectedPath, prefix };
const steps: Row[] = []; report.steps = steps;
let baseline: { tracks: Row[]; markers: Row[]; timeline: Row; edit: Row } | undefined;
let ownedId: string | undefined;
let createAttempted = false;
let uncertainMutation = false;
function saveReport(): void {
  const directory = new URL('../../.local/', import.meta.url);
  mkdirSync(directory, { recursive: true });
  const temporary = new URL('track-verification.json.tmp', directory);
  writeFileSync(temporary, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, new URL('track-verification.json', directory));
}

async function call(name: string, args: Row = {}): Promise<Row> {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) {
    const error = result.structuredContent as Row | undefined;
    if (['pending', 'waiting_for_user_input', 'unknown'].includes(String(error?.outcome))) uncertainMutation = true;
    throw new Error(`${name}: ${JSON.stringify(error ?? result.content)}`);
  }
  assert.ok(result.structuredContent); return result.structuredContent as Row;
}
async function verified(name: string, args: Row): Promise<Row> {
  const result = await call(name, { ...guard, ...args });
  assert.equal(result.verified, true); steps.push({ tool: name, args, result }); saveReport(); return result;
}
async function command(name: string, params: Row = {}, write = false): Promise<Row> {
  const result = await call('execute_command', { command: name, params, ...(write ? guard : {}) });
  steps.push({ command: name, result });
  saveReport();
  return ((result.response as Row).body ?? {}) as Row;
}
async function rows(tool: string, key: string): Promise<Row[]> {
  const result = await call(tool, { limit: 500 });
  assert.equal(result.complete, true); assert.equal(result.has_more, false, 'Refuse an incomplete baseline');
  assert.ok(Array.isArray(result[key])); return result[key] as Row[];
}
async function snapshot() {
  return { tracks: await rows('get_track_list', 'tracks'), markers: await rows('get_markers', 'markers'),
    timeline: await command('GetTimelineSelection', { location_type: 'TLType_Samples' }),
    edit: await command('GetEditSelection', { location_type: 'TLType_Samples' }) };
}
function attributes(track: Row): Row { return track.track_attributes as Row; }
function selected(track: Row): boolean {
  return ['TAState_SetExplicitly', 'TAState_SetExplicitlyAndImplicitly'].includes(String(attributes(track).is_selected));
}
async function freshOwned(): Promise<Row> {
  const current = await rows('get_track_list', 'tracks');
  const candidates = current.filter(t => typeof t.name === 'string' && t.name.startsWith(prefix) && !baseline?.tracks.some(b => b.id === t.id));
  assert.equal(candidates.length, 1, 'Owned track identity must be unambiguous');
  const owned = candidates[0]!;
  if (ownedId) assert.equal(owned.id, ownedId);
  assert.equal(owned.parent_folder_id, '');
  assert.equal(attributes(owned).contains_clips, false, 'Never delete a track that acquired clips');
  assert.equal(attributes(owned).contains_automation, false, 'Never delete a track that acquired automation');
  ownedId = String(owned.id); return owned;
}
async function restoreSelection() {
  assert.ok(baseline);
  const current = await rows('get_track_list', 'tracks');
  const wanted = baseline.tracks.filter(selected).map(t => t.name);
  const present = current.filter(selected).map(t => t.name);
  if (!isDeepStrictEqual(wanted, present)) {
    assert.equal(new Set(current.map(t => t.name)).size, current.length, 'Cannot restore selection with duplicate names');
    if (wanted.length) await verified('select_tracks', { track_ids: baseline.tracks.filter(selected).map(t => t.id), mode: 'replace' });
    else if (present.length) await verified('select_tracks', { track_ids: current.filter(selected).map(t => t.id), mode: 'subtract' });
  }
  const timeline = await command('GetTimelineSelection', { location_type: 'TLType_Samples' });
  if (!isDeepStrictEqual(timeline, baseline.timeline)) {
    const p = baseline.timeline;
    await command('SetTimelineSelection', { ...p, location_type: 'TLType_Samples',
      pre_roll_enabled: p.pre_roll_enabled ? 'TBool_True' : 'TBool_False',
      post_roll_enabled: p.post_roll_enabled ? 'TBool_True' : 'TBool_False',
      propagate_to_satellites: 'TBool_False' }, true);
  }
}
try {
  await client.connect(transport);
  assert.equal(((await call('get_session_info')).session as Row).path, expectedPath);
  const state = await call('get_transport_state');
  assert.equal(state.state, 'TState_TransportStopped');
  assert.equal(state.record_armed, false);
  const editOptions = await command('GetEditModeOptions');
  assert.equal((editOptions.edit_mode_options as Row).link_timeline_and_edit_selection, true,
    'This check requires linked timeline/edit selections so the original selection can be restored exactly');
  baseline = await snapshot(); report.baseline = baseline;
  saveReport();
  assert.ok(baseline.tracks.every(t => attributes(t).is_record_enabled === false));
  assert.ok(!baseline.tracks.some(t => String(t.name).startsWith(prefix)));
  createAttempted = true;
  await verified('create_tracks', { count: 1, name: prefix, format: 'TFormat_Mono', type: 'TType_Audio', timebase: 'TTimebase_Samples' });
  const created = await freshOwned(); report.created = created;
  assert.equal((await rows('get_track_list', 'tracks')).length, baseline.tracks.length + 1);
  report.renamed = await call('rename_track', { ...guard, track_id: ownedId, new_name: `${prefix}_renamed` });
  await freshOwned();
  await verified('set_track_properties', { track_id: ownedId, height: 'THeight_Small' });
  assert.equal((await freshOwned()).height, 'THeight_Small');
  for (const timebase of ['TTimebase_Ticks', 'TTimebase_Samples']) {
    await verified('set_track_properties', { track_id: ownedId, timebase });
    assert.equal((await freshOwned()).timebase, timebase);
  }
  // Solo tests are isolated to the empty track and require no existing solos.
  assert.ok(baseline.tracks.every(t => attributes(t).is_soloed === false));
  for (const state of ['mute', 'hidden', 'inactive', 'solo', 'solo_safe']) {
    for (const enabled of [true, false]) {
      const result = await call('set_track_state', { ...guard, track_id: ownedId, state, enabled });
      assert.equal(result.verified, true); steps.push({ tool: 'set_track_state', state, enabled, result });
      saveReport();
    }
  }
  const palette = await command('GetColorPalette', { color_palette_target: 'CPTarget_Tracks' });
  assert.ok(Array.isArray(palette.color_list) && palette.color_list.length > 1);
  await freshOwned();
  await verified('set_track_properties', { track_id: ownedId, color_index: 1 });
  const colored = await freshOwned(); report.color = colored.color;
  // Live PTSL color_index is one-based; the returned array is zero-based.
  assert.equal(colored.color, (palette.color_list as string[])[0]);
  const initialRoute = await call('get_track_outputs', { track_id: ownedId });
  assert.ok(Array.isArray(initialRoute.signalpath_ids));
  if (initialRoute.signalpath_ids.length && initialRoute.signalpath_ids.every(id => typeof id === 'string' && id.length > 0)) {
    await verified('clear_track_outputs', { track_id: ownedId });
    const cleared = await call('get_track_outputs', { track_id: ownedId });
    // This host returns one empty string for an unassigned single track.
    assert.ok(isDeepStrictEqual(cleared.signalpath_ids, []) || isDeepStrictEqual(cleared.signalpath_ids, ['']));
    await verified('set_track_outputs', { track_id: ownedId, signalpath_ids: initialRoute.signalpath_ids });
    assert.deepEqual(await call('get_track_outputs', { track_id: ownedId }), initialRoute);
    report.routing_verified = true;
  } else report.routing_skipped = 'Temporary track has no initial output; no global signal path was created.';
  await verified('select_tracks', { track_ids: [ownedId], mode: 'replace' });
  const range = baseline.timeline;
  await verified('set_timeline_range', { start_sample: (BigInt(String(range.in_time)) + 1n).toString(), end_sample: (BigInt(String(range.out_time)) + 1n).toString() });
  await verified('set_timeline_range', { start_sample: range.in_time, end_sample: range.out_time, play_start_sample: range.play_start_marker_time });
  report.operations_verified = true;
} catch (error) {
  report.error = String(error); process.exitCode = 1;
} finally {
  try {
    if (baseline && createAttempted) {
      assert.equal(uncertainMutation, false, 'Uncertain task outcome: inspect the host before manual cleanup; no cleanup mutations sent');
      assert.equal(((await call('get_session_info')).session as Row).path, expectedPath);
      const current = await rows('get_track_list', 'tracks');
      if (current.some(t => String(t.name).startsWith(prefix) && !baseline!.tracks.some(b => b.id === t.id))) {
        const owned = await freshOwned();
        report.deleted = await verified('delete_tracks', { track_ids: [ownedId], expected_track_names: [owned.name],
          keep_folder_members: true, keep_alternate_playlists: false, coalesce_automation: false });
      }
      await restoreSelection();
      const after = await snapshot(); report.after = after;
      assert.deepEqual(after, baseline, 'Original tracks, markers, sample timeline and edit selection must match exactly');
      report.original_state_restored = true;
    }
  } catch (error) { report.cleanup_error = String(error); process.exitCode = 1; }
  saveReport();
  console.log(JSON.stringify({ operations_verified: report.operations_verified ?? false, original_state_restored: report.original_state_restored ?? false,
    error: report.error, cleanup_error: report.cleanup_error, routing_verified: report.routing_verified ?? false }));
  await client.close(); await transport.close();
}
