import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import * as grpc from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import { COMMANDS, type CommandName } from '../src/commands.js';
import { PtslClient, PtslCommandError, ptslErrorDetails } from '../src/ptsl.js';

type JsonObject = Record<string, unknown>;
type Request = { header: JsonObject; json_request_body?: string; request_body_json?: string };
type Handler = (request: Request, callback: grpc.sendUnaryData<JsonObject>) => void;
const protoPath = fileURLToPath(new URL('../src/protocol.proto', import.meta.url));

function response(request: Request, body: JsonObject = {}, extra: JsonObject = {}): JsonObject {
  return {
    header: { command: request.header.command, status: 3 },
    json_response_body: JSON.stringify(body),
    response_body_json: JSON.stringify(body),
    ...extra,
  };
}

async function fixture(t: TestContext, handler: Handler, options: { protoPath?: string; timeoutMs?: number; register?: Handler } = {}) {
  const definition = loadSync(options.protoPath ?? protoPath, { keepCase: true });
  const server = new grpc.Server();
  const requests: Request[] = [];
  let registrations = 0;
  server.addService(definition['ptsl.PTSL'] as grpc.ServiceDefinition, {
    SendGrpcRequest(call: grpc.ServerUnaryCall<Request, JsonObject>, callback: grpc.sendUnaryData<JsonObject>) {
      requests.push(call.request);
      if (call.request.header.command === 70) {
        registrations++;
        if (options.register) options.register(call.request, callback);
        else callback(null, response(call.request, { session_id: `registered-${registrations}` }));
      } else handler(call.request, callback);
    },
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error, boundPort) => {
      if (error) reject(error); else resolve(boundPort);
    });
  });
  const client = new PtslClient({ address: `127.0.0.1:${port}`, timeoutMs: options.timeoutMs ?? 2_000, protoPath: options.protoPath });
  t.after(() => { client.close(); server.forceShutdown(); });
  return { client, requests, server, get registrations() { return registrations; } };
}

test('allows only explicit loopback endpoints and valid options', () => {
  for (const address of ['192.168.1.2:31416', 'example.org:31416', 'dns:localhost:31416', '127.0.0.1:0', '127.256.0.1:31416', '127.0.0.1:65536']) {
    assert.throws(() => new PtslClient({ address }), /loopback|port/);
  }
  for (const address of ['127.0.0.1:31416', '127.0.0.2:31416', 'localhost:31416', '[::1]:31416']) {
    new PtslClient({ address }).close();
  }
  assert.throws(() => new PtslClient({ timeoutMs: 0 }), /timeoutMs/);
  assert.throws(() => new PtslClient({ timeoutMs: Number.NaN }), /timeoutMs/);
});

test('registers once, transmits version and session token, and supports concurrent first calls', async (t) => {
  const f = await fixture(t, (request, callback) => callback(null, response(request, { session_name: 'Test Session' })));
  assert.equal(f.requests.length, 0, 'construction does not contact Pro Tools');
  const [first, second] = await Promise.all([f.client.request('GetSessionName'), f.client.request('GetSessionPath')]);
  assert.equal(f.registrations, 1);
  assert.equal(first.body.session_name, 'Test Session');
  assert.deepEqual(first.warnings, []);
  assert.equal(second.header.status, 3);
  assert.equal(f.requests[0]!.header.command, 70);
  assert.equal(f.requests[0]!.header.version, 2026);
  assert.equal(f.requests[0]!.header.version_minor, 4);
  assert.equal(JSON.parse(f.requests[0]!.json_request_body!).application_name, 'ProToolsMcpControl');
  for (const request of f.requests.slice(1)) assert.equal(request.header.session_id, 'registered-1');
});

test('never sends commands outside the fixed allowlist', async (t) => {
  const f = await fixture(t, () => assert.fail('Unexpected command'));
  await assert.rejects(f.client.request('Undo' as CommandName), /not allowed/);
  await assert.rejects(f.client.request('RegisterConnection' as CommandName), /not allowed/);
  await assert.rejects(f.client.request('toString' as CommandName), /not allowed/);
  assert.equal(f.requests.length, 0);
  assert.equal(COMMANDS.SetTimelineSelection.effect, 'navigation');
  assert.equal(COMMANDS.CreateMemoryLocation.effect, 'markers');
  assert.equal(COMMANDS.TogglePlayState.effect, 'transport');
});

