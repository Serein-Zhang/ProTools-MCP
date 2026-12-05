import assert from 'node:assert/strict';
import test from 'node:test';
import { SettingsTools, editModeOptionNames, sessionSettingNames, type SettingsContext } from '../src/tools/settings-tools.js';

type Row = Record<string, unknown>;
interface Call { command: string; params: Row }
class MockContext implements SettingsContext {
  calls: Call[] = [];
  trace: string[] = [];
  reads: Record<string, Row> = {};
  onWrite?: (command: string, params: Row) => void;
  onRead?: (command: string) => Row | undefined;
  onStopped?: () => void;
  onIdentity?: () => void;
  async request(command: string, params: Row = {}): Promise<Row> {
    this.trace.push(command);
    this.calls.push({ command, params: structuredClone(params) });
    if (command.startsWith('Get')) {
      const response = this.onRead?.(command) ?? this.reads[command];
      if (!response) throw new Error(`Unexpected read ${command}`);
      return structuredClone(response);
    }
    this.onWrite?.(command, params);
    return {};
  }
  async assertIdentity(): Promise<void> { this.trace.push('identity'); this.onIdentity?.(); }
  async requireStopped(): Promise<void> { this.trace.push('stopped-unarmed'); this.onStopped?.(); }
  get writes(): Call[] { return this.calls.filter(call => call.command.startsWith('Set')); }
}
function choices(current_setting: unknown, possible_settings: unknown[]): Row { return { current_setting, possible_settings }; }
function allOptions(): Row { return Object.fromEntries(editModeOptionNames.map((name, index) => [name, index % 2 === 0])); }

test('editor reads expose native values and host choices without requiring or changing transport', async () => {
  const context = new MockContext();
  context.reads = {
    GetEditMode: choices('EMode_Slip', ['EMode_Slip', 'EMode_Shuffle']),
    GetEditTool: choices('ETool_SmartTool', ['ETool_SmartTool', 'ETool_Selector']),
    GetMainCounterFormat: { current_type: 'TLType_TimeCode', possible_types: ['TLType_TimeCode', 'TLType_Samples'] },
    GetSubCounterFormat: { current_type: 'TLType_Samples', possible_types: ['TLType_TimeCode', 'TLType_Samples'] },
    GetEditModeOptions: { edit_mode_options: allOptions() },
  };
  const result = await new SettingsTools(context).execute('get_editor_settings');
  assert.equal(Object.keys(result.settings as Row).length, 5);
  assert.equal(((result.settings as Row).edit_mode as Row).current, 'EMode_Slip');
  assert.equal(context.writes.length, 0);
  assert.equal(context.trace.includes('stopped-unarmed'), false);
  assert.equal(context.trace.filter(item => item === 'identity').length, 6);
  assert.equal(result.verified, false, 'native read availability is not Set validation');
});

test('an already active enum alias sends no mutation', async () => {
  const context = new MockContext();
  context.reads.GetEditMode = choices('EMode_Slip', ['EMode_Slip', 'EMode_Shuffle']);
  const result = await new SettingsTools(context).execute('set_editor_settings', { setting: 'edit_mode', value: 'EMO_Slip' });
  assert.equal(result.changed, false);
  assert.equal(result.mutation_sent, false);
  assert.equal(result.verified, true);
  assert.equal(context.writes.length, 0);
  context.reads.GetEditMode = { current_setting: 'EMode_Slip' };
  assert.equal((await new SettingsTools(context).execute('set_editor_settings', { setting: 'edit_mode', value: 'EMO_Slip' })).mutation_sent, false,
    'an omitted list of alternative choices does not block a verified no-op');
});

test('a setter checks stopped/unarmed and identity immediately around its one write and readback', async () => {
  const context = new MockContext();
  context.reads.GetEditTool = choices('ETool_SmartTool', ['ETool_SmartTool', 'ETool_Selector']);
  context.onWrite = (command, params) => {
    assert.equal(command, 'SetEditTool');
    assert.deepEqual(params, { edit_tool: 'ETool_Selector' });
    context.reads.GetEditTool = choices('ET_Selector', ['ET_Selector']);
  };
  const result = await new SettingsTools(context).execute('set_editor_settings', { setting: 'edit_tool', value: 'ET_Selector' });
  assert.equal(result.verified, true);
  assert.deepEqual(context.trace, ['stopped-unarmed', 'identity', 'GetEditTool', 'stopped-unarmed', 'identity',
    'SetEditTool', 'identity', 'GetEditTool', 'identity', 'stopped-unarmed']);
});

