import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { ProToolsService, type CatalogAccess } from '../src/service.js';
import { UiTools } from '../src/ui/ui-tools.js';
import type { UiGateway } from '../src/ui/ui-bridge.js';
import { PtslCommandError, type PtslGateway, type PtslResult } from '../src/ptsl.js';

type Row = Record<string, unknown>;
const path = '/Sessions/UiExperimental.ptx';
const token = 'a'.repeat(64);
const args = { expected_session_path: path, action: 'set_level', track_id: 'track-1', slot: 'A', value: -3, value_unit: 'db' };
const ok = (body: Row): PtslResult => ({ header: { status: 3 }, body, warnings: [] });
class Host implements PtslGateway {
  sessionPath = path; selected = true; state = 'TState_TransportStopped'; armed = false;
  parentFolderId = ''; folder?: Row;
  additionalTracks: { id: string; name: string }[] = [];
  selectedWrites = 0;
  selectError?: PtslCommandError;
  afterSelect?: () => void;
  taskStatusCalls: string[] = [];
  outputs?: string[];
  taskStatusResponses = new Map<string, Row>();
  close(): void {}
  async request(command: Parameters<PtslGateway['request']>[0], body: Row = {}): Promise<PtslResult> {
    switch (command) {
      case 'GetSessionName': return ok({ session_name: 'UI' });
      case 'GetSessionPath': return ok({ session_path: { path: this.sessionPath } });
      case 'GetTransportState': return ok({ current_setting: this.state });
      case 'GetTransportArmed': return ok({ is_transport_armed: this.armed });
      case 'GetTrackList': {
        const isSelected = this.selected ? 'TAState_SetExplicitly' : 'TAState_None';
        const tracks: Row[] = [{ id: 'track-1', name: 'Track', index: this.folder ? 1 : 0, parent_folder_id: this.parentFolderId,
          track_attributes: { is_selected: isSelected } },
        ...this.additionalTracks.map((track, index) => ({ ...track, index: this.folder ? index + 2 : index + 1,
          parent_folder_id: this.parentFolderId, track_attributes: { is_selected: isSelected } }))];
        if (this.folder) tracks.unshift(this.folder);
        return ok({ track_list: tracks, pagination_response: { total: tracks.length, offset: 0, limit: 500 } });
      }
      case 'GetTaskStatus': {
        const taskId = typeof body.task_id === 'string' ? body.task_id : '';
        this.taskStatusCalls.push(taskId);
        return ok(this.taskStatusResponses.get(taskId) ?? { task_id: taskId, status: 2 });
      }
      default: throw new Error(`Unexpected ${command}`);
    }
  }
  async requestKnownCommand(command: { id: number; name: string; effect: string }): Promise<PtslResult> {
    if (command.name === 'SelectTracksByName') {
      this.selectedWrites++; this.selected = true; this.afterSelect?.();
      if (this.selectError) throw this.selectError;
      return ok({});
    }
    if (command.name === 'GetEditSelection') return ok({ in_time: '0', out_time: '100' });
    if (command.name === 'GetTrackMainOutputAssignments' && this.outputs) return ok({ signalpath_ids: this.outputs });
    throw new Error(`Unexpected native command ${command.name}`);
  }
}
class FakeUi implements UiGateway {
  sent: Row[] = [];
  result: Row = { ok: true, delivered: true, verified: false, outcome: 'delivered_unverified', stages: [{ phase: 'apply', effect: 'target', status: 'acknowledged' }],
    foregroundEffect: true, readback: { level: { status: 'unavailable' } }, details: { track_id: 'track-1', slot: 'A' } };
  fail = false;
  selectedTrackToken: string | undefined = token;
  selectedTracksToken: string | undefined = 'b'.repeat(64);
  settled = Promise.withResolvers<void>();
  onDispatch?: () => void;
  close(): void {}
  async request(op: string): Promise<Row> {
    assert.equal(op, 'snapshot');
    return { ok: true, state: { running: true, trusted: true, modal: false, textFocus: false, pid: 123, sessionToken: token,
      ...(this.selectedTrackToken === undefined ? {} : { selectedTrackToken: this.selectedTrackToken }),
      ...(this.selectedTracksToken === undefined ? {} : { selectedTracksToken: this.selectedTracksToken }), editCounterToken: token } };
  }
  requestWorkflow(fields: Row): { response: Promise<Row>; settled: Promise<void> } {
    this.sent.push(structuredClone(fields)); this.onDispatch?.();
    return { response: this.fail ? Promise.reject(new Error('deadline exceeded')) : Promise.resolve(this.result), settled: this.settled.promise };
  }
}

