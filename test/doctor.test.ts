import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const doctorUrl = new URL('../scripts/doctor.mjs', import.meta.url);
const { runDoctor, formatReport } = await import(doctorUrl.href);
interface Check { id: string; status: string; details?: Record<string, unknown> }
const check = (report: { checks: Check[] }, id: string) => report.checks.find(item => item.id === id)!;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'protools-doctor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'protools-mcp-control', version: '0.3.0', type: 'module' }));
  mkdirSync(join(root, 'dist/src'), { recursive: true });
  for (const name of ['index.js', 'config.js', 'ptsl.js', 'catalog.js', 'server.js', 'protocol.proto']) writeFileSync(join(root, 'dist/src', name), '');
  const adapters = {
    resolveDependency: () => 'present',
    config: async (_root: string, env: Record<string, string>) => ({ address: '127.0.0.1:31416', timeoutMs: 10000,
      permissions: env.PT_MCP_PERMISSIONS?.split(',').filter(Boolean) ?? [], catalogPath: env.PTSL_CATALOG_PATH }),
    catalog: async () => 165,
    mcp: async (..._args: unknown[]) => ({ server: { name: 'protools-mcp-control', version: '0.3.0' }, count: 43, status: { permissions: [] as string[] } }),
    listener: async () => true,
    host: async () => ({ ready: true, versionAvailable: true, session: 'saved' }),
  };
  return { root, adapters, options: { root, env: {}, nodeVersion: '24.15.0', adapters } };
}

test('offline diagnoses local MCP without any listener or host contact and forces read-only child env', async t => {
  const f = fixture(t);
  let mcpCalls = 0;
  f.adapters.mcp = async (...args: unknown[]) => {
    mcpCalls++;
    const env = args[1] as Record<string, string>;
    assert.equal(env.PT_MCP_PERMISSIONS, '');
    assert.equal(env.PTSL_TIMEOUT_MS, '2500');
    return { server: { name: 'protools-mcp-control', version: '0.3.0' }, count: 43, status: { permissions: [] } };
  };
  f.adapters.listener = async () => { assert.fail('offline must not open a socket'); };
  f.adapters.host = async () => { assert.fail('offline must not send PTSL'); };
  const result = await runDoctor({ ...f.options, offline: true, env: { PT_MCP_PERMISSIONS: 'mix,tracks' } });
  assert.equal(result.ok, true);
  assert.equal(result.host_contacted, false);
  assert.equal(mcpCalls, 1);
  assert.equal(check(result, 'mcp').details?.tool_count, 43);
  assert.equal(check(result, 'config').details?.configured_write_categories, 2);
  assert.equal(check(result, 'session').status, 'skipped');
  assert.equal(check(result, 'catalog').status, 'warning');
});

test('environment precedence and allowlist retain empty explicit values without leaking paths or secrets', async t => {
  const f = fixture(t);
  const privatePath = '/PRIVATE_DOCTOR_TEST/session.ptx';
  const secret = 'NEVER_PRINT_THIS_SECRET';
  writeFileSync(join(f.root, '.env.local'), `PT_MCP_PERMISSIONS=mix\nPTSL_TIMEOUT_MS=60000\nPT_MCP_EXPECTED_SESSION_PATH=${privatePath}\nSECRET=${secret}\n`);
  let received: Record<string, string> = {};
  const original = f.adapters.config;
  f.adapters.config = async (root, env) => { received = env; return original(root, env); };
  const result = await runDoctor({ ...f.options, offline: true, env: { PT_MCP_PERMISSIONS: '', PTSL_TIMEOUT_MS: '1200', SECRET: secret } });
  assert.equal(received.PT_MCP_PERMISSIONS, '');
  assert.equal(received.PTSL_TIMEOUT_MS, '1200');
  assert.equal(received.PT_MCP_EXPECTED_SESSION_PATH, privatePath);
  assert.equal(received.SECRET, undefined);
  for (const output of [JSON.stringify(result), formatReport(result)]) {
    assert.ok(!output.includes(privatePath)); assert.ok(!output.includes(secret));
  }
});