test('stopped/armed and identity failures prevent a write', async () => {
  const stopped = new MockContext();
  stopped.onStopped = () => { throw new Error('record armed'); };
  await assert.rejects(new SettingsTools(stopped).execute('set_editor_settings', { setting: 'edit_tool', value: 'ETool_Selector' }), /record armed/);
  assert.equal(stopped.calls.length, 0);
  const changedSession = new MockContext();
  changedSession.reads.GetEditTool = choices('ETool_SmartTool', ['ETool_SmartTool', 'ETool_Selector']);
  let identities = 0;
  changedSession.onIdentity = () => { if (++identities === 2) throw new Error('session changed'); };
  await assert.rejects(new SettingsTools(changedSession).execute('set_editor_settings', { setting: 'edit_tool', value: 'ETool_Selector' }), /session changed/);
  assert.equal(changedSession.writes.length, 0);
});

test('counter fields follow the live modern or legacy response contract', async () => {
  for (const modern of [true, false]) {
    const context = new MockContext();
    context.reads.GetMainCounterFormat = modern
      ? { current_type: 'TLType_TimeCode', possible_types: ['TLType_TimeCode', 'TLType_Samples'] }
      : choices('TimeCode', ['TimeCode', 'Samples']);
    context.onWrite = (command, params) => {
      assert.equal(command, 'SetMainCounterFormat');
      assert.deepEqual(params, modern ? { location_type: 'TLType_Samples' } : { time_scale: 'TOOptions_Samples' });
      context.reads.GetMainCounterFormat = modern ? { current_type: 'TLType_Samples', possible_types: ['TLType_Samples'] } : choices('Samples', ['Samples']);
    };
    const result = await new SettingsTools(context).execute('set_editor_settings', { setting: 'main_counter', value: 'TLType_Samples' });
    assert.equal(result.verified, true);
  }
});

test('changing one edit option preserves every other option including false values', async () => {
  const context = new MockContext();
  const before = allOptions();
  context.reads.GetEditModeOptions = { edit_mode_options: before };
  context.onWrite = (command, params) => {
    assert.equal(command, 'SetEditModeOptions');
    assert.deepEqual(params, { edit_mode_options: { ...before, insertion_follows_playback: true } });
    context.reads.GetEditModeOptions = { edit_mode_options: params.edit_mode_options };
  };
  const result = await new SettingsTools(context).execute('set_editor_settings', { setting: 'edit_mode_options', value: { insertion_follows_playback: true } });
  assert.equal(result.verified, true);
  assert.equal(context.writes.length, 1);
  assert.deepEqual((result.after as Row).current, { ...before, insertion_follows_playback: true });
});

test('option writes reject multiple changes, incomplete snapshots, or intervening changes', async () => {
  const context = new MockContext();
  const original = allOptions();
  context.reads.GetEditModeOptions = { edit_mode_options: original };
  const tool = new SettingsTools(context);
  await assert.rejects(tool.execute('set_editor_settings', { setting: 'edit_mode_options', value: { tab_to_transients: false, layered_editing: true } }), /exactly one/);
  context.reads.GetEditModeOptions = { edit_mode_options: { tab_to_transients: true } };
  await assert.rejects(tool.execute('set_editor_settings', { setting: 'edit_mode_options', value: { tab_to_transients: false } }), /preserve all/);
  let reads = 0;
  context.onRead = () => ({ edit_mode_options: ++reads === 1 ? original : { ...original, layered_editing: true } });
  await assert.rejects(tool.execute('set_editor_settings', { setting: 'edit_mode_options', value: { tab_to_transients: false } }), /changed before/);
  assert.equal(context.writes.length, 0);
});

