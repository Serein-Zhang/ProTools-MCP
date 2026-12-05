import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Explicit, serial live check. Only the six listed settings may change, one at
// a time, followed immediately by restoration. No save, playback or arming.
const expectedPath = process.argv[2];
if (!expectedPath || !isAbsolute(expectedPath) || normalize(expectedPath) !== expectedPath ||
    !expectedPath.endsWith('.ptx') || process.argv[3] !== '--temporary-settings' || process.argv.length !== 4) {
  throw new Error('Usage: tsx scripts/live/verify-settings.ts /absolute/path/to/working.ptx --temporary-settings');
}
type Row = Record<string, unknown>;
type Family = 'editor' | 'session' | 'transport';
interface SettingSnapshot extends Row { current: unknown; possible_values?: unknown[] }
interface Snapshot {
  tracks: Row[]; markers: Row[]; timeline: Row; edit: Row;
  editor: Row; session: Row; transport_modes: Row;
}
interface Change extends Row {
  family: 'editor' | 'session'; setting: string; original: unknown; target: unknown;
  attempted: boolean; restored: boolean; restore_attempted: boolean;
}
const root = fileURLToPath(new URL('../../', import.meta.url));
const guard = { expected_session_path: expectedPath };
const permissions = ['navigation', 'session', 'transport', 'recording'];
const client = new Client({ name: 'protools-mcp-control-settings-verification', version: '0.3.0' });
const transport = new StdioClientTransport({
  command: process.execPath, args: [fileURLToPath(new URL('../../dist/src/index.js', import.meta.url))], cwd: root,
  env: { PATH: process.env.PATH ?? '', PT_MCP_PERMISSIONS: permissions.join(','),
    PT_MCP_EXPECTED_SESSION_PATH: expectedPath, PTSL_SERVER_ADDRESS: '127.0.0.1:31416',
    PTSL_CATALOG_PATH: fileURLToPath(new URL('../../.local/ptsl-descriptor.json', import.meta.url)), PTSL_TIMEOUT_MS: '10000' },
  stderr: 'inherit',
});
const steps: Row[] = [];
const journal: Change[] = [];
const report: Row = {
  started_at: new Date().toISOString(), expected_session_path: expectedPath, steps, journal,
  scope: 'Temporary editor settings and session interleaved flag only; playback/record modes are checked idempotently.',
  operations_verified: false, original_state_restored: false,
  save_play_or_arm_commands_sent: 0,
};
let baseline: Snapshot | undefined;
let connected = false;
let cleanupPaused = false;
function pauseCleanup(reason: string): void {
  cleanupPaused = true;
  report.restoration_paused = true;
  report.restoration_pause_reason ??= reason;
}
function saveReport(): void {
  const directory = new URL('../../.local/', import.meta.url);
  mkdirSync(directory, { recursive: true });
  const temporary = new URL('settings-verification.json.tmp', directory);
  writeFileSync(temporary, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, new URL('settings-verification.json', directory));
}
function row(value: unknown, label: string): Row {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), `${label} must be an object`);
  return value as Row;
}
class ToolFailure extends Error {
  readonly readbackMismatch: boolean;
  constructor(name: string, readonly response: unknown) {
    super(`${name}: ${JSON.stringify(response)}`);
    const value = response && typeof response === 'object' && !Array.isArray(response) ? response as Row : {};
    // Only this known completed-Set/readback mismatch permits a fresh read and
    // one restoration attempt. Native errors, pending tasks and unknown results
    // never qualify, even if their human-readable text contains similar words.
    this.readbackMismatch = !value.type && !value.outcome && !value.task_id && typeof value.error === 'string' &&
      /^Settings verification failed for [a-z_]+;/.test(value.error);
  }
}
async function call(name: string, args: Row = {}): Promise<Row> {
  const step: Row = { sequence: steps.length + 1, started_at: new Date().toISOString(), tool: name, args };
  steps.push(step); saveReport();
  try {
    const result = await client.callTool({ name, arguments: args });
    step.finished_at = new Date().toISOString();
    step.is_error = result.isError === true;
    step.result = result.structuredContent ?? result.content;
    saveReport();
    if (result.isError) {
      const error = new ToolFailure(name, result.structuredContent ?? result.content);
      if (!error.readbackMismatch) pauseCleanup(`Tool failure; no automatic restoration writes: ${error.message}`);
      throw error;
    }
    return row(result.structuredContent, `${name} structuredContent`);
  } catch (error) {
    step.error = String(error); step.finished_at ??= new Date().toISOString();
    if (!(error instanceof ToolFailure)) pauseCleanup(`Transport or malformed-response failure; no automatic restoration writes: ${String(error)}`);
    saveReport(); throw error;
  }
}
async function safeContext(): Promise<void> {
  const session = row((await call('get_session_info')).session, 'session');
  assert.equal(session.path, expectedPath, 'The expected saved session must still be open');
  const state = await call('get_transport_state');
  assert.equal(state.state, 'TState_TransportStopped', 'Transport must remain stopped');
  assert.equal(state.record_armed, false, 'Transport must remain unarmed');
}
function getter(family: Family): string {
  return family === 'transport' ? 'get_transport_modes' : `get_${family}_settings`;
}
function setter(family: Family): string {
  return family === 'transport' ? 'set_transport_modes' : `set_${family}_settings`;
}
async function settings(family: Family, setting?: string): Promise<Row> {
  return row((await call(getter(family), setting ? { setting } : {})).settings, `${family} settings`);
}
function settingAt(all: Row, name: string): SettingSnapshot {
  const value = row(all[name], name);
  assert.ok(Object.hasOwn(value, 'current'), `${name} is missing its current value`);
  return value as SettingSnapshot;
}
async function currentSetting(family: Family, setting: string): Promise<SettingSnapshot> {
  return settingAt(await settings(family, setting), setting);
}
async function rows(tool: string, key: string): Promise<Row[]> {
  const result = await call(tool, { limit: 500 });
  assert.equal(result.complete, true, 'Refuse an incomplete snapshot');
  assert.equal(result.has_more, false, 'Refuse an incomplete snapshot');
  assert.ok(Array.isArray(result[key]));
  return (result[key] as unknown[]).map(value => row(value, key));
}
async function nativeRead(command: 'GetTimelineSelection' | 'GetEditSelection'): Promise<Row> {
  const result = await call('execute_command', { command, params: { location_type: 'TLType_Samples' } });
  return row(row(result.response, 'native response').body, 'native response body');
}
async function snapshot(): Promise<Snapshot> {
  await safeContext();
  const result = { editor: await settings('editor'), session: await settings('session'), transport_modes: await settings('transport'),
    tracks: await rows('get_track_list', 'tracks'), markers: await rows('get_markers', 'markers'),
    timeline: await nativeRead('GetTimelineSelection'), edit: await nativeRead('GetEditSelection') };
  for (const key of ['play_start_marker_time', 'in_time', 'out_time', 'pre_roll_start_time', 'post_roll_stop_time']) {
    assert.match(String(result.timeline[key]), /^-?\d+$/, `Timeline ${key} must use sample units`);
  }
  for (const key of ['in_time', 'out_time']) assert.match(String(result.edit[key]), /^-?\d+$/, `Edit ${key} must use sample units`);
  assert.ok(result.tracks.every(track => row(track.track_attributes, 'track attributes').is_record_enabled === false),
    'Every track must remain unarmed');
  await safeContext();
  return result;
}
function enumSuffix(value: unknown): string {
  assert.equal(typeof value, 'string', 'Host must return enum names');
  return (value as string).replace(/^(?:EMode_|EMO_|ETool_|ET_|TLType_|TOOptions_|PMode_|PM_|RMode_|RM_)/, '');
}
function advertised(snapshot: SettingSnapshot, suffix: string): string {
  assert.ok(Array.isArray(snapshot.possible_values), 'Host must advertise selectable values');
  const candidate = snapshot.possible_values.find(value => enumSuffix(value) === suffix);
  assert.equal(typeof candidate, 'string', `Host does not advertise ${suffix}`);
  return candidate as string;
}
function counterAlternative(snapshot: SettingSnapshot): string {
  assert.ok(Array.isArray(snapshot.possible_values), 'Host must advertise counter units');
  const current = enumSuffix(snapshot.current);
  for (const suffix of ['Samples', 'TimeCode', 'MinSecs', 'BarsBeats', 'FeetFrames']) {
    if (suffix !== current && snapshot.possible_values.some(value => enumSuffix(value) === suffix)) return advertised(snapshot, suffix);
  }
  throw new Error('No different host-advertised counter unit is available');
}
function buildPlan(before: Snapshot): void {
  const mode = settingAt(before.editor, 'edit_mode');
  const tool = settingAt(before.editor, 'edit_tool');
  assert.equal(enumSuffix(mode.current), 'Slip', 'This bounded test requires the original Slip edit mode');
  assert.equal(enumSuffix(tool.current), 'SmartTool', 'This bounded test requires the original SmartTool');
  const options = row(settingAt(before.editor, 'edit_mode_options').current, 'edit-mode options');
  assert.equal(typeof options.insertion_follows_playback, 'boolean');
  const interleaved = settingAt(before.session, 'interleaved').current;
  assert.equal(typeof interleaved, 'boolean');
  const entries: Pick<Change, 'family' | 'setting' | 'original' | 'target'>[] = [
    { family: 'editor', setting: 'edit_mode', original: mode.current, target: advertised(mode, 'GridAbsolute') },
    { family: 'editor', setting: 'edit_tool', original: tool.current, target: advertised(tool, 'Selector') },
    ...(['main_counter', 'sub_counter'] as const).map(setting => ({ family: 'editor' as const, setting,
      original: settingAt(before.editor, setting).current, target: counterAlternative(settingAt(before.editor, setting)) })),
    { family: 'editor', setting: 'edit_mode_options', original: options,
      target: { insertion_follows_playback: !options.insertion_follows_playback } },
    { family: 'session', setting: 'interleaved', original: interleaved, target: !interleaved },
  ];
  for (const entry of entries) journal.push({ ...entry, attempted: false, restored: false, restore_attempted: false });
  saveReport();
}
function restoreValue(change: Change): unknown {
  return change.setting === 'edit_mode_options'
    ? { insertion_follows_playback: row(change.original, 'original edit options').insertion_follows_playback }
    : change.original;
}
async function restore(change: Change): Promise<void> {
  if (!change.attempted || change.restored) return;
  assert.equal(cleanupPaused, false, 'Restoration writes are paused; inspect the private report and host before manual recovery');
  assert.equal(change.restore_attempted, false, 'A failed restoration is never replayed automatically');
  await safeContext();
  const fresh = await currentSetting(change.family, change.setting);
  change.before_restore = fresh;
  if (isDeepStrictEqual(fresh.current, change.original)) {
    change.restored = true; change.restoration_sent = false; saveReport(); return;
  }
  if (change.setting === 'edit_mode_options') {
    const actual = { ...row(fresh.current, 'current edit options') };
    const original = { ...row(change.original, 'original edit options') };
    delete actual.insertion_follows_playback; delete original.insertion_follows_playback;
    assert.deepEqual(actual, original, 'Unrelated edit options changed; do not overwrite them during restoration');
  }
  change.restore_attempted = true; saveReport();
  try {
    const result = await call(setter(change.family), { ...guard, setting: change.setting, value: restoreValue(change) });
    change.restore_result = result;
    assert.equal(result.verified, true);
    await safeContext();
    const after = await currentSetting(change.family, change.setting);
    change.after_restore = after;
    assert.deepEqual(after.current, change.original, `${change.setting} did not return exactly to its original value`);
    change.restored = true;
  } catch (error) {
    pauseCleanup(`Restoration failed for ${change.setting}; it will not be replayed: ${String(error)}`);
    throw error;
  } finally { saveReport(); }
}
async function cycle(change: Change): Promise<void> {
  await safeContext();
  assert.deepEqual((await currentSetting(change.family, change.setting)).current, change.original,
    `${change.setting} changed since the snapshot; do not overwrite the intervening change`);
  change.attempted = true; saveReport();
  const result = await call(setter(change.family), { ...guard, setting: change.setting, value: change.target });
  change.result = result; saveReport();
  assert.equal(result.verified, true);
  assert.equal(result.mutation_sent, true, 'The alternate-value test must send exactly one Set');
  assert.equal(result.changed, true, 'The alternate value must actually be observed');
  await restore(change);
}
async function checkIdempotentModes(before: Snapshot): Promise<void> {
  const playback = settingAt(before.transport_modes, 'playback_mode').current;
  assert.ok(Array.isArray(playback) && playback.length > 0 && playback.every(value => typeof value === 'string'));
  const record = settingAt(before.transport_modes, 'record_mode').current;
  assert.equal(typeof record, 'string');
  const values = [...playback.map(value => ({ setting: 'playback_mode', value })), { setting: 'record_mode', value: record }];
  for (const { setting, value } of values) {
    await safeContext();
    assert.deepEqual((await currentSetting('transport', setting)).current, settingAt(before.transport_modes, setting).current,
      'A mode changed before its idempotence check; no mode change is authorized by this script');
    const result = await call('set_transport_modes', { ...guard, setting, value });
    if (result.mutation_sent !== false) {
      pauseCleanup('An intended idempotent mode check unexpectedly sent a mutation; inspect the host. No automatic mode restoration.');
      throw new Error('Idempotent transport-mode check unexpectedly sent a Set command');
    }
    assert.equal(result.verified, true); assert.equal(result.changed, false);
  }
}