test('catalog bridge dispatches vetted descriptors and blocks registration/API authorization', async (t) => {
  const f = await fixture(t, (request, callback) => callback(null, response(request, { received: request.header.command })));
  for (const command of [
    { id: 70, name: 'RegisterConnection', effect: 'advanced' },
    { id: 144, name: 'EnableAPI', effect: 'read' },
    { id: 145, name: 'ExchangePublicKeys', effect: 'advanced' },
    { id: 999, name: 'CId_EnableAPI', effect: 'advanced' },
    { id: 70, name: 'MismatchedName', effect: 'advanced' },
    { id: 1.5, name: 'Bogus', effect: 'advanced' },
  ]) await assert.rejects(f.client.requestKnownCommand(command, {}));
  assert.equal(f.requests.length, 0);
  const result = await f.client.requestKnownCommand({ id: 125, name: 'GetClipList', effect: 'read' }, { pagination_request: { offset: 0, limit: 10 } });
  assert.equal(result.body.received, 125);
  assert.equal(f.registrations, 1);
  assert.deepEqual(JSON.parse(f.requests[1]!.json_request_body!), { pagination_request: { offset: 0, limit: 10 } });
});
test('blocks mismatched Quit descriptors before registration or RPC', async (t) => {
  const f = await fixture(t, () => assert.fail('Unexpected command'));
  for (const command of [
    { id: 168, name: 'HostReadyCheck', effect: 'read' },
    { id: 167, name: 'CId_QuitProTools', effect: 'read' },
  ]) {
    await assert.rejects(f.client.requestKnownCommand(command, {}), /QuitProTools|Quit/);
  }
  assert.equal(f.registrations, 0);
  assert.equal(f.requests.length, 0);
});


test('a generic bridge write deadline is never replayed', async (t) => {
  let calls = 0;
  const f = await fixture(t, () => { calls++; }, { timeoutMs: 150 });
  await assert.rejects(f.client.requestKnownCommand({ id: 150, name: 'SetTrackControlBreakpoints', effect: 'advanced' }, {}), error => {
    assert.ok(error instanceof PtslCommandError);
    assert.match(error.message, /deadline exceeded.*result is unknown/);
    assert.equal(error.outcome, 'unknown');
    assert.equal(ptslErrorDetails(error)!.task_id, null);
    return true;
  });
  assert.equal(calls, 1);
  assert.equal(f.registrations, 1);
});

test('queued, pending and in-progress writes preserve task handles without polling or replay', async (t) => {
  const warning = { command_error_message: 'Render has started', is_warning: true };
  let writes = 0;
  const f = await fixture(t, (request, callback) => {
    if (request.header.command === 12) {
      callback(null, response(request, { task_id: 'render-2', status: 'TStatus_Completed', progress: 100 }));
      return;
    }
    const status = writes++;
    callback(null, response(request, { output_name: 'pending.wav' }, {
      header: { command: request.header.command, status, task_id: `render-${status}`, progress: status * 20 },
      json_response_error: JSON.stringify({ errors: [warning] }),
    }));
  });
  for (const status of [0, 1, 2]) {
    await assert.rejects(f.client.requestKnownCommand({ id: 28, name: 'ExportMix', effect: 'export' }, {}), error => {
      assert.ok(error instanceof PtslCommandError);
      assert.equal(error.outcome, 'pending');
      assert.equal(error.taskId, `render-${status}`);
      assert.equal(error.header.status, status);
      assert.equal(error.header.progress, status * 20);
      assert.deepEqual(error.body, { output_name: 'pending.wav' });
      assert.deepEqual(error.warnings, [warning]);
      assert.deepEqual(error.commandErrors, []);
      const details = ptslErrorDetails(error)!;
      assert.equal(details.task_id, `render-${status}`);
      assert.equal(details.outcome, 'pending');
      assert.match(String(details.retry_advice), /do not resubmit/);
      return true;
    });
  }
  assert.equal(writes, 3);
  assert.equal(f.registrations, 1);
  assert.equal(f.requests.length, 4, 'Only registration and explicitly requested writes occurred');
  const polled = await f.client.requestKnownCommand({ id: 12, name: 'GetTaskStatus', effect: 'read' }, { task_id: 'render-2' });
  assert.equal(polled.body.status, 'TStatus_Completed');
  assert.equal(writes, 3, 'A caller may query an existing task without resubmitting its original write');
});

