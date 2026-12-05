import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PtslCatalog, type CatalogData, type CatalogField } from '../src/catalog.js';
import { ProToolsService, type Permission } from '../src/service.js';
import { PtslCommandError, type PtslGateway, type PtslResult } from '../src/ptsl.js';
import manifest from '../contract/ptsl-commands-26.11.1.json' with { type: 'json' };

type Row = Record<string, unknown>;
type Command = Parameters<PtslGateway['request']>[0];
type NativeCommand = { id: number; name: string; effect: string };
const sessionPath = '/Sessions/Integration.ptx';

async function fixtureDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'protools-workflow-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function fixtureSession(t: TestContext): Promise<string> {
  const file = join(await fixtureDirectory(t), 'Opened.ptx');
  await writeFile(file, 'mock session file');
  return file;
}

// An intentionally small portable schema fixture. This exercises real catalog
// validation in the service adapter without depending on the ignored SDK dump.
function catalog(): PtslCatalog {
  const location = { name: 'location_info', jsonName: 'locationInfo', type: 'message', typeName: 'fixture.Location' };
  const fields: Record<string, Array<Omit<CatalogField, 'number'>>> = {
    SaveSession: [], OpenSession: [{ name: 'session_path', jsonName: 'sessionPath', type: 'string' }], CreateSession: [{ name: 'session_name', type: 'string' }, { name: 'is_cloud_project', jsonName: 'isCloudProject', type: 'bool' }], CloseSession: [],
    ExportMix: [{ name: 'file_name', jsonName: 'fileName', type: 'string' }, location],
    BounceTrack: [{ name: 'file_name_prefix', jsonName: 'fileNamePrefix', type: 'string' }, location],
    ExportClipsAsFiles: [{ name: 'file_path', jsonName: 'filePath', type: 'string' }],
    ImportAudioToClipList: [{ name: 'file_list', type: 'string', repeated: true }],
    Import: [
      { name: 'import_type', jsonName: 'importType', type: 'enum', typeName: 'fixture.ImportType' },
      { name: 'audio_data', jsonName: 'audioData', type: 'message', typeName: 'fixture.AudioData' },
    ],
    Undo: [{ name: 'levels', type: 'int32' }], Redo: [{ name: 'levels', type: 'int32' }],
    ClearUndoQueue: [],
    GetTrackMainOutputAssignments: [{ name: 'track_ids', type: 'string', repeated: true }],
    SetTrackMainOutputAssignments: [{ name: 'track_ids', type: 'string', repeated: true }, { name: 'signalpath_ids', type: 'string', repeated: true }],
    ClearTrackMainOutputAssignments: [{ name: 'track_ids', type: 'string', repeated: true }],
    SetTrackHeight: [{ name: 'track_ids', type: 'string', repeated: true }, { name: 'height', type: 'enum', typeName: 'fixture.Height' }],
  };
  const data: CatalogData = { schemaVersion: 1, package: 'fixture', source: { kind: 'synthetic-integration-test' }, commands: [], messages: {
    'fixture.Location': { name: 'fixture.Location', fields: [{ number: 4, name: 'directory', type: 'string' }] },
    'fixture.AudioData': { name: 'fixture.AudioData', fields: [
      { number: 1, name: 'file_list', jsonName: 'fileList', type: 'string', repeated: true },
      { number: 2, name: 'audio_destination', jsonName: 'audioDestination', type: 'enum', typeName: 'fixture.Destination' },
    ] },
  }, enums: {
    'fixture.Height': { name: 'fixture.Height', values: [{ name: 'THeight_Small', number: 3 }, { name: 'THeight_Mini', number: 2 }] },
    'fixture.ImportType': { name: 'fixture.ImportType', values: [{ name: 'IType_Session', number: 1 }, { name: 'IType_Audio', number: 2 }] },
    'fixture.Destination': { name: 'fixture.Destination', values: [{ name: 'MDestination_NewTrack', number: 3 }, { name: 'MDestination_ClipList', number: 4 }] },
  } };
  Object.entries(fields).forEach(([name, fieldList]) => {
    const requestType = `fixture.${name}Request`;
    data.commands.push({ name, id: manifest.find(command => command.name === name)!.id, aliases: [`CId_${name}`], requestType, evidence: 'descriptor-only' });
    data.messages[requestType] = { name: requestType, fields: fieldList.map((field, i) => ({ ...field, number: i + 1 })) };
  });
  return new PtslCatalog(data);
}

