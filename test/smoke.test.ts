import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
async function fixture(failQuery: boolean, breakReportOnFailure = false): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'protools-smoke-test-'));
  await mkdir(join(directory, 'scripts'));
  await mkdir(join(directory, 'dist/src'), { recursive: true });
  await mkdir(join(directory, '.local'));
  await symlink(join(root, 'node_modules'), join(directory, 'node_modules'), 'dir');
  await writeFile(join(directory, 'package.json'), '{"type":"module"}');
  await copyFile(join(root, 'scripts/smoke.ts'), join(directory, 'scripts/smoke.ts'));
  const reportPath = join(directory, '.local/live-smoke.json');
  await writeFile(reportPath, JSON.stringify({ status: 'passed', completed: true, passed: true, stale_success: true }));
  await chmod(reportPath, 0o644);
  // The fixture is a real stdio server but never loads the PTSL client. Capture
  // the report before serving requests to verify the initial write happened.
  await writeFile(join(directory, 'dist/src/index.js'), `
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
writeFileSync(new URL('../../.local/initial-report.json', import.meta.url), readFileSync(new URL('../../.local/live-smoke.json', import.meta.url)));
const server = new Server({ name: 'isolated-smoke-fixture', version: '1' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: Array.from({ length: 43 }, (_, index) => ({
  name: 'fixture_' + index, inputSchema: { type: 'object' },
})) }));
server.setRequestHandler(CallToolRequestSchema, async request => {
  const { name, arguments: args = {} } = request.params;
  const failed = ${JSON.stringify(failQuery)} && name === 'get_session_info';
  if (failed && ${JSON.stringify(breakReportOnFailure)}) {
    renameSync(new URL('../../.local', import.meta.url), new URL('../../.local-before-failure', import.meta.url));
    writeFileSync(new URL('../../.local', import.meta.url), 'Simulate a final report filesystem failure.');
  }
  const denied = name === 'set_timeline_selection' || (name === 'execute_command' &&
    (['EnableAPI', 'SetTrackMuteState'].includes(args.command) || args.params?.invented_field));
  const result = failed ? { error: 'Fixture host unavailable' } : denied ? { error: 'Fixture permission denied' } : { fixture: true };
  return { isError: Boolean(failed || denied), content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
});
await server.connect(new StdioServerTransport());
process.stdin.on('end', () => { void server.close(); });
`);
  return directory;
}
async function run(directory: string) {
  return execute(process.execPath, ['--import', 'tsx', 'scripts/smoke.ts'], { cwd: directory, timeout: 15000 });
}
async function report(directory: string, name = 'live-smoke.json'): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(directory, '.local', name), 'utf8')) as Record<string, unknown>;
}

test('failed smoke replaces stale success immediately, saves partial results privately and preserves failure exit', async () => {
  const directory = await fixture(true);
  try {
    await assert.rejects(run(directory), error => {
      const failure = error as Error & { code: number; stdout: string; stderr: string };
      assert.equal(failure.code, 1);
      assert.match(failure.stderr, /Fixture host unavailable/);
      assert.doesNotMatch(failure.stdout, /PASS mutation refused/);
      return true;
    });
    const initial = await report(directory, 'initial-report.json');
    assert.equal(initial.status, 'running'); assert.equal(initial.completed, false); assert.equal(initial.passed, false);
    assert.equal(initial.stale_success, undefined);
    const failed = await report(directory);
    assert.equal(failed.status, 'failed'); assert.equal(failed.completed, false); assert.equal(failed.passed, false);
    assert.equal(failed.stale_success, undefined);
    assert.match(String(failed.error), /Fixture host unavailable/);
    assert.deepEqual(failed.get_server_status, { fixture: true });
    assert.equal(typeof failed.finished_at, 'string');
    assert.equal((await stat(join(directory, '.local/live-smoke.json'))).mode & 0o777, 0o600);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('successful smoke marks the current report complete and private', async () => {
  const directory = await fixture(false);
  try {
    const result = await run(directory);
    assert.match(result.stdout, /PASS mutation refused/);
    const passed = await report(directory);
    assert.equal(passed.status, 'passed'); assert.equal(passed.completed, true); assert.equal(passed.passed, true);
    assert.equal(passed.error, undefined); assert.equal(passed.stale_success, undefined);
    assert.equal(typeof passed.finished_at, 'string');
    assert.equal((await stat(join(directory, '.local/live-smoke.json'))).mode & 0o777, 0o600);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a final report write failure does not hide the original smoke error', async () => {
  const directory = await fixture(true, true);
  try {
    await assert.rejects(run(directory), error => {
      const failure = error as Error & { code: number; stderr: string };
      assert.equal(failure.code, 1);
      assert.match(failure.stderr, /Fixture host unavailable/);
      assert.doesNotMatch(failure.stderr, /EEXIST/);
      return true;
    });
    const earlier = JSON.parse(await readFile(join(directory, '.local-before-failure/live-smoke.json'), 'utf8'));
    assert.equal(earlier.status, 'running');
    assert.equal(earlier.passed, false);
    assert.equal(earlier.stale_success, undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
