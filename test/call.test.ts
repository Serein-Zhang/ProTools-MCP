import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const keys = ['PT_MCP_PERMISSIONS', 'PT_MCP_EXPECTED_SESSION_PATH', 'PTSL_SERVER_ADDRESS',
  'PTSL_TIMEOUT_MS', 'PTSL_VERSION', 'PTSL_PROTO_PATH', 'PTSL_CATALOG_PATH',
  'PT_MCP_UI_BRIDGE', 'PT_MCP_UI_LAUNCHER', 'PT_MCP_FFMPEG', 'PT_MCP_FFPROBE'] as const;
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
for (const name of ['session_command', 'media_command', 'hui_write_fader_ramp', 'qc_audio_files']) {
  server.registerTool(name, {}, async () => ({ content: [{ type: 'text', text: 'ok' }], structuredContent: { ok: true } }));
}
let steps = 0;
server.registerTool('fixture_step', {}, async () => {
  const count = ++steps;
  return { content: [{ type: 'text', text: String(count) }], structuredContent: { count } };
});
server.registerTool('ui_refused', {}, async () => ({ content: [{ type: 'text', text: 'Unknown delivery' }], structuredContent: { ok: false, delivered: null } }));
server.registerTool('protocol_error', {}, async () => ({ isError: true, content: [{ type: 'text', text: 'MCP refusal' }] }));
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
      PT_MCP_UI_BRIDGE: '/fixture/ui', PT_MCP_UI_LAUNCHER: '/fixture/launcher', PT_MCP_FFMPEG: '/fixture/ffmpeg', PT_MCP_FFPROBE: '/fixture/ffprobe',
    };
    const result = await runCall(directory, { ...overrides, PTSL_UNSUPPORTED_TEST: 'not-forwarded', CALL_CLI_PRIVATE_TEST: 'not-forwarded' });
    assert.deepEqual(result, overrides);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('CLI exits nonzero and prints structured refusal and protocol errors as JSON', async () => {
  const directory = await fixture();
  try {
    for (const [name, expected] of [['ui_refused', { ok: false, delivered: null }], ['protocol_error', [{ type: 'text', text: 'MCP refusal' }]]] as const) {
      await assert.rejects(execute(process.execPath, ['--import', 'tsx', 'scripts/call.ts', name], {
        cwd: directory, env: environment(), timeout: 15000,
      }), error => {
        const failure = error as Error & { code: number; stdout: string };
        assert.equal(failure.code, 1);
        assert.deepEqual(JSON.parse(failure.stdout), expected);
        return true;
      });
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('CLI lets long tools use their own wait budgets and preserves the normal short-tool timeout', async () => {
  const directory = await fixture();
  try {
    const log = join(directory, 'timers.log'), preload = join(directory, 'timers.mjs');
    await writeFile(preload, `import { appendFileSync } from 'node:fs';
const timer = globalThis.setTimeout;
globalThis.setTimeout = (handler, delay, ...args) => {
  if (delay >= 60_000) appendFileSync(${JSON.stringify(log)}, String(delay) + '\\n');
  return timer(handler, delay, ...args);
};`);
    const cases: Array<[string, Record<string, unknown>, number]> = [
      ['get_server_status', {}, 60_000],
      ['session_command', { action: 'open' }, 900_000],
      ['media_command', { action: 'bounce_track' }, 3_900_000],
      ['media_command', { action: 'export_mix', wait_seconds: 14_400 }, 14_700_000],
      ['hui_write_fader_ramp', { points: [{ ms: 0, value: 10 }, { ms: 600_000, value: 20 }] }, 900_000],
      ['qc_audio_files', { max_files: 2 }, 3_960_000],
    ];
    for (const [name, fields, expected] of cases) {
      await writeFile(log, '');
      await execute(process.execPath, ['--import', preload, '--import', 'tsx', 'scripts/call.ts', name, JSON.stringify(fields)], {
        cwd: directory, env: environment(), timeout: 15000,
      });
      const delays = (await readFile(log, 'utf8')).trim().split('\n').map(Number);
      assert.equal(delays.at(-1), expected, name);
    }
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

test('session mode keeps one connection and reports a refusal without dropping later calls', async () => {
  const directory = await fixture();
  try {
    const calls = ['fixture_step', 'protocol_error', 'fixture_step'].map(name => JSON.stringify({ name }));
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/call.ts', '--session'], {
      cwd: directory, env: environment(), timeout: 15000, encoding: 'utf8', input: calls.join('\n') + '\n',
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.stdout.trim().split('\n').map(line => JSON.parse(line)), [
      { name: 'fixture_step', isError: false, payload: { count: 1 } },
      { name: 'protocol_error', isError: true, payload: [{ type: 'text', text: 'MCP refusal' }] },
      { name: 'fixture_step', isError: false, payload: { count: 2 } },
    ]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
