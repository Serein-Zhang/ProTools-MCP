import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const keys = ['PT_MCP_PERMISSIONS', 'PT_MCP_EXPECTED_SESSION_PATH', 'PTSL_SERVER_ADDRESS',
  'PTSL_TIMEOUT_MS', 'PTSL_VERSION', 'PTSL_PROTO_PATH', 'PTSL_CATALOG_PATH'] as const;
async function fixture(built = true): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'protools-call-test-'));
  await mkdir(join(directory, 'scripts'));
  await symlink(join(root, 'node_modules'), join(directory, 'node_modules'), 'dir');
  await writeFile(join(directory, 'package.json'), '{"type":"module"}');
  await copyFile(join(root, 'scripts/call.ts'), join(directory, 'scripts/call.ts'));
  await copyFile(join(root, 'scripts/launch.mjs'), join(directory, 'scripts/launch.mjs'));
  await writeFile(join(directory, '.env.local'), [
    'PT_MCP_PERMISSIONS=markers', 'PT_MCP_EXPECTED_SESSION_PATH=/fixture/local.ptx',
    'PTSL_SERVER_ADDRESS=127.0.0.1:31416', 'PTSL_TIMEOUT_MS=10000', 'PTSL_VERSION=2026.4.0',
    'PTSL_PROTO_PATH=/fixture/local.proto', 'PTSL_CATALOG_PATH=/fixture/local.json', '',
  ].join('\n'));
  if (built) {
    await mkdir(join(directory, 'dist/src'), { recursive: true });
    // A real MCP stdio child, with no PTSL client, app access or file writes.
    await writeFile(join(directory, 'dist/src/index.js'), `
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
const server = new McpServer({ name: 'isolated-cli-fixture', version: '1' });
server.registerTool('get_server_status', { inputSchema: {} }, async () => {
  const values = Object.fromEntries(${JSON.stringify([...keys, 'PTSL_UNSUPPORTED_TEST', 'CALL_CLI_PRIVATE_TEST'])}
    .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  return { content: [{ type: 'text', text: JSON.stringify(values) }], structuredContent: values };
});
await server.connect(new StdioServerTransport());
process.stdin.on('end', () => { void server.close(); });
`);
  }
  return directory;
}
function environment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of keys) delete env[key];
  return { ...env, ...overrides };
}
async function runCall(directory: string, overrides: NodeJS.ProcessEnv = {}) {
  const result = await execute(process.execPath, ['--import', 'tsx', 'scripts/call.ts', 'get_server_status'], {
    cwd: directory, env: environment(overrides), timeout: 15000,
  });
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

test('CLI forwards supported explicit configuration, including empty read-only override, without unrelated env', async () => {
  const directory = await fixture();
  try {
    const overrides = {
      PT_MCP_PERMISSIONS: '', PT_MCP_EXPECTED_SESSION_PATH: '/fixture/override.ptx',
      PTSL_SERVER_ADDRESS: '127.0.0.1:31417', PTSL_TIMEOUT_MS: '2500', PTSL_VERSION: '2026.5.0',
      PTSL_PROTO_PATH: '/fixture/override.proto', PTSL_CATALOG_PATH: '/fixture/override.json',
    };
    const result = await runCall(directory, { ...overrides, PTSL_UNSUPPORTED_TEST: 'not-forwarded', CALL_CLI_PRIVATE_TEST: 'not-forwarded' });
    assert.deepEqual(result, overrides);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('CLI still loads local configuration when the caller did not provide an override', async () => {
  const directory = await fixture();
  try {
    const result = await runCall(directory);
    assert.equal(result.PT_MCP_PERMISSIONS, 'markers');
    assert.equal(result.PT_MCP_EXPECTED_SESSION_PATH, '/fixture/local.ptx');
    assert.equal(result.PTSL_SERVER_ADDRESS, '127.0.0.1:31416');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('launcher explains the build step when the compiled server is absent', async () => {
  const directory = await fixture(false);
  try {
    await assert.rejects(execute(process.execPath, ['scripts/launch.mjs'], { cwd: directory, env: environment(), timeout: 15000 }), error => {
      const failure = error as Error & { code: number; stdout: string; stderr: string };
      assert.equal(failure.code, 1);
      assert.equal(failure.stdout, '', 'Do not put diagnostics on the MCP protocol stream');
      assert.match(failure.stderr, /Built MCP server not found.*npm run build/);
      assert.doesNotMatch(failure.stderr, /ERR_MODULE_NOT_FOUND/);
      return true;
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
