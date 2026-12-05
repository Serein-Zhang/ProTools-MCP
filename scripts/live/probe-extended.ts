import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PtslCatalog } from '../../src/catalog.js';
import { commandPolicy } from '../../src/policy.js';

type Row = Record<string, unknown>;
const allowed = new Set([
  'GetTrackList', 'GetClipList', 'GetFileLocation', 'GetMediaFileInfo',
  'GetTimelineSelection', 'GetEditSelection', 'GetMemoryLocations',
  'GetTrackPlaylists', 'GetPlaylistElements', 'GetTrackMainOutputAssignments',
  'GetTrackControlInfo', 'GetTrackControlBreakpoints', 'GetDynamicProperties',
  'GetColorPalette', 'GetExportMixSourceList', 'GetTimeAsType',
  'SubtractLocations', 'AddLengthToLocation', 'SubtractPositions', 'AddLengthToPosition',
  'GetTaskStatus',
]);
const options = process.argv.slice(2);
if (options.some(option => option !== '--arithmetic-only')) throw new Error('Only --arithmetic-only is supported.');
const arithmeticOnly = options.includes('--arithmetic-only');
for (const command of allowed) {
  if (commandPolicy(command).permission !== 'read') throw new Error(`${command} is not explicitly read-only; refusing to start.`);
}
function row(value: unknown): Row | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
}
function rows(value: Row | undefined, ...keys: string[]): Row[] {
  for (const key of keys) if (Array.isArray(value?.[key])) return (value[key] as unknown[]).map(row).filter((entry): entry is Row => Boolean(entry));
  return [];
}
function text(value: unknown): string | undefined { return typeof value === 'string' && value ? value : undefined; }
const root = fileURLToPath(new URL('../../', import.meta.url));
const catalogPath = fileURLToPath(new URL('../../.local/ptsl-descriptor.json', import.meta.url));
const outputPath = fileURLToPath(new URL(arithmeticOnly ? '../../.local/capability-probe-time-arithmetic.json' : '../../.local/capability-probe-extended.json', import.meta.url));
const catalog = PtslCatalog.load(catalogPath);
let previous: Row | undefined;
try { previous = row(JSON.parse(readFileSync(new URL('../../.local/capability-probe.json', import.meta.url), 'utf8'))); } catch { /* Previous evidence is optional. */ }
const results: Row[] = [];
const report: Row = {
  started_at: new Date().toISOString(), completed: false, mode: 'explicit-query-only', arithmetic_only: arithmeticOnly, source: catalog.source,
  previous_probe_summary: previous?.summary ?? null, mutation_commands_sent: 0, semantic_verification_performed: false,
  evidence_note: 'Only these exact read requests were attempted. API acceptance does not prove semantic correctness or availability of mutation counterparts. Raw response shapes are preserved.',
  bounds: { track_discovery: 25, clip_discovery: 3, playlists: 3, elements: 3, file_locations: 3, memory_locations: 3, control_tracks: 1 },
  results,
};
mkdirSync(new URL('../../.local/', import.meta.url), { recursive: true });
function save(): void {
  const temporary = outputPath + '.tmp';
  writeFileSync(temporary, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, outputPath);
}
save();
const client = new Client({ name: 'protools-mcp-control-readonly-extended-probe', version: '0.1.0' });
const transport = new StdioClientTransport({
  command: process.execPath, args: [fileURLToPath(new URL('../../dist/src/index.js', import.meta.url))], cwd: root,
  env: { PATH: process.env.PATH ?? '', PT_MCP_PERMISSIONS: '', PTSL_SERVER_ADDRESS: '127.0.0.1:31416',
    PTSL_TIMEOUT_MS: '10000', PTSL_CATALOG_PATH: catalogPath }, stderr: 'pipe',
});
transport.stderr?.on('data', (chunk: Buffer) => process.stderr.write(chunk));
let sessionPath: string | undefined;
let lastTaskId: string | undefined;
function skip(command: string, reason: string): void {
  results.push({ command, status: 'skipped', reason, api_response_accepted: false, semantic_verified: false });
  console.log(`SKIPPED ${command}: ${reason}`);
  save();
}
async function query(command: string, params: Row, variant?: string): Promise<Row | undefined> {
  if (!allowed.has(command) || commandPolicy(command).permission !== 'read') throw new Error(`Unapproved probe command ${command}`);
  const started = Date.now();
  let normalized: Row;
  try { normalized = catalog.validateRequest(command, params); } catch (error) {
    skip(command, `Schema validation: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  try {
    const result = await client.callTool({ name: 'execute_command', arguments: {
      command, params: normalized, ...(sessionPath ? { expected_session_path: sessionPath } : {}),
    } });
    const structured = row(result.structuredContent);
    const response = row(structured?.response);
    const body = row(response?.body);
    const accepted = !result.isError;
    if (accepted) lastTaskId = text(row(response?.header)?.task_id);
    results.push({ command, variant, params: normalized, status: accepted ? 'accepted' : 'unavailable-or-rejected',
      elapsed_ms: Date.now() - started, api_response_accepted: accepted, semantic_verified: false,
      result: result.structuredContent ?? result.content });
    const currentPath = text(row(structured?.session_after)?.path);
    if (currentPath && !sessionPath) sessionPath = currentPath;
    const errorText = !accepted && Array.isArray(result.content) ? result.content.map(item => row(item)?.text ?? '').join(' ') : '';
    console.log(`${accepted ? 'ACCEPTED' : 'UNAVAILABLE'} ${command}${variant ? ` [${variant}]` : ''}${errorText ? `: ${errorText.slice(0, 500)}` : ''}`);
    save();
    return accepted ? body : undefined;
  } catch (error) {
    results.push({ command, variant, params: normalized, status: 'transport-error', api_response_accepted: false,
      semantic_verified: false, elapsed_ms: Date.now() - started, error: error instanceof Error ? error.message : String(error) });
    console.log(`TRANSPORT_ERROR ${command}`);
    save();
  }
}
const page3 = { limit: 3, offset: 0 };
try {
  await client.connect(transport);
  const status = await client.callTool({ name: 'get_server_status', arguments: {} });
  const permissions = row(status.structuredContent)?.permissions;
  if (status.isError || !Array.isArray(permissions) || permissions.length) throw new Error('Probe requires an empty mutation-permission list.');
  report.server_status = status.structuredContent;
  const timeline = await query('GetTimelineSelection', { location_type: 'TLType_Samples' });
  if (!arithmeticOnly) {
    const tracks = rows(await query('GetTrackList', { pagination_request: { limit: 25, offset: 0 } }), 'track_list', 'tracks');
    const clips = rows(await query('GetClipList', { pagination_request: page3 }), 'clip_list', 'clips');
    // Prefer a real audio track without automation to keep breakpoint reads small.
    const audioTracks = tracks.filter(track => /audio/i.test(String(track.type)) && text(track.id));
    const track = audioTracks.find(candidate => row(candidate.track_attributes)?.contains_automation === false) ?? audioTracks[0];
    const trackId = text(track?.id);
    report.selector_evidence = { audio_track: track ?? null, clip: clips[0] ?? null };
    await query('GetEditSelection', { location_type: 'TLType_Samples' });
    await query('GetMemoryLocations', { pagination_request: page3 });
    await query('GetFileLocation', { file_filters: ['FLTFilter_AllFiles'], pagination_request: page3 });
    const fileId = text(clips.find(clip => text(clip.file_id))?.file_id);
    if (fileId) await query('GetMediaFileInfo', { file_id: fileId });
    else skip('GetMediaFileInfo', 'No file ID was returned by the bounded live clip query.');

    if (trackId) {
      await query('GetTrackMainOutputAssignments', { track_ids: [trackId] });
      const playlists = rows(await query('GetTrackPlaylists', { track_id: trackId, pagination_request: page3 }), 'playlists', 'playlist_list');
      const playlist = playlists.find(candidate => candidate.is_target === true) ?? playlists[0];
      const playlistId = text(playlist?.playlist_id);
      if (playlistId) await query('GetPlaylistElements', { playlist_id: playlistId, time_format: 'TLType_Samples', pagination_request: page3 });
      else skip('GetPlaylistElements', 'No playlist ID was returned for the selected live audio track.');
      for (const control of ['TCType_Volume', 'TCType_Mute']) {
        const control_id = { section: 'TSId_MainOut', control_type: control };
        await query('GetTrackControlInfo', { track_ids: [trackId], control_id }, control);
        if (control === 'TCType_Volume') await query('GetTrackControlBreakpoints', { track_id: trackId, control_id }, control);
      }
    } else {
      for (const name of ['GetTrackMainOutputAssignments', 'GetTrackPlaylists', 'GetPlaylistElements', 'GetTrackControlInfo', 'GetTrackControlBreakpoints']) {
        skip(name, 'No audio-track ID was found in the bounded live discovery page.');
      }
    }
    for (const target of ['CPTarget_Tracks', 'CPTarget_Markers']) await query('GetColorPalette', { color_palette_target: target }, target);
    for (const property of ['DPType_CodecInfo', 'DPType_DolbyAtmosInfo']) await query('GetDynamicProperties', { property_type: property }, property);
    for (const type of ['EMSType_PhysicalOut', 'EMSType_Bus', 'EMSType_Renderer']) await query('GetExportMixSourceList', { type }, type);
  }

  const locationValue = text(timeline?.in_time);
  const location = { location: locationValue && /^-?\d+$/.test(locationValue) ? locationValue : '0', time_type: 'TLType_Samples' };
  // Pure arithmetic; the literal lengths are small and are not applied to any timeline selection.
  const sampleLength = { length: 1, time_type: 'BTType_Samples' };
  const position = { position: 0, time_type: 'BTType_Samples' };
  if (!arithmeticOnly) {
    await query('GetTimeAsType', { location, time_type: 'TLType_TimeCode' });
    await query('SubtractLocations', { first_location: location, second_location: location, desired_length_type: 'BTType_Samples' });
  }
  await query('AddLengthToLocation', { location, length: sampleLength });
  await query('SubtractPositions', { first_position: position, second_position: position });
  await query('AddLengthToPosition', { position, length: sampleLength });
  if (lastTaskId) await query('GetTaskStatus', { task_id: lastTaskId }, 'observed-live-task-id');
  else skip('GetTaskStatus', 'No valid task ID was returned by this connection.');

  const acceptedCommands = new Set(results.filter(result => result.status === 'accepted').map(result => result.command));
  report.completed = true;
  report.completed_at = new Date().toISOString();
  report.summary = {
    requests: results.filter(result => result.status !== 'skipped').length,
    accepted_responses: results.filter(result => result.status === 'accepted').length,
    accepted_unique_commands: acceptedCommands.size,
    unavailable_or_rejected: results.filter(result => result.status === 'unavailable-or-rejected').length,
    skipped: results.filter(result => result.status === 'skipped').length,
    transport_errors: results.filter(result => result.status === 'transport-error').length,
    accepted_commands: [...acceptedCommands],
  };
  save();
  console.log(JSON.stringify({ report: outputPath, summary: report.summary }));
} finally {
  await client.close();
  await transport.close();
}
