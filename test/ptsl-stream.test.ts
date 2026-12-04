import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import * as grpc from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import { COMMANDS } from '../src/commands.js';
import { PtslClient, PtslCommandError } from '../src/ptsl.js';

type JsonObject = Record<string, unknown>;
type Request = { header: JsonObject; json_request_body?: string };
type Stream = grpc.ServerWritableStream<Request, JsonObject>;

const protoPath = fileURLToPath(new URL('../src/protocol.proto', import.meta.url));
const pollEvents = { id: 135, name: 'PollEvents', effect: 'advanced' };

function frame(request: Request, status: number, body: JsonObject = {}, extra: JsonObject = {}): JsonObject {
  return {
    header: { command: request.header.command, status },
    json_response_body: JSON.stringify(body),
    ...extra,
  };
}

async function fixture(t: TestContext, onStream: (call: Stream) => void) {
  const definition = loadSync(protoPath, { keepCase: true });
  const server = new grpc.Server();
  const unaryRequests: Request[] = [];
  const streamRequests: Request[] = [];
  server.addService(definition['ptsl.PTSL'] as grpc.ServiceDefinition, {
    SendGrpcRequest(call: grpc.ServerUnaryCall<Request, JsonObject>, callback: grpc.sendUnaryData<JsonObject>) {
      unaryRequests.push(call.request);
      const body = call.request.header.command === 70
        ? { session_id: 'fake-session' }
        : { session_name: 'Fake session' };
      callback(null, frame(call.request, 3, body));
    },
    SendGrpcStreamingRequest(call: Stream) {
      streamRequests.push(call.request);
      onStream(call);
    },
  });
  const binding = Promise.withResolvers<number>();
  server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error, port) => {
    if (error) binding.reject(error);
    else binding.resolve(port);
  });
  const port = await binding.promise;
  const client = new PtslClient({ address: `127.0.0.1:${port}`, protoPath, timeoutMs: 5_000 });
  t.after(() => { client.close(); server.forceShutdown(); });
  return { client, unaryRequests, streamRequests };
}

function coordinatedStreams() {
  const started = Promise.withResolvers<void>();
  const records: Array<{ call: Stream; cancelled: Promise<void> }> = [];
  return {
    started: started.promise,
    records,
    onStream(call: Stream) {
      const cancelled = Promise.withResolvers<void>();
      call.once('cancelled', () => cancelled.resolve());
      records.push({ call, cancelled: cancelled.promise });
      if (records.length === 2) started.resolve();
    },
  };
}

test('streams through pending frames to a completed result while sharing registration with unary requests', { timeout: 8_000 }, async (t) => {
  const warning = { command_error_type: 'notice', command_error_message: 'Event warning', is_warning: true };
  const events = [{ event_id: 'event-1', event_type: 'test' }];
  let observedDeadline = Infinity;
  let receivedAt = 0;
  const f = await fixture(t, (call) => {
    receivedAt = Date.now();
    observedDeadline = Number(call.getDeadline());
    for (const status of [0, 1, 2]) call.write(frame(call.request, status, { progress_frame: status }));
    call.write(frame(call.request, 3, { events }, {
      header: { command: 135, status: 3, task_id: 'poll-task', progress: 100 },
      json_response_error: JSON.stringify({ errors: [warning] }),
    }));
    // Deliberately leave the server stream open: the completed frame is terminal.
  });
  const [result, unary] = await Promise.all([
    f.client.requestKnownCommandStream(pollEvents, {}, { timeoutMs: 3_000 }),
    f.client.request('GetSessionName'),
  ]);

  assert.deepEqual(result.body, { events });
  assert.deepEqual(result.header, { command: 135, status: 3, task_id: 'poll-task', progress: 100 });
  assert.deepEqual(result.warnings, [warning]);
  assert.deepEqual(unary.body, { session_name: 'Fake session' });
  assert.deepEqual(f.unaryRequests.map((request) => request.header.command), [70, COMMANDS.GetSessionName.id]);
  assert.equal(f.streamRequests.length, 1);
  assert.equal(f.streamRequests[0]!.header.command, 135);
  assert.equal(f.streamRequests[0]!.header.session_id, 'fake-session');
  assert.deepEqual(JSON.parse(f.streamRequests[0]!.json_request_body!), {});
  assert.equal(f.unaryRequests[1]!.header.session_id, 'fake-session');
  assert.ok(Number.isFinite(observedDeadline));
  assert.ok(observedDeadline <= receivedAt + 3_500, 'the stream must use its per-request deadline');
});

