import test from 'node:test';
import assert from 'node:assert/strict';
import { PtslCatalog, type CatalogData, type CatalogField } from '../src/catalog.js';
import { ProToolsService, type Permission } from '../src/service.js';
import { PtslCommandError, type PtslGateway, type PtslResult } from '../src/ptsl.js';

type Row = Record<string, unknown>;
type Command = Parameters<PtslGateway['request']>[0];
type NativeCommand = { id: number; name: string; effect: string };
const sessionPath = '/Sessions/Integration.ptx';
const openedPath = '/Sessions/Opened.ptx';

// An intentionally small portable schema fixture. This exercises real catalog
// validation in the service adapter without depending on the ignored SDK dump.
function catalog(): PtslCatalog {
  const fields: Record<string, Array<Omit<CatalogField, 'number'>>> = {
    SaveSession: [], OpenSession: [{ name: 'session_path', type: 'string' }], CreateSession: [{ name: 'session_name', type: 'string' }], CloseSession: [],
    ExportMix: [{ name: 'file_name', type: 'string' }], ImportAudioToClipList: [{ name: 'file_list', type: 'string', repeated: true }],
    Undo: [{ name: 'levels', type: 'int32' }], Redo: [{ name: 'levels', type: 'int32' }],
    GetTrackMainOutputAssignments: [{ name: 'track_ids', type: 'string', repeated: true }],
    SetTrackMainOutputAssignments: [{ name: 'track_ids', type: 'string', repeated: true }, { name: 'signalpath_ids', type: 'string', repeated: true }],
    ClearTrackMainOutputAssignments: [{ name: 'track_ids', type: 'string', repeated: true }],
    SetTrackHeight: [{ name: 'track_ids', type: 'string', repeated: true }, { name: 'height', type: 'enum', typeName: 'fixture.Height' }],
  };
  const data: CatalogData = { schemaVersion: 1, package: 'fixture', source: { kind: 'synthetic-integration-test' }, commands: [], messages: {},
    enums: { 'fixture.Height': { name: 'fixture.Height', values: [{ name: 'THeight_Small', number: 3 }, { name: 'THeight_Mini', number: 2 }] } } };
  Object.entries(fields).forEach(([name, fieldList], index) => {
    const requestType = `fixture.${name}Request`;
    data.commands.push({ name, id: 100 + index, aliases: [`CId_${name}`], requestType, evidence: 'descriptor-only' });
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
  onNative?: (command: NativeCommand, params: Row) => void;
  onTyped?: (command: Command, params: Row) => void;
  async request(command: Command, params: Row = {}): Promise<PtslResult> {
    this.typed.push({ command, params }); this.onTyped?.(command, params);
    let body: Row;
    switch (command) {
      case 'GetSessionName': body = { session_name: this.name }; break;
      case 'GetSessionPath': body = { session_path: { path: this.path } }; break;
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
    this.native.push({ command, params }); this.onNative?.(command, params);
    let body: Row = {};
    switch (command.name) {
      case 'OpenSession': this.name = 'Opened'; this.path = String(params.session_path ?? openedPath); break;
      case 'CreateSession': this.name = String(params.session_name ?? 'Opened'); this.path = openedPath; break;
      case 'CloseSession': this.name = ''; this.path = ''; break;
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

test('workflow close and explicit-null open serialize while preserving no-session restrictions', async () => {
  const gateway = new Gateway(); const service = new ProToolsService(gateway, { catalog: catalog(), permissions: ['session'] });
  const [closed, opened] = await Promise.all([
    service.execute('session_command', { action: 'close', expected_session_path: sessionPath }),
    service.execute('session_command', { action: 'open', expected_session_path: null, params: { session_path: openedPath } }),
  ]);
  assert.equal(closed.session_after, null); assert.equal(opened.session_before, null);
  assert.deepEqual(opened.session_after, { name: 'Opened', path: openedPath }); assert.equal(opened.verified, true);
  assert.deepEqual(gateway.native.map(c => c.command.name), ['CloseSession', 'OpenSession']);
  await assert.rejects(service.execute('session_command', { action: 'open', expected_session_path: null, params: { session_path: openedPath } }), /requires no open session/);
  await assert.rejects(service.execute('session_command', { action: 'save', expected_session_path: null }), /null expected_session_path/);
  assert.equal(gateway.native.length, 2);
});

test('workflow null opening matches generic fail-closed behavior for fixed paths and uncertain host state', async () => {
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

test('pending workflow opening from no session also blocks dedicated writes until task status releases it', async () => {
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