class Gateway implements PtslGateway {
  close(): void {}
  name = 'Integration'; path = sessionPath; hostReady = true; playing = false; armed = false;
  routes = ['bus-1'];
  tracks: Row[] = [{ id: 'track-1', name: 'Target', height: 'THeight_Small', timebase: 'TTimebase_Samples', color: '#ffffff',
    track_attributes: { is_muted: false, is_hidden: 'TAState_None', is_inactive: 'TAState_None' } }];
  task: Row = { task_id: 'pending-native', status: 'TStatus_WaitingForUserInput', progress: 0 };
  typed: Array<{ command: Command; params: Row }> = [];
  native: Array<{ command: NativeCommand; params: Row }> = [];
  onNative?: (command: NativeCommand, params: Row) => void | Promise<void>;
  onTyped?: (command: Command, params: Row) => void;
  bounceFilePaths: string[] = [];
  canonicalOpenPath?: string;
  createdPath?: string;
  async request(command: Command, params: Row = {}): Promise<PtslResult> {
    this.typed.push({ command, params }); this.onTyped?.(command, params);
    let body: Row;
    switch (command) {
      case 'GetSessionName': body = { session_name: this.name }; break;
      case 'GetSessionPath': body = { session_path: { path: this.path } }; break;
      case 'GetSessionTimeCodeRate': body = { current_setting: 'STCRate_Fps24' }; break;
      case 'GetSessionStartTime': body = { session_start_time: '01:00:00:00' }; break;
      case 'GetSessionSampleRate': body = { sample_rate: 'SRate_48000' }; break;
      case 'GetSessionLength': body = { session_length: '00:01:00:00' }; break;
      case 'GetPTSLVersion': body = { version: 'fixture' }; break;
      case 'HostReadyCheck': body = { is_host_ready: this.hostReady }; break;
      case 'GetTransportState': body = { current_setting: this.playing ? 'TState_TransportPlaying' : 'TState_TransportStopped' }; break;
      case 'GetTransportArmed': body = { is_transport_armed: this.armed }; break;
      case 'GetTrackList': body = { track_list: structuredClone(this.tracks), pagination_response: { total: this.tracks.length, offset: 0 } }; break;
      case 'GetTaskStatus': body = { ...this.task }; break;
      default: throw new Error(`Unexpected fixture typed command: ${command}`);
    }
    return { body, header: { status: 3 }, warnings: [] };
  }
  async requestKnownCommand(command: NativeCommand, params: Row = {}): Promise<PtslResult> {
    this.native.push({ command, params }); await this.onNative?.(command, params);
    let body: Row = {};
    switch (command.name) {
      case 'OpenSession': this.name = 'Opened'; this.path = this.canonicalOpenPath ?? String(params.session_path); break;
      case 'CreateSession': this.name = String(params.session_name ?? 'Opened'); this.path = this.createdPath ?? '/Sessions/Created.ptx'; break;
      case 'CloseSession': this.name = ''; this.path = ''; break;
      case 'BounceTrack': body = { file_paths: this.bounceFilePaths }; break;
      case 'GetTrackMainOutputAssignments': body = { signalpath_ids: [...this.routes] }; break;
      case 'SetTrackMainOutputAssignments': this.routes = [...params.signalpath_ids as string[]]; break;
      case 'ClearTrackMainOutputAssignments': this.routes = ['']; body = { success_count: 1 }; break;
      case 'SetTrackHeight': this.tracks[0]!.height = params.height; body = { success_count: 1 }; break;
    }
    return { body, header: { status: 3 }, warnings: command.effect === 'read' ? [] : [{ message: 'fixture native warning' }] };
  }
}

