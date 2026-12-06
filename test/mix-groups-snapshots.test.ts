import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProToolsService } from '../src/service.js';
import type { PtslGateway, PtslResult } from '../src/ptsl.js';
import type { UiTools } from '../src/ui/ui-tools.js';
import { SecurityState } from '../src/security.js';
import { SessionSnapshots, defaultSnapshotDir } from '../src/lib/session-snapshots.js';

type Row = Record<string, unknown>;

/** 三条轨；spread 为 true 时模拟启用中的 <全部> 编组：一条轨的 mute 带到所有轨。 */
class Host implements PtslGateway {
  writes: string[] = []; spread = false;
  muted: Record<string, boolean> = { '1': false, '2': true, '3': false };
  constructor(private readonly path = '/Sessions/Test.ptx') {}
  close(): void {}
  async request(command: string, body: Row = {}): Promise<PtslResult> {
    const reply: Row = (() => {
      switch (command) {
        case 'GetSessionName': return { session_name: 'Test' };
        case 'GetSessionPath': return { session_path: { path: this.path } };
        case 'GetTransportState': return { current_setting: 'TState_TransportStopped' };
        case 'GetTransportArmed': return { is_transport_armed: false };
        case 'GetTrackList': return {
          track_list: Object.keys(this.muted).map(id => ({ id, name: `T${id}`, track_attributes: { is_muted: this.muted[id], is_soloed: false } })),
          pagination_response: { total: 3 },
        };
        case 'SetTrackMuteState': {
          this.writes.push(command);
          const ids = this.spread ? Object.keys(this.muted) : body.track_ids as string[];
          for (const id of ids) this.muted[id] = body.enabled as boolean;
          return {};
        }
        default: this.writes.push(command); return {};
      }
    })();
    return { header: { status: 3 }, body: reply, warnings: [] };
  }
}

const fakeUi = (groups: { known: boolean; active: Array<{ name: string; all_group: boolean }> }) =>
  ({ activeMixGroups: async () => groups }) as unknown as UiTools;
const mute = (extra: Row = {}) => ({ expected_session_path: '/Sessions/Test.ptx', track_id: '1', state: 'mute', enabled: true, ...extra });
const codes = (result: Row) => (result.warnings as Row[]).map(w => w.code);

test('mute/solo are refused before anything is sent while the Group List shows an enabled group', async () => {
  const host = new Host();
  const service = new ProToolsService(host, { permissions: ['mix', 'navigation'], ui: fakeUi({ known: true, active: [{ name: '<全部>', all_group: true }] }) });
  await assert.rejects(service.execute('set_track_state', mute()), /Refused before sending anything.*ALL group.*groups_suspended:true/s);
  await assert.rejects(service.execute('set_track_state', mute({ state: 'solo' })), /Refused before sending anything/);
  assert.deepEqual(host.writes, []);
  // 其他状态不受编组影响，不查。
  await assert.rejects(service.execute('set_track_state', mute({ state: 'hidden' })), (error: Error) => /Missing or unknown is_hidden/.test(error.message));
});

test('groups_suspended:true skips the check on the caller\'s word; without a readable list the write goes ahead with a warning', async () => {
  const host = new Host();
  const service = new ProToolsService(host, { permissions: ['mix'], ui: fakeUi({ known: true, active: [{ name: 'DX', all_group: false }] }) });
  const result = await service.execute('set_track_state', mute({ groups_suspended: true }));
  assert.equal(result.verified, true);
  assert.ok(codes(result).includes('MIX_GROUPS_ASSERTED_SUSPENDED'));
  const unknown = await new ProToolsService(new Host(), { permissions: ['mix'] }).execute('set_track_state', mute());
  assert.ok(codes(unknown).includes('MIX_GROUPS_UNKNOWN'));
  const none = await new ProToolsService(new Host(), { permissions: ['mix'], ui: fakeUi({ known: true, active: [] }) }).execute('set_track_state', mute());
  assert.ok(!codes(none).some(code => String(code).startsWith('MIX_GROUPS')));
});

test('a spread that still happens lists each track\'s pre-write state to restore', async () => {
  const host = new Host(); host.spread = true;
  const service = new ProToolsService(host, { permissions: ['mix'], ui: fakeUi({ known: false, active: [] }) });
  await assert.rejects(service.execute('set_track_state', mute()), (error: Error) => {
    assert.match(error.message, /Collateral changes detected on 1 other track/);
    // 轨 2 原本就静音，没变；只有轨 3 被带着静音，要恢复成 false。
    assert.match(error.message, /"track_id":"3","name":"T3","state":"mute","enabled":false/);
    assert.doesNotMatch(error.message, /"track_id":"2"/);
    return true;
  });
});