test('waiting-for-user-input keeps SDK enum names, task IDs and dialog details', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'protools-mcp-control-ptsl-pending-proto-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const alternatePath = join(directory, 'PTSL.proto');
  const source = await readFile(protoPath, 'utf8');
  await writeFile(alternatePath, source.replace('int32 status = 3;', 'TaskStatus status = 3;') +
    '\nenum TaskStatus { TStatus_Queued = 0; TStatus_Completed = 3; TStatus_WaitingForUserInput = 5; }\n');
  const warning = { command_error_message: 'User confirmation is needed', is_warning: true };
  const f = await fixture(t, (request, callback) => callback(null, response(request, { dialog: 'Missing media' }, {
    header: { command: request.header.command, status: 5, task_id: 'dialog-task', progress: 20 },
    json_response_error: JSON.stringify({ errors: [warning] }),
  })), { protoPath: alternatePath });
  await assert.rejects(f.client.requestKnownCommand({ id: 1, name: 'OpenSession', effect: 'session' }, {}), error => {
    assert.ok(error instanceof PtslCommandError);
    assert.equal(error.outcome, 'waiting_for_user_input');
    assert.equal(error.header.status, 'TStatus_WaitingForUserInput');
    assert.equal(error.taskId, 'dialog-task');
    assert.deepEqual(error.body, { dialog: 'Missing media' });
    assert.deepEqual(error.warnings, [warning]);
    assert.match(String(ptslErrorDetails(error)!.retry_advice), /required user input/);
    return true;
  });
  assert.equal(f.requests.length, 2);
});

test('failed commands retain task context, partial response and separate warnings', async (t) => {
  const warning = { command_error_message: 'Some output may exist', is_warning: true };
  const failure = { command_error_type: 'CEType_PT_UnknownError', command_error_message: 'Export failed', is_warning: false };
  const f = await fixture(t, (request, callback) => callback(null, response(request, { output_path: '/tmp/partial.wav' }, {
    header: { command: request.header.command, status: 4, task_id: 'failed-export', progress: 80 },
    json_response_error: JSON.stringify({ errors: [warning, failure] }),
  })));
  await assert.rejects(f.client.requestKnownCommand({ id: 28, name: 'ExportMix', effect: 'export' }, {}), error => {
    assert.ok(error instanceof PtslCommandError);
    assert.equal(error.outcome, 'failed');
    assert.equal(error.taskId, 'failed-export');
    assert.deepEqual(error.body, { output_path: '/tmp/partial.wav' });
    assert.deepEqual(error.warnings, [warning]);
    assert.deepEqual(error.commandErrors, [failure]);
    return true;
  });
  assert.equal(f.requests.length, 2);
  assert.equal(ptslErrorDetails(new Error('Not a PTSL failure')), undefined);
});

test('completed writes with malformed bodies retain their task but report unknown outcome', async (t) => {
  const warning = { command_error_message: 'Response serialization warning', is_warning: true };
  const f = await fixture(t, (request, callback) => callback(null, response(request, {}, {
    header: { command: request.header.command, status: 3, task_id: 'completed-bad-body', progress: 100 },
    json_response_body: '{',
    json_response_error: JSON.stringify({ errors: [warning] }),
  })));
  await assert.rejects(f.client.request('CreateMemoryLocation', { number: 1 }), error => {
    assert.ok(error instanceof PtslCommandError);
    assert.equal(error.outcome, 'unknown');
    assert.equal(error.taskId, 'completed-bad-body');
    assert.equal(error.header.status, 3);
    assert.equal(error.header.progress, 100);
    assert.equal(error.body, undefined);
    assert.deepEqual(error.warnings, [warning]);
    assert.match(error.message, /malformed JSON.*result is unknown/);
    assert.equal(ptslErrorDetails(error)!.body, null);
    return true;
  });
  assert.equal(f.requests.length, 2);
});

test('bad-response terminal statuses preserve metadata without claiming success or retrying', async (t) => {
  let index = 0;
  const f = await fixture(t, (request, callback) => {
    const status = [6, 7][index++];
    callback(null, response(request, { diagnostic: 'Partial host reply' }, {
      header: { command: request.header.command, status, task_id: `bad-${status}`, progress: 100 },
    }));
  });
  for (const status of [6, 7]) {
    await assert.rejects(f.client.request('SetTimelineSelection', {}), error => {
      assert.ok(error instanceof PtslCommandError);
      assert.equal(error.outcome, 'unknown');
      assert.equal(error.taskId, `bad-${status}`);
      assert.deepEqual(error.body, { diagnostic: 'Partial host reply' });
      return true;
    });
  }
  assert.equal(f.requests.length, 3);
  assert.equal(f.registrations, 1);
});

