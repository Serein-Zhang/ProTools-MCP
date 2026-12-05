import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer, SERVER_INSTRUCTIONS } from '../src/server.js';
import { loadConfig, permissionNames } from '../src/config.js';
import { projectRoot } from '../src/project-root.js';
import { ProToolsService, type CatalogAccess } from '../src/service.js';
import type { PtslGateway } from '../src/ptsl.js';
import { UiTools } from '../src/ui/ui-tools.js';
import { HuiTools } from '../src/ui/hui-tools.js';
import type { UiGateway } from '../src/ui/ui-bridge.js';

const execFileAsync = promisify(execFile);

test('MCP initialize and 81-tool tools/list contract match snapshot', async () => {
  const root = projectRoot(import.meta.url);
  const snapshot = JSON.parse(
    await readFile(join(root, 'test/fixtures/mcp-contract.snapshot.json'), 'utf8'),
  ) as {
    initialize: { serverInfo: unknown; capabilities: unknown; instructions: string };
    tools: Array<{
      name: string;
      description?: string;
      inputSchema: unknown;
      annotations?: unknown;
      execution?: unknown;
    }>;
  };

  const server = createServer({ execute: async () => ({}) }, loadConfig({}));
  const client = new Client({ name: 'contract-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    assert.deepEqual(client.getServerVersion(), snapshot.initialize.serverInfo);
    assert.deepEqual(client.getServerCapabilities(), snapshot.initialize.capabilities);
    assert.equal(client.getInstructions(), SERVER_INSTRUCTIONS);
    assert.equal(client.getInstructions(), snapshot.initialize.instructions);

    const actualTools = (await client.listTools()).tools.map(t => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
      execution: t.execution,
    }));
    assert.equal(actualTools.length, 81);
    assert.equal(snapshot.tools.length, 81);
    assert.deepEqual(actualTools, snapshot.tools);
    // 实机发现：顶层是联合类型的实验工具曾发布成空参数表，客户端传不了对象和数组。
    for (const name of ['ui_clip_gain_experimental', 'ui_send_experimental', 'ui_plugin_experimental', 'ui_track_structure_experimental']) {
      const schema = actualTools.find(t => t.name === name)!.inputSchema as { properties: Record<string, { enum?: string[] }>; required: string[] };
      assert.ok(schema.required.includes('expected_session_path') && schema.required.includes('action'), name);
      assert.ok((schema.properties.action?.enum?.length ?? 0) >= 3, name);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test('curve file inspection is read-only, independent of the Pro Tools service, and returns validation failures', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'protools-curve-contract-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, 'bad.json');
  await writeFile(filePath, '{"schema_version": 2}');
  const server = createServer({ execute: async () => assert.fail('Offline tool called Pro Tools') }, loadConfig({}));
  const client = new Client({ name: 'offline-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    const tools = (await client.listTools()).tools;
    assert.equal(tools.find(tool => tool.name === 'inspect_automation_curve_file')?.annotations?.readOnlyHint, true);
    const result = await client.callTool({ name: 'inspect_automation_curve_file', arguments: { file_path: filePath } });
    assert.equal(result.isError, true);
    const structured = result.structuredContent;
    assert.ok(structured && typeof structured === 'object' && 'ok' in structured && 'validation' in structured);
    assert.equal(structured.ok, false);
    assert.deepEqual(structured.validation, { valid: false, error_code: 'schema_invalid' });
  } finally {
    await client.close();
    await server.close();
  }
});

test('two-tier default permissions: launch.mjs defaults open while loadConfig() defaults read-only', async () => {
  assert.deepEqual(loadConfig({}).permissions, []);

  const root = projectRoot(import.meta.url);
  const dir = await mkdtemp(join(tmpdir(), 'protools-launch-perm-test-'));
  try {
    await mkdir(join(dir, 'scripts'), { recursive: true });
    await mkdir(join(dir, 'dist/src'), { recursive: true });
    await symlink(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
    await writeFile(join(dir, 'package.json'), '{"type":"module"}\n');
    await copyFile(join(root, 'scripts/launch.mjs'), join(dir, 'scripts/launch.mjs'));
    await writeFile(
      join(dir, 'dist/src/index.js'),
      'process.stdout.write(JSON.stringify({ permissions: process.env.PT_MCP_PERMISSIONS ?? null }));\n',
    );

    const baseEnv = { ...process.env };
    delete baseEnv.PT_MCP_PERMISSIONS;
    delete baseEnv.PTSL_CATALOG_PATH;

    const defaultLaunch = await execFileAsync(process.execPath, ['scripts/launch.mjs'], {
      cwd: dir,
      env: baseEnv,
      timeout: 15000,
    });
    assert.deepEqual(JSON.parse(defaultLaunch.stdout), { permissions: permissionNames.join(',') });

    const readOnlyLaunch = await execFileAsync(process.execPath, ['scripts/launch.mjs'], {
      cwd: dir,
      env: { ...baseEnv, PT_MCP_PERMISSIONS: '' },
      timeout: 15000,
    });
    assert.deepEqual(JSON.parse(readOnlyLaunch.stdout), { permissions: '' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ProToolsService.execute() preserves early-return branches without permissions or open session', async () => {
  const ptslCalls: string[] = [];
  const gateway: PtslGateway = {
    close() {},
    async request(command) {
      ptslCalls.push(command);
      if (command === 'GetTaskStatus') return { body: { task_id: 'task-99', status: 'TStatus_Completed', progress: 100 }, header: {}, warnings: [] };
      if (command === 'GetSessionName') return { body: { session_name: '' }, header: {}, warnings: [] };
      if (command === 'HostReadyCheck') return { body: { is_host_ready: true }, header: {}, warnings: [] };
      if (command === 'GetPTSLVersion') return { body: { version: 4 }, header: {}, warnings: [] };
      throw new Error(`Unexpected PTSL call: ${command}`);
    },
  };
  const uiGateway: UiGateway = {
    close() {},
    async request(op) {
      if (op === 'snapshot') {
        return { id: '1', ok: true, state: { running: false, trusted: true, modal: false, textFocus: false, commands: {}, controls: {} } };
      }
      if (op === 'requestPermission') return { id: '1', ok: true, trusted: true };
      if (op === 'status') {
        return { id: '1', ok: true, state: { host_connected: false, strips: [] } };
      }
      throw new Error(`Unexpected UI/HUI op: ${op}`);
    },
  };
  const catalog: CatalogAccess = {
    search: () => ({ total: 1, offset: 0, limit: 25, commands: [{ id: 1, name: 'GetSessionName', aliases: [], evidence: 'descriptor-only' }] }),
    describe: () => ({ command: { id: 1, name: 'GetSessionName', aliases: [], evidence: 'descriptor-only' }, messages: {}, enums: {}, referencedTypesNotExpanded: [] }),
    describeType: () => ({ kind: 'message', schema: {} }),
    validateRequest: () => ({}),
    getCommand: () => ({ id: 1, name: 'GetSessionName', aliases: [], evidence: 'descriptor-only' }),
  };

  const ui = new UiTools(uiGateway, [{ id: 'save', label: 'Save', category: 'session', description: '' }]);
  const hui = new HuiTools(uiGateway);
  const service = new ProToolsService(gateway, { catalog, ui, hui });

  const listed = await service.execute('list_commands', {});
  assert.equal((listed.commands as unknown[]).length, 1);
  const described = await service.execute('describe_command', { command: 'GetSessionName' });
  assert.ok(described.command_schema);
  const caps = await service.execute('get_capabilities', {});
  assert.ok(Array.isArray(caps.families));
  const uiState = await service.execute('ui_get_state', {});
  assert.equal(uiState.accessibility_permission, true);
  const uiPerm = await service.execute('ui_request_permission', {});
  assert.equal(uiPerm.trusted, true);
  const huiState = await service.execute('hui_get_state', {});
  assert.equal(huiState.host_connected, false);
  assert.deepEqual(ptslCalls, []);

  const task = await service.execute('get_task_status', { task_id: 'task-99' });
  assert.equal(task.completed, true);
  assert.deepEqual(ptslCalls, ['GetTaskStatus']);

  const sessionInfo = await service.execute('get_session_info', {});
  assert.equal(sessionInfo.session, null);
  assert.deepEqual(sessionInfo.permissions, []);
});