test('hui mute/solo follow the same Group List check; select does not', async () => {
  const hui = { permissionFor: (_: string, args: Row) => args.switch === 'select' ? 'navigation' : 'mix', execute: async () => ({ ok: true, verified: true }) };
  const service = new ProToolsService(new Host(), { permissions: ['mix', 'navigation'], hui: hui as never, ui: fakeUi({ known: true, active: [{ name: 'MX', all_group: false }] }) });
  const args = { expected_session_path: '/Sessions/Test.ptx', channel: 0, expected_strip_name: 'T1' };
  await assert.rejects(service.execute('hui_strip_switch', { ...args, switch: 'mute' }), /Refused before sending anything/);
  assert.equal((await service.execute('hui_strip_switch', { ...args, switch: 'select' })).ok, true);
  assert.equal((await service.execute('hui_strip_switch', { ...args, switch: 'solo', groups_suspended: true })).ok, true);
});

test('the server copies the saved session file before the first write on each saved version', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-snap-'));
  try {
    const session = join(dir, 'Show', 'Show.ptx');
    mkdirSync(join(dir, 'Show'));
    writeFileSync(session, 'v1');
    const snapshots = new SessionSnapshots(join(dir, 'snapshots'));
    const security = new SecurityState({ initial: 'RELAXED' });
    const service = new ProToolsService(new Host(session), { permissions: ['mix'], security, snapshots });
    const first = await service.execute('set_track_state', { track_id: '1', state: 'mute', enabled: true });
    const taken = (first.warnings as Row[]).find(w => w.code === 'PRE_WRITE_SNAPSHOT');
    assert.ok(taken, 'first write takes a copy');
    const second = await service.execute('set_track_state', { track_id: '3', state: 'mute', enabled: true });
    assert.ok(!codes(second).includes('PRE_WRITE_SNAPSHOT'), 'same saved version: no second copy');
    writeFileSync(session, 'v2'); utimesSync(session, new Date(), new Date(Date.now() + 5000));
    const third = await service.execute('set_track_state', { track_id: '3', state: 'mute', enabled: false });
    assert.ok(codes(third).includes('PRE_WRITE_SNAPSHOT'), 'a new save gets a new copy');
    assert.equal(readdirSync(snapshots.folderFor(session)).length, 2);
    const info = await service.execute('get_session_info', { context: false });
    assert.equal(((info.security as Row).pre_write_snapshots as Row).enabled, true);
    security.set('READONLY');
    assert.equal((((await service.execute('get_session_info', { context: false })).security as Row).pre_write_snapshots as Row).enabled, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('snapshots keep the newest copies, report failures instead of throwing, and can be switched off', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-snap-'));
  try {
    const session = join(dir, 'A.ptx');
    let clock = 0;
    const snapshots = new SessionSnapshots(join(dir, 'snaps'), 2, () => new Date(Date.UTC(2026, 11, 5, 0, 0, clock++)));
    for (let i = 0; i < 4; i++) {
      writeFileSync(session, `v${i}`); utimesSync(session, new Date(), new Date(Date.now() + i * 1000));
      assert.equal(snapshots.take(session).taken, true);
    }
    const kept = readdirSync(snapshots.folderFor(session)).sort();
    assert.equal(kept.length, 2);
    assert.match(kept[1]!, /^2026-12-05T00-00-03/);
    const missing = snapshots.take(join(dir, 'missing.ptx'));
    assert.equal(missing.taken, false);
    assert.ok('error' in missing);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // 实机：每个新的服务进程都给同一存盘版本再复制一份。换一个实例（相当于重启）不应重复复制。
  const again = mkdtempSync(join(tmpdir(), 'pt-snap-'));
  try {
    const session = join(again, 'B.ptx');
    writeFileSync(session, 'saved once');
    const first = new SessionSnapshots(join(again, 'snaps')).take(session);
    assert.equal(first.taken, true);
    const restarted = new SessionSnapshots(join(again, 'snaps'));
    const second = restarted.take(session);
    assert.equal(second.taken, false);
    assert.ok('snapshot' in second && 'snapshot' in first && second.snapshot.path === first.snapshot.path, 'the restarted process reuses the existing copy');
    assert.equal(restarted.latest(session)?.path, 'snapshot' in first ? first.snapshot.path : '');
    assert.equal(readdirSync(restarted.folderFor(session)).length, 1);
    writeFileSync(session, 'saved twice'); utimesSync(session, new Date(), new Date(Date.now() + 5000));
    assert.equal(new SessionSnapshots(join(again, 'snaps')).take(session).taken, true, 'a new save still gets its own copy after a restart');
    assert.equal(readdirSync(restarted.folderFor(session)).length, 2);
  } finally { rmSync(again, { recursive: true, force: true }); }
  assert.equal(defaultSnapshotDir({ PT_MCP_SNAPSHOTS: 'off' }), undefined);
  assert.equal(defaultSnapshotDir({ PT_MCP_STATE_DIR: '/tmp/state' }), '/tmp/state/snapshots');
});