function selectionFixture(error: PtslCommandError) {
  const host = new Host(), bridge = new FakeUi(); host.selected = false; host.selectError = error; let released = 0;
  const service = new ProToolsService(host, { permissions: ['editing', 'navigation'], catalog: selectionCatalog, ui: new UiTools(bridge, []),
    uiWorkflowLock: async () => async () => { released++; } });
  return { host, bridge, service, releases: () => released };
}
function fixture() {
  const host = new Host(), bridge = new FakeUi(); let released = 0;
  const service = new ProToolsService(host, { permissions: ['routing'], ui: new UiTools(bridge, []),
    uiWorkflowLock: async () => async () => { released++; } });
  return { host, bridge, service, releases: () => released };
}

const selectionCatalog: CatalogAccess = {
  getCommand(name) {
    const id = name === 'SelectTracksByName' ? 73 : name === 'GetEditSelection' ? 131 : -1;
    return { id, name, aliases: [], requestType: `ptsl.${name}RequestBody`, evidence: 'descriptor-only' };
  },
  validateRequest: (_name, value) => value as Row,
  describe: () => ({}), describeType: () => ({}),
  search: () => ({ total: 0, offset: 0, limit: 25, commands: [] }),
};
const clipArgs = { expected_session_path: path, action: 'read',
  expected_clip: { track_id: 'track-1', name: 'Clip', start_sample: '0', end_sample: '100' } };

test('clip workflow requires navigation permission before selecting its target', async () => {
  const host = new Host(), bridge = new FakeUi(); host.selected = false;
  const service = new ProToolsService(host, { permissions: ['editing'], catalog: selectionCatalog, ui: new UiTools(bridge, []),
    uiWorkflowLock: async () => async () => {} });
  const result = await service.execute('ui_clip_gain_experimental', clipArgs);
  assert.equal(result.error_code, 'permission_denied');
  assert.equal(host.selectedWrites, 0);
  assert.equal(bridge.sent.length, 0);
});

test('clip workflow can select its target with editing and navigation permission and reports navigation before a native refusal', async () => {
  const host = new Host(), bridge = new FakeUi(); host.selected = false;
  bridge.result = { ok: false, delivered: false, verified: false, outcome: 'not_sent', error: 'unsupported_ui_structure',
    stages: [{ phase: 'locate', effect: 'navigation', status: 'blocked' }], foregroundEffect: false, readback: {}, details: {} };
  const service = new ProToolsService(host, { permissions: ['editing', 'navigation'], catalog: selectionCatalog, ui: new UiTools(bridge, []),
    uiWorkflowLock: async () => async () => {} });
  const result = await service.execute('ui_clip_gain_experimental', clipArgs);
  assert.equal(host.selectedWrites, 1);
  assert.equal(bridge.sent.length, 1);
  assert.equal(result.error_code, 'unsupported_ui_structure');
  assert.deepEqual((result.stages as Row[]).find(stage => stage.phase === 'select_tracks'), { phase: 'select_tracks', effect: 'navigation', status: 'acknowledged' });
  bridge.settled.resolve();
});

