import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer, toolDefinitions } from '../src/server.js';
import { offlineToolDefinitions } from '../src/offline/index.js';
import { loadConfig } from '../src/config.js';
import { PtslCommandError } from '../src/ptsl.js';

test('MCP advertises state-changing tools honestly and validates input before dispatch', async () => {
  const calls: string[] = [];
  const server = createServer({ execute: async name => { calls.push(name); return { verified: true }; } }, loadConfig({}));
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    const tools = (await client.listTools()).tools;
    assert.equal(tools.length, toolDefinitions.length + offlineToolDefinitions.length + 2);
    const instructions = client.getInstructions() ?? '';
    assert.match(instructions, /Move to New Folder/);
    assert.match(instructions, /Esc means Cancel/);
    assert.match(instructions, /docs\/ui-workflows\.md/);
    assert.match(instructions, /skills\/protools-control\/SKILL\.md/);
    const guide = ((await client.callTool({ name: 'get_server_status', arguments: {} })).structuredContent as { usage_guide: { skill: string; path: string | null } }).usage_guide;
    assert.equal(guide.skill, 'protools-control');
    assert.match(guide.path ?? '', /\/skills\/protools-control\/SKILL\.md$/);
    const reads = new Set(['list_commands', 'describe_command', 'convert_time', 'parse_edl', 'compare_edl', 'read_transcripts', 'read_waveform_cache', 'inspect_session_file', 'compare_session_files', 'list_session_backups', 'ui_get_state', 'hui_get_state', ...tools.filter(t => t.name.startsWith('get_')).map(t => t.name)]);
    assert.ok(tools.filter(t => reads.has(t.name)).every(t => t.annotations?.readOnlyHint));
    assert.ok(tools.filter(t => !reads.has(t.name)).every(t => t.annotations?.readOnlyHint === false));
    assert.equal(tools.find(t => t.name === 'execute_command')?.annotations?.destructiveHint, true);
    assert.equal(tools.find(t => t.name === 'delete_marker')?.annotations?.destructiveHint, true);
    // 缺省的工程路径现在由服务按安全档位裁决（见 test/security.test.ts）；格式不对的路径仍在分发前被拒。
    const bad = await client.callTool({ name: 'create_marker', arguments: { expected_session_path: '', number: 1, name: 'Test', start_time: '01:00:00:00' } });
    assert.equal(bad.isError, true);
    assert.deepEqual(calls, []);
    const oversized = await client.callTool({ name: 'get_track_list', arguments: { limit: 100000 } });
    assert.equal(oversized.isError, true);
    const extra = await client.callTool({ name: 'get_session_info', arguments: { save: true } });
    assert.equal(extra.isError, true);
    for (const [name, args] of [
      ['set_track_state', { expected_session_path: '/test.ptx', track_id: 'id', state: 'invented', enabled: true }],
      ['rename_track', { expected_session_path: '/test.ptx', track_id: 'id', new_name: '' }],
      ['convert_time', { location: '0', from_type: 'sample', to_type: 'timecode' }],
      ['get_task_status', { task_id: '' }],
      ['create_marker', { expected_session_path: '/test.ptx', number: 1, name: 'Test', start_time: '01:00:00:00', comments: 'x'.repeat(1000) }],
    ] as const) assert.equal((await client.callTool({ name, arguments: args })).isError, true);
    assert.deepEqual(calls, []);
    await client.callTool({ name: 'get_session_info', arguments: {} });
    assert.deepEqual(calls, ['get_session_info']);
  } finally { await client.close(); await server.close(); }
});

test('MCP preserves pending task handles in structured errors without claiming completion', async () => {
  const server = createServer({ execute: async () => { throw new PtslCommandError('Still running', {
    command: 'CreateNewTracks', outcome: 'pending', header: { task_id: 'pending-42', status: 2, progress: 25 },
    body: { created_track_ids: ['possible-id'] },
  }); } }, loadConfig({}));
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a); await client.connect(b);
  try {
    const result = await client.callTool({ name: 'execute_command', arguments: { command: 'CreateNewTracks' } });
    const details = result.structuredContent as Record<string, unknown>;
    assert.equal(result.isError, true);
    assert.equal(details.task_id, 'pending-42');
    assert.equal(details.outcome, 'pending');
    assert.equal(details.verified, false);
    assert.deepEqual(details.body, { created_track_ids: ['possible-id'] });
  } finally { await client.close(); await server.close(); }
});

