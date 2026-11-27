import test from 'node:test';
import assert from 'node:assert/strict';
import { HuiTools, type HuiContext } from '../src/hui-tools.js';
import type { UiGateway } from '../src/ui-bridge.js';

type Row = Record<string, unknown>;
class FakeHui implements UiGateway {
  sent: Array<{ op: string; fields: Row }> = [];
  connected = true; error: string | undefined;
  strips: Row[] = Array.from({ length: 8 }, (_, channel) => ({ channel, name: channel === 0 ? 'DX1' : channel === 1 ? 'DX2' : '', fader: channel === 0 ? 9000 : null, leds: channel === 0 ? { mute: false } : {}, vpot: null }));
  onSend?: (op: string, fields: Row) => void;
  async request(op: string, fields: Row = {}): Promise<Row> {
    if (this.error) return { id: '1', ok: false, error: this.error };
    if (op === 'status') return { id: '1', ok: true, state: { host_connected: this.connected, ping_count: 3, strips: structuredClone(this.strips) } };
    this.sent.push({ op, fields }); this.onSend?.(op, fields);
    return { id: '1', ok: true, sent: fields, ...(op === 'ramp' ? { sent_messages: 12, duration_ms: 500 } : {}) };
  }
  close(): void {}
}
const context = (state = 'TState_TransportPlaying', armed = false): HuiContext => ({ transport: async () => ({ state, record_armed: armed }), assertIdentity: async () => {} });
const target = { channel: 0, expected_strip_name: 'DX1' };

test('state is read-only and explains setup when Pro Tools is not connected', async () => {
  const hui = new FakeHui(); const tools = new HuiTools(hui);
  const state = await tools.execute('hui_get_state', {}, context());
  assert.deepEqual([state.host_connected, Object.hasOwn(state, 'how_to_connect'), (state.strips as Row[])[0]!.fader], [true, false, 9000]);
  hui.connected = false;
  assert.match(String((await tools.execute('hui_get_state', {}, context())).how_to_connect), /Peripherals > MIDI Controllers/);
  assert.equal(hui.sent.length, 0);
  hui.error = 'hui_in_use_by_another_client';
  await assert.rejects(tools.execute('hui_get_state', {}, context()), /Another AI client is using the virtual HUI/);
});

test('permissions separate mix writes from navigation', () => {
  const tools = new HuiTools(new FakeHui());
  assert.deepEqual(['hui_get_state', 'hui_set_fader', 'hui_write_fader_ramp', 'hui_bank'].map(tool => tools.permissionFor(tool, {})), [undefined, 'mix', 'mix', 'navigation']);
  assert.deepEqual(['select', 'mute', 'solo'].map(name => tools.permissionFor('hui_strip_switch', { switch: name })), ['navigation', 'mix', 'mix']);
  assert.throws(() => tools.permissionFor('hui_strip_switch', { switch: 'record' }), /Unknown strip switch/);
});

test('a fader write names its strip, refuses a changed bank and verifies the echoed position', async () => {
  const hui = new FakeHui(); const tools = new HuiTools(hui);
  hui.onSend = (_op, fields) => { hui.strips[0]!.fader = (fields.value as number) - 16; };
  const moved = await tools.execute('hui_set_fader', { ...target, value: 12000 }, context());
  assert.deepEqual([moved.fader_before, moved.fader_after, moved.verified], [9000, 11984, true]);
  assert.deepEqual(hui.sent[0], { op: 'fader', fields: { channel: 0, value: 12000, touch: true } });
  hui.onSend = undefined;
  assert.equal((await tools.execute('hui_set_fader', { ...target, value: 3000 }, context())).verified, false);
  await assert.rejects(tools.execute('hui_set_fader', { channel: 0, expected_strip_name: 'DX2', value: 1 }, context()), /shows "DX1", not the expected "DX2"/);
  await assert.rejects(tools.execute('hui_set_fader', { channel: 0, value: 1 }, context()), /expected_strip_name is required/);
  await assert.rejects(tools.execute('hui_set_fader', { ...target, channel: 8, value: 1 }, context()), /channel must be/);
  await assert.rejects(tools.execute('hui_set_fader', { ...target, value: 16384 }, context()), /value must be/);
  await assert.rejects(tools.execute('hui_set_fader', { ...target, value: 1 }, context('TState_TransportStopped', true)), /record-armed/);
  hui.connected = false;
  await assert.rejects(tools.execute('hui_set_fader', { ...target, value: 1 }, context()), /not talking to the virtual HUI/);
  assert.equal(hui.sent.length, 2);
});

test('a ramp needs playback, validates its points and never claims the automation was recorded', async () => {
  const hui = new FakeHui(); const tools = new HuiTools(hui);
  const points = [{ ms: 0, value: 9000 }, { ms: 250, value: 12000 }, { ms: 500, value: 9000 }];
  const done = await tools.execute('hui_write_fader_ramp', { ...target, points }, context());
  assert.deepEqual([done.verified, done.sent_messages, done.transport_at_start], [false, 12, 'TState_TransportPlaying']);
  assert.deepEqual(hui.sent[0], { op: 'ramp', fields: { channel: 0, points } });
  await assert.rejects(tools.execute('hui_write_fader_ramp', { ...target, points }, context('TState_TransportStopped')), /not playing/);
  assert.equal((await tools.execute('hui_write_fader_ramp', { ...target, points, while_stopped: true }, context('TState_TransportStopped'))).verified, false);
  for (const bad of [[{ ms: 0, value: 1 }], [{ ms: 5, value: 1 }, { ms: 9, value: 2 }], [{ ms: 0, value: 1 }, { ms: 0, value: 2 }], [{ ms: 0, value: 1 }, { ms: 10, value: 99999 }], [{ ms: 0, value: 1 }, { ms: 600001, value: 2 }]]) {
    await assert.rejects(tools.execute('hui_write_fader_ramp', { ...target, points: bad }, context()), /points|ramp/i, JSON.stringify(bad));
  }
  assert.equal(hui.sent.length, 2);
});

test('strip switches and bank moves report what the surface showed before and after', async () => {
  const hui = new FakeHui(); const tools = new HuiTools(hui);
  hui.onSend = op => { if (op === 'switch') (hui.strips[0]!.leds as Row).mute = true; if (op === 'bank') hui.strips[0]!.name = 'AMB1'; };
  const mute = await tools.execute('hui_strip_switch', { ...target, switch: 'mute' }, context());
  assert.deepEqual([mute.light_before, mute.light_after, mute.verified], [false, true, true]);
  assert.deepEqual(hui.sent[0]!.fields, { zone: 0, port: 2, action: 'click' });
  const solo = await tools.execute('hui_strip_switch', { ...target, switch: 'solo' }, context());
  assert.deepEqual([solo.light_before, solo.verified], [null, false]);
  const bank = await tools.execute('hui_bank', { direction: 'right' }, context());
  assert.deepEqual([(bank.strip_names_before as string[])[0], (bank.strip_names_after as string[])[0], bank.verified], ['DX1', 'AMB1', true]);
  await assert.rejects(tools.execute('hui_bank', { direction: 'up' }, context()), /direction/);
});