test('cancellation after confirmed track selection stops the target workflow before dispatch', async () => {
  const host = new Host(), bridge = new FakeUi(), abort = new AbortController(); host.selected = false;
  host.afterSelect = () => abort.abort();
  const service = new ProToolsService(host, { permissions: ['editing', 'navigation'], catalog: selectionCatalog, ui: new UiTools(bridge, []),
    uiWorkflowLock: async () => async () => {} });
  const result = await service.execute('ui_clip_gain_experimental', clipArgs, abort.signal);
  assert.equal(host.selectedWrites, 1);
  assert.equal(bridge.sent.length, 0);
  assert.equal(result.delivered, false);
  assert.equal(result.outcome, 'not_sent');
});


const folderArgs = { expected_session_path: path, action: 'move_to_new_folder',
  track_ids: ['track-1'], folder_name: 'New Folder', folder_type: 'routing', folder_format: 'TFormat_Stereo', assign_tracks_to_folder: true };
function folderFixture(actualFormat: string | undefined, nativeVerified = false) {
  const host = new Host(), bridge = new FakeUi();
  let released = 0;
  bridge.result = { ok: true, delivered: true, verified: nativeVerified, outcome: nativeVerified ? 'verified' : 'delivered_unverified',
    stages: [{ phase: 'apply', effect: 'target', status: 'acknowledged' }], foregroundEffect: true,
    readback: { track_parent: { status: nativeVerified ? 'matched' : 'unavailable' }, track_order: { status: 'not_applicable' } }, details: {} };
  bridge.onDispatch = () => {
    host.folder = { id: 'folder-new', name: 'New Folder', type: 'TType_RoutingFolder', format: actualFormat,
      index: 0, parent_folder_id: '', track_attributes: { is_selected: 'TAState_None' } };
    host.parentFolderId = 'folder-new';
  };
  const service = new ProToolsService(host, { permissions: ['tracks', 'navigation', 'routing'], catalog: selectionCatalog,
    ui: new UiTools(bridge, []), uiWorkflowLock: async () => async () => { released++; }, uiStructureSettleMs: 0 });
  return { host, bridge, service, releases: () => released };
}

test('routing folder creation stays unverified without actual routing readback even if native claims verification', async () => {
  const f = folderFixture('TFormat_Stereo', true);
  const result = await f.service.execute('ui_track_structure_experimental', folderArgs);
  assert.equal(f.bridge.sent.length, 1);
  const sent = f.bridge.sent[0]!.arguments as Row;
  assert.equal(sent.action, 'move_to_new_folder');
  assert.deepEqual(sent.track_ids, ['track-1']);
  assert.equal(sent.folder_name, 'New Folder');
  assert.equal(sent.folder_type, 'routing');
  assert.equal(sent.folder_format, 'TFormat_Stereo');
  assert.equal(sent.assign_tracks_to_folder, true);
  assert.equal(result.ok, true);
  assert.equal(result.delivered, true);
  assert.equal(result.outcome, 'delivered_unverified');
  assert.equal(result.verified, false);
  assert.equal(result.folder_id, 'folder-new');
  assert.deepEqual((result.readback as Row).track_parent, { status: 'matched', evidence: { folder_id: 'folder-new' } });
  assert.deepEqual((result.readback as Row).folder_format, { status: 'matched', evidence: { format: 'TFormat_Stereo' } });
  assert.equal(((result.readback as Row).folder_routing as Row).status, 'unavailable');
  assert.deepEqual(result.verification_scope, []);
  f.bridge.settled.resolve();
});

test('reorder is refused before anything is selected or sent', async () => {
  const f = folderFixture('TFormat_Stereo');
  f.host.additionalTracks = [{ id: 'track-2', name: 'Other' }];
  const result = await f.service.execute('ui_track_structure_experimental', { expected_session_path: path, action: 'reorder',
    track_ids: ['track-1'], anchor_track_id: 'track-2', position: 'before' });
  assert.equal(result.error_code, 'reorder_unavailable');
  assert.equal(f.bridge.sent.length, 0);
  assert.equal(f.host.selectedWrites, 0);
});

