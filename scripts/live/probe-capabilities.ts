import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PtslCatalog } from '../../src/catalog.js';
import { commandPolicy } from '../../src/policy.js';

// Deliberate, reviewed allowlist. Never derive executable queries from a Get*
// prefix or probe all advertised commands. No tasks, batches, or subscriptions.
const noBodyQueries = [
  'HostReadyCheck', 'GetPTSLVersion',
  'GetSessionAudioFormat', 'GetSessionSampleRate', 'GetSessionBitDepth', 'GetSessionInterleavedState',
  'GetSessionTimeCodeRate', 'GetSessionFeetFramesRate', 'GetSessionAudioRatePullSettings',
  'GetSessionVideoRatePullSettings', 'GetSessionName', 'GetSessionPath', 'GetSessionStartTime',
  'GetSessionLength', 'GetSessionIDs', 'GetSessionSystemDelayInfo',
  'GetPlaybackMode', 'GetRecordMode', 'GetTransportArmed', 'GetTransportState',
  'GetEditMode', 'GetEditTool', 'GetEditModeOptions', 'GetMainCounterFormat', 'GetSubCounterFormat',
  'GetMemoryLocationsManageMode', 'GetMonitorOutputPath', 'GetRendererOutSignalPath',
] as const;
const root = fileURLToPath(new URL('../../', import.meta.url));
const catalogPath = fileURLToPath(new URL('../../.local/ptsl-descriptor.json', import.meta.url));
const reportPath = fileURLToPath(new URL('../../.local/capability-probe.json', import.meta.url));
const catalog = PtslCatalog.load(catalogPath);
type Row = Record<string, unknown>;
const candidates: { command: string; params: Row; requireNoBodySchema: boolean }[] = [
  ...noBodyQueries.map(command => ({ command, params: {}, requireNoBodySchema: true })),
  { command: 'GetTrackList', params: { pagination_request: { limit: 3, offset: 0 } }, requireNoBodySchema: false },
  { command: 'GetClipList', params: { pagination_request: { limit: 3, offset: 0 } }, requireNoBodySchema: false },
];
for (const candidate of candidates) {
  if (commandPolicy(candidate.command).permission !== 'read') {
    throw new Error(`Probe policy changed: ${candidate.command} is not explicitly read-only; no server started.`);
  }
}
const results: Row[] = [];
const report: Row = {
  started_at: new Date().toISOString(), completed: false,
  mode: 'explicit-query-only', transport: 'MCP stdio → PTSL gRPC',
  source: catalog.source, catalog_commands: catalog.search('', 1).total,
  mutation_commands_sent: 0, semantic_verification_performed: false,
  evidence_note: 'Accepted means the API returned completion for these exact query parameters on this host. It does not verify every field semantically or prove other commands work.',
  results,
};
mkdirSync(new URL('../../.local/', import.meta.url), { recursive: true });
function saveReport(): void {
  const temporary = reportPath + '.tmp';
  writeFileSync(temporary, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, reportPath);
}
saveReport();
const client = new Client({ name: 'protools-mcp-control-readonly-capability-probe', version: '0.1.0' });
// Launch the already-built server directly, bypassing .env.local so no write
// permission or SDK override from interactive usage can bleed into this probe.
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('../../dist/src/index.js', import.meta.url))],
  cwd: root,
  env: {
    PATH: process.env.PATH ?? '', PT_MCP_PERMISSIONS: '', PTSL_SERVER_ADDRESS: '127.0.0.1:31416',
    PTSL_TIMEOUT_MS: '10000', PTSL_CATALOG_PATH: catalogPath,
  },
  stderr: 'pipe',
});
transport.stderr?.on('data', (chunk: Buffer) => process.stderr.write(chunk));
try {
  await client.connect(transport);
  const status = await client.callTool({ name: 'get_server_status', arguments: {} });
  const permissions = (status.structuredContent as Row | undefined)?.permissions;
  if (status.isError || !Array.isArray(permissions) || permissions.length) {
    throw new Error('Probe server did not confirm empty mutation permissions.');
  }
  report.server_status = status.structuredContent;
  for (const candidate of candidates) {
    const started = Date.now();
    let params: Row;
    try {
      const definition = catalog.getCommand(candidate.command);
      if (candidate.requireNoBodySchema && definition.requestType) {
        throw new Error('No-body probe skipped because this installed schema now declares a request message.');
      }
      params = catalog.validateRequest(candidate.command, candidate.params);
    } catch (error) {
      results.push({ command: candidate.command, status: 'skipped', error: error instanceof Error ? error.message : String(error), api_response_accepted: false, semantic_verified: false });
      console.log(`SKIPPED ${candidate.command}`);
      saveReport();
      continue;
    }
    try {
      const result = await client.callTool({ name: 'execute_command', arguments: { command: candidate.command, params } });
      const accepted = !result.isError;
      results.push({ command: candidate.command, params, status: accepted ? 'accepted' : 'unavailable-or-rejected',
        api_response_accepted: accepted, semantic_verified: false, elapsed_ms: Date.now() - started,
        result: result.structuredContent ?? result.content });
      console.log(`${accepted ? 'ACCEPTED' : 'UNAVAILABLE'} ${candidate.command}`);
    } catch (error) {
      results.push({ command: candidate.command, params, status: 'transport-error', api_response_accepted: false,
        semantic_verified: false, elapsed_ms: Date.now() - started, error: error instanceof Error ? error.message : String(error) });
      console.log(`TRANSPORT_ERROR ${candidate.command}`);
    }
    saveReport();
  }
  report.completed = true;
  report.completed_at = new Date().toISOString();
  report.summary = {
    candidates: candidates.length,
    accepted: results.filter(result => result.status === 'accepted').length,
    unavailable_or_rejected: results.filter(result => result.status === 'unavailable-or-rejected').length,
    skipped: results.filter(result => result.status === 'skipped').length,
    transport_errors: results.filter(result => result.status === 'transport-error').length,
  };
  saveReport();
  console.log(JSON.stringify({ report: reportPath, summary: report.summary }));
} finally {
  await client.close();
  await transport.close();
}
