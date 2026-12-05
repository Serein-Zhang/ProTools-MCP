import test from 'node:test';
import assert from 'node:assert/strict';
import { ProToolsService } from '../src/service.js';
import type { PtslGateway, PtslResult } from '../src/ptsl.js';

type Row = Record<string, unknown>;
type TypedCommand = Parameters<PtslGateway['request']>[0];
type NativeCommand = { id: number; name: string; effect: string };
const sessionPath = '/Sessions/Transport.ptx';

class FakeTransportGateway implements PtslGateway {
  name = 'Transport';
  path = sessionPath;
  state: string;
  armed: boolean;
  typed: Array<{ command: TypedCommand; params: Row }> = [];
  native: Array<{ command: NativeCommand; params: Row }> = [];

  constructor(state = 'TState_TransportStopped', armed = false) {
    this.state = state;
    this.armed = armed;
  }

  close(): void {}

  async request(command: TypedCommand, params: Row = {}): Promise<PtslResult> {
    this.typed.push({ command, params });
    let body: Row;
    switch (command) {
      case 'GetSessionName': body = { session_name: this.name }; break;
      case 'GetSessionPath': body = { session_path: { path: this.path } }; break;
      case 'GetTransportState': body = { current_setting: this.state }; break;
      case 'GetTransportArmed': body = { is_transport_armed: this.armed }; break;
      default: throw new Error(`Unexpected typed command: ${command}`);
    }
    return { body, header: { status: 3 }, warnings: [] };
  }

  async requestKnownCommand(command: NativeCommand, params: Row = {}): Promise<PtslResult> {
    this.native.push({ command, params: structuredClone(params) });
    switch (command.name) {
      case 'PlayHalfSpeed': this.state = 'TState_TransportPlayingHalfSpeed'; break;
      case 'ToggleRecordEnable': this.armed = !this.armed; break;
      case 'RecordHalfSpeed': this.state = 'TState_TransportRecordingHalfSpeed'; this.armed = true; break;
      default: throw new Error(`Unexpected native command: ${command.name}`);
    }
    return { body: { accepted: true }, header: { status: 3 }, warnings: [] };
  }
}

function service(gateway: FakeTransportGateway): ProToolsService {
  return new ProToolsService(gateway, { permissions: ['transport', 'recording'] });
}

test('every transport action requires the exact expected session path', async () => {
  const actions: Array<{ action: string; params: Row; confirm?: true }> = [
    { action: 'play_half_speed', params: {} },
    { action: 'toggle_record_enable', params: {}, confirm: true },
    { action: 'record_half_speed', params: {}, confirm: true },
  ];
  for (const action of actions) {
    const gateway = new FakeTransportGateway();
    await assert.rejects(service(gateway).execute('transport_command', { ...action }));
    assert.deepEqual(gateway.native, [], `${action.action} must not reach PTSL without expected_session_path`);
    assert.deepEqual(gateway.typed, [], `${action.action} must validate its guard before reading host state`);
  }
});

test('recording transport actions require explicit confirm true', async () => {
  for (const action of ['toggle_record_enable', 'record_half_speed']) {
    for (const confirm of [undefined, false]) {
      const gateway = new FakeTransportGateway();
      await assert.rejects(service(gateway).execute('transport_command', {
        action, params: {}, expected_session_path: sessionPath,
        ...(confirm === undefined ? {} : { confirm }),
      }));
      assert.deepEqual(gateway.native, [], `${action} with confirm=${String(confirm)} must not reach PTSL`);
    }
  }
});

test('half-speed playback starts only from stopped and unarmed, then verifies its exact transport state', async () => {
  for (const [state, armed] of [
    ['TState_TransportPlaying', false],
    ['TState_TransportScrub', false],
    ['TState_TransportStopped', true],
  ] as const) {
    const gateway = new FakeTransportGateway(state, armed);
    await assert.rejects(service(gateway).execute('transport_command', {
      action: 'play_half_speed', params: {}, expected_session_path: sessionPath,
    }));
    assert.deepEqual(gateway.native, [], `${state}, armed=${armed} must be refused before PlayHalfSpeed`);
  }

  const gateway = new FakeTransportGateway();
  const result = await service(gateway).execute('transport_command', {
    action: 'play_half_speed', params: {}, expected_session_path: sessionPath,
  });
  assert.deepEqual(gateway.native, [{ command: { id: 66, name: 'PlayHalfSpeed', effect: 'transport' }, params: {} }]);
  assert.deepEqual(result.readback, { state: 'TState_TransportPlayingHalfSpeed', record_armed: false });
  assert.equal(result.verified, true);
});

test('record-enable toggle sends its numeric ID and verifies the changed armed state', async () => {
  const gateway = new FakeTransportGateway();
  const result = await service(gateway).execute('transport_command', {
    action: 'toggle_record_enable', params: {}, expected_session_path: sessionPath, confirm: true,
  });
  assert.deepEqual(gateway.native, [{ command: { id: 65, name: 'ToggleRecordEnable', effect: 'recording' }, params: {} }]);
  assert.deepEqual(result.readback, { state: 'TState_TransportStopped', record_armed: true });
  assert.equal(result.verified, true);
});

test('half-speed recording sends its numeric ID and verifies the recording state', async () => {
  const gateway = new FakeTransportGateway();
  const result = await service(gateway).execute('transport_command', {
    action: 'record_half_speed', params: {}, expected_session_path: sessionPath, confirm: true,
  });
  assert.deepEqual(gateway.native, [{ command: { id: 67, name: 'RecordHalfSpeed', effect: 'recording' }, params: {} }]);
  assert.deepEqual(result.readback, { state: 'TState_TransportRecordingHalfSpeed', record_armed: true });
  assert.equal(result.verified, true);
});

test('scrub actions are not offered: they need the Avid Private API', async () => {
  for (const action of ['begin_scrub', 'continue_scrub', 'end_scrub']) {
    const gateway = new FakeTransportGateway();
    await assert.rejects(service(gateway).execute('transport_command', { action, params: {}, expected_session_path: sessionPath }));
    assert.deepEqual(gateway.native, []);
  }
});
