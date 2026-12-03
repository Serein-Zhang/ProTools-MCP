import test from 'node:test';
import assert from 'node:assert/strict';
import { UiTools, type UiCommand, type UiContext } from '../src/ui-tools.js';
import type { UiGateway } from '../src/ui-bridge.js';
import { ProToolsService } from '../src/service.js';
import type { PtslGateway, PtslResult } from '../src/ptsl.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';

type Row = Record<string, unknown>;
const token = 'a'.repeat(64), trackToken = 'b'.repeat(64), counterToken = 'c'.repeat(64);
const catalog: UiCommand[] = [
  { id: 'clip_mute', label: 'Clip Mute', category: 'edit', description: '' }, { id: 'automation_touch', label: 'Touch', category: 'automation', description: '' },
  { id: 'rx_voice', label: 'RX Voice De-noise', category: 'repair', description: '' }, { id: 'window_mix', label: 'Mix', category: 'window', description: '' },
  { id: 'save', label: 'Save', category: 'session', description: '' }, { id: 'audiosuite_render', label: 'Render', category: 'repair', description: '' }, { id: 'odd', label: 'Odd', category: 'unmapped', description: '' },
];
class FakeUi implements UiGateway {
  sent: Array<{ op: string; fields: Row }> = [];
  state: Row = { running: true, trusted: true, modal: false, textFocus: false, pid: 4242, sessionToken: token, selectedTrackToken: trackToken, selectedTrackName: 'DX 1',
    editCounterToken: counterToken, frontmost: true, windowKind: 'edit', sessionOpen: true, menuScanComplete: true,
    commands: { clip_mute: { available: true, state: false }, automation_touch: { available: true, state: false }, rx_voice: { available: true, state: false },
      window_mix: { available: true, state: true, targetWindowId: 77 }, audiosuite_render: { available: true, state: null }, save: { available: false, reason: 'menu_item_disabled', state: null } },
    controls: { selected_fader: { available: true, value: -6 }, clip_gain: { available: true, value: 0 }, horizontal_zoom: { available: true }, selected_pan: { available: false, reason: 'no_pan_control' } } };
  reply: Row = { ok: true, delivered: true, verified: true, outcome: 'done' };
  permissionReply: Row = { ok: true, trusted: false };
  async request(op: string, fields: Row = {}): Promise<Row> {
    this.sent.push({ op, fields });
    if (op === 'snapshot') return { id: '1', ok: true, state: structuredClone(this.state) };
    if (op === 'requestPermission') return { id: '1', ...this.permissionReply };
    return { id: '1', ...this.reply, state: { leaked: 'never returned' } };
  }
  close(): void {}
  get actions(): Array<{ op: string; fields: Row }> { return this.sent.filter(s => s.op !== 'snapshot'); }
}
const context = (state = 'TState_TransportStopped', armed = false): UiContext & { identityChecks: number } => {
  const c = { identityChecks: 0, transport: async () => ({ state, record_armed: armed }), assertIdentity: async () => { c.identityChecks++; } };
  return c;
};

test('state reads are passive and summarize availability without leaking tokens', async () => {
  const ui = new FakeUi(); const tools = new UiTools(ui, catalog);
  const state = await tools.execute('ui_get_state', {}, context());
  assert.deepEqual([state.accessibility_permission, state.document_identified, state.selected_track_name, state.window_kind], [true, true, 'DX 1', 'edit']);
  assert.deepEqual((state.available_commands as Row[]).map(c => [c.id, c.state]), [['clip_mute', false], ['automation_touch', false], ['rx_voice', false], ['window_mix', true], ['audiosuite_render', null]]);
  assert.deepEqual(state.unavailable_command_reasons, { menu_item_disabled: 1, not_reported: 1 });
  assert.equal(JSON.stringify(state).includes(token), false);
  assert.deepEqual(ui.sent.map(s => s.op), ['snapshot']);
  const one = await tools.execute('ui_get_state', { command: 'save' }, context());
  assert.deepEqual([(one.command as Row).permission, (one.command as Row).reason], ['session', 'menu_item_disabled']);
  await assert.rejects(tools.execute('ui_get_state', { command: 'nope' }, context()), /Unknown UI command/);
  ui.state.trusted = false;
  assert.match(String((await tools.execute('ui_get_state', {}, context())).how_to_enable), /Accessibility/);
  ui.state.trusted = true;
  ui.state.dialogs = [{ title: 'Missing Files', subrole: 'AXDialog', modal: true }];
  ui.state.mixGroups = [{ name: '<全部>', symbol: '!', active: true, allGroup: true }, { name: '对白', symbol: 'a', active: false, allGroup: false }];
  const withGroups = await tools.execute('ui_get_state', {}, context());
  assert.deepEqual(withGroups.dialog_titles, ['Missing Files']);
  assert.deepEqual(withGroups.active_mix_groups, ['<全部>']);
  assert.deepEqual(withGroups.mix_groups, [{ name: '<全部>', symbol: '!', active: true, all_group: true }, { name: '对白', symbol: 'a', active: false, all_group: false }]);
});