test('returns warning entries but rejects command errors even when status is completed', async (t) => {
  const warning = { command_error_type: 'PT_UnknownError', command_error_message: 'Warning only', is_warning: true };
  let shouldFail = false;
  const f = await fixture(t, (request, callback) => callback(null, response(request, {}, {
    json_response_error: JSON.stringify({ errors: [shouldFail ? { ...warning, is_warning: false } : warning] }),
  })));
  assert.deepEqual((await f.client.request('GetSessionName')).warnings, [warning]);
  shouldFail = true;
  await assert.rejects(f.client.request('GetSessionName'), /PT_UnknownError: Warning only/);
  assert.equal(f.registrations, 1, 'command failures do not automatically repeat registration or command');
});

test('fails closed on incomplete status and malformed response envelopes', async (t) => {
  const cases: JsonObject[] = [
    { header: { status: 2 } },
    { header: {} },
    { json_response_body: '{' },
    { json_response_body: '[]' },
    { json_response_error: '{' },
    { json_response_error: JSON.stringify({ unexpected: true }) },
    { json_response_error: JSON.stringify({ errors: [{ command_error_message: 'not explicitly a warning' }] }) },
  ];
  const f = await fixture(t, (request, callback) => callback(null, response(request, {}, cases.shift())));
  for (let index = 0; index < 7; index++) await assert.rejects(f.client.request('GetSessionName'));
});

test('loads an alternate proto and recognizes SDK completed status names', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'protools-mcp-control-ptsl-proto-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = await readFile(protoPath, 'utf8');
  for (const alias of ['Completed', 'TStatus_Completed', 'TaskStatus_Completed']) {
    const alternatePath = join(directory, `${alias}.proto`);
    await writeFile(alternatePath, source.replace('int32 status = 3;', 'TaskStatus status = 3;') +
      `\nenum TaskStatus { Unknown = 0; ${alias} = 3; }\n`);
    const f = await fixture(t, (request, callback) => callback(null, response(request)), { protoPath: alternatePath });
    const result = await f.client.request('HostReadyCheck');
    assert.equal(result.header.status, alias);
  }
});

test('official SDK JSON envelope field names work for registration, bodies, warnings, and errors', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'protools-mcp-control-ptsl-sdk-proto-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = await readFile(protoPath, 'utf8');
  const alternatePath = join(directory, 'PTSL.proto');
  await writeFile(alternatePath, source
    .replaceAll('json_request_body', 'request_body_json')
    .replaceAll('json_response_body', 'response_body_json')
    .replaceAll('json_response_error', 'response_error_json'));
  let isWarning = true;
  const f = await fixture(t, (request, callback) => callback(null, response(request, { session_name: 'SDK envelope' }, {
    response_error_json: JSON.stringify({ errors: [{ command_error_message: 'SDK message', is_warning: isWarning }] }),
  })), { protoPath: alternatePath });
  const result = await f.client.request('GetTrackList', { pagination_request: { offset: 10, limit: 20 } });
  assert.equal(result.body.session_name, 'SDK envelope');
  assert.equal(result.warnings.length, 1);
  assert.equal(f.requests[0]!.json_request_body, undefined);
  assert.equal(JSON.parse(f.requests[0]!.request_body_json!).application_name, 'ProToolsMcpControl');
  assert.deepEqual(JSON.parse(f.requests[1]!.request_body_json!), { pagination_request: { offset: 10, limit: 20 } });
  assert.equal(f.requests[1]!.header.session_id, 'registered-1');
  isWarning = false;
  await assert.rejects(f.client.request('HostReadyCheck'), /SDK message/);
});