test('workflow families enforce native category permissions before any host request', async () => {
  for (const [tool, action, permission] of [['session_command', 'save', 'session'], ['media_command', 'export_mix', 'export'], ['history_command', 'undo', 'editing']]) {
    const gateway = new Gateway();
    await assert.rejects(new ProToolsService(gateway, { catalog: catalog() }).execute(tool!, { action, expected_session_path: sessionPath }), new RegExp(`Permission denied: ${permission}`));
    assert.equal(gateway.typed.length, 0); assert.equal(gateway.native.length, 0);
  }
});

test('workflow and generic session writes enforce the same exact per-call and fixed paths', async () => {
  for (const tool of ['session_command', 'execute_command']) {
    const args = tool === 'session_command' ? { action: 'save' } : { command: 'SaveSession' };
    const gateway = new Gateway();
    const service = new ProToolsService(gateway, { catalog: catalog(), permissions: ['session'], expectedSessionPath: sessionPath });
    await assert.rejects(service.execute(tool, args), /expected_session_path/);
    await assert.rejects(service.execute(tool, { ...args, expected_session_path: '/Sessions/Other.ptx' }), /server session restriction/);
    gateway.path = '/Sessions/Other.ptx';
    await assert.rejects(service.execute(tool, { ...args, expected_session_path: sessionPath }), /currently open session/);
    assert.equal(gateway.native.length, 0);
  }
});

test('workflow schema validation precedes RPC and maps bounded history arguments to native command', async () => {
  const gateway = new Gateway(); const service = new ProToolsService(gateway, { catalog: catalog(), permissions: ['export', 'editing'] });
  await assert.rejects(service.execute('media_command', { action: 'export_mix', expected_session_path: sessionPath, params: { typo: true } }), /unknown field/i);
  await assert.rejects(service.execute('history_command', { action: 'undo', expected_session_path: sessionPath, levels: 101 }), /Invalid levels/);
  assert.equal(gateway.native.length, 0); assert.equal(gateway.typed.length, 0);
  const undone = await service.execute('history_command', { action: 'undo', expected_session_path: sessionPath, levels: 2 });
  assert.deepEqual(gateway.native[0]!.params, { levels: 2 });
  assert.equal(gateway.native[0]!.command.name, 'Undo'); assert.equal(gateway.native[0]!.command.effect, 'editing');
  assert.equal(undone.verified, false); assert.equal(undone.workflow, 'history_command'); assert.equal(undone.action, 'undo');
  assert.deepEqual(undone.warnings, [{ message: 'fixture native warning' }]);
  const exported = await service.execute('media_command', { action: 'export_mix', expected_session_path: sessionPath, params: { file_name: 'fixture-only.wav' } });
  assert.equal(gateway.native.at(-1)!.command.name, 'ExportMix'); assert.equal(gateway.native.at(-1)!.command.effect, 'export'); assert.equal(exported.verified, false);
});

test('clearing all undo history requires confirmation and cannot be reached through the generic route', async () => {
  const gateway = new Gateway();
  const service = new ProToolsService(gateway, { catalog: catalog(), permissions: ['editing'] });
  const args = { action: 'clear_undo_queue', expected_session_path: sessionPath };
  await assert.rejects(service.execute('history_command', args), /confirm/);
  await assert.rejects(service.execute('execute_command', { command: 'ClearUndoQueue', expected_session_path: sessionPath }), /history_command action clear_undo_queue/);
  assert.equal(gateway.native.length, 0);
  await service.execute('history_command', { ...args, confirm: true });
  assert.deepEqual(gateway.native.map(row => row.command), [{ id: 108, name: 'ClearUndoQueue', effect: 'editing' }]);
});