saveReport();
try {
  await client.connect(transport); connected = true;
  const status = await call('get_server_status');
  assert.deepEqual((status.permissions as string[]).slice().sort(), [...permissions].sort());
  baseline = await snapshot(); report.baseline = baseline; saveReport();
  buildPlan(baseline); // Validate every choice before the first setting mutation.
  await checkIdempotentModes(baseline);
  for (const change of journal) await cycle(change);
  report.operations_verified = true;
} catch (error) {
  report.error = String(error);
  report.failure_is_completed_set_readback_mismatch = error instanceof ToolFailure && error.readbackMismatch;
  process.exitCode = 1;
} finally {
  try {
    if (baseline && !cleanupPaused) {
      for (const change of journal.toReversed()) {
        if (change.attempted && !change.restored) await restore(change);
      }
    }
  } catch (error) { report.cleanup_error = String(error); process.exitCode = 1; }
  try {
    if (baseline) {
      // Compare all observed state even when restoration was intentionally
      // paused. Matching state never turns a rejected/pending test into success.
      const after = await snapshot(); report.after = after;
      const differences = (Object.keys(baseline) as (keyof Snapshot)[])
        .filter(key => !isDeepStrictEqual(after[key], baseline![key]));
      report.different_snapshot_sections = differences;
      report.original_state_restored = differences.length === 0;
      assert.deepEqual(differences, [], 'Original tracks, markers, sample selections and every setting must match exactly');
    }
  } catch (error) { report.final_snapshot_error = String(error); process.exitCode = 1; }
  report.outstanding_settings = journal.filter(change => change.attempted && !change.restored).map(change => ({
    setting: change.setting, original: restoreValue(change), target: change.target,
    restore_attempted: change.restore_attempted,
  }));
  report.finished_at = new Date().toISOString();
  report.passed = report.operations_verified === true && report.original_state_restored === true &&
    !report.error && !report.cleanup_error && !report.final_snapshot_error;
  saveReport();
  console.log(JSON.stringify({ passed: report.passed, operations_verified: report.operations_verified,
    original_state_restored: report.original_state_restored, restoration_paused: cleanupPaused,
    outstanding_settings: report.outstanding_settings, error: report.error, cleanup_error: report.cleanup_error,
    final_snapshot_error: report.final_snapshot_error }));
  if (connected) await client.close();
  await transport.close();
}
