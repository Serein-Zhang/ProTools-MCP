import assert from 'node:assert/strict';
import test from 'node:test';
import { PtslCatalog, type CatalogData } from '../src/catalog.js';
import { ProToolsService } from '../src/service.js';
import type { PtslGateway, PtslResult } from '../src/ptsl.js';

type Row = Record<string, unknown>;
type TypedCommand = Parameters<PtslGateway['request']>[0];
type NativeCommand = NonNullable<Parameters<NonNullable<PtslGateway['requestKnownCommand']>>[0]>;
const sessionPath = '/tmp/test.ptx';
const events = { events: [{ event_id: 'EId_SessionOpened' }] };

class EventGateway implements PtslGateway {
  readonly typedCalls: TypedCommand[] = [];
  readonly unaryCalls: Array<{ command: NativeCommand; body: Row }> = [];
  readonly streamCalls: Array<{ command: NativeCommand; body: Row; options: { timeoutMs?: number; signal?: AbortSignal } }> = [];
  readonly event = { event_id: 'EId_SessionOpened', event_data_json: '{}' };
  streamResponse: PtslResult | undefined;

  close(): void {}

  async request(command: TypedCommand): Promise<PtslResult> {
    this.typedCalls.push(command);
    const body: Row = command === 'GetSessionName' ? { session_name: 'Test' }
      : command === 'GetSessionPath' ? { session_path: { path: sessionPath } }
        : {};
    return { body, header: { status: 3 }, warnings: [] };
  }

  async requestKnownCommand(command: NativeCommand, body: Row = {}): Promise<PtslResult> {
    this.unaryCalls.push({ command, body });
    return { body: {}, header: { status: 3 }, warnings: [] };
  }