test('a write deadline reports unknown result, is not retried, and next call registers again', async (t) => {
  let writes = 0;
  const f = await fixture(t, (request, callback) => {
    if (request.header.command === COMMANDS.SetTimelineSelection.id) { writes++; return; }
    callback(null, response(request, { session_name: 'Still connected' }));
  }, { timeoutMs: 150 });
  await assert.rejects(f.client.request('SetTimelineSelection', { in_time: '1234' }), /deadline exceeded.*result is unknown/);
  assert.equal(writes, 1);
  assert.equal(f.registrations, 1);
  const result = await f.client.request('GetSessionName');
  assert.equal(result.body.session_name, 'Still connected');
  assert.equal(f.registrations, 2);
  assert.equal(f.requests.at(-1)!.header.session_id, 'registered-2');
  assert.equal(writes, 1);
});

test('a read deadline is bounded and does not claim a write outcome', async (t) => {
  const f = await fixture(t, () => {}, { timeoutMs: 150 });
  const started = Date.now();
  await assert.rejects(f.client.request('GetTrackList'), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /deadline exceeded/);
    assert.doesNotMatch(error.message, /result is unknown/);
    return true;
  });
  assert.ok(Date.now() - started < 2_000, 'deadline should not hang the process');
});

test('gRPC errors invalidate the connection without retrying state-changing commands', async (t) => {
  let calls = 0;
  const f = await fixture(t, (request, callback) => {
    calls++;
    if (calls === 1) callback({ code: grpc.status.UNAVAILABLE, details: 'connection lost' });
    else callback(null, response(request));
  });
  await assert.rejects(f.client.request('CreateMemoryLocation', { number: 1 }), /gRPC 14.*result is unknown/);
  assert.equal(calls, 1);
  await f.client.request('HostReadyCheck');
  assert.equal(calls, 2);
  assert.equal(f.registrations, 2);
});

test('explicit missing registration invalidates the token without replaying the rejected write', async (t) => {
  let writes = 0;
  const f = await fixture(t, (request, callback) => {
    if (request.header.command === COMMANDS.CreateMemoryLocation.id) {
      writes++;
      callback(null, response(request, {}, {
        header: { command: request.header.command, status: 5 },
        json_response_error: JSON.stringify({ errors: [{
          command_error_message: 'Request refused. Use the RegisterConnection command first',
          is_warning: false,
        }] }),
      }));
    } else callback(null, response(request));
  });
  await assert.rejects(f.client.request('CreateMemoryLocation', { number: 1 }), /RegisterConnection command first/);
  assert.equal(writes, 1);
  assert.equal(f.registrations, 1);
  await f.client.request('HostReadyCheck');
  assert.equal(f.registrations, 2);
  assert.equal(f.requests.at(-1)!.header.session_id, 'registered-2');
  assert.equal(writes, 1);
});

test('an absent open document does not invalidate the connection registration', async (t) => {
  let calls = 0;
  const f = await fixture(t, (request, callback) => {
    calls++;
    callback(null, response(request, {}, calls === 1 ? {
      header: { command: request.header.command, status: 5 },
      json_response_error: JSON.stringify({ errors: [{ command_error_message: 'No session is currently open.', is_warning: false }] }),
    } : {}));
  });
  await assert.rejects(f.client.request('GetSessionName'), /No session is currently open/);
  await f.client.request('HostReadyCheck');
  assert.equal(f.registrations, 1);
});

test('registration must complete with a non-empty token before any user command', async (t) => {
  const f = await fixture(t, () => assert.fail('User command must not be sent'), {
    register: (request, callback) => callback(null, response(request, {})),
  });
  await assert.rejects(f.client.request('GetSessionName'), /did not return a session_id/);
  await assert.rejects(f.client.request('GetSessionName'), /did not return a session_id/);
  assert.equal(f.registrations, 2);
  assert.equal(f.requests.length, 2);
});

test('close is terminal and releases an established connection', async (t) => {
  const f = await fixture(t, (request, callback) => callback(null, response(request)));
  await f.client.request('HostReadyCheck');
  f.client.close();
  f.client.close();
  await assert.rejects(f.client.request('GetSessionName'), /client is closed/);
  assert.equal(f.requests.length, 2);
});

test('loopback connections ignore HTTP_PROXY environment variables', async (t) => {
  const saved = { HTTP_PROXY: process.env.HTTP_PROXY, http_proxy: process.env.http_proxy };
  process.env.HTTP_PROXY = 'http://127.0.0.1:1';
  process.env.http_proxy = 'http://127.0.0.1:1';
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const f = await fixture(t, (request, callback) => callback(null, response(request, { is_host_ready: true })));
  const res = await f.client.request('HostReadyCheck');
  assert.equal(res.body.is_host_ready, true);
});
