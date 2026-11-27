import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import assert from 'node:assert/strict';

// Always query-only, even if .env.local or the caller enables mutations.
const root = fileURLToPath(new URL('../', import.meta.url));
const client = new Client({ name: 'protools-mcp-control-readonly-smoke', version: '0.3.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('../dist/src/index.js', import.meta.url))],
  cwd: root,
  env: { PATH: process.env.PATH ?? '', PT_MCP_PERMISSIONS: '', PTSL_SERVER_ADDRESS: '127.0.0.1:31416', PTSL_CATALOG_PATH: fileURLToPath(new URL('../.local/ptsl-descriptor.json', import.meta.url)) },
  stderr: 'pipe',
});
transport.stderr?.on('data', (chunk: Buffer) => process.stderr.write(chunk));
const report: Record<string, unknown> = { observed_at: new Date().toISOString(), mode: 'read-only', transport: 'MCP stdio → PTSL gRPC',
  status: 'running', completed: false, passed: false };
const reportPath = new URL('../.local/live-smoke.json', import.meta.url);
function saveReport(): void {
  mkdirSync(new URL('../.local/', import.meta.url), { recursive: true });
  const temporary = new URL(`../.local/live-smoke.${process.pid}.${randomUUID()}.tmp`, import.meta.url);
  try {
    writeFileSync(temporary, JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    chmodSync(temporary, 0o600);
    renameSync(temporary, reportPath);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* Preserve the actual report error. */ }
    throw error;
  }
}
// Replace any previous success before the child starts. An interrupted run
// therefore leaves an explicit incomplete report instead of stale success.
saveReport();
let failed = false;
let firstError: unknown;
function recordFailure(error: unknown, stage: 'run' | 'client_close' | 'transport_close' | 'report_write'): void {
  if (!failed) firstError = error;
  failed = true;
  report.status = 'failed'; report.completed = false; report.passed = false;
  const message = error instanceof Error ? error.message : String(error);
  report.error ??= message;
  if (stage !== 'run') report[`${stage}_error`] = message;
}
try {
  await client.connect(transport);
  const listed = await client.listTools();
  report.tools = listed.tools.map(t => t.name);
  // A floor, not an exact count: later releases add tools but never drop the 0.3 set.
  assert.ok(listed.tools.length >= 43, `expected at least 43 tools, found ${listed.tools.length}`);
  for (const [name, args] of [
    ['get_server_status', {}], ['get_session_info', {}],
    ['get_capabilities', { query: 'track' }], ['get_editor_settings', {}], ['get_session_settings', {}], ['get_transport_modes', {}], ['get_edit_selection', {}],
    ['get_track_list', { limit: 3 }], ['get_clip_list', { limit: 3 }],
    ['convert_time', { location: '0', from_type: 'samples', to_type: 'timecode' }], ['get_timeline_clips', { limit: 3 }],
    ['get_markers', { limit: 3 }], ['get_timeline_selection', {}], ['get_transport_state', {}],
    ['list_commands', { query: 'Track', limit: 5 }], ['describe_command', { command: 'GetTrackList' }],
    ['execute_command', { command: 'GetTrackList', params: { pagination_request: { limit: 3, offset: 0 } } }],
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, `${name}: ${JSON.stringify(result.content)}`);
    report[name] = result.structuredContent ?? result.content;
    console.log(`PASS ${name}`);
  }
  const rejected = await client.callTool({ name: 'set_timeline_selection', arguments: { expected_session_path: '/not-the-open-session.ptx', start_time: '01:00:00:00' } });
  assert.equal(rejected.isError, true, 'Default read-only must reject navigation');
  report.write_denied = rejected.content;
  for (const [command, params] of [['EnableAPI', {}], ['SetTrackMuteState', {}], ['GetTrackList', { invented_field: true }]] as const) {
    const denied = await client.callTool({ name: 'execute_command', arguments: { command, params } });
    assert.equal(denied.isError, true, `${command} must be refused before dispatch`);
  }
  report.completed = true;
  report.passed = true;
  report.status = 'passed';
} catch (error) {
  recordFailure(error, 'run');
} finally {
  try { await client.close(); } catch (error) { recordFailure(error, 'client_close'); }
  try { await transport.close(); } catch (error) { recordFailure(error, 'transport_close'); }
  report.finished_at = new Date().toISOString();
  // Persist even when connect/list/call fails; retain the original exception
  // and existing nonzero exit behavior without printing new response data.
  try { saveReport(); } catch (error) { recordFailure(error, 'report_write'); }
}
if (failed) throw firstError;
console.log(`PASS mutation refused; report: ${fileURLToPath(reportPath)}`);