test('session settings use their exact individual fields and a separate Get readback', async () => {
  const cases = [
    ['audio_format', 'GetSessionAudioFormat', 'SetSessionAudioFormat', 'audio_format', 'SAFormat_WAVE', 'SAFormat_AIFF'],
    ['bit_depth', 'GetSessionBitDepth', 'SetSessionBitDepth', 'bit_depth', 'BDepth_24', 'BDepth_32Float'],
    ['timecode_rate', 'GetSessionTimeCodeRate', 'SetSessionTimeCodeRate', 'time_code_rate', 'STCRate_Fps24', 'STCRate_Fps25'],
    ['feetframes_rate', 'GetSessionFeetFramesRate', 'SetSessionFeetFramesRate', 'feet_frames_rate', 'SFFRate_Fps24', 'SFFRate_Fps25'],
    ['audio_pull', 'GetSessionAudioRatePullSettings', 'SetSessionAudioRatePullSettings', 'audio_rate_pull', 'SRPull_None', 'SRPull_Up01'],
    ['video_pull', 'GetSessionVideoRatePullSettings', 'SetSessionVideoRatePullSettings', 'video_rate_pull', 'SRPull_None', 'SRPull_Down01'],
  ] as const;
  for (const [setting, get, set, input, before, after] of cases) {
    const context = new MockContext();
    context.reads[get] = choices(before, [before, after]);
    context.onWrite = (command, params) => {
      assert.equal(command, set);
      assert.deepEqual(params, { [input]: after });
      context.reads[get] = choices(after, [before, after]);
    };
    const result = await new SettingsTools(context).execute('set_session_settings', { setting, value: after });
    assert.equal(result.verified, true);
    assert.equal(context.writes.length, 1);
  }
  assert.equal(sessionSettingNames.includes('sample_rate' as never), false, 'there is no native sample-rate Get/Set pair');
});

test('interleaved false is preserved as a real value rather than treated as absent', async () => {
  const context = new MockContext();
  context.reads.GetSessionInterleavedState = choices(true, [true, false]);
  context.onWrite = (command, params) => {
    assert.equal(command, 'SetSessionInterleavedState');
    assert.deepEqual(params, { interleaved_state: false });
    context.reads.GetSessionInterleavedState = choices(false, [true, false]);
  };
  assert.equal((await new SettingsTools(context).execute('set_session_settings', { setting: 'interleaved', value: false })).verified, true);
});

test('session start requires an explicit position policy and verifies native time without moving clips itself', async () => {
  const context = new MockContext();
  context.reads.GetSessionStartTime = { session_start_time: '01:00:00:00.00' };
  const tool = new SettingsTools(context);
  await assert.rejects(tool.execute('set_session_settings', { setting: 'start_time', value: { timecode: '02:00:00:00' } }), /explicit maintain_relative_position/);
  context.onWrite = (command, params) => {
    assert.equal(command, 'SetSessionStartTime');
    assert.deepEqual(params, { session_start_time: '02:00:00:00', track_offset_opts: 'TOOptions_TimeCode', maintain_relative_position: false });
    context.reads.GetSessionStartTime = { session_start_time: '02:00:00:00.00' };
  };
  const requested = { timecode: '02:00:00:00', maintain_relative_position: false };
  const result = await tool.execute('set_session_settings', { setting: 'start_time', value: requested });
  assert.deepEqual(result.requested, requested);
  assert.equal(result.verified, true);
  assert.match(result.verification_scope as string, /clip positions.*not independently verified/);
});

test('unchanged start time retains the explicit requested position flag while sending no Set', async () => {
  const context = new MockContext();
  context.reads.GetSessionStartTime = { session_start_time: '01:00:00:00.00' };
  const requested = { timecode: '01:00:00:00', maintain_relative_position: true };
  const result = await new SettingsTools(context).execute('set_session_settings', { setting: 'start_time', value: requested });
  assert.equal(result.mutation_sent, false);
  assert.deepEqual(result.requested, requested);
});

test('session length accepts native strings and checks the actual returned duration', async () => {
  const context = new MockContext();
  context.reads.GetSessionLength = { session_length: '24:00:00:00' };
  context.onWrite = (command, params) => {
    assert.equal(command, 'SetSessionLength');
    assert.deepEqual(params, { session_length: '12:00:00:00' });
    context.reads.GetSessionLength = { session_length: '12:00:00:00.00' };
  };
  assert.equal((await new SettingsTools(context).execute('set_session_settings', { setting: 'length', value: '12:00:00:00' })).verified, true);
});

