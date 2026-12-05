import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Explicit opt-in integration check. Creates/edits/deletes only its own marker.
// Never saves, plays, records, changes clips, or changes mute/solo.
const expectedPath = process.argv[2];
if (!expectedPath?.startsWith('/') || !expectedPath.endsWith('.ptx') || process.argv[3] !== '--temporary-marker') {
  throw new Error('Usage: tsx scripts/live/verify-actions.ts /absolute/path/to/working.ptx --temporary-marker');
}
type Row = Record<string, unknown>;
const client = new Client({ name: 'protools-mcp-control-action-verification', version: '0.1.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('../../dist/src/index.js', import.meta.url))],
  env: { PT_MCP_PERMISSIONS: 'navigation,markers', PT_MCP_EXPECTED_SESSION_PATH: expectedPath },
  stderr: 'inherit',
});
async function call(name: string, args: Row = {}): Promise<Row> {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name}: ${JSON.stringify(result.content)}`);
  assert.ok(result.structuredContent);
  return result.structuredContent as Row;
}
async function rows(name: string, key: string): Promise<Row[]> {
  const result = await call(name, { limit: 500 });
  assert.equal(result.complete, true);
  assert.equal(result.has_more, false, 'Test refuses a partially read baseline');
  assert.ok(Array.isArray(result[key]));
  return result[key] as Row[];
}
async function sampleSelections(): Promise<{ timeline: Row; edit: Row }> {
  const read = async (command: string, keys: string[]): Promise<Row> => {
    const result = await call('execute_command', { command, params: { location_type: 'TLType_Samples' } });
    const body = (result.response as Row).body as Row;
    assert.ok(body && typeof body === 'object');
    for (const key of keys) assert.match(String(body[key]), /^-?\d+$/, `Missing or invalid sample position: ${command}.${key}`);
    return body;
  };
  return {
    timeline: await read('GetTimelineSelection', ['play_start_marker_time', 'in_time', 'out_time', 'pre_roll_start_time', 'post_roll_stop_time']),
    edit: await read('GetEditSelection', ['in_time', 'out_time']),
  };
}
const prefix = `__PROTOOLS_MCP_TEST_${Date.now()}`;
let number: number | undefined;
let baseline: { markers: Row[]; tracks: Row[]; timeline: Row; edit: Row } | undefined;
const report: Row = { observed_at: new Date().toISOString(), expected_session_path: expectedPath, marker_prefix: prefix, selection_unit: 'samples' };
try {
  await client.connect(transport);
  const info = await call('get_session_info');
  assert.equal((info.session as Row).path, expectedPath);
  assert.equal((await call('get_transport_state')).state, 'TState_TransportStopped');
  baseline = { markers: await rows('get_markers', 'markers'), tracks: await rows('get_track_list', 'tracks'), ...await sampleSelections() };
  report.baseline = baseline;
  const navigationSelection = (await call('get_timeline_selection')).selection as Row;
  number = 900;
  while (baseline.markers.some(m => m.number === number)) number++;
  assert.ok(number < 1000);
  const guard = { expected_session_path: expectedPath };
  // Navigation is tested at the current range, preserving its original play marker.
  // The service may set play-start to in-time: do not invoke it here unless identical.
  if (navigationSelection.play_start_marker_time === navigationSelection.in_time) {
    // TC display can round arbitrary sample positions. Test navigation only when
    // writing its displayed values round-trips to the exact original samples.
    let exact = true;
    for (const key of ['play_start_marker_time', 'in_time', 'out_time']) {
      const converted = await call('convert_time', { location: navigationSelection[key], from_type: 'timecode', to_type: 'samples' });
      exact &&= (converted.converted_location as Row).location === baseline.timeline[key];
    }
    if (exact) report.navigation = await call('set_timeline_selection', { ...guard, start_time: navigationSelection.in_time, end_time: navigationSelection.out_time });
    else report.navigation = 'Skipped: displayed timecode does not round-trip to the original sample positions.';
  } else report.navigation = 'Skipped: current play-start differs from selection start; original selection preserved.';
  report.created = await call('create_marker', { ...guard, number, name: prefix, start_time: info.start_time, comments: 'Temporary integration check. Removed by the same check.' });
  report.edited = await call('edit_marker', { ...guard, number, comments: 'Temporary integration check: edit readback.' });
  report.deleted = await call('delete_marker', { ...guard, number });
  const after = { markers: await rows('get_markers', 'markers'), tracks: await rows('get_track_list', 'tracks'), ...await sampleSelections() };
  report.after = after;
  assert.deepEqual(after, baseline, 'Markers, track states, sample timeline and edit selection must equal their baseline');
  report.original_state_restored = true;
  console.log('PASS temporary marker create/edit/delete; original markers, tracks and selection unchanged');
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
  throw error;
} finally {
  // Recover only the test marker identified by both number and unique name.
  // Never delete a pre-existing marker or repeat an unverified mutation.
  if (number !== undefined) {
    try {
      const current = await rows('get_markers', 'markers');
      const owned = current.find(m => m.number === number && m.name === prefix);
      if (owned) report.cleanup = await call('delete_marker', { expected_session_path: expectedPath, number });
      if (baseline) {
        const remaining = await rows('get_markers', 'markers');
        const selections = await sampleSelections(); report.final_selection = selections;
        report.markers_restored = isDeepStrictEqual(remaining, baseline.markers);
        report.timeline_selection_restored = isDeepStrictEqual(selections.timeline, baseline.timeline);
        report.edit_selection_restored = isDeepStrictEqual(selections.edit, baseline.edit);
        report.selection_restored = report.timeline_selection_restored && report.edit_selection_restored;
        assert.equal(report.markers_restored, true, 'Cleanup marker readback differs from baseline');
        assert.equal(report.selection_restored, true, 'Cleanup sample timeline or edit selection differs from baseline');
      }
    } catch (error) { report.cleanup_error = String(error); process.exitCode = 1; }
  }
  mkdirSync(new URL('../../.local/', import.meta.url), { recursive: true });
  writeFileSync(new URL('../../.local/action-verification.json', import.meta.url), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  await client.close(); await transport.close();
}