test('create fills is_cloud_project when omitted and verifies the created .ptx by name and location', async t => {
  const directory = await fixtureDirectory(t);
  const file = join(directory, 'MCP', 'MCP.ptx');
  await mkdir(join(directory, 'MCP')); await writeFile(file, 'ptx');
  const gateway = new Gateway(); gateway.name = ''; gateway.path = ''; gateway.createdPath = file;
  const service = new ProToolsService(gateway, { catalog: catalog(), permissions: ['session'] });
  const created = await service.execute('session_command', { action: 'create', expected_session_path: null, params: { session_name: 'MCP' } });
  assert.equal(gateway.native[0]!.params.is_cloud_project, false);
  assert.deepEqual(created.defaulted, { is_cloud_project: false });
  assert.equal(created.verified, true);
});

test('workflow close and explicit-null open serialize while preserving no-session restrictions', async t => {
  const openedPath = await fixtureSession(t);
  const gateway = new Gateway(); const service = new ProToolsService(gateway, { catalog: catalog(), permissions: ['session'] });
  const [closed, opened] = await Promise.all([
    service.execute('session_command', { action: 'close', expected_session_path: sessionPath }),
    service.execute('session_command', { action: 'open', expected_session_path: null, params: { sessionPath: openedPath } }),
  ]);
  assert.equal(closed.session_after, null); assert.equal(closed.verified, true); assert.equal(opened.session_before, null);
  assert.deepEqual(opened.session_after, { name: 'Opened', path: openedPath }); assert.equal(opened.verified, true);
  assert.deepEqual(gateway.native.map(c => c.command.name), ['CloseSession', 'OpenSession']);
  assert.deepEqual(gateway.native[1]!.params, { session_path: openedPath });
  await assert.rejects(service.execute('session_command', { action: 'open', expected_session_path: null, params: { session_path: openedPath } }), /requires no open session/);
  await assert.rejects(service.execute('session_command', { action: 'save', expected_session_path: null }), /null expected_session_path/);
  assert.equal(gateway.native.length, 2);
});

test('workflow null opening matches generic fail-closed behavior for fixed paths and uncertain host state', async t => {
  const openedPath = await fixtureSession(t);
  for (const tool of ['session_command', 'execute_command']) {
    for (const scenario of ['fixed', 'not-ready', 'unsaved', 'offline']) {
      const gateway = new Gateway(); gateway.name = ''; gateway.path = '';
      if (scenario === 'not-ready') gateway.hostReady = false;
      if (scenario === 'unsaved') gateway.name = 'Untitled';
      if (scenario === 'offline') gateway.onTyped = command => { if (command === 'GetSessionName') throw new Error('Connection unavailable'); };
      const service = new ProToolsService(gateway, { catalog: catalog(), permissions: ['session'], ...(scenario === 'fixed' ? { expectedSessionPath: sessionPath } : {}) });
      const args = { ...(tool === 'session_command' ? { action: 'open' } : { command: 'OpenSession' }), expected_session_path: null, params: { session_path: openedPath } };
      await assert.rejects(service.execute(tool, args));
      assert.equal(gateway.native.length, 0, `${tool}/${scenario}`);
    }
  }
});

test('new dedicated tool dispatch applies property permission, exact path and real catalog validation', async () => {
  const gateway = new Gateway(); const service = new ProToolsService(gateway, { catalog: catalog(), permissions: ['navigation'] });
  const args = { track_id: 'track-1', height: 'THeight_Mini', expected_session_path: sessionPath };
  await assert.rejects(service.execute('set_track_properties', { ...args, expected_session_path: '/Sessions/Other.ptx' }), /currently open session/);
  await assert.rejects(service.execute('set_track_properties', { track_id: 'track-1', timebase: 'TTimebase_Ticks', expected_session_path: sessionPath }), /Permission denied: tracks/);
  // The module accepts this public height; this synthetic installed schema does not.
  // Rejection proves its request travels through requestNative's real validator.
  await assert.rejects(service.execute('set_track_properties', { ...args, height: 'THeight_Jumbo' }), /enum/i);
  assert.equal(gateway.native.length, 0);
  const result = await service.execute('set_track_properties', args);
  assert.equal(result.verified, true); assert.equal((result.track as Row).height, 'THeight_Mini');
  assert.equal(gateway.native[0]!.command.effect, 'navigation');
  assert.deepEqual(gateway.native[0]!.params, { track_ids: ['track-1'], height: 'THeight_Mini' });
  assert.deepEqual(result.warnings, [{ message: 'fixture native warning' }]);
});

