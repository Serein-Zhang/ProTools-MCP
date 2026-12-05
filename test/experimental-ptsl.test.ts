import assert from 'node:assert/strict';
import test from 'node:test';
import { ProToolsService, type CatalogAccess } from '../src/service.js';
import { PtslCommandError, type PtslGateway, type PtslResult } from '../src/ptsl.js';
import type { CatalogCommand } from '../src/catalog.js';

type Row = Record<string, unknown>;
const path = '/Sessions/Experimental.ptx';
const ids: Record<string, number> = { CreateSignalPath: 146, SetTrackControlBreakpoints: 150, GetExportMixSourceList: 128, GetRendererOutSignalPath: 163, GetTrackMainOutputAssignments: 165 };
const command = (name: string): CatalogCommand => {
  const canonical = name.replace(/^CId_/, '');
  if (!(canonical in ids)) throw new Error('unknown');
  return { id: ids[canonical]!, name: canonical, aliases: [`CId_${canonical}`], evidence: 'descriptor-only',
    ...(canonical === 'GetRendererOutSignalPath' ? {} : { requestType: `ptsl.${canonical}RequestBody` }) };
};
const messageFields: Record<string, Array<[string, string, string?, boolean?]>> = {
  'ptsl.CreateSignalPathRequestBody': [['signalpath_name', 'string'], ['signalpath_type', 'enum', 'ptsl.SignalPathType'], ['signalpath_format', 'enum', 'ptsl.StemFormat']],
  'ptsl.TimelineLocation': [['location', 'string'], ['time_type', 'enum', 'ptsl.TimelineLocationType']],
};
const catalog: CatalogAccess = {
  getCommand: command, validateRequest: (_name, input) => input as Row,
  describeType: name => {
    const fields = messageFields[name];
    if (fields) return { kind: 'message', schema: { name, totalFields: fields.length,
      fields: fields.map(([field, type, typeName, repeated], index) => ({ name: field, number: index + 1, type, typeName, repeated: repeated === true })) } };
    return { kind: 'enum', schema: { values: name === 'ptsl.SignalPathType'
      ? [{ name: 'SPType_Unknown', number: 0 }, { name: 'SPType_Bus', number: 3 }]
      : [{ name: 'SFormat_Unknown', number: 0 }, { name: 'SFormat_Stereo', number: 2 }] } };
  },
  search: () => ({ total: 0, offset: 0, limit: 25, commands: [] }), describe: () => ({}),
};
const response = (body: Row): PtslResult => ({ header: { status: 3 }, body, warnings: [] });
class Host implements PtslGateway {
  state = 'TState_TransportStopped'; armed = false; sessionPath = path;
  tracks: Row[] = [{ id: 'track-1', name: 'Track', track_attributes: { is_selected: true } }];
  writes: Array<{ name: string; body: Row }> = [];
  reads: string[] = []; readRequests: Array<{ name: string; body: Row }> = []; fail: 'timeout' | 'reject' | 'pending' | undefined;
  onRead?: (name: string) => void;
  onWrite?: (name: string) => void;
  close(): void {}
  async request(name: Parameters<PtslGateway['request']>[0]): Promise<PtslResult> {
    if (name === 'GetSessionName') return response({ session_name: 'Experimental' });
    if (name === 'GetSessionPath') return response({ session_path: { path: this.sessionPath } });
    if (name === 'GetTransportState') return response({ current_setting: this.state });
    if (name === 'GetTransportArmed') return response({ is_transport_armed: this.armed });
    if (name === 'GetTrackList') return response({ track_list: structuredClone(this.tracks), pagination_response: { total: this.tracks.length, offset: 0, limit: 500 } });
    throw new Error(`Unexpected request ${name}`);
  }
  async requestKnownCommand(cmd: { id: number; name: string; effect: string }, body: Row = {}): Promise<PtslResult> {
    if (cmd.effect === 'read') {
      this.reads.push(cmd.name); this.readRequests.push({ name: cmd.name, body: structuredClone(body) }); this.onRead?.(cmd.name);
      if (cmd.name === 'GetExportMixSourceList') return response({ source_list: [] });
      if (cmd.name === 'GetRendererOutSignalPath') return response({});
      if (cmd.name === 'GetTrackMainOutputAssignments') return response({ signalpath_ids: [] });
      throw new Error(`Unexpected read ${cmd.name}`);
    }
    this.writes.push({ name: cmd.name, body: structuredClone(body) });
    this.onWrite?.(cmd.name);
    if (this.fail === 'timeout') throw new Error('deadline exceeded');
    if (this.fail === 'reject') throw new PtslCommandError('host refused', { command: cmd.name, outcome: 'failed', header: { status: 4 }, body: {}, commandErrors: [{ message: 'refused' }] });
    if (this.fail === 'pending') throw new PtslCommandError('pending', { command: cmd.name, outcome: 'pending', header: { status: 1, task_id: 'task-1' }, body: {} });
    return response(cmd.name === 'CreateSignalPath' ? { signalpath_info: { id: 'new', name: body.signalpath_name } } : {});
  }
}
const signalArgs = { expected_session_path: path, params: { name: 'Bus', type: 'SPType_Bus', format: 'SFormat_Stereo' } };