test('each action needs the permission of its category and unknown names are refused', () => {
  const tools = new UiTools(new FakeUi(), catalog);
  assert.deepEqual(['clip_mute', 'automation_touch', 'rx_voice', 'window_mix', 'save', 'odd'].map(command => tools.permissionFor('ui_invoke', { command })),
    ['editing', 'mix', 'editing', 'navigation', 'session', 'advanced']);
  assert.deepEqual(['selected_fader', 'clip_gain', 'waveform_zoom'].map(control => tools.permissionFor('ui_adjust', { control })), ['mix', 'editing', 'navigation']);
  assert.equal(tools.permissionFor('ui_get_state', {}), undefined);
  assert.throws(() => tools.permissionFor('ui_invoke', { command: 'format_disk' }), /Unknown UI command/);
  assert.throws(() => tools.permissionFor('ui_adjust', { control: 'master_fader' }), /Unknown control/);
});

test('an invoke binds to the observed process, document and window state and is sent exactly once', async () => {
  const ui = new FakeUi(); const tools = new UiTools(ui, catalog); const c = context('TState_TransportPlaying');
  const mute = await tools.execute('ui_invoke', { command: 'clip_mute' }, c);
  assert.deepEqual([mute.delivered, mute.verified, mute.state_before, Object.hasOwn(mute, 'state'), Object.hasOwn(mute, 'id')], [true, true, false, false, false]);
  const sent = ui.actions[0]!.fields;
  assert.deepEqual([sent.command, sent.expectedPid, sent.expectedSessionToken, Object.hasOwn(sent, 'expectedWindowVisible'), Object.hasOwn(sent, 'transportState')], ['clip_mute', 4242, token, false, false]);
  assert.ok((sent.deadline as number) > Date.now() && (sent.deadline as number) <= Date.now() + 8000);
  assert.equal(c.identityChecks, 1);
  await tools.execute('ui_invoke', { command: 'rx_voice' }, c);
  assert.deepEqual([ui.actions[1]!.fields.expectedWindowVisible, Object.hasOwn(ui.actions[1]!.fields, 'expectedWindowId')], [false, false]);
  await tools.execute('ui_invoke', { command: 'window_mix' }, c);
  assert.deepEqual([ui.actions[2]!.fields.expectedWindowVisible, ui.actions[2]!.fields.expectedWindowId], [true, 77]);
  await tools.execute('ui_invoke', { command: 'automation_touch' }, c);
  assert.deepEqual([ui.actions[3]!.fields.transportState, ui.actions[3]!.fields.recordArmed, ui.actions[3]!.fields.transportStopped], ['TransportPlaying', false, false]);
  assert.equal(ui.actions.length, 4);
  ui.reply = { ok: true, delivered: true, verified: false, displayObservation: { visible: true, targetWindowId: 9, originSessionToken: token } };
  const shown = await tools.execute('ui_invoke', { command: 'clip_mute' }, c);
  assert.deepEqual(shown.displayObservation, { visible: true, targetWindowId: 9 });
  assert.equal(JSON.stringify(shown).includes(token), false);
  ui.reply = { ok: false, delivered: false, verified: false, error: 'menu_item_disabled' };
  const failed = await tools.execute('ui_invoke', { command: 'clip_mute' }, c);
  assert.deepEqual([failed.ok, failed.error, failed.verified], [false, 'menu_item_disabled', false]);
  assert.match(String(failed.note), /did not deliver/);
  assert.deepEqual(failed.helper_state, { frontmost: null, dialog_open: null, text_field_focused: null, session_open: null, document_identified: false });
  assert.equal(ui.actions.length, 6);
});

