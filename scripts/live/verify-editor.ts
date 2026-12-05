import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Explicit reversible editor-settings test; no audio edit, playback or save.
const expectedPath = process.argv[2];
if (!expectedPath?.startsWith('/') || !expectedPath.endsWith('.ptx') || process.argv[3] !== '--restore-settings') {
  throw new Error('Usage: tsx scripts/live/verify-editor.ts /absolute/path/to/working.ptx --restore-settings');
}
type Row = Record<string, unknown>;
const client = new Client({ name: 'protools-mcp-control-editor-verification', version: '0.2.0' });
const transport = new StdioClientTransport({ command: process.execPath,
  args: [fileURLToPath(new URL('../../dist/src/index.js', import.meta.url))],
  env: { PT_MCP_PERMISSIONS: 'navigation', PT_MCP_EXPECTED_SESSION_PATH: expectedPath }, stderr: 'inherit' });
const results: Row[] = [];
const report: Row = { observed_at: new Date().toISOString(), results };
async function call(name: string, args: Row = {}): Promise<Row> {
  const r = await client.callTool({ name, arguments: args });
  if (r.isError) throw new Error(JSON.stringify(r.structuredContent ?? r.content));
  return r.structuredContent as Row;
}
async function cmd(command: string, params: Row = {}, write = false): Promise<Row> {
  const r = await call('execute_command', { command, params, ...(write ? { expected_session_path: expectedPath } : {}) });
  return ((r.response as Row).body ?? {}) as Row;
}
async function snapshot() {
  const tracks = await call('get_track_list', { limit: 500 });
  const markers = await call('get_markers', { limit: 500 });
  assert.equal(tracks.has_more, false); assert.equal(tracks.complete, true);
  assert.equal(markers.has_more, false); assert.equal(markers.complete, true);
  return { tracks: tracks.tracks, markers: markers.markers,
    timeline: await cmd('GetTimelineSelection', { location_type: 'TLType_Samples' }),
    edit: await cmd('GetEditSelection', { location_type: 'TLType_Samples' }) };
}
try {
  await client.connect(transport);
  assert.equal((await call('get_transport_state')).state, 'TState_TransportStopped');
  const baseline = await snapshot(); report.baseline = baseline;
  const checks = [
    { get: 'GetEditMode', set: 'SetEditMode', field: 'current_setting', param: 'edit_mode', choices: ['EMode_Slip', 'EMode_GridAbsolute'] },
    { get: 'GetEditTool', set: 'SetEditTool', field: 'current_setting', param: 'edit_tool', choices: ['ETool_Selector', 'ETool_SmartTool'] },
    { get: 'GetMainCounterFormat', set: 'SetMainCounterFormat', field: 'current_type', param: 'location_type', choices: ['TLType_Samples', 'TLType_TimeCode'] },
    { get: 'GetSubCounterFormat', set: 'SetSubCounterFormat', field: 'current_type', param: 'location_type', choices: ['TLType_Samples', 'TLType_TimeCode'] },
  ];
  for (const check of checks) {
    const before = await cmd(check.get);
    const original = before[check.field]; assert.equal(typeof original, 'string');
    const target = check.choices.find(v => v !== original)!;
    let attempted = false;
    try {
      attempted = true;
      await cmd(check.set, { [check.param]: target }, true);
      const after = await cmd(check.get); assert.equal(after[check.field], target);
      results.push({ command: check.set, before, after, verified: true });
    } finally {
      if (attempted) {
        const current = await cmd(check.get);
        if (current[check.field] !== original) {
          assert.equal(current[check.field], target, 'Unexpected concurrent change; refuse to overwrite it');
          await cmd(check.set, { [check.param]: original }, true);
        }
        assert.deepEqual(await cmd(check.get), before, 'Editor setting restoration must be exact');
      }
    }
  }
  report.after = await snapshot(); assert.deepEqual(report.after, baseline);
  report.original_state_restored = true;
} catch (error) { report.error = String(error); process.exitCode = 1; }
finally {
  mkdirSync(new URL('../../.local/', import.meta.url), { recursive: true });
  writeFileSync(new URL('../../.local/editor-verification.json', import.meta.url), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ verified_settings: results.length, restored: report.original_state_restored ?? false, error: report.error }));
  await client.close(); await transport.close();
}