test('experimental writes validate permission, stopped transport and exact path before dispatch', async () => {
  const host = new Host();
  const denied = await new ProToolsService(host, { catalog }).execute('create_signal_path_experimental', signalArgs);
  assert.equal(denied.error_code, 'permission_denied'); assert.deepEqual(host.writes, []);
  const service = new ProToolsService(host, { catalog, permissions: ['routing'] });
  host.state = 'TState_TransportPlaying';
  assert.equal((await service.execute('create_signal_path_experimental', signalArgs)).error_code, 'stopped_unarmed_transport_required');
  host.state = 'TState_TransportStopped'; host.armed = true;
  assert.equal((await service.execute('create_signal_path_experimental', signalArgs)).error_code, 'stopped_unarmed_transport_required');
  host.armed = false;
  assert.equal((await service.execute('create_signal_path_experimental', { ...signalArgs, expected_session_path: '/sessions/Experimental.ptx' })).error_code, 'session_mismatch');
  assert.deepEqual(host.writes, []);
});

test('a changed request descriptor fails closed before any write', async () => {
  const host = new Host();
  const mismatched: CatalogAccess = { ...catalog, describeType(name) {
    const described = catalog.describeType(name);
    if (name !== 'ptsl.CreateSignalPathRequestBody') return described;
    const schema = described.schema as Row;
    return { kind: 'message', schema: { ...schema, fields: (schema.fields as Row[]).map(field =>
      field.name === 'signalpath_name' ? { ...field, type: 'bytes' } : field) } };
  } };
  const service = new ProToolsService(host, { catalog: mismatched, permissions: ['routing'] });
  const result = await service.execute('create_signal_path_experimental', signalArgs);
  assert.equal(result.error_code, 'catalog_unavailable');
  assert.deepEqual(host.writes, []);
});

test('explicitly declining the experimental write acknowledgement sends no PTSL writes', async () => {
  const signalHost = new Host(); const signalService = new ProToolsService(signalHost, { catalog, permissions: ['routing'] });
  await signalService.execute('create_signal_path_experimental', { ...signalArgs, acknowledge_host_limitations: false });
  assert.deepEqual(signalHost.writes, []);
});

test('transport change before send blocks the write and a timeout is never replayed', async () => {
  const host = new Host(); const service = new ProToolsService(host, { catalog, permissions: ['routing'] });
  host.onRead = name => { if (name === 'GetTrackMainOutputAssignments') host.state = 'TState_TransportPlaying'; };
  assert.equal((await service.execute('create_signal_path_experimental', signalArgs)).error_code, 'stopped_unarmed_transport_required');
  assert.equal(host.writes.length, 0);
  host.onRead = undefined; host.state = 'TState_TransportStopped'; host.fail = 'timeout';
  const unknown = await service.execute('create_signal_path_experimental', signalArgs);
  assert.equal(unknown.outcome, 'outcome_unknown'); assert.equal(unknown.delivered, null); assert.equal(host.writes.length, 1);
});

test('host rejection and pending writes preserve evidence and block a second mutation', async () => {
  const host = new Host(); host.fail = 'reject'; const service = new ProToolsService(host, { catalog, permissions: ['routing'] });
  const rejected = await service.execute('create_signal_path_experimental', signalArgs);
  assert.equal(rejected.outcome, 'host_rejected'); assert.equal(rejected.host_accepted, false); assert.ok(rejected.raw_host_response);
  host.fail = 'pending';
  const pending = await service.execute('create_signal_path_experimental', signalArgs);
  assert.equal(pending.outcome, 'outcome_unknown');
  const blocked = await service.execute('create_signal_path_experimental', signalArgs);
  assert.equal(blocked.error_code, 'pending_write'); assert.equal(host.writes.length, 2);
});

test('signal creation preserves the one-to-one native payload without treating the reply as proof', async () => {
  const host = new Host(); const service = new ProToolsService(host, { catalog, permissions: ['routing'] });
  const result = await service.execute('create_signal_path_experimental', signalArgs);
  assert.deepEqual(host.writes, [{ name: 'CreateSignalPath', body: { signalpath_name: 'Bus', signalpath_type: 'SPType_Bus', signalpath_format: 'SFormat_Stereo' } }]);
  assert.equal(result.host_accepted, true); assert.equal(result.verified, false); assert.equal(result.outcome, 'delivered_unverified');
});

test('a session switch after host acceptance discards readback', async () => {
  const host = new Host(); host.onWrite = () => { host.sessionPath = '/Sessions/Other.ptx'; };
  const service = new ProToolsService(host, { catalog, permissions: ['routing'] });
  const result = await service.execute('create_signal_path_experimental', signalArgs);
  assert.equal(result.outcome, 'outcome_unknown'); assert.equal(result.host_accepted, true); assert.equal(result.verified, false);
  assert.equal(host.writes.length, 1);
});

test('generic entry refuses the dedicated command and the removed Private API writer', async () => {
  const host = new Host(); const service = new ProToolsService(host, { catalog, permissions: ['mix', 'routing'] });
  await assert.rejects(service.execute('execute_command', { command: 'CId_SetTrackControlBreakpoints', expected_session_path: path, params: {} }), /Private API/);
  await assert.rejects(service.execute('execute_command', { command: 'CreateSignalPath', expected_session_path: path, params: {} }), /create_signal_path_experimental/);
  assert.equal(host.writes.length, 0);
});