test('cancellation stops the first UI action after its preflight, including the permission prompt', async () => {
  const ui = new FakeUi(); const tools = new UiTools(ui, catalog);
  const c = { ...context(), beginWrite: () => { throw new Error('cancelled before dispatch'); } };
  await assert.rejects(tools.execute('ui_invoke', { command: 'automation_touch' }, c), /cancelled before dispatch/);
  await assert.rejects(tools.execute('ui_adjust', { control: 'clip_gain', ticks: 2 }, c), /cancelled before dispatch/);
  await assert.rejects(tools.execute('ui_request_permission', {}, c), /cancelled before dispatch/);
  assert.equal(ui.actions.length, 0);
});

test('unsafe interface states stop an action before anything is sent', async () => {
  for (const [change, pattern] of [[{ trusted: false }, /Accessibility permission/], [{ modal: true }, /dialog is open/], [{ modal: null }, /dialog/], [{ textFocus: true }, /text field/],
    [{ sessionToken: null }, /could not be identified/], [{ sessionToken: 'no-session' }, /could not be identified/], [{ running: false }, /not running/]] as Array<[Row, RegExp]>) {
    const ui = new FakeUi(); Object.assign(ui.state, change);
    await assert.rejects(new UiTools(ui, catalog).execute('ui_invoke', { command: 'clip_mute' }, context()), pattern, JSON.stringify(change));
    assert.equal(ui.actions.length, 0);
  }
  const ui = new FakeUi(); const tools = new UiTools(ui, catalog);
  await assert.rejects(tools.execute('ui_invoke', { command: 'save' }, context()), /not available now: menu_item_disabled/);
  await assert.rejects(tools.execute('ui_invoke', { command: 'automation_touch' }, context('TState_TransportStopped', true)), /record-armed/);
  await assert.rejects(tools.execute('ui_invoke', { command: 'automation_touch' }, context('TState_TransportRecording')), /record/);
  await assert.rejects(tools.execute('ui_invoke', { command: 'automation_touch' }, context('TState_TransportFastForward')), /does not allow/);
  assert.equal(ui.actions.length, 0);
});

test('adjustments carry the selected-track token, enforce the expected track and bound the step', async () => {
  const ui = new FakeUi(); const tools = new UiTools(ui, catalog);
  const fader = await tools.execute('ui_adjust', { control: 'selected_fader', ticks: -3, expected_track_name: 'DX 1' }, context('TState_TransportPlaying'));
  assert.deepEqual([fader.control, fader.ticks, fader.selected_track_name, fader.value_before], ['selected_fader', -3, 'DX 1', -6]);
  assert.deepEqual([ui.actions[0]!.fields.expectedSelectedTrackToken, ui.actions[0]!.fields.transportState, Object.hasOwn(ui.actions[0]!.fields, 'expectedEditCounterToken')], [trackToken, 'TransportPlaying', false]);
  await tools.execute('ui_adjust', { control: 'clip_gain', ticks: 2 }, context());
  assert.deepEqual([ui.actions[1]!.fields.expectedEditCounterToken, ui.actions[1]!.fields.transportStopped], [counterToken, true]);
  await tools.execute('ui_adjust', { control: 'horizontal_zoom', ticks: 1 }, context('TState_TransportRecording', true));
  assert.equal(Object.hasOwn(ui.actions[2]!.fields, 'expectedSelectedTrackToken'), false);
  await assert.rejects(tools.execute('ui_adjust', { control: 'clip_gain', ticks: 1 }, context('TState_TransportPlaying')), /stop playback first/);
  await assert.rejects(tools.execute('ui_adjust', { control: 'selected_fader', ticks: 1, expected_track_name: 'DX 2' }, context()), /not the expected "DX 2"/);
  await assert.rejects(tools.execute('ui_adjust', { control: 'selected_pan', ticks: 1 }, context()), /not available now: no_pan_control/);
  for (const ticks of [0, 11, -11, 1.5, '2']) await assert.rejects(tools.execute('ui_adjust', { control: 'selected_fader', ticks }, context()), /ticks must be/);
  ui.state.selectedTrackToken = null;
  await assert.rejects(tools.execute('ui_adjust', { control: 'selected_fader', ticks: 1 }, context()), /Exactly one track/);
  assert.equal(ui.actions.length, 3);
});

