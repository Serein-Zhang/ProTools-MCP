import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProToolsService } from '../src/service.js';
import type { PtslGateway, PtslResult } from '../src/ptsl.js';
import type { UiTools } from '../src/ui/ui-tools.js';
import { SecurityState, parseSecurityLevel, securityLevels, securityProfile } from '../src/security.js';
import { assertCatalogCommandAllowed } from '../src/policy.js';
import { loadConfig } from '../src/config.js';

type Row = Record<string, unknown>;
const sessionPath = '/Sessions/Test.ptx';
/** 只应答这些测试用得到的读取；写命令记下来。 */
class Host implements PtslGateway {
  writes: string[] = []; state = 'TState_TransportStopped'; armed = false; open = true;
  close(): void {}
  async request(command: string, _body: Row = {}): Promise<PtslResult> {
    const body: Row = (() => {
      switch (command) {
        case 'GetSessionName': if (!this.open) throw new Error('no session'); return { session_name: 'Test' };
        case 'GetSessionPath': if (!this.open) throw new Error('no session'); return { session_path: { path: sessionPath } };
        case 'GetTransportState': return { current_setting: this.state };
        case 'GetTransportArmed': return { is_transport_armed: this.armed };
        case 'GetTrackList': return { track_list: [{ id: '1', name: 'DX', track_attributes: {} }], pagination_response: { total: 1 } };
        default: this.writes.push(command); return {};
      }
    })();
    return { header: { status: 3 }, body, warnings: [] };
  }
}

test('levels parse case-insensitively and each one only loosens the one before', () => {
  assert.deepEqual([...securityLevels], ['READONLY', 'GUARDED', 'RELAXED', 'FULL']);
  assert.equal(parseSecurityLevel(' full '), 'FULL');
  assert.equal(parseSecurityLevel('完全放权'), 'FULL');
  assert.throws(() => parseSecurityLevel('root'), /Unknown security level/);
  const [readonly, guarded, relaxed, full] = securityLevels.map(securityProfile);
  assert.equal(readonly!.writes, false);
  assert.deepEqual([guarded!.autoSessionPath, guarded!.uiRetries, guarded!.unlockBlockedCommands], [false, 0, false]);
  assert.deepEqual([relaxed!.autoSessionPath, relaxed!.requireStoppedTransport, relaxed!.unlockBlockedCommands], [true, true, false]);
  assert.deepEqual([full!.requireStoppedTransport, full!.blockOnUnsettledWrite, full!.unlockBlockedCommands], [false, false, true]);
  assert.ok(relaxed!.uiRetries > 0 && full!.uiRetries > relaxed!.uiRetries);
});

test('the chosen level is saved, shared through the file, and capped by the configured maximum', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-sec-')), file = join(dir, 'state', 'security.json');
  try {
    const a = new SecurityState({ file }), b = new SecurityState({ file });
    assert.equal(a.level, 'GUARDED');
    assert.deepEqual(a.set('FULL'), { level: 'FULL', previous: 'GUARDED', persisted: true });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).level, 'FULL');
    assert.equal(b.level, 'FULL', 'another running server follows the file');
    const capped = new SecurityState({ file, max: 'RELAXED' });
    assert.equal(capped.level, 'RELAXED');
    assert.throws(() => capped.set('FULL'), /above the configured maximum/);
    writeFileSync(file, 'not json');
    assert.equal(new SecurityState({ file, initial: 'READONLY' }).level, 'READONLY', 'an unreadable file falls back to the default');
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.deepEqual(loadConfig({ PT_MCP_SECURITY: 'relaxed', PT_MCP_SECURITY_MAX: 'FULL' }).securityDefaults, { level: 'RELAXED', max: 'FULL' });
  assert.throws(() => loadConfig({ PT_MCP_SECURITY: 'nope' }), /Unknown security level/);
});