test('record-mode writes never arm transport and compare legacy names by meaning rather than shifted numbers', async () => {
  const context = new MockContext();
  context.reads.GetRecordMode = choices('RMode_Normal', ['RMode_Normal', 'RMode_QuickPunch']);
  const tool = new SettingsTools(context);
  await assert.rejects(tool.execute('set_transport_modes', { setting: 'record_mode', value: 3 }), /enum/);
  context.onWrite = (command, params) => {
    assert.equal(command, 'SetRecordMode');
    assert.deepEqual(params, { record_mode: 'RMode_QuickPunch', record_arm_transport: false });
    context.reads.GetRecordMode = choices('RM_QuickPunch', ['RM_QuickPunch']);
  };
  assert.equal((await tool.execute('set_transport_modes', { setting: 'record_mode', value: 'RM_QuickPunch' })).verified, true);
  assert.equal(context.writes.length, 1);
  assert.ok(context.writes.every(call => !/Toggle|RecordEnable/.test(call.command)));
});

test('playback-mode membership uses the separate getter and never starts playback', async () => {
  const context = new MockContext();
  context.reads.GetPlaybackMode = { current_settings: ['PMode_Normal'], possible_settings: ['PMode_Normal', 'PMode_DynamicTransport'] };
  context.onWrite = (command, params) => {
    assert.equal(command, 'SetPlaybackMode');
    assert.deepEqual(params, { playback_mode: 'PMode_DynamicTransport' });
    context.reads.GetPlaybackMode = { current_settings: ['PMode_Normal', 'PMode_DynamicTransport'], possible_settings: ['PMode_Normal', 'PMode_DynamicTransport'] };
  };
  const result = await new SettingsTools(context).execute('set_transport_modes', { setting: 'playback_mode', value: 'PMode_DynamicTransport' });
  assert.equal(result.verified, true);
  assert.deepEqual((result.after as Row).current, ['PMode_Normal', 'PMode_DynamicTransport']);
  assert.match(result.verification_scope as string, /membership/);
  assert.equal(context.writes.length, 1);
});

test('unsupported host values, unknown settings, and extra properties are rejected before Set', async () => {
  const context = new MockContext();
  context.reads.GetEditMode = choices('EMode_Slip', ['EMode_Slip']);
  const tool = new SettingsTools(context);
  await assert.rejects(tool.execute('set_editor_settings', { setting: 'edit_mode', value: 'EMode_Shuffle' }), /not advertised/);
  await assert.rejects(tool.execute('set_editor_settings', { setting: 'not_real', value: true }), /Invalid setting/);
  await assert.rejects(tool.execute('set_editor_settings', { setting: 'edit_mode', value: 'EMode_Slip', other: true }), /exactly one/);
  await assert.rejects(tool.execute('get_session_settings', { value: true }), /only an optional/);
  assert.equal(context.writes.length, 0);
});

test('mismatched readback throws with before/after evidence and never retries', async () => {
  const context = new MockContext();
  context.reads.GetEditMode = choices('EMode_Slip', ['EMode_Slip', 'EMode_Shuffle']);
  await assert.rejects(new SettingsTools(context).execute('set_editor_settings', { setting: 'edit_mode', value: 'EMode_Shuffle' }),
    /Set command may already have changed.*no automatic retry.*EMode_Slip/);
  assert.equal(context.writes.length, 1);
});

test('pending or failed mutations propagate without a second Set or invented readback success', async () => {
  const context = new MockContext();
  context.reads.GetEditMode = choices('EMode_Slip', ['EMode_Slip', 'EMode_Shuffle']);
  const pending = new Error('pending task; result unknown');
  context.onWrite = () => { throw pending; };
  await assert.rejects(new SettingsTools(context).execute('set_editor_settings', { setting: 'edit_mode', value: 'EMode_Shuffle' }), error => error === pending);
  assert.equal(context.writes.length, 1);
  assert.equal(context.calls.filter(call => call.command === 'GetEditMode').length, 1);
});