test('completing one stream cancels only that stream and leaves another stream and unary requests usable', { timeout: 8_000 }, async (t) => {
  const pair = coordinatedStreams();
  const f = await fixture(t, pair.onStream);
  const first = f.client.requestKnownCommandStream(pollEvents, { marker: 'first' }, { timeoutMs: 5_000 });
  const second = f.client.requestKnownCommandStream(pollEvents, { marker: 'second' }, { timeoutMs: 5_000 });
  await pair.started;
  const firstRecord = pair.records.find(({ call }) => call.request.json_request_body === '{"marker":"first"}');
  const secondRecord = pair.records.find(({ call }) => call.request.json_request_body === '{"marker":"second"}');
  assert.ok(firstRecord);
  assert.ok(secondRecord);

  firstRecord.call.write(frame(firstRecord.call.request, 3, { events: ['first'] }));
  assert.deepEqual((await first).body, { events: ['first'] });
  await firstRecord.cancelled;
  assert.equal(secondRecord.call.cancelled, false);
  assert.deepEqual((await f.client.request('GetSessionName')).body, { session_name: 'Fake session' });
  secondRecord.call.write(frame(secondRecord.call.request, 3, { events: ['second'] }));
  assert.deepEqual((await second).body, { events: ['second'] });
  await secondRecord.cancelled;
  assert.equal(f.unaryRequests.filter((request) => request.header.command === 70).length, 1);
  assert.equal(f.streamRequests.length, 2);
  for (const request of f.streamRequests) assert.equal(request.header.session_id, 'fake-session');
});

test('aborting one stream does not cancel another stream or close the shared connection', { timeout: 8_000 }, async (t) => {
  const pair = coordinatedStreams();
  const f = await fixture(t, pair.onStream);
  const controller = new AbortController();
  const first = f.client.requestKnownCommandStream(pollEvents, { marker: 'first' }, { signal: controller.signal, timeoutMs: 5_000 });
  const second = f.client.requestKnownCommandStream(pollEvents, { marker: 'second' }, { timeoutMs: 5_000 });
  await pair.started;
  const firstRecord = pair.records.find(({ call }) => call.request.json_request_body === '{"marker":"first"}');
  const secondRecord = pair.records.find(({ call }) => call.request.json_request_body === '{"marker":"second"}');
  assert.ok(firstRecord);
  assert.ok(secondRecord);

  const rejected = assert.rejects(first);
  controller.abort(new Error('cancel this poll'));
  await rejected;
  await firstRecord.cancelled;
  assert.equal(secondRecord.call.cancelled, false);
  assert.deepEqual((await f.client.request('GetSessionName')).body, { session_name: 'Fake session' });
  secondRecord.call.write(frame(secondRecord.call.request, 3, { events: ['still-active'] }));
  assert.deepEqual((await second).body, { events: ['still-active'] });
  assert.equal(f.unaryRequests.filter((request) => request.header.command === 70).length, 1);
  assert.equal(f.streamRequests.length, 2);
});

test('a signal already aborted before the call does not register or contact the server', { timeout: 8_000 }, async (t) => {
  const f = await fixture(t, () => assert.fail('Unexpected stream'));
  const controller = new AbortController();
  controller.abort(new Error('already cancelled'));
  await assert.rejects(f.client.requestKnownCommandStream(pollEvents, {}, { signal: controller.signal, timeoutMs: 5_000 }));
  assert.deepEqual(f.unaryRequests, []);
  assert.deepEqual(f.streamRequests, []);
});

test('PollEvents deadline returns an empty timed-out result with the elapsed wait', { timeout: 8_000 }, async (t) => {
  const f = await fixture(t, () => {});
  const result = await f.client.requestKnownCommandStream(pollEvents, {}, { timeoutMs: 100 });

  assert.deepEqual(result.body.events, []);
  assert.equal(result.body.timed_out, true);
  assert.equal(typeof result.body.waited_ms, 'number');
  assert.ok((result.body.waited_ms as number) >= 50 && (result.body.waited_ms as number) < 2_000);
  assert.deepEqual(result.warnings, []);
});

