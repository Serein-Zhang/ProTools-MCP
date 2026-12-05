import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectRoot } from '../src/project-root.js';
import { UiBridge, shouldRequestUiPermissionAutomatically } from '../src/ui/ui-bridge.js';

const helperSource = String.raw`
const readline = require('node:readline');
const requests = [];
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  const entry = { op: request.op, automatic: request.automatic === true };
  requests.push(entry);
  process.stdout.write(JSON.stringify({ id: request.id, ok: true, ...entry, sequence: requests.length, seen: requests }) + '\n');
});
`;

async function createFakeBridge(automaticPermissionRequest: boolean): Promise<{ bridge: UiBridge; cleanup: () => Promise<void> }> {
  const directory = await mkdtemp(join(tmpdir(), 'pt-ui-permissions-'));
  const binary = join(directory, 'helper.cjs');
  await writeFile(binary, helperSource);
  return {
    bridge: new UiBridge({ binary, launcher: process.execPath }, { automaticPermissionRequest }),
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

test('MCPB 首次界面调用默认自动请求一次，且 requestWorkflow 先排队', async () => {
  assert.equal(shouldRequestUiPermissionAutomatically({}), true);
  const { bridge, cleanup } = await createFakeBridge(shouldRequestUiPermissionAutomatically({}));
  try {
    const workflow = bridge.requestWorkflow({});
    const result = await workflow.response;
    await workflow.settled;
    assert.equal(result.sequence, 2);
    assert.deepEqual(result.seen, [
      { op: 'requestPermission', automatic: true },
      { op: 'workflow', automatic: false },
    ]);

    const next = await bridge.request('getState');
    assert.equal(next.sequence, 3);
    assert.deepEqual(next.seen, [
      { op: 'requestPermission', automatic: true },
      { op: 'workflow', automatic: false },
      { op: 'getState', automatic: false },
    ]);
  } finally {
    bridge.close();
    await cleanup();
  }
});

test('0 和 false 关闭自动请求，但显式权限入口仍可用', async () => {
  for (const value of ['0', 'false']) {
    const automatic = shouldRequestUiPermissionAutomatically({ PT_MCP_REQUEST_PERMISSIONS: value });
    assert.equal(automatic, false);
    const { bridge, cleanup } = await createFakeBridge(automatic);
    try {
      const manual = await bridge.request('requestPermission');
      assert.equal(manual.op, 'requestPermission');
      assert.equal(manual.automatic, false);
      assert.deepEqual(manual.seen, [{ op: 'requestPermission', automatic: false }]);

      const state = await bridge.request('getState');
      assert.equal(state.sequence, 2);
      assert.deepEqual(state.seen, [
        { op: 'requestPermission', automatic: false },
        { op: 'getState', automatic: false },
      ]);
    } finally {
      bridge.close();
      await cleanup();
    }
  }
});

test('自动请求开启时，首个显式权限请求本身被保留且不重复', async () => {
  const { bridge, cleanup } = await createFakeBridge(true);
  try {
    const manual = await bridge.request('requestPermission');
    assert.equal(manual.sequence, 1);
    assert.equal(manual.automatic, false);
    assert.deepEqual(manual.seen, [{ op: 'requestPermission', automatic: false }]);

    const state = await bridge.request('getState');
    assert.equal(state.sequence, 2);
    assert.deepEqual(state.seen, [
      { op: 'requestPermission', automatic: false },
      { op: 'getState', automatic: false },
    ]);
  } finally {
    bridge.close();
    await cleanup();
  }
});

test('MCPB 布尔配置默认开启并传给现有启动器环境', async () => {
  const root = projectRoot(import.meta.url);
  const manifest = JSON.parse(await readFile(join(root, 'packaging/mcpb/manifest.json'), 'utf8')) as {
    user_config: Record<string, { type: string; default: unknown; description: string }>;
    server: { mcp_config: { env: Record<string, string> } };
  };
  assert.ok(manifest.user_config.request_ui_permissions);
  assert.equal(manifest.user_config.request_ui_permissions.type, 'boolean');
  assert.equal(manifest.user_config.request_ui_permissions.default, true);
  assert.match(manifest.user_config.request_ui_permissions.description, /ui_request_permission/);
  assert.equal(manifest.server.mcp_config.env.PT_MCP_REQUEST_PERMISSIONS, '${user_config.request_ui_permissions}');
});