test('tempo mode reads the 2026.11 getter and hides manual fields while the ruler is active', async () => {
  const context = new MockContext();
  context.reads = { GetSessionTempoMode: { mode: 'STMode_Manual', manual_tempo_bpm: 120, tempo_resolution: 'TR_QuarterNote' } };
  const manual = await new SettingsTools(context).execute('get_session_settings', { setting: 'tempo_mode' });
  assert.deepEqual((manual.settings as Row).tempo_mode, {
    current: { mode: 'STMode_Manual', manual_tempo_bpm: 120, tempo_resolution: 'TR_QuarterNote' },
    possible_values: ['STMode_Manual', 'STMode_Ruler'], native_response: context.reads.GetSessionTempoMode });
  context.reads = { GetSessionTempoMode: { mode: 'STMode_Ruler', manual_tempo_bpm: 0 } };
  const ruler = await new SettingsTools(context).execute('get_session_settings', { setting: 'tempo_mode' });
  assert.deepEqual(((ruler.settings as Row).tempo_mode as Row).current, { mode: 'STMode_Ruler' });
  assert.equal(context.writes.length, 0);
});

test('an unfiltered session read reports tempo mode as unavailable on hosts without the getter', async () => {
  const context = new MockContext();
  context.onRead = command => command === 'GetSessionTempoMode' ? undefined
    : command === 'GetSessionInterleavedState' ? { current_setting: true }
      : command === 'GetSessionStartTime' ? { session_start_time: '01:00:00:00' }
        : command === 'GetSessionLength' ? { session_length: '24:00:00:00' }
          : choices(command === 'GetSessionBitDepth' ? 'BDepth_24' : command === 'GetSessionAudioFormat' ? 'SAFormat_WAVE'
            : command === 'GetSessionTimeCodeRate' ? 'STCRate_Fps24' : command === 'GetSessionFeetFramesRate' ? 'SFFRate_Fps24' : 'SRPull_None', []);
  const result = await new SettingsTools(context).execute('get_session_settings');
  const settings = result.settings as Row;
  assert.deepEqual(Object.keys(settings), [...sessionSettingNames]);
  assert.equal((settings.tempo_mode as Row).unavailable, true);
  assert.match(String((settings.tempo_mode as Row).reason), /GetSessionTempoMode/);
  await assert.rejects(new SettingsTools(context).execute('get_session_settings', { setting: 'tempo_mode' }), /GetSessionTempoMode/);
});

test('tempo mode writes send only requested fields and verify the separate getter', async () => {
  const context = new MockContext();
  context.reads = { GetSessionTempoMode: { mode: 'STMode_Ruler' } };
  context.onWrite = (_command, params) => { context.reads.GetSessionTempoMode = { ...params, tempo_resolution: 'TR_QuarterNote' }; };
  const result = await new SettingsTools(context).execute('set_session_settings', { setting: 'tempo_mode', value: { mode: 'STMode_Manual', manual_tempo_bpm: 96.5 } });
  assert.deepEqual(context.writes, [{ command: 'SetSessionTempoMode', params: { mode: 'STMode_Manual', manual_tempo_bpm: 96.5 } }]);
  assert.equal(result.verified, true);
  assert.equal(result.changed, true);
  const again = await new SettingsTools(context).execute('set_session_settings', { setting: 'tempo_mode', value: { mode: 'STMode_Manual', manual_tempo_bpm: 96.5 } });
  assert.equal(again.mutation_sent, false);
  assert.equal(context.writes.length, 1);
});

test('tempo mode rejects malformed values before any Set and reports an ignored write', async () => {
  const context = new MockContext();
  context.reads = { GetSessionTempoMode: { mode: 'STMode_Manual', manual_tempo_bpm: 120, tempo_resolution: 'TR_QuarterNote' } };
  const tools = new SettingsTools(context);
  for (const value of ['STMode_Ruler', { mode: 'STMode_Unknown' }, { mode: 'STMode_Ruler', manual_tempo_bpm: 100 },
    { mode: 'STMode_Manual', manual_tempo_bpm: 4 }, { mode: 'STMode_Manual', manual_tempo_bpm: Number.NaN },
    { mode: 'STMode_Manual', tempo_resolution: 'TR_Unknown' }, { mode: 'STMode_Manual', bpm: 100 }]) {
    await assert.rejects(tools.execute('set_session_settings', { setting: 'tempo_mode', value }), /tempo|STMode/i, JSON.stringify(value));
  }
  assert.equal(context.writes.length, 0);
  await assert.rejects(tools.execute('set_session_settings', { setting: 'tempo_mode', value: { mode: 'STMode_Ruler' } }), /Settings verification failed for tempo_mode/);
  assert.equal(context.writes.length, 1);
});