  async requestKnownCommandStream(command: NativeCommand, body: Row = {},
    options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<PtslResult> {
    this.streamCalls.push({ command, body, options });
    return this.streamResponse ?? { body: { event: this.event }, header: { status: 3 }, warnings: [] };
  }
}

function batchCatalog(): PtslCatalog {
  const names = [
    [129, 'CreateBatchJob'],
    [133, 'GetBatchJobStatus'],
    [137, 'CompleteBatchJob'],
    [138, 'CancelBatchJob'],
  ] as const;
  const data: CatalogData = {
    schemaVersion: 1,
    package: 'fixture',
    source: { kind: 'synthetic-test' },
    commands: names.map(([id, name]) => ({ id, name, aliases: [`CId_${name}`], evidence: 'descriptor-only' as const })),
    messages: {},
    enums: {},
  };
  return new PtslCatalog(data);
}

test('event subscribe and unsubscribe use unary dispatch while poll streams the event by native ID', async () => {
  const gateway = new EventGateway();
  const service = new ProToolsService(gateway, { permissions: ['advanced'] });

  await service.execute('event_command', { action: 'subscribe', params: events, expected_session_path: sessionPath });
  const polled = await service.execute('event_command', {
    action: 'poll', params: { timeout_ms: 250 }, expected_session_path: sessionPath,
  });
  await service.execute('event_command', { action: 'unsubscribe', params: events, expected_session_path: sessionPath });

  assert.deepEqual(gateway.unaryCalls.map(({ command, body }) => ({ command, body })), [
    { command: { id: 132, name: 'SubscribeToEvents', effect: 'advanced' }, body: events },
    { command: { id: 136, name: 'UnsubscribeFromEvents', effect: 'advanced' }, body: events },
  ]);
  assert.deepEqual(gateway.streamCalls.map(({ command, body }) => ({ command, body })), [{
    command: { id: 135, name: 'PollEvents', effect: 'advanced' }, body: {},
  }]);
  assert.equal(gateway.streamCalls[0]?.options.timeoutMs, 250);
  assert.deepEqual(polled.event, gateway.event);
  for (const timeout_ms of [99, 60_001]) {
    await assert.rejects(service.execute('event_command', {
      action: 'poll', params: { timeout_ms }, expected_session_path: sessionPath,
    }));
  }
  assert.equal(gateway.streamCalls.length, 1);
});
test('track event filters accept direct track_id and encode it as event_data_json', async () => {
  const gateway = new EventGateway();
  const service = new ProToolsService(gateway, { permissions: ['advanced'] });
  const params = { events: [
    { event_id: 'EId_TrackNameChanged', track_id: 'track-7' },
    { event_id: 'EId_TrackMuteStateChanged', event_data_json: '{"track_id":"track-8"}' },
  ] };

  await service.execute('event_command', { action: 'subscribe', params, expected_session_path: sessionPath });
  await service.execute('event_command', { action: 'unsubscribe', params, expected_session_path: sessionPath });

  const body = { events: [
    { event_id: 'EId_TrackNameChanged', event_data_json: '{"track_id":"track-7"}' },
    { event_id: 'EId_TrackMuteStateChanged', event_data_json: '{"track_id":"track-8"}' },
  ] };
  assert.deepEqual(gateway.unaryCalls.map(({ body: sent }) => sent), [body, body]);
});

test('event actions reject empty, unknown, and unfiltered track subscriptions but retain unverified IDs', async () => {
  const gateway = new EventGateway();
  const service = new ProToolsService(gateway, { permissions: ['advanced'] });
  for (const events of [
    [],
    [{ event_id: 'EId_Unknown' }],
    [{ event_id: 'EId_TrackNameChanged' }],
    [{ event_id: 'EId_TrackNameChanged', event_data_json: '{"other":"value"}' }],
    [{ event_id: 'EId_TrackNameChanged', track_id: 'track-1', event_data_json: '{"track_id":"track-1"}' }],
    [{ event_id: 'EId_SessionOpened', track_id: 'track-1' }],
  ]) {
    await assert.rejects(service.execute('event_command', {
      action: 'subscribe', params: { events }, expected_session_path: sessionPath,
    }));
  }
  assert.equal(gateway.unaryCalls.length, 0);

  await service.execute('event_command', {
    action: 'subscribe', params: { events: [{ event_id: 'EId_BatchJobStatusChanged' }] }, expected_session_path: sessionPath,
  });
  assert.deepEqual(gateway.unaryCalls[0]?.body, { events: [{ event_id: 'EId_BatchJobStatusChanged' }] });
});

test('event poll identifies timeout as a client deadline, not host-confirmed emptiness', async () => {
  const gateway = new EventGateway();
  gateway.streamResponse = { body: { events: [], timed_out: true, waited_ms: 249 }, header: {}, warnings: [] };
  const service = new ProToolsService(gateway, { permissions: ['advanced'] });

  const polled = await service.execute('event_command', {
    action: 'poll', params: { timeout_ms: 250 }, expected_session_path: sessionPath,
  });

  assert.deepEqual(polled.events, []);
  assert.equal(polled.timed_out, true);
  assert.equal(polled.timeout_source, 'client_deadline');
});

test('event poll exposes timeout metadata when no event arrives', async () => {
  const gateway = new EventGateway();
  gateway.streamResponse = { body: { events: [], timed_out: true, waited_ms: 249 }, header: {}, warnings: [] };
  const service = new ProToolsService(gateway, { permissions: ['advanced'] });

  const polled = await service.execute('event_command', {
    action: 'poll', params: { timeout_ms: 250 }, expected_session_path: sessionPath,
  });

  assert.deepEqual(polled.events, []);
  assert.equal(polled.timed_out, true);
  assert.equal(polled.waited_ms, 249);
  assert.equal(polled.timeout_source, 'client_deadline');
  assert.deepEqual(gateway.streamCalls[0]?.body, {});
  assert.equal(gateway.streamCalls[0]?.options.timeoutMs, 250);
});

test('event actions reject a mismatched session path and require advanced permission before dispatch', async () => {
  const wrongPathGateway = new EventGateway();
  const wrongPathService = new ProToolsService(wrongPathGateway, { permissions: ['advanced'] });
  await assert.rejects(wrongPathService.execute('event_command', {
    action: 'subscribe', params: events, expected_session_path: '/tmp/other.ptx',
  }), /Expected session does not match/);
  assert.equal(wrongPathGateway.unaryCalls.length, 0);
  assert.equal(wrongPathGateway.streamCalls.length, 0);

  const readOnlyGateway = new EventGateway();
  const readOnlyService = new ProToolsService(readOnlyGateway);
  await assert.rejects(readOnlyService.execute('event_command', {
    action: 'subscribe', params: events, expected_session_path: sessionPath,
  }), /Permission denied: advanced/);
  await assert.rejects(readOnlyService.execute('event_command', {
    action: 'poll', expected_session_path: sessionPath,
  }), /Permission denied: advanced/);
  await assert.rejects(readOnlyService.execute('event_command', {
    action: 'unsubscribe', params: events, expected_session_path: sessionPath,
  }), /Permission denied: advanced/);
  assert.equal(readOnlyGateway.unaryCalls.length, 0);
  assert.equal(readOnlyGateway.streamCalls.length, 0);
});

test('batch status is a read without advanced permission and batch control commands remain blocked', async () => {
  const gateway = new EventGateway();
  const service = new ProToolsService(gateway);
  await service.execute('get_batch_job_status', { action: 'get_status', params: { id: 'batch-1' } });

  assert.deepEqual(gateway.unaryCalls, [{
    command: { id: 133, name: 'GetBatchJobStatus', effect: 'read' }, body: { id: 'batch-1' },
  }]);
  assert.equal(gateway.streamCalls.length, 0);

  const blockedGateway = new EventGateway();
  const blockedService = new ProToolsService(blockedGateway, { catalog: batchCatalog(), permissions: ['advanced'] });
  for (const command of ['CreateBatchJob', 'CompleteBatchJob', 'CancelBatchJob']) {
    await assert.rejects(blockedService.execute('execute_command', { command }), /blocked/);
  }
  assert.equal(blockedGateway.unaryCalls.length, 0);
  assert.equal(blockedGateway.streamCalls.length, 0);
  assert.equal(blockedGateway.typedCalls.length, 0);
});