test('PollEvents non-deadline gRPC errors remain errors', { timeout: 8_000 }, async (t) => {
  const f = await fixture(t, (call) => {
    call.emit('error', Object.assign(new Error('server unavailable'), {
      code: grpc.status.UNAVAILABLE, details: 'server unavailable',
    }));
  });

  await assert.rejects(f.client.requestKnownCommandStream(pollEvents, {}, { timeoutMs: 1_000 }), (error: unknown) => {
    assert.ok(error instanceof PtslCommandError);
    assert.equal(error.command, 'PollEvents');
    assert.match(error.message, /gRPC/);
    assert.doesNotMatch(error.message, /deadline exceeded/i);
    return true;
  });
});

test('other streaming commands still fail on deadline', { timeout: 8_000 }, async (t) => {
  const subscribeEvents = { id: 132, name: 'SubscribeToEvents', effect: 'advanced' };
  const f = await fixture(t, () => {});

  await assert.rejects(f.client.requestKnownCommandStream(subscribeEvents, {}, { timeoutMs: 100 }), (error: unknown) => {
    assert.ok(error instanceof PtslCommandError);
    assert.equal(error.command, 'SubscribeToEvents');
    assert.match(error.message, /gRPC 4: Deadline exceeded/i);
    return true;
  });
});

test('retains the native error, warning, partial body and task header from a failed stream', { timeout: 8_000 }, async (t) => {
  const warning = { command_error_type: 'notice', command_error_message: 'Partial event data', is_warning: true };
  const failure = { command_error_type: 'CEType_PT_UnknownError', command_error_message: 'Native poll failed', is_warning: false };
  const cancelled = Promise.withResolvers<void>();
  const f = await fixture(t, (call) => {
    call.once('cancelled', () => cancelled.resolve());
    call.write(frame(call.request, 1, { progress_frame: true }));
    call.write(frame(call.request, 4, { partial_events: ['event-1'] }, {
      header: { command: 135, status: 4, task_id: 'failed-poll', progress: 40 },
      json_response_error: JSON.stringify({ errors: [warning, failure] }),
    }));
  });
  await assert.rejects(f.client.requestKnownCommandStream(pollEvents, {}, { timeoutMs: 5_000 }), (error: unknown) => {
    assert.ok(error instanceof PtslCommandError);
    assert.equal(error.command, 'PollEvents');
    assert.equal(error.outcome, 'failed');
    assert.equal(error.taskId, 'failed-poll');
    assert.deepEqual(error.header, { command: 135, status: 4, task_id: 'failed-poll', progress: 40 });
    assert.deepEqual(error.body, { partial_events: ['event-1'] });
    assert.deepEqual(error.warnings, [warning]);
    assert.deepEqual(error.commandErrors, [failure]);
    assert.match(error.message, /Native poll failed/);
    return true;
  });
  await cancelled.promise;
  assert.deepEqual((await f.client.request('GetSessionName')).body, { session_name: 'Fake session' });
  assert.equal(f.unaryRequests.filter((request) => request.header.command === 70).length, 1);
  assert.equal(f.streamRequests.length, 1, 'the failed command was not replayed');
});

test('a stream that ends after a pending frame is not reported as successful', { timeout: 8_000 }, async (t) => {
  const f = await fixture(t, (call) => {
    call.write(frame(call.request, 2, {}, {
      header: { command: 135, status: 2, task_id: 'incomplete-poll', progress: 25 },
    }));
    call.end();
  });
  await assert.rejects(f.client.requestKnownCommandStream(pollEvents, {}, { timeoutMs: 5_000 }), (error: unknown) => {
    assert.ok(error instanceof PtslCommandError);
    assert.equal(error.outcome, 'unknown');
    assert.equal(error.taskId, 'incomplete-poll');
    assert.equal(error.header.status, 2);
    return true;
  });
  assert.equal(f.streamRequests.length, 1);
});

test('hard-blocked identities are rejected before registration or any stream RPC, including aliases and impostors', { timeout: 8_000 }, async (t) => {
  const f = await fixture(t, () => assert.fail('Unexpected stream'));
  for (const command of [
    { id: 168, name: 'PollEvents', effect: 'advanced' },
    { id: 135, name: 'QuitProTools', effect: 'advanced' },
    { id: 135, name: 'CId_QuitProTools', effect: 'read' },
    { id: 144, name: 'PollEvents', effect: 'advanced' },
    { id: 135, name: 'CId_EnableAPI', effect: 'advanced' },
    { id: 129, name: 'PollEvents', effect: 'advanced' },
  ]) {
    await assert.rejects(f.client.requestKnownCommandStream(command, {}, { timeoutMs: 5_000 }), /blocked/i);
  }
  assert.deepEqual(f.unaryRequests, []);
  assert.deepEqual(f.streamRequests, []);
});