test('dedicated requestNative pending outcome blocks queued generic writes but allows reads and exact task release', async () => {
  const gateway = new Gateway(); const service = new ProToolsService(gateway, { catalog: catalog(), permissions: ['routing', 'session'] });
  const pending = new PtslCommandError('Waiting for native route dialog', { command: 'ClearTrackMainOutputAssignments', outcome: 'waiting_for_user_input', header: { task_id: 'pending-native', status: 5 } });
  gateway.onNative = command => { if (command.name === 'ClearTrackMainOutputAssignments') throw pending; };
  const results = await Promise.allSettled([
    service.execute('clear_track_outputs', { track_id: 'track-1', expected_session_path: sessionPath }),
    service.execute('execute_command', { command: 'SaveSession', expected_session_path: sessionPath }),
  ]);
  assert.equal(results[0]!.status, 'rejected'); assert.equal((results[0] as PromiseRejectedResult).reason, pending);
  assert.match(String((results[1] as PromiseRejectedResult).reason), /Mutations blocked/);
  assert.deepEqual(gateway.native.filter(c => c.command.effect !== 'read').map(c => c.command.name), ['ClearTrackMainOutputAssignments']);
  assert.deepEqual((await service.execute('get_track_outputs', { track_id: 'track-1' })).signalpath_ids, ['bus-1']);
  assert.equal((await service.execute('get_task_status', { task_id: 'pending-native' })).mutation_blocked, true);
  gateway.task = { task_id: 'pending-native', status: 'TStatus_Completed', progress: 100 };
  assert.equal((await service.execute('get_task_status', { task_id: 'pending-native' })).pending_write_released, true);
  gateway.onNative = undefined;
  assert.equal((await service.execute('execute_command', { command: 'SaveSession', expected_session_path: sessionPath })).verified, false);
  assert.deepEqual(gateway.native.filter(c => c.command.effect !== 'read').map(c => c.command.name), ['ClearTrackMainOutputAssignments', 'SaveSession']);
});

test('pending workflow opening from no session also blocks dedicated writes until task status releases it', async t => {
  const openedPath = await fixtureSession(t);
  const gateway = new Gateway(); gateway.name = ''; gateway.path = '';
  const service = new ProToolsService(gateway, { catalog: catalog(), permissions: ['session', 'navigation'] as Permission[] });
  gateway.onNative = command => { if (command.name === 'OpenSession') throw new PtslCommandError('Opening', { command: 'OpenSession', outcome: 'pending', header: { task_id: 'pending-native', status: 2 } }); };
  await assert.rejects(service.execute('session_command', { action: 'open', expected_session_path: null, params: { session_path: openedPath } }), /Opening/);
  await assert.rejects(service.execute('set_track_properties', { track_id: 'track-1', height: 'THeight_Mini', expected_session_path: sessionPath }), /Mutations blocked/);
  gateway.task = { task_id: 'pending-native', status: 'TStatus_Failed', progress: 0 };
  const status = await service.execute('get_task_status', { task_id: 'pending-native' });
  assert.equal(status.completed, false); assert.equal(status.pending_write_released, true);
  gateway.onNative = undefined;
  const result = await service.execute('session_command', { action: 'open', expected_session_path: null, params: { session_path: openedPath } });
  assert.equal((result.session_after as Row).path, openedPath);
  assert.equal((await service.execute('set_track_properties', { track_id: 'track-1', height: 'THeight_Mini', expected_session_path: openedPath })).verified, true);
  assert.equal(gateway.native.filter(c => c.command.name === 'OpenSession').length, 2, 'Second open is an explicit new request after terminal failure, never automatic replay');
});