test('reports the launch defaults while the actual diagnostics stay read-only', async t => {
  const f = fixture(t);
  const configUrl = new URL('../src/config.ts', import.meta.url);
  writeFileSync(join(f.root, 'dist/src/config.js'), `export { loadConfig, permissionNames } from ${JSON.stringify(configUrl.href)};`);
  writeFileSync(join(f.root, 'dist/src/ptsl.js'), 'export class PtslClient { close() {} }');
  const { config: _stub, ...adapters } = f.adapters;
  adapters.mcp = async (...args: unknown[]) => {
    assert.equal((args[1] as Record<string, string>).PT_MCP_PERMISSIONS, '');
    return f.adapters.mcp(...args);
  };
  const defaults = await runDoctor({ ...f.options, offline: true, adapters });
  const explicit = await runDoctor({ ...f.options, offline: true, adapters, env: { PT_MCP_PERMISSIONS: '' } });
  assert.equal(check(defaults, 'config').details?.configured_write_categories, 11);
  assert.equal(check(defaults, 'config').details?.diagnostic_write_categories, 0);
  assert.equal(check(explicit, 'config').details?.configured_write_categories, 0);
});

test('missing dependencies and build are reported separately without trying configuration or host', async t => {
  const f = fixture(t);
  rmSync(join(f.root, 'dist'), { recursive: true });
  f.adapters.resolveDependency = () => { throw new Error('/PRIVATE/dependency/path'); };
  f.adapters.config = async () => { assert.fail('missing prerequisites must stop config loading'); };
  f.adapters.listener = async () => { assert.fail('no host contact with missing prerequisites'); };
  const result = await runDoctor(f.options);
  assert.equal(result.ok, false);
  assert.equal(check(result, 'dependencies').status, 'error');
  assert.equal(check(result, 'build').status, 'error');
  assert.equal(check(result, 'config').status, 'skipped');
  assert.equal(result.host_contacted, false);
  assert.ok(!JSON.stringify(result).includes('/PRIVATE'));
});

test('unsupported Node or invalid config never probes the host', async t => {
  const f = fixture(t);
  f.adapters.listener = async () => { assert.fail('invalid config must stop network contact'); };
  const oldNode = await runDoctor({ ...f.options, nodeVersion: '22.0.0' });
  assert.equal(check(oldNode, 'node').status, 'error');
  f.adapters.config = async () => { throw new Error('remote address or /PRIVATE/path rejected'); };
  const invalid = await runDoctor(f.options);
  assert.equal(check(invalid, 'config').status, 'error');
  assert.equal(invalid.host_contacted, false);
  assert.ok(!JSON.stringify(invalid).includes('/PRIVATE'));
});

test('catalog failure is visible and prevents MCP startup without pretending host readiness failed', async t => {
  const f = fixture(t);
  f.adapters.catalog = async () => { throw new Error('/PRIVATE/catalog.json'); };
  f.adapters.mcp = async () => { assert.fail('invalid configured catalog cannot start MCP'); };
  const result = await runDoctor({ ...f.options, env: { PTSL_CATALOG_PATH: '/PRIVATE/catalog.json' } });
  assert.equal(check(result, 'catalog').status, 'error');
  assert.equal(check(result, 'mcp').status, 'skipped');
  assert.equal(check(result, 'ptsl').status, 'ok');
  assert.equal(check(result, 'session').status, 'ok');
  assert.ok(!JSON.stringify(result).includes('/PRIVATE'));
});

test('MCP wrong identity or enabled mutations cannot pass local handshake verification', async t => {
  const f = fixture(t);
  for (const result of [
    { server: { name: 'wrong-server', version: '0.3.0' }, count: 43, status: { permissions: [] } },
    { server: { name: 'protools-mcp-control', version: '0.3.0' }, count: 43, status: { permissions: ['mix'] } },
  ]) {
    f.adapters.mcp = async () => result;
    const report = await runDoctor({ ...f.options, offline: true });
    assert.equal(check(report, 'mcp').status, 'error');
    assert.equal(report.ok, false);
  }
});

test('a TCP listener is distinguished from a functioning PTSL host', async t => {
  const f = fixture(t);
  f.adapters.host = async () => { throw new Error('/PRIVATE/session.ptx authentication-secret'); };
  const result = await runDoctor(f.options);
  assert.equal(check(result, 'listener').status, 'ok');
  assert.equal(check(result, 'ptsl').status, 'error');
  assert.equal(check(result, 'session').status, 'skipped');
  assert.ok(!JSON.stringify(result).includes('/PRIVATE'));
});

