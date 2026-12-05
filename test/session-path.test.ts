import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProToolsService } from '../src/service.js';
import type { PtslGateway, PtslResult } from '../src/ptsl.js';
import { sameSessionFile } from '../src/lib/session-path.js';

type Row = Record<string, unknown>;
const doctorUrl = new URL('../scripts/doctor.mjs', import.meta.url);

function makeGateway(openName: string, openPath: string, onWrite?: () => void): PtslGateway {
  let playing = false;
  return {
    close(): void {},
    async request(command: Parameters<PtslGateway['request']>[0]): Promise<PtslResult> {
      if (command === 'GetSessionName') return { body: { session_name: openName }, header: { status: 3 }, warnings: [] };
      if (command === 'GetSessionPath') return { body: { session_path: { path: openPath } }, header: { status: 3 }, warnings: [] };
      if (command === 'GetTransportState') return { body: { current_setting: playing ? 'TState_TransportPlaying' : 'TState_TransportStopped' }, header: { status: 3 }, warnings: [] };
      if (command === 'GetTransportArmed') return { body: { is_transport_armed: false }, header: { status: 3 }, warnings: [] };
      if (command === 'TogglePlayState') {
        onWrite?.();
        playing = !playing;
        return { body: {}, header: { status: 3 }, warnings: [] };
      }
      throw new Error(`Unexpected PTSL command: ${command}`);
    },
  };
}

test('write guards and doctor accept NFC/NFD Unicode variants of the exact session path while rejecting symlink aliases on expected_session_path', async () => {
  const nfcName = '对白_café';
  const nfdName = nfcName.normalize('NFD');
  assert.notEqual(nfcName, nfdName);
  const nfcPath = `/Sessions/${nfcName}.ptx`;
  const nfdPath = `/Sessions/${nfdName}.ptx`;

  let toggles = 0;
  const service = new ProToolsService(makeGateway(nfdName, nfdPath, () => { toggles++; }), {
    permissions: ['transport'],
    expectedSessionPath: nfcPath,
  });
  const res = await service.execute('play', { expected_session_path: nfcPath });
  assert.equal(res.changed, true);
  assert.equal(toggles, 1);

  const dir = mkdtempSync(join(tmpdir(), 'pt-session-alias-'));
  try {
    const realDir = join(dir, 'real');
    const linkDir = join(dir, 'link');
    mkdirSync(realDir);
    symlinkSync(realDir, linkDir);
    const realPtx = join(realDir, 'Reel1.ptx');
    const otherPtx = join(realDir, 'Reel2.ptx');
    const linkPtx = join(linkDir, 'Reel1.ptx');
    writeFileSync(realPtx, 'ptx');
    writeFileSync(otherPtx, 'ptx2');

    assert.equal(await sameSessionFile(realPtx, linkPtx), true);
    assert.equal(await sameSessionFile(realPtx, otherPtx), false);

    const exactGuardService = new ProToolsService(makeGateway('Reel1', realPtx), {
      permissions: ['transport'],
    });
    await assert.rejects(
      exactGuardService.execute('play', { expected_session_path: linkPtx }),
      /Expected session does not match the currently open session/,
    );

    const doctorRoot = join(dir, 'doctor-root');
    mkdirSync(join(doctorRoot, 'dist/src'), { recursive: true });
    writeFileSync(join(doctorRoot, 'package.json'), JSON.stringify({ name: 'protools-mcp-control', version: '0.4.0', type: 'module' }));
    for (const name of ['index.js', 'config.js', 'catalog.js', 'server.js', 'protocol.proto']) {
      writeFileSync(join(doctorRoot, 'dist/src', name), '');
    }
    writeFileSync(join(doctorRoot, 'dist/src/ptsl.js'), `
      export class PtslClient {
        async request(command) {
          const bodies = {
            HostReadyCheck: { is_host_ready: true },
            GetPTSLVersion: { version: 2026 },
            GetSessionName: { session_name: ${JSON.stringify(nfdName)} },
            GetSessionPath: { session_path: { path: ${JSON.stringify(nfdPath)} } },
          };
          return { body: bodies[command] };
        }
        close() {}
      }
    `);

    const { runDoctor } = await import(doctorUrl.href) as { runDoctor: (options: Row) => Promise<{ ok: boolean; checks: Array<{ id: string; details?: Row }> }> };
    const doctorReport = await runDoctor({
      root: doctorRoot,
      offline: false,
      nodeVersion: '24.15.0',
      env: { PT_MCP_EXPECTED_SESSION_PATH: nfcPath },
      adapters: {
        resolveDependency: () => '/ok',
        config: async (_root: string, effective: Row) => ({
          address: '127.0.0.1:31416',
          timeoutMs: 10000,
          permissions: [],
          expectedSessionPath: effective.PT_MCP_EXPECTED_SESSION_PATH as string,
        }),
        mcp: async () => ({ server: { name: 'protools-mcp-control', version: '0.4.0' }, count: 58, status: { permissions: [] } }),
        listener: async () => true,
      },
    });
    assert.equal(doctorReport.ok, true);
    assert.equal(doctorReport.checks.find(c => c.id === 'session')?.details?.state, 'saved');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