test('open fails on a missing target or a .ptx directory before closing the current session', async t => {
  const directory = await fixtureDirectory(t);
  const invalidDirectory = join(directory, 'Directory.ptx');
  await mkdir(invalidDirectory);
  const gateway = new Gateway();
  const service = new ProToolsService(gateway, { catalog: catalog(), permissions: ['session'] });
  for (const sessionPathToOpen of [join(directory, 'Missing.ptx'), invalidDirectory]) {
    await assert.rejects(service.execute('session_command', { action: 'open', expected_session_path: sessionPath,
      params: { sessionPath: sessionPathToOpen }, save_current: true }), /readable regular \.ptx file/);
  }
  assert.equal(gateway.path, sessionPath);
  assert.deepEqual(gateway.native, []);
});

test('open refuses aliases of the current session and still requires the exact current path', async t => {
  const current = await fixtureSession(t);
  const directory = dirname(current), alias = join(directory, 'Alias.ptx');
  await symlink(current, alias);
  const gateway = new Gateway();
  gateway.path = current;
  const service = new ProToolsService(gateway, { catalog: catalog(), permissions: ['session'] });
  for (const target of [alias, `${directory}/./Opened.ptx`]) {
    await assert.rejects(service.execute('session_command', { action: 'open', expected_session_path: current,
      params: { session_path: target } }), /already open; nothing was sent/);
  }
  await assert.rejects(service.execute('session_command', { action: 'open', expected_session_path: alias,
    params: { session_path: current } }), /Expected session does not match the currently open session/);
  assert.equal(gateway.path, current);
  assert.equal(gateway.native.length, 0);
});

test('open and pending open accept the canonical host path for a new session requested by symlink', async t => {
  const target = await fixtureSession(t), alias = join(dirname(target), 'Alias.ptx');
  await symlink(target, alias);
  const args = { action: 'open', expected_session_path: null, params: { session_path: alias } };
  const gateway = new Gateway();
  gateway.name = ''; gateway.path = ''; gateway.canonicalOpenPath = target;
  const options = { catalog: catalog(), permissions: ['session'] as Permission[] };
  const first = await new ProToolsService(gateway, options).execute('session_command', args);
  assert.equal(first.verified, true);
  assert.deepEqual(first.session_after, { name: 'Opened', path: target });
  assert.deepEqual(gateway.native[0]!.params, { session_path: alias });

  gateway.name = ''; gateway.path = '';
  let time = 0, loading = false;
  const host = { now: () => time, sleep: async (ms: number) => { time += ms; }, processes: async () => [] };
  gateway.onTyped = command => { if (command === 'GetSessionName' && loading) throw new Error('Still loading'); };
  gateway.onNative = command => {
    if (command.name !== 'OpenSession') return;
    loading = true;
    throw new PtslCommandError('PTSL OpenSession: deadline exceeded', { command: 'OpenSession', outcome: 'unknown' });
  };
  const pending = new ProToolsService(gateway, { ...options, host });
  await assert.rejects(pending.execute('session_command', { ...args, wait_seconds: 10 }), /is not open after/);
  gateway.name = 'Opened'; gateway.path = target; loading = false;
  const settled = await pending.execute('get_session_info', { context: false });
  assert.deepEqual(settled.pending_open, { path: alias, status: 'opened' });
  assert.equal((await pending.execute('get_session_info', { context: false })).pending_open, undefined);
});

test('import workflows check normalized camelCase fields and send only canonical descriptor names', async () => {
  const gateway = new Gateway();
  const service = new ProToolsService(gateway, { catalog: catalog(), permissions: ['export'] });
  const args = { action: 'import_data', expected_session_path: sessionPath };
  await assert.rejects(service.execute('media_command', { ...args, params: { importType: 'IType_Session' } }), /session_path: missing/);
  await assert.rejects(service.execute('media_command', { ...args, params: { importType: 2,
    audioData: { fileList: ['/Source.wav'], audioDestination: 3 } } }), /audio_data\.location_data: missing/);
  assert.equal(gateway.native.length, 0);
  await service.execute('media_command', { ...args, params: { importType: 'IType_Audio',
    audioData: { fileList: ['/Source.wav'], audioDestination: 'MDestination_ClipList' } } });
  assert.deepEqual(gateway.native[0]!.params, { import_type: 'IType_Audio',
    audio_data: { file_list: ['/Source.wav'], audio_destination: 'MDestination_ClipList' } });
});