test('a track inside a closed folder is refused before selection with the folder to open', async () => {
  const f = folderFixture('TFormat_Stereo');
  f.host.folder = { id: 'folder-old', name: 'Old Folder', type: 'TType_BasicFolder', index: 0, parent_folder_id: '',
    track_attributes: { is_selected: 'TAState_None', is_open: false } };
  f.host.parentFolderId = 'folder-old';
  const result = await f.service.execute('ui_track_structure_experimental', folderArgs);
  assert.equal(result.error_code, 'track_in_closed_folder');
  assert.match(String(result.error), /Old Folder.*folder-old/);
  assert.equal(f.bridge.sent.length, 0);
  assert.equal(f.host.selectedWrites, 0);
});

test('routing folder assignment verifies when the moved tracks switch to one new output path', async () => {
  const f = folderFixture('TFormat_Stereo');
  f.host.outputs = ['bus-old'];
  const onDispatch = f.bridge.onDispatch!;
  f.bridge.onDispatch = () => { onDispatch(); f.host.outputs = ['bus-folder']; };
  const result = await f.service.execute('ui_track_structure_experimental', folderArgs);
  assert.deepEqual((result.readback as Row).folder_routing, { status: 'matched', evidence: { signalpath_id: 'bus-folder' } });
  assert.equal(result.verified, true);
  assert.equal(result.outcome, 'verified');
  f.bridge.settled.resolve();
});

test('routing folder assignment that leaves the old output is a mismatch, not success', async () => {
  const f = folderFixture('TFormat_Stereo');
  f.host.outputs = ['bus-old'];
  const result = await f.service.execute('ui_track_structure_experimental', folderArgs);
  assert.equal(((result.readback as Row).folder_routing as Row).status, 'mismatch');
  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'readback_mismatch');
  f.bridge.settled.resolve();
});

test('routing folder format can verify from PTSL when track assignment is not requested', async () => {
  const f = folderFixture('TFormat_Stereo');
  const result = await f.service.execute('ui_track_structure_experimental', { ...folderArgs, assign_tracks_to_folder: false });
  assert.equal(f.bridge.sent.length, 1);
  assert.equal(result.ok, true);
  assert.equal(result.delivered, true);
  assert.equal(result.outcome, 'verified');
  assert.equal(result.verified, true);
  assert.equal(result.folder_id, 'folder-new');
  assert.deepEqual((result.readback as Row).track_parent, { status: 'matched', evidence: { folder_id: 'folder-new' } });
  assert.deepEqual((result.readback as Row).folder_format, { status: 'matched', evidence: { format: 'TFormat_Stereo' } });
  assert.equal(((result.readback as Row).folder_routing as Row).status, 'not_applicable');
  assert.deepEqual(result.verification_scope, ['track_parent', 'folder_format']);
  f.bridge.settled.resolve();
});

test('routing folder format mismatch leaves the write outcome unknown', async () => {
  const f = folderFixture('TFormat_Mono');
  const result = await f.service.execute('ui_track_structure_experimental', { ...folderArgs, assign_tracks_to_folder: false });
  assert.equal(f.bridge.sent.length, 1);
  assert.equal(result.ok, false);
  assert.equal(result.delivered, true);
  assert.equal(result.verified, false);
  assert.equal(result.outcome, 'outcome_unknown');
  assert.equal(result.error_code, 'readback_mismatch');
  assert.deepEqual((result.readback as Row).track_parent, { status: 'matched', evidence: { folder_id: 'folder-new' } });
  assert.deepEqual((result.readback as Row).folder_format, { status: 'mismatch', evidence: { format: 'TFormat_Mono' } });
  assert.equal(((result.readback as Row).folder_routing as Row).status, 'not_applicable');
  f.bridge.settled.resolve();
});