test('MCP reports service failures as errors, never as successful text', async () => {
  const server = createServer({ execute: async () => { throw new Error('Session changed; operation refused'); } }, loadConfig({}));
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a); await client.connect(b);
  try {
    const result = await client.callTool({ name: 'get_session_info' });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /Session changed/);
  } finally { await client.close(); await server.close(); }
});

test('configuration fails closed on permissions typos and malformed values', () => {
  assert.deepEqual(loadConfig({}).permissions, []);
  assert.throws(() => loadConfig({ PT_MCP_PERMISSIONS: 'all' }));
  assert.throws(() => loadConfig({ PT_MCP_PERMISSIONS: 'markers,typo' }));
  assert.throws(() => loadConfig({ PTSL_TIMEOUT_MS: '0' }));
  assert.throws(() => loadConfig({ PTSL_VERSION: '2026.99.0' }));
  assert.throws(() => loadConfig({ PT_MCP_EXPECTED_SESSION_PATH: 'relative.ptx' }));
  assert.throws(() => loadConfig({ PTSL_CATALOG_PATH: 'relative.json' }));
  assert.deepEqual(loadConfig({ PT_MCP_PERMISSIONS: 'mix,editing,session,recording,advanced' }).permissions, ['mix', 'editing', 'session', 'recording', 'advanced']);
});

test('get_server_status reports the package version and current GUI limits', async () => {
  const { readFileSync } = await import('node:fs');
  const { SERVER_VERSION } = await import('../src/version.js');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const plugin = JSON.parse(readFileSync(new URL('../packaging/agent-plugins/plugin.json', import.meta.url), 'utf8'));
  assert.equal(SERVER_VERSION, pkg.version);
  assert.equal(SERVER_VERSION, plugin.version);
  const server = createServer({ execute: async () => ({}) }, loadConfig({}));
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    assert.equal(client.getServerVersion()?.version, SERVER_VERSION);
    const status = (await client.callTool({ name: 'get_server_status', arguments: {} })).structuredContent as { version: string; limitations: string[] };
    assert.equal(status.version, SERVER_VERSION);
    assert.ok(status.limitations.some(text => text.includes('ui_*')));
    assert.ok(!status.limitations.some(text => /not implemented/.test(text)));
  } finally {
    await client.close();
    await server.close();
  }
});

test('the largest advertised HUI ramp passes the MCP element limit', async () => {
  const points = Array.from({ length: 2000 }, (_, ms) => ({ ms, value: ms }));
  const server = createServer({ execute: async (_name, args) => ({ count: (args.points as unknown[]).length }) }, loadConfig({}));
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a); await client.connect(b);
  try {
    const result = await client.callTool({ name: 'hui_write_fader_ramp', arguments: {
      expected_session_path: '/test.ptx', channel: 0, expected_strip_name: 'DX', while_stopped: true, points,
    } });
    assert.deepEqual(result.structuredContent, { count: 2000 });
  } finally { await client.close(); await server.close(); }
});

test('MCP cancellation drops a queued playback request before the host receives it', async () => {
  const { ProToolsService } = await import('../src/service.js');
  const path = '/Sessions/Queued.ptx';
  let release!: () => void, queued!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const accepted = new Promise<void>(resolve => { queued = resolve; });
  const commands: string[] = [];
  const service = new ProToolsService({
    close() {},
    async request(command) {
      commands.push(command);
      const bodies: Record<string, Record<string, unknown>> = {
        GetSessionName: { session_name: 'Queued' }, GetSessionPath: { session_path: path },
        GetTrackList: { track_list: [] }, GetTransportState: { current_setting: 'TState_TransportStopped' },
        GetTransportArmed: { is_transport_armed: false },
      };
      if (command === 'GetTrackList') await hold;
      return { header: {}, body: bodies[command] ?? {}, warnings: [] };
    },
  }, { permissions: ['transport'] });
  let cancelled!: () => void;
  const arrived = new Promise<void>(resolve => { cancelled = resolve; });
  const server = createServer({ execute(name, args, signal) {
    if (name === 'play') {
      signal?.addEventListener('abort', cancelled, { once: true });
      queued();
    }
    return service.execute(name, args, signal);
  } }, loadConfig({}));
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a); await client.connect(b);
  try {
    const reading = client.callTool({ name: 'get_track_list' });
    const controller = new AbortController();
    const write = client.callTool({ name: 'play', arguments: { expected_session_path: path } }, undefined, { signal: controller.signal });
    await accepted;
    controller.abort();
    await assert.rejects(write);
    await arrived;
    release();
    await reading;
    await client.callTool({ name: 'get_transport_state' }); // Serial queue drained.
    assert.equal(commands.includes('TogglePlayState'), false);
  } finally { release(); await client.close(); await server.close(); }
});