test('closed port prevents PTSL calls and unavailable or changing session is not reported as saved', async t => {
  const f = fixture(t);
  f.adapters.listener = async () => false;
  f.adapters.host = async () => { assert.fail('closed port must stop PTSL requests'); };
  const closed = await runDoctor(f.options);
  assert.equal(check(closed, 'listener').status, 'error');
  assert.equal(check(closed, 'ptsl').status, 'skipped');
  f.adapters.listener = async () => true;
  for (const state of ['none', 'changed', 'unknown', 'restricted']) {
    f.adapters.host = async () => ({ ready: true, versionAvailable: true, session: state });
    const report = await runDoctor(f.options);
    assert.equal(check(report, 'session').status, state === 'restricted' ? 'error' : 'warning');
    assert.equal(check(report, 'session').details?.state, state);
  }
});

test('native host diagnostic sends only queries, checks identity twice and never includes session data', async t => {
  const f = fixture(t);
  const privatePath = '/PRIVATE_DOCTOR_TEST/Private Session.ptx';
  const modulePath = join(f.root, 'dist/src/ptsl.js');
  writeFileSync(modulePath, `
    export const calls = [];
    export let closed = false;
    export class PtslClient {
      constructor(options) { if (options.timeoutMs !== 2500) throw new Error('deadline missing'); }
      async request(command) {
        calls.push(command);
        const bodies = {HostReadyCheck:{is_host_ready:true}, GetPTSLVersion:{version:2026},
          GetSessionName:{session_name:'Private Session'}, GetSessionPath:{session_path:{path:${JSON.stringify(privatePath)}}}};
        if (!(command in bodies)) throw new Error('Unexpected mutation: '+command);
        return {body:bodies[command]};
      }
      close() { closed = true; }
    }
  `);
  const { host: _host, ...adapters } = f.adapters;
  const result = await runDoctor({ ...f.options, adapters });
  const native = await import(pathToFileURL(modulePath).href);
  assert.deepEqual(native.calls, ['HostReadyCheck', 'GetPTSLVersion', 'GetSessionName', 'GetSessionPath', 'GetSessionName', 'GetSessionPath']);
  assert.equal(native.closed, true);
  assert.equal(check(result, 'session').details?.state, 'saved');
  assert.ok(!JSON.stringify(result).includes('Private Session'));
  assert.ok(!JSON.stringify(result).includes('/PRIVATE'));
});

test('native identity switch is detected and a failing host response closes its transport', async t => {
  const f = fixture(t);
  const modulePath = join(f.root, 'dist/src/ptsl.js');
  writeFileSync(modulePath, `
    export let closed = 0;
    export const state = {fail:false};
    export class PtslClient {
      names = 0;
      async request(command) {
        if (state.fail) throw new Error('/PRIVATE_HOST_ERROR');
        const body = command === 'HostReadyCheck' ? {is_host_ready:true}
          : command === 'GetSessionName' ? {session_name:++this.names === 1 ? 'Before' : 'After'}
          : command === 'GetSessionPath' ? {session_path:{path:'/PRIVATE/session.ptx'}} : {};
        return {body};
      }
      close() { closed++; }
    }
  `);
  const { host: _host, ...adapters } = f.adapters;
  const result = await runDoctor({ ...f.options, adapters });
  assert.equal(check(result, 'session').details?.state, 'changed');
  const native = await import(pathToFileURL(modulePath).href);
  assert.equal(native.closed, 1);
  native.state.fail = true;
  const failed = await runDoctor({ ...f.options, adapters });
  assert.equal(native.closed, 2);
  assert.equal(check(failed, 'ptsl').status, 'error');
  assert.ok(!JSON.stringify(failed).includes('/PRIVATE'));
});

test('CLI starts without installed dependencies and returns parseable redacted JSON', t => {
  const f = fixture(t);
  mkdirSync(join(f.root, 'scripts'));
  copyFileSync(doctorUrl, join(f.root, 'scripts/doctor.mjs'));
  rmSync(join(f.root, 'dist'), { recursive: true });
  const result = spawnSync(process.execPath, [join(f.root, 'scripts/doctor.mjs'), '--offline', '--json'], {
    encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH, PT_MCP_EXPECTED_SESSION_PATH: '/PRIVATE/session.ptx' },
  });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  assert.equal(report.mode, 'offline');
  assert.equal(report.host_contacted, false);
  assert.equal(check(report, 'dependencies').status, 'error');
  assert.equal(check(report, 'build').status, 'error');
  assert.ok(!result.stdout.includes('/PRIVATE'));
});

test('CLI rejects unknown flags without echoing arbitrary potentially private content', () => {
  const result = spawnSync(process.execPath, [doctorUrl.pathname, '--json', '--PRIVATE_SECRET'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 2);
  assert.equal(typeof JSON.parse(result.stdout).error, 'string');
  assert.ok(!result.stdout.includes('PRIVATE_SECRET'));
});