test('routing folder with unavailable format readback remains unverified', async () => {
  const f = folderFixture(undefined);
  const result = await f.service.execute('ui_track_structure_experimental', { ...folderArgs, assign_tracks_to_folder: false });
  assert.equal(f.bridge.sent.length, 1);
  assert.equal(result.ok, true);
  assert.equal(result.delivered, true);
  assert.equal(result.outcome, 'delivered_unverified');
  assert.equal(result.verified, false);
  assert.deepEqual((result.readback as Row).track_parent, { status: 'matched', evidence: { folder_id: 'folder-new' } });
  assert.equal(((result.readback as Row).folder_format as Row).status, 'unavailable');
  assert.equal(((result.readback as Row).folder_routing as Row).status, 'not_applicable');
  f.bridge.settled.resolve();
});

test('routing folder readback rejects a native verified claim when the track was not moved', async () => {
  const f = folderFixture('TFormat_Stereo', true);
  const createFolder = f.bridge.onDispatch!;
  f.bridge.onDispatch = () => { createFolder(); f.host.parentFolderId = ''; };
  const result = await f.service.execute('ui_track_structure_experimental', { ...folderArgs, assign_tracks_to_folder: false });
  assert.equal(f.bridge.sent.length, 1);
  assert.equal(result.ok, false);
  assert.equal(result.delivered, true);
  assert.equal(result.verified, false);
  assert.equal(result.outcome, 'outcome_unknown');
  assert.equal(result.error_code, 'readback_mismatch');
  assert.deepEqual((result.readback as Row).track_parent, { status: 'mismatch', evidence: { folder_id: 'folder-new' } });
  assert.deepEqual((result.readback as Row).folder_format, { status: 'matched', evidence: { format: 'TFormat_Stereo' } });
  assert.equal(((result.readback as Row).folder_routing as Row).status, 'not_applicable');
  f.bridge.settled.resolve();
});
test('MCP registers every experimental workflow, accepts omitted acknowledgements, and rejects extra input', async () => {
  const calls: string[] = [];
  const server = createServer({ execute: async name => { calls.push(name); return {}; } }, loadConfig({}));
  const client = new Client({ name: 'workflow-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair(); await server.connect(a); await client.connect(b);
  try {
    const tools = (await client.listTools()).tools;
    for (const name of ['ui_clip_gain_experimental', 'ui_send_experimental', 'ui_plugin_experimental', 'ui_track_structure_experimental', 'ui_atmos_object_experimental', 'create_signal_path_experimental']) {
      const definition = tools.find(tool => tool.name === name); assert.ok(definition); assert.equal(definition.annotations?.idempotentHint, false);
    }
    const omitted = await client.callTool({ name: 'ui_send_experimental', arguments: args });
    assert.notEqual(omitted.isError, true); assert.deepEqual(calls, ['ui_send_experimental']);
    const invalid = await client.callTool({ name: 'ui_send_experimental', arguments: { ...args, coordinates: [1, 2] } });
    assert.equal(invalid.isError, true); assert.deepEqual(calls, ['ui_send_experimental']);
  } finally { await client.close(); await server.close(); }
});
test('explicitly declining foreground control acknowledgement does not dispatch a UI workflow', async () => {
  const f = fixture();
  await f.service.execute('ui_send_experimental', { ...args, acknowledge_foreground_control: false });
  assert.equal(f.bridge.sent.length, 0);
});

test('single workflow binds fresh process, session and selected track and never passes caller controls', async () => {
  const f = fixture();
  const result = await f.service.execute('ui_send_experimental', args);
  assert.equal(result.outcome, 'delivered_unverified'); assert.equal(f.bridge.sent.length, 1);
  const wire = f.bridge.sent[0]!;
  assert.equal(wire.workflowVersion, 1); assert.equal(wire.workflow, 'send'); assert.equal(wire.expectedPid, 123); assert.equal(wire.expectedSessionToken, token);
  assert.deepEqual((wire.targetEvidence as Row).selectedTracks, [{ id: 'track-1', name: 'Track' }]);
  assert.equal((wire.targetEvidence as Row).expectedSelectedTrackToken, token);
  assert.equal(Object.hasOwn(wire.arguments as Row, 'expected_session_path'), false);
  f.bridge.settled.resolve(); await f.bridge.settled.promise; await Promise.resolve(); assert.equal(f.releases(), 1);
});

test('mismatched selection stops before native dispatch', async () => {
  const f = fixture(); f.host.selected = false;
  const result = await f.service.execute('ui_send_experimental', args);
  assert.equal(result.error_code, 'selection_changed'); assert.equal(result.delivered, false); assert.equal(f.bridge.sent.length, 0); assert.equal(f.releases(), 1);
});

test('timeout remains unknown and retains lock until the helper settles', async () => {
  const f = fixture(); f.bridge.fail = true;
  const result = await f.service.execute('ui_send_experimental', args);
  assert.equal(result.outcome, 'outcome_unknown'); assert.equal(result.delivered, null); assert.equal(f.bridge.sent.length, 1); assert.equal(f.releases(), 0);
  const blocked = await f.service.execute('ui_send_experimental', args);
  assert.equal(blocked.error_code, 'pending_write'); assert.equal(f.bridge.sent.length, 1);
  f.bridge.settled.resolve(); await f.bridge.settled.promise; await Promise.resolve(); assert.equal(f.releases(), 1);
});

test('session change discards after-session readback, without replay', async () => {
  const f = fixture(); f.bridge.onDispatch = () => { f.host.sessionPath = '/Sessions/Other.ptx'; };
  const result = await f.service.execute('ui_send_experimental', args);
  assert.equal(result.outcome, 'outcome_unknown'); assert.equal(result.cause_code, 'session_changed'); assert.deepEqual(result.readback, {});
  assert.equal(f.bridge.sent.length, 1); f.bridge.settled.resolve();
});

test('single-track workflow is not dispatched without a selected-track token', async () => {
  const f = fixture(); f.bridge.selectedTrackToken = undefined;
  const result = await f.service.execute('ui_send_experimental', args);
  assert.equal(result.delivered, false); assert.equal(f.bridge.sent.length, 0); assert.equal(f.releases(), 1);
});

test('multi-track workflow uses the independent selected-tracks token', async () => {
  const f = folderFixture('TFormat_Stereo');
  f.host.additionalTracks = [{ id: 'track-2', name: 'Track 2' }];
  const result = await f.service.execute('ui_track_structure_experimental', { ...folderArgs, track_ids: ['track-1', 'track-2'] });
  const evidence = f.bridge.sent[0]?.targetEvidence as Row;
  assert.equal(result.delivered, true); assert.equal(f.bridge.sent.length, 1);
  assert.deepEqual(evidence.selectedTracks, [{ id: 'track-1', name: 'Track' }, { id: 'track-2', name: 'Track 2' }]);
  assert.equal(evidence.expectedSelectedTrackToken, f.bridge.selectedTracksToken);
  assert.notEqual(evidence.expectedSelectedTrackToken, f.bridge.selectedTrackToken);
  f.bridge.settled.resolve(); await f.bridge.settled.promise; await Promise.resolve(); assert.equal(f.releases(), 1);
});

test('multi-track workflow is not dispatched with only a single-track token', async () => {
  const f = folderFixture('TFormat_Stereo'); f.host.additionalTracks = [{ id: 'track-2', name: 'Track 2' }];
  f.bridge.selectedTracksToken = undefined;
  const result = await f.service.execute('ui_track_structure_experimental', { ...folderArgs, track_ids: ['track-1', 'track-2'] });
  assert.equal(result.delivered, false); assert.equal(f.bridge.sent.length, 0); assert.equal(f.releases(), 1);
});

test('selected-track token change during a non-structural workflow prevents verification', async () => {
  const f = fixture(), changedToken = 'c'.repeat(64);
  f.bridge.result = { ok: true, delivered: true, verified: true, outcome: 'verified',
    stages: [{ phase: 'apply', effect: 'target', status: 'acknowledged' }], foregroundEffect: true,
    readback: { slot_assignment: { status: 'matched' }, level: { status: 'matched' } }, details: { track_id: 'track-1', slot: 'A' } };
  f.bridge.onDispatch = () => { f.bridge.selectedTrackToken = changedToken; };
  const result = await f.service.execute('ui_send_experimental', args);
  assert.equal(f.bridge.sent.length, 1);
  assert.equal(((f.bridge.sent[0]!.targetEvidence as Row).expectedSelectedTrackToken), token);
  assert.equal(result.verified, false); assert.notEqual(result.outcome, 'verified');
  assert.equal(result.cause_code, 'selection_changed');
  f.bridge.settled.resolve(); await f.bridge.settled.promise; await Promise.resolve(); assert.equal(f.releases(), 1);
});

test('pending or timed-out selection without a task ID remains locked after unrelated task status', async () => {
  for (const outcome of ['pending', 'unknown'] as const) {
    const f = selectionFixture(new PtslCommandError(outcome === 'unknown' ? 'Selection command timed out' : 'Selection is still pending', {
      command: 'SelectTracksByName', outcome, header: { status: 2 },
    }));
    const result = await f.service.execute('ui_clip_gain_experimental', clipArgs);
    assert.equal(result.outcome, 'outcome_unknown'); assert.equal(f.host.selectedWrites, 1);
    assert.equal(f.bridge.sent.length, 0); assert.equal(f.releases(), 0);
    f.host.taskStatusResponses.set('unrelated-task', { task_id: 'unrelated-task', status: 3 });
    const status = await f.service.execute('get_task_status', { task_id: 'unrelated-task' });
    assert.deepEqual(f.host.taskStatusCalls, ['unrelated-task']);
    assert.equal(status.pending_write_released, false); assert.equal(f.releases(), 0);
    const blocked = await f.service.execute('ui_clip_gain_experimental', clipArgs);
    assert.equal(blocked.error_code, 'pending_write'); assert.equal(f.bridge.sent.length, 0); assert.equal(f.releases(), 0);
  }
});

test('selection task releases the lock only for its terminal task status', async () => {
  const taskId = 'selection-task';
  const f = selectionFixture(new PtslCommandError('Selection is still pending', {
    command: 'SelectTracksByName', outcome: 'pending', header: { status: 2, task_id: taskId },
  }));
  const initial = await f.service.execute('ui_clip_gain_experimental', clipArgs);
  assert.equal(initial.outcome, 'outcome_unknown'); assert.equal(f.host.selectedWrites, 1);
  assert.equal(f.bridge.sent.length, 0); assert.equal(f.releases(), 0);

  f.host.taskStatusResponses.set('other-task', { task_id: 'other-task', status: 3 });
  const other = await f.service.execute('get_task_status', { task_id: 'other-task' });
  assert.equal(other.pending_write_released, false); assert.equal(f.releases(), 0);
  f.host.taskStatusResponses.set(taskId, { task_id: taskId, status: 2 });
  const pending = await f.service.execute('get_task_status', { task_id: taskId });
  assert.equal(pending.pending_write_released, false); assert.equal(f.releases(), 0);
  f.host.taskStatusResponses.set(taskId, { task_id: taskId, status: 3 });
  const terminal = await f.service.execute('get_task_status', { task_id: taskId });
  assert.equal(terminal.pending_write_released, true); assert.equal(f.releases(), 1);
  assert.deepEqual(f.host.taskStatusCalls, ['other-task', taskId, taskId]);

  f.host.selectError = undefined;
  const next = await f.service.execute('ui_clip_gain_experimental', clipArgs);
  assert.notEqual(next.error_code, 'pending_write'); assert.equal(f.host.selectedWrites, 1);
  assert.equal(f.bridge.sent.length, 1); assert.equal(f.releases(), 1);
  f.bridge.settled.resolve(); await f.bridge.settled.promise; await Promise.resolve(); assert.equal(f.releases(), 2);
});