test('clip export lists the files it wrote and warns when Pro Tools wrote none', async t => {
  const directory = await fixtureDirectory(t);
  const gateway = new Gateway();
  const service = new ProToolsService(gateway, { catalog: catalog(), permissions: ['export'] });
  const args = { expected_session_path: sessionPath, action: 'export_clips', params: { filePath: directory } };
  gateway.onNative = async () => {};
  const empty = await service.execute('media_command', args);
  assert.deepEqual((empty.output_check as Row).files, []);
  assert.match(String((empty.output_check as Row).note), /select_all_clips/);
  assert.ok((empty.warnings as Row[]).some(warning => warning.code === 'CLIP_EXPORT_WROTE_NOTHING'));
  gateway.onNative = async () => { await writeFile(join(directory, 'Clip-01.aif'), 'clip'); };
  const written = await service.execute('media_command', args);
  assert.deepEqual((written.output_check as Row).files, [{ name: 'Clip-01.aif', bytes: 4 }]);
  assert.ok(!(written.warnings as Row[]).some(warning => warning.code === 'CLIP_EXPORT_WROTE_NOTHING'));
});

test('export and bounce compare destination files before and after, using exact bounce paths when reported', async t => {
  const directory = await fixtureDirectory(t);
  const gateway = new Gateway();
  const service = new ProToolsService(gateway, { catalog: catalog(), permissions: ['export'] });
  const stale = join(directory, 'Render_unchanged.aif'), rewritten = join(directory, 'Render_rewritten.aif');
  const fresh = join(directory, 'Render_new.aif'), outsidePrefix = join(directory, 'Other.aif');
  await writeFile(stale, 'stale and recently modified');
  await writeFile(rewritten, 'old');
  gateway.onNative = async () => { await writeFile(rewritten, 'rewritten'); await writeFile(fresh, 'new'); };
  const common = { expected_session_path: sessionPath };
  const mixed = await service.execute('media_command', { ...common, action: 'export_mix', params: { fileName: 'Render', locationInfo: { directory } } });
  assert.deepEqual((mixed.output_check as Row).files, [{ name: 'Render_new.aif', bytes: 3 }, { name: 'Render_rewritten.aif', bytes: 9 }]);

  gateway.onNative = async () => { await writeFile(rewritten, 'bounced'); await writeFile(outsidePrefix, 'bounced'); };
  gateway.bounceFilePaths = [rewritten, stale, outsidePrefix, join(directory, 'Missing.aif')];
  const bounce = { ...common, action: 'bounce_track', params: { fileNamePrefix: 'Render', locationInfo: { directory } } };
  const reported = (await service.execute('media_command', bounce)).output_check as Row;
  assert.deepEqual(reported.files, [
    { name: 'Render_rewritten.aif', bytes: 7, path: rewritten, changed_since_start: true },
    { name: 'Render_unchanged.aif', bytes: 27, path: stale, changed_since_start: false },
    { name: 'Other.aif', bytes: 7, path: outsidePrefix, changed_since_start: null },
  ]);
  assert.equal(reported.checked, false);
  assert.equal((reported.unreadable_file_paths as Row[])[0]!.path, join(directory, 'Missing.aif'));

  // Older hosts can omit paths. Use the request prefix and a before snapshot in that case.
  gateway.bounceFilePaths = [];
  gateway.onNative = async () => { await writeFile(rewritten, 'bounced again'); };
  const scanned = (await service.execute('media_command', bounce)).output_check as Row;
  assert.deepEqual(scanned.files, [{ name: 'Render_rewritten.aif', bytes: 13 }]);
});