class SessionGateway implements PtslGateway {
  close(): void {}
  async request(command: Parameters<PtslGateway['request']>[0]): Promise<PtslResult> {
    const body: Row = command === 'GetSessionName' ? { session_name: 'S' } : command === 'GetSessionPath' ? { session_path: { path: '/Sessions/S.ptx' } }
      : command === 'GetTransportState' ? { current_setting: 'TState_TransportStopped' } : command === 'GetTransportArmed' ? { is_transport_armed: false } : (() => { throw new Error(`Unexpected ${command}`); })();
    return { body, header: { status: 3 }, warnings: [] };
  }
}

test('MCP preserves unknown UI delivery and marks a native refusal as an error', async () => {
  const ui = new FakeUi();
  const cfg = loadConfig({ PT_MCP_PERMISSIONS: 'editing' });
  const service = new ProToolsService(new SessionGateway(), { ...cfg, ui: new UiTools(ui, catalog) });
  const server = createServer(service, cfg);
  const client = new Client({ name: 'ui-outcome-test', version: '1' });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport); await client.connect(clientTransport);
  try {
    const args = { command: 'audiosuite_render', confirm_audio_processing: true, expected_session_path: '/Sessions/S.ptx' };
    ui.reply = { ok: false, delivered: null, verified: false, outcome: 'audio_suite_button_press_unknown' };
    const refused = await client.callTool({ name: 'ui_invoke', arguments: args });
    const details = refused.structuredContent as Row;
    assert.equal(refused.isError, true);
    assert.deepEqual([details.ok, details.delivered, details.verified, details.outcome, Object.hasOwn(details, 'audio_processing')],
      [false, null, false, 'audio_suite_button_press_unknown', false]);
    assert.match(String(details.note), /could not confirm delivery/);

    ui.reply = { ok: true, delivered: null, verified: true, outcome: 'state_changed' };
    const observed = await client.callTool({ name: 'ui_invoke', arguments: { command: 'clip_mute', expected_session_path: args.expected_session_path } });
    assert.notEqual(observed.isError, true);
    assert.equal((observed.structuredContent as Row).delivered, null);
    assert.equal((observed.structuredContent as Row).verified, true);

    ui.permissionReply = { ok: false, error: 'permission_prohibited' };
    const permission = await client.callTool({ name: 'ui_request_permission', arguments: {} });
    assert.equal(permission.isError, true);
    assert.equal((permission.structuredContent as Row).error, 'permission_prohibited');
  } finally { await client.close(); await server.close(); }
});

test('the service applies permission and exact session path before any UI action, and explains a missing helper', async () => {
  const ui = new FakeUi(); const tools = new UiTools(ui, catalog);
  const readOnly = new ProToolsService(new SessionGateway(), { ui: tools });
  assert.equal((await readOnly.execute('ui_get_state', {})).accessibility_permission, true);
  await assert.rejects(readOnly.execute('ui_invoke', { command: 'clip_mute', expected_session_path: '/Sessions/S.ptx' }), /Permission denied: editing/);
  const editing = new ProToolsService(new SessionGateway(), { ui: tools, permissions: ['editing'] });
  await assert.rejects(editing.execute('ui_invoke', { command: 'clip_mute', expected_session_path: '/Sessions/Other.ptx' }), /does not match the currently open session/);
  await assert.rejects(editing.execute('ui_invoke', { command: 'clip_mute' }), /expected_session_path|path/i);
  await assert.rejects(editing.execute('ui_adjust', { control: 'selected_fader', ticks: 1, expected_session_path: '/Sessions/S.ptx' }), /Permission denied: mix/);
  assert.equal(ui.actions.length, 0);
  const done = await editing.execute('ui_invoke', { command: 'clip_mute', expected_session_path: '/Sessions/S.ptx' });
  assert.deepEqual([done.verified, (done.session as Row).path, ui.actions.length], [true, '/Sessions/S.ptx', 1]);
  await assert.rejects(new ProToolsService(new SessionGateway()).execute('ui_get_state', {}), /UI helper is not available/);
});