test('READONLY refuses writes even with every permission; GUARDED still needs the path; RELAXED fills it in', async () => {
  const host = new Host(), security = new SecurityState({ initial: 'READONLY' });
  const service = new ProToolsService(host, { permissions: ['transport', 'navigation'], security });
  await assert.rejects(service.execute('stop', { expected_session_path: sessionPath }), /Permission denied/);
  security.set('GUARDED');
  await assert.rejects(service.execute('stop', {}), /Invalid expected_session_path/);
  security.set('RELAXED');
  const stopped = await service.execute('stop', {});
  assert.equal((stopped.session as Row).path, sessionPath);
  // 明确给了错的路径仍然按错处理，补路径不等于不校验。
  await assert.rejects(service.execute('stop', { expected_session_path: '/Sessions/Other.ptx' }), /currently open session/);
  assert.equal(((await service.execute('get_session_info', { context: false })).security as Row).level, 'RELAXED');
});

test('only FULL lifts the stopped-transport requirement', async () => {
  const host = new Host(), security = new SecurityState({ initial: 'RELAXED' });
  const service = new ProToolsService(host, { permissions: ['tracks'], security });
  host.state = 'TState_TransportPlaying';
  await assert.rejects(service.execute('rename_track', { track_id: '1', new_name: 'VO' }), /stopped, unarmed transport/);
  assert.deepEqual(host.writes, []);
  security.set('FULL');
  // 走带检查放开后请求会发出；这个替身不改名，所以读回不符是预期的。
  await assert.rejects(service.execute('rename_track', { track_id: '1', new_name: 'VO' }));
  assert.deepEqual(host.writes, ['RenameTargetTrack']);
});

test('FULL unlocks policy-blocked commands but never connection internals', () => {
  assert.throws(() => assertCatalogCommandAllowed('QuitProTools', 168), /blocked/);
  assert.doesNotThrow(() => assertCatalogCommandAllowed('QuitProTools', 168, true));
  assert.doesNotThrow(() => assertCatalogCommandAllowed('CreateBatchJob', 129, true));
  assert.doesNotThrow(() => assertCatalogCommandAllowed('GetPlaylistElements', undefined, true));
  for (const [name, id] of [['EnableAPI', 144], ['RegisterConnection', 70], ['Innocent', 145], ['AuthorizeConnection', undefined]] as const) {
    assert.throws(() => assertCatalogCommandAllowed(name, id, true), /every security level/);
  }
});

test('UI actions refused before anything was sent are retried by level; delivered ones never are', async () => {
  const run = async (level: 'GUARDED' | 'RELAXED', replies: Row[]) => {
    let calls = 0;
    const ui = {
      permissionFor: () => 'navigation',
      execute: async () => replies[Math.min(calls++, replies.length - 1)]!,
    } as unknown as UiTools;
    const service = new ProToolsService(new Host(), { permissions: ['navigation'], ui, security: new SecurityState({ initial: level }), uiRetryDelayMs: 0 });
    const result = await service.execute('ui_invoke', { command: 'window_mix', expected_session_path: sessionPath });
    return { calls, result };
  };
  const refused = { ok: false, delivered: false, error: 'automation_focus_changed' }, done = { ok: true, delivered: true, verified: true };
  assert.equal((await run('GUARDED', [refused, done])).calls, 1);
  const retried = await run('RELAXED', [refused, refused, done]);
  assert.deepEqual([retried.calls, retried.result.ok, retried.result.auto_retries], [3, true, 2]);
  assert.equal((await run('RELAXED', [refused])).calls, 4, 'gives up after the level\'s retry count');
  assert.equal((await run('RELAXED', [{ ok: false, delivered: true, error: 'state_changed' }, done])).calls, 1);
  assert.equal((await run('RELAXED', [{ ok: false, delivered: null, error: 'context_not_safe' }, done])).calls, 1);
  assert.equal((await run('RELAXED', [{ ok: false, delivered: false, error: 'unsupported_ui_structure' }, done])).calls, 1);
});