test('commands that process audio are refused without an explicit acknowledgement and never reported as verified', async () => {
  const ui = new FakeUi(); const tools = new UiTools(ui, catalog);
  for (const args of [{ command: 'audiosuite_render' }, { command: 'audiosuite_render', confirm_audio_processing: false }, { command: 'audiosuite_render', confirm_audio_processing: 'yes' }]) {
    await assert.rejects(tools.execute('ui_invoke', args, context()), /writes new audio files[\s\S]*Nothing was sent[\s\S]*confirm_audio_processing:true/);
  }
  assert.equal(ui.actions.length, 0);
  ui.reply = { ok: true, delivered: true, verified: false, outcome: 'action_delivered' };
  const sent = await tools.execute('ui_invoke', { command: 'audiosuite_render', confirm_audio_processing: true }, context());
  assert.deepEqual([sent.delivered, sent.verified, ui.actions.length, Object.hasOwn(ui.actions[0]!.fields, 'expectedWindowVisible')], [true, false, 1, false]);
  assert.match(String(sent.audio_processing), /sent once[\s\S]*not checked/);
  // Ordinary commands are unaffected by the flag.
  assert.equal(Object.hasOwn(await tools.execute('ui_invoke', { command: 'clip_mute' }, context()), 'audio_processing'), false);
});

class SequencedUi extends FakeUi {
  replies: Row[] = [];
  override async request(op: string, fields: Row = {}): Promise<Row> {
    if (op !== 'adjust') return super.request(op, fields);
    this.sent.push({ op, fields });
    return { id: '1', ...(this.replies.shift() ?? this.reply), state: {} };
  }
}

test('clip-gain selection-change errors are not retried or checked against the PTSL selection', async () => {
  const ui = new SequencedUi(); ui.state.controls = { clip_gain: { available: true, value: 'Clip Gain' } };
  ui.replies = [{ ok: false, delivered: true, verified: false, stepsCompleted: 9, outcome: 'clip_gain_selection_changed' }];
  let selectionReads = 0;
  const ctx = Object.assign(context(), { editSelection: async () => { selectionReads++; return { in: '48000', out: '96000' }; } });
  const result = await new UiTools(ui, catalog).execute('ui_adjust', { control: 'clip_gain', ticks: -10 }, ctx);
  assert.deepEqual(ui.sent.map(s => s.op), ['snapshot', 'adjust']);
  assert.equal(selectionReads, 0);
  assert.deepEqual([result.ok, result.stepsCompleted, result.estimated_change_db, result.value_before], [false, 9, -4.5, null]);
  assert.equal('continued_after_selection_check' in result, false);
  assert.equal('remaining_ticks' in result, false);
});

test('a clip-gain partial-send error other than selection change is not retried', async () => {
  const ui = new SequencedUi();
  ui.replies = [{ ok: false, delivered: true, verified: false, stepsCompleted: 5, outcome: 'unknown' }];
  let selectionReads = 0;
  const ctx = Object.assign(context(), { editSelection: async () => { selectionReads++; return { in: '0', out: '48000' }; } });
  const result = await new UiTools(ui, catalog).execute('ui_adjust', { control: 'clip_gain', ticks: 8 }, ctx);
  assert.deepEqual(ui.sent.map(s => s.op), ['snapshot', 'adjust']);
  assert.equal(selectionReads, 0);
  assert.deepEqual([result.ok, result.delivered, result.stepsCompleted, result.estimated_change_db], [false, true, 5, 2.5]);
  assert.equal('remaining_ticks' in result, false);
});

test('a clip-gain selection-change stop with zero completed steps is not retried', async () => {
  const ui = new SequencedUi();
  ui.replies = [{ ok: false, delivered: false, verified: false, stepsCompleted: 0, outcome: 'clip_gain_selection_changed' }];
  let selectionReads = 0;
  const ctx = Object.assign(context(), { editSelection: async () => { selectionReads++; return { in: '0', out: '48000' }; } });
  const result = await new UiTools(ui, catalog).execute('ui_adjust', { control: 'clip_gain', ticks: 2 }, ctx);
  assert.deepEqual(ui.sent.map(s => s.op), ['snapshot', 'adjust']);
  assert.equal(selectionReads, 0);
  assert.deepEqual([result.ok, result.delivered, result.stepsCompleted, result.estimated_change_db], [false, false, 0, 0]);
  assert.equal('continued_after_selection_check' in result, false);
  assert.equal('remaining_ticks' in result, false);
});
