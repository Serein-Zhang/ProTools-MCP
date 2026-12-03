import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CompatibilityCallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { PtslCatalog, type CatalogCommand, type CatalogData, type CatalogEnum, type CatalogField, type CatalogMessage } from '../src/catalog.js';
import { COMMANDS } from '../src/commands.js';
import { ProToolsService } from '../src/service.js';
import { PtslCommandError, type PtslGateway, type PtslResult } from '../src/ptsl.js';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Row = Record<string, unknown>;
type RequestCommand = Parameters<PtslGateway['request']>[0];
type NativeCommand = { id: number; name: string; effect: string };

const sessionPath = '/Sessions/AutomationCurve.ptx';
const defaultControl = { section: 'TSId_MainOut', control_type: 'TCType_Volume' };

function field(name: string, number: number, type: string, extra: Partial<CatalogField> = {}): CatalogField {
  return { name, number, type, ...extra };
}

function message(name: string, fields: CatalogField[]): CatalogMessage {
  return { name, fields };
}

function enumeration(name: string, values: Array<[string, number]>): CatalogEnum {
  return { name, allowAlias: false, values: values.map(([valueName, number]) => ({ name: valueName, number })) };
}

/** Minimal descriptor-backed fixture: the names, IDs and nested fields mirror the tracked PTSL contract report. */
function catalogFixture(includeBreakpoints = true): PtslCatalog {
  const info: CatalogCommand = {
    id: 148, name: 'GetTrackControlInfo', aliases: ['CId_GetTrackControlInfo'], evidence: 'descriptor-only',
    requestType: 'ptsl.GetTrackControlInfoRequestBody', responseType: 'ptsl.GetTrackControlInfoResponseBody',
  };
  const breakpoints: CatalogCommand = {
    id: 149, name: 'GetTrackControlBreakpoints', aliases: ['CId_GetTrackControlBreakpoints'], evidence: 'descriptor-only',
    requestType: 'ptsl.GetTrackControlBreakpointsRequestBody', responseType: 'ptsl.GetTrackControlBreakpointsResponseBody',
  };
  const messages: Record<string, CatalogMessage> = {
    'ptsl.TimelineLocation': message('ptsl.TimelineLocation', [
      field('location', 1, 'string'), field('time_type', 2, 'enum', { typeName: 'ptsl.TimelineLocationType' }),
    ]),
    'ptsl.PanControlInfo': message('ptsl.PanControlInfo', [
      field('pan_space', 1, 'enum', { typeName: 'ptsl.PanSpace' }),
      field('parameter', 2, 'enum', { typeName: 'ptsl.PanControlParameter' }),
      field('channel', 3, 'enum', { typeName: 'ptsl.StemChannel' }),
    ]),
    'ptsl.PluginControlInfo': message('ptsl.PluginControlInfo', [
      field('multimono_index', 1, 'int32'), field('control_id', 2, 'string'), field('control_name', 3, 'string'),
    ]),
    'ptsl.TrackControlId': message('ptsl.TrackControlId', [
      field('section', 1, 'enum', { typeName: 'ptsl.TrackSectionId' }),
      field('control_type', 2, 'enum', { typeName: 'ptsl.TrackControlType' }),
      field('pan', 3, 'message', { typeName: 'ptsl.PanControlInfo' }),
      field('plugin', 4, 'message', { typeName: 'ptsl.PluginControlInfo' }),
    ]),
    'ptsl.TrackControlInfo': message('ptsl.TrackControlInfo', [
      field('control_id', 1, 'message', { typeName: 'ptsl.TrackControlId' }),
      field('max_value', 2, 'float'), field('min_value', 3, 'float'), field('steps', 4, 'int32'),
    ]),
    'ptsl.TrackControlBreakpoint': message('ptsl.TrackControlBreakpoint', [
      field('time', 1, 'message', { typeName: 'ptsl.TimelineLocation' }), field('value', 2, 'float'),
    ]),
    'ptsl.GetTrackControlInfoRequestBody': message('ptsl.GetTrackControlInfoRequestBody', [
      field('track_ids', 1, 'string', { repeated: true }), field('track_names', 2, 'string', { repeated: true }),
      field('control_id', 3, 'message', { typeName: 'ptsl.TrackControlId' }),
    ]),
    'ptsl.GetTrackControlInfoResponseBody': message('ptsl.GetTrackControlInfoResponseBody', [
      field('control_info', 1, 'message', { typeName: 'ptsl.TrackControlInfo', repeated: true }),
    ]),
    'ptsl.GetTrackControlBreakpointsRequestBody': message('ptsl.GetTrackControlBreakpointsRequestBody', [
      field('track_id', 1, 'string'), field('track_name', 2, 'string'),
      field('control_id', 3, 'message', { typeName: 'ptsl.TrackControlId' }),
    ]),
    'ptsl.GetTrackControlBreakpointsResponseBody': message('ptsl.GetTrackControlBreakpointsResponseBody', [
      field('breakpoints', 1, 'message', { typeName: 'ptsl.TrackControlBreakpoint', repeated: true }),
    ]),
  };
  const enums: Record<string, CatalogEnum> = {
    'ptsl.TimelineLocationType': enumeration('ptsl.TimelineLocationType', [
      ['TLType_Unknown', 0], ['TLType_Samples', 1], ['TLType_Ticks', 2],
    ]),
    'ptsl.TrackSectionId': enumeration('ptsl.TrackSectionId', [
      ['TSId_Unknown', 0], ['TSId_MainOut', 1], ['TSId_InsertA', 12],
    ]),
    'ptsl.TrackControlType': enumeration('ptsl.TrackControlType', [
      ['TCType_Unknown', 0], ['TCType_Volume', 1], ['TCType_Pan', 2], ['TCType_PluginParameter', 5],
    ]),
    'ptsl.PanSpace': enumeration('ptsl.PanSpace', [['PSpace_Unknown', 0], ['PSpace_Stereo', 1]]),
    'ptsl.PanControlParameter': enumeration('ptsl.PanControlParameter', [['PCParameter_Unknown', 0], ['PCParameter_Pan', 1]]),
    'ptsl.StemChannel': enumeration('ptsl.StemChannel', [['SChannel_Unknown', 0], ['SChannel_Mono', 1]]),
  };
  const data: CatalogData = {
    schemaVersion: 1,
    source: { kind: 'installed-library-descriptor', applicationVersion: '26.11.1.270', descriptorSha256: '45b7a316fc9d9b9398068f07f8eb77b13ca335b6bd3d113fa31742ac70edc9c4' },
    package: 'ptsl',
    commands: includeBreakpoints ? [info, breakpoints] : [info],
    messages,
    enums,
  };
  return new PtslCatalog(data);
}

function ptslResult(body: Row): PtslResult {
  return { body, header: { status: 3 }, warnings: [] };
}

class CurveGateway implements PtslGateway {
  readonly requests: Array<{ command: RequestCommand; body: Row }> = [];
  readonly nativeReads: Array<{ command: NativeCommand; body: Row }> = [];
  tracks: Row[] = [{ id: 'track-17', name: 'Dialogue' }, { id: 'track-29', name: 'Music' }];
  path = sessionPath;
  breakpoints: unknown = [];
  conversions = new Map<string, string>();
  nativeFailure?: (command: NativeCommand, body: Row) => PtslCommandError | undefined;
  afterNativeRead?: (command: NativeCommand, body: Row) => void;
  afterRequest?: (command: RequestCommand, body: Row) => void;

  close(): void {}

  async request(command: RequestCommand, body: Row = {}): Promise<PtslResult> {
    this.requests.push({ command, body });
    this.afterRequest?.(command, body);
    switch (command) {
      case 'GetSessionName': return ptslResult({ session_name: 'Automation Fixture' });
      case 'GetSessionPath': return ptslResult({ session_path: { path: this.path } });
      case 'GetTrackList': return ptslResult({
        track_list: structuredClone(this.tracks),
        pagination_response: { total: this.tracks.length, offset: 0, limit: 500 },
      });
      case 'GetSessionSampleRate': return ptslResult({ sample_rate: 'SR_48000' });
      case 'GetPTSLVersion': return ptslResult({ version: 2026, version_minor: 4, version_revision: 0 });
      case 'GetTimeAsType': {
        const location = body.location as Row;
        const key = `${String(location.time_type)}:${String(location.location)}`;
        return ptslResult({ converted_location: {
          location: this.conversions.get(key) ?? String(location.location), time_type: 'TLType_Samples',
        } });
      }
      default: return ptslResult({});
    }
  }

  async requestKnownCommand(command: NativeCommand, body: Row = {}): Promise<PtslResult> {
    this.nativeReads.push({ command, body });
    const error = this.nativeFailure?.(command, body);
    if (error) throw error;
    this.afterNativeRead?.(command, body);
    if (command.name === 'GetTrackControlInfo') {
      return ptslResult({ control_info: [{ control_id: body.control_id, max_value: 12, min_value: -60, steps: 720 }] });
    }
    if (command.name === 'GetTrackControlBreakpoints') {
      return ptslResult(this.breakpoints === undefined ? {} : { breakpoints: structuredClone(this.breakpoints) as unknown[] });
    }
    return ptslResult({});
  }
}

async function harness(options: { includeBreakpointsCommand?: boolean; tracks?: Row[]; permissions?: string[] } = {}) {
  const gateway = new CurveGateway();
  if (options.tracks) gateway.tracks = options.tracks;
  const config = loadConfig({ PT_MCP_PERMISSIONS: options.permissions?.join(',') ?? '' });
  const service = new ProToolsService(gateway, {
    catalog: catalogFixture(options.includeBreakpointsCommand !== false),
    permissions: config.permissions,
  });
  const server = createServer(service, config);
  const client = new Client({ name: 'automation-curve-test', version: '1' });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    gateway, service, client,
    async close() { await client.close(); await server.close(); },
  };
}

function row(value: unknown): Row {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Row;
}

function assertNoWrites(gateway: CurveGateway): void {
  assert.deepEqual(gateway.requests.filter(call => COMMANDS[call.command].effect !== 'read'), []);
  assert.deepEqual(gateway.nativeReads.filter(call => call.command.effect !== 'read'), []);
}

function assertMcpError(result: CompatibilityCallToolResult, expectedCode: string): Row {
  assert.equal(result.isError, true);
  const details = row(result.structuredContent);
  assert.equal(details.error_code, expectedCode, String(details.error));
  return details;
}

async function assertServiceError(service: ProToolsService, args: Row, expectedCode: string): Promise<void> {
  await assert.rejects(service.execute('get_track_automation_curve', args), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal((error as Error & { errorCode?: unknown }).errorCode, expectedCode);
    return true;
  });
}

function failedHostCommand(command: string, type: string | number, message: string): PtslCommandError {
  return new PtslCommandError(`PTSL ${command} failed`, {
    command, outcome: 'failed', header: { status: 4 },
    commandErrors: [{ command_error_type: type, command_error_message: message, is_warning: false }],
  });
}

test('automation curve resolves ID and name, sorts mixed time units stably, and retains raw zero-valued points', async () => {
  const h = await harness();
  try {
    const tickPoint = { time: { location: '1', time_type: 'TLType_Ticks' }, value: -12.25 };
    const equalSamplePoint = { time: { location: '48000', time_type: 'TLType_Samples' }, value: 0.5 };
    const zeroPoint = { time: { location: '0', time_type: 'TLType_Samples' }, value: 0 };
    const laterPoint = { time: { location: '96000', time_type: 'TLType_Samples' }, value: 3.75 };
    h.gateway.breakpoints = [tickPoint, laterPoint, zeroPoint, equalSamplePoint];
    h.gateway.conversions.set('TLType_Ticks:1', '48000');

    for (const selector of [{ track_id: 'track-17' }, { track_name: 'Dialogue' }]) {
      const firstRead = h.gateway.nativeReads.length;
      const result = await h.client.callTool({ name: 'get_track_automation_curve', arguments: selector });
      assert.equal(result.isError, undefined);
      const data = row(result.structuredContent);
      assert.equal(data.track_id, 'track-17');
      assert.equal(data.track_name, 'Dialogue');
      assert.deepEqual(data.control_id, defaultControl);
      assert.deepEqual(data.control_info, [{ control_id: defaultControl, max_value: 12, min_value: -60, steps: 720 }]);
      assert.deepEqual(data.breakpoints, [zeroPoint, tickPoint, equalSamplePoint, laterPoint]);
      assert.equal(row((data.breakpoints as unknown[])[0]).value, 0);
      assert.deepEqual(row((data.breakpoints as unknown[])[1]).time, tickPoint.time);
      assert.equal(data.source, 'ptsl');
      assert.equal(data.exact, true);
      assert.equal(data.value_unit, 'host_unspecified');
      assert.deepEqual(data.ptsl, { version: 2026, version_minor: 4, version_revision: 0 });
      assert.deepEqual(data.session, { name: 'Automation Fixture', path: sessionPath });
      assert.deepEqual(data.warnings, []);

      const native = h.gateway.nativeReads.slice(firstRead);
      const info = native.find(call => call.command.name === 'GetTrackControlInfo');
      const points = native.find(call => call.command.name === 'GetTrackControlBreakpoints');
      assert.equal(info?.command.id, 148);
      assert.deepEqual(info?.body.track_ids, ['track-17']);
      assert.deepEqual(info?.body.control_id, defaultControl);
      assert.equal(info?.body.track_names, undefined);
      assert.equal(points?.command.id, 149);
      assert.equal(points?.body.track_id, 'track-17');
      assert.deepEqual(points?.body.control_id, defaultControl);
      assert.equal(points?.body.track_name, undefined);
    }
    assert.ok(h.gateway.requests.some(call => call.command === 'GetTimeAsType'));
    assertNoWrites(h.gateway);
  } finally { await h.close(); }
});

test('sample locations sort exactly beyond the safe integer range and do not need a host conversion', async () => {
  const h = await harness();
  try {
    const first = { time: { location: '-2', time_type: 'TLType_Samples' }, value: 0 };
    const second = { time: { location: '9007199254740992', time_type: 1 }, value: 0.25 };
    const third = { time: { location: '9007199254740993', time_type: 'TLType_Samples' }, value: 0.5 };
    h.gateway.breakpoints = [third, first, second];
    const result = await h.client.callTool({ name: 'get_track_automation_curve', arguments: { track_id: 'track-17' } });
    assert.equal(result.isError, undefined);
    assert.deepEqual(row(result.structuredContent).breakpoints, [first, second, third]);
    assert.equal(h.gateway.requests.some(call => call.command === 'GetTimeAsType'), false);
  } finally { await h.close(); }
});

test('native control_id accepts descriptor-backed pan and plugin fields and forwards them unchanged', async () => {
  const h = await harness();
  try {
    const controls = [
      { section: 'TSId_MainOut', control_type: 'TCType_Pan', pan: { pan_space: 'PSpace_Stereo', parameter: 'PCParameter_Pan', channel: 'SChannel_Mono' } },
      { section: 'TSId_InsertA', control_type: 'TCType_PluginParameter', plugin: { multimono_index: 0, control_id: 'param-7', control_name: 'Threshold' } },
    ];
    for (const control_id of controls) {
      const firstRead = h.gateway.nativeReads.length;
      const result = await h.client.callTool({ name: 'get_track_automation_curve', arguments: { track_id: 'track-17', control_id } });
      assert.equal(result.isError, undefined);
      assert.deepEqual(row(result.structuredContent).control_id, control_id);
      const native = h.gateway.nativeReads.slice(firstRead);
      assert.deepEqual(native.find(call => call.command.name === 'GetTrackControlInfo')?.body.control_id, control_id);
      assert.deepEqual(native.find(call => call.command.name === 'GetTrackControlBreakpoints')?.body.control_id, control_id);
    }
    assertNoWrites(h.gateway);
  } finally { await h.close(); }
});

test('omitted and explicit empty breakpoint lists both return an empty curve', async () => {
  const h = await harness();
  try {
    for (const body of [[], undefined]) {
      h.gateway.breakpoints = body;
      const result = await h.client.callTool({ name: 'get_track_automation_curve', arguments: { track_id: 'track-17' } });
      assert.equal(result.isError, undefined);
      assert.deepEqual(row(result.structuredContent).breakpoints, []);
    }
    assertNoWrites(h.gateway);
  } finally { await h.close(); }
});

test('invalid, missing, and ambiguous track selectors are distinguished before private reads', async () => {
  const h = await harness();
  try {
    for (const args of [{}, { track_id: 'track-17', track_name: 'Dialogue' }, { track_name: '   ' }]) {
      const firstRead = h.gateway.nativeReads.length;
      await assertServiceError(h.service, args, 'invalid_track');
      assert.equal(h.gateway.nativeReads.length, firstRead);
    }

    const missing = await h.client.callTool({ name: 'get_track_automation_curve', arguments: { track_id: 'missing' } });
    assertMcpError(missing, 'track_not_found');
    assert.equal(h.gateway.nativeReads.length, 0);

    h.gateway.tracks = [{ id: 'track-17', name: 'Dialogue' }, { id: 'track-18', name: 'Dialogue' }];
    const ambiguous = await h.client.callTool({ name: 'get_track_automation_curve', arguments: { track_name: 'Dialogue' } });
    assertMcpError(ambiguous, 'ambiguous_track');
    assert.equal(h.gateway.nativeReads.length, 0);
    assertNoWrites(h.gateway);
  } finally { await h.close(); }
});

test('invalid control combinations and descriptor subfields fail before either private getter', async () => {
  const h = await harness();
  try {
    const invalidControls = [
      { track_id: 'track-17', control_type: 'volume', control_id: defaultControl },
      { track_id: 'track-17', control_id: { control_type: 'TCType_Volume' } },
      { track_id: 'track-17', control_id: { section: 'TSId_MainOut', control_type: 'TCType_PluginParameter', plugin: { multimono_index: 0, control_id: 'p', control_name: 'Gain', unknown: true } } },
    ];
    for (const args of invalidControls) {
      const firstRead = h.gateway.nativeReads.length;
      await assertServiceError(h.service, args, 'invalid_control');
      assert.equal(h.gateway.nativeReads.length, firstRead);
    }
    assertNoWrites(h.gateway);
  } finally { await h.close(); }
});

test('catalog and host unsupported commands are reported distinctly from private authorization failures', async () => {
  const withoutBreakpoints = await harness({ includeBreakpointsCommand: false });
  try {
    const unsupported = await withoutBreakpoints.client.callTool({ name: 'get_track_automation_curve', arguments: { track_id: 'track-17' } });
    assertMcpError(unsupported, 'unsupported_command');
    assert.equal(withoutBreakpoints.gateway.nativeReads.length, 0);
  } finally { await withoutBreakpoints.close(); }

  const h = await harness();
  try {
    h.gateway.nativeFailure = command => command.name === 'GetTrackControlBreakpoints'
      ? failedHostCommand(command.name, 133, 'Unsupported command ID') : undefined;
    const unsupported = await h.client.callTool({ name: 'get_track_automation_curve', arguments: { track_id: 'track-17' } });
    const unsupportedDetails = assertMcpError(unsupported, 'unsupported_command');
    assert.equal(unsupportedDetails.status, 4);
    assertNoWrites(h.gateway);
  } finally { await h.close(); }
});

test('private gate requires the exact host message and preserves PTSL details', async () => {
  const h = await harness();
  try {
    h.gateway.nativeFailure = command => command.name === 'GetTrackControlBreakpoints'
      ? failedHostCommand(command.name, 135, 'Private API has not been enabled in this session.') : undefined;
    const gate = await h.client.callTool({ name: 'get_track_automation_curve', arguments: { track_id: 'track-17' } });
    const details = assertMcpError(gate, 'private_api_not_enabled');
    const authorization = row(details.authorization);
    assert.equal(authorization.contact, 'audiosdk@avid.com');
    assert.equal(authorization.sdk_url, 'https://developer.avid.com/scripting/');
    assert.match(String(authorization.instructions), /Private API eligibility/);
    assert.deepEqual(details.errors, [{
      command_error_type: 135,
      command_error_message: 'Private API has not been enabled in this session.',
      is_warning: false,
    }]);

    h.gateway.nativeFailure = command => command.name === 'GetTrackControlBreakpoints'
      ? failedHostCommand(command.name, 135, 'The requested operation cannot be completed.') : undefined;
    const other135 = await h.client.callTool({ name: 'get_track_automation_curve', arguments: { track_id: 'track-17' } });
    assert.equal(other135.isError, true);
    const otherDetails = row(other135.structuredContent);
    assert.notEqual(otherDetails.error_code, 'private_api_not_enabled');
    assert.deepEqual(otherDetails.errors, [{
      command_error_type: 135,
      command_error_message: 'The requested operation cannot be completed.',
      is_warning: false,
    }]);
    assertNoWrites(h.gateway);
  } finally { await h.close(); }
});

test('a session change after control info stops before breakpoint retrieval', async () => {
  const h = await harness();
  try {
    h.gateway.afterNativeRead = command => {
      if (command.name === 'GetTrackControlInfo') h.gateway.path = '/Sessions/Changed.ptx';
    };
    const result = await h.client.callTool({ name: 'get_track_automation_curve', arguments: { track_id: 'track-17' } });
    assertMcpError(result, 'session_changed');
    assert.equal(h.gateway.nativeReads.some(call => call.command.name === 'GetTrackControlBreakpoints'), false);
    assertNoWrites(h.gateway);
  } finally { await h.close(); }
});

test('automation curve export writes the exact v1 document for track ID and name selectors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pt-automation-curve-export-'));
  const directory = join(root, 'exports');
  mkdirSync(directory);
  const h = await harness({ permissions: ['export'] });
  try {
    const lowerSample = { time: { location: '9007199254740992', time_type: 'TLType_Samples' }, value: 0 };
    const firstTie = { time: { location: '1', time_type: 'TLType_Ticks' }, value: -12.25 };
    const sampleTie = { time: { location: '9007199254740993', time_type: 1 }, value: 0.5 };
    const secondTie = { time: { location: '2', time_type: 'TLType_Ticks' }, value: 1.5 };
    const laterSample = { time: { location: '9007199254740994', time_type: 'TLType_Samples' }, value: 3.75 };
    h.gateway.breakpoints = [laterSample, firstTie, sampleTie, lowerSample, secondTie];
    h.gateway.conversions.set('TLType_Ticks:1', '9007199254740993');
    h.gateway.conversions.set('TLType_Ticks:2', '9007199254740993');

    for (const [selector, fileName] of [
      [{ track_id: 'track-17' }, 'by-id.json'],
      [{ track_name: 'Dialogue' }, 'by-name.json'],
    ] as const) {
      const result = await h.client.callTool({
        name: 'export_track_automation_curve',
        arguments: { ...selector, expected_session_path: sessionPath, output_directory: directory, file_name: fileName },
      });
      assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent ?? result.content));
      const output = row(result.structuredContent);
      const outputPath = join(directory, fileName);
      const text = readFileSync(outputPath, 'utf8');
      const data = row(JSON.parse(text));
      assert.equal(output.output_path, realpathSync(outputPath));
      assert.equal(output.point_count, 5);
      assert.equal(output.bytes, statSync(outputPath).size);
      assert.equal(output.bytes, Buffer.byteLength(text, 'utf8'));
      assert.equal(output.schema_version, 1);
      assert.equal(data.schema_version, 1);
      assert.equal(data.source, 'ptsl');
      assert.equal(data.exact, true);
      assert.equal(row(data.session).name, 'Automation Fixture');
      assert.equal(row(data.session).path_sha256, createHash('sha256').update(sessionPath.normalize('NFC')).digest('hex'));
      assert.equal(JSON.stringify(data).includes(sessionPath), false);
      assert.deepEqual(data.track, { id: 'track-17', name: 'Dialogue' });
      assert.deepEqual(data.control, { kind: 'track_volume', id: 'main_out_volume', name: 'Volume' });
      assert.deepEqual(data.timebase, {
        unit: 'samples', origin: 'ptsl_timeline', sample_rate_hz: 48000, resolution: 'host_breakpoints',
      });
      assert.equal(data.value_unit, 'host_unspecified');
      assert.deepEqual(data.points, [
        { sample_position: '9007199254740992', position_basis: 'host_native', host_location: lowerSample.time, value: 0 },
        { sample_position: '9007199254740993', position_basis: 'host_converted', host_location: firstTie.time, value: -12.25 },
        { sample_position: '9007199254740993', position_basis: 'host_native', host_location: sampleTie.time, value: 0.5 },
        { sample_position: '9007199254740993', position_basis: 'host_converted', host_location: secondTie.time, value: 1.5 },
        { sample_position: '9007199254740994', position_basis: 'host_native', host_location: laterSample.time, value: 3.75 },
      ]);
      assert.ok(Array.isArray(data.warnings));
      assert.ok(Array.isArray(data.limitations));
      assert.ok((data.limitations as unknown[]).length > 0);
    }
    assert.equal(h.gateway.requests.filter(call => call.command === 'GetTimeAsType').length, 4);
    assertNoWrites(h.gateway);
  } finally {
    await h.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('automation curve export rejects missing export permission and a mismatched expected session without writing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pt-automation-curve-export-'));
  const directory = join(root, 'exports');
  mkdirSync(directory);
  const denied = await harness();
  try {
    const result = await denied.client.callTool({
      name: 'export_track_automation_curve',
      arguments: { track_id: 'track-17', expected_session_path: sessionPath, output_directory: directory, file_name: 'denied.json' },
    });
    assert.equal(result.isError, true);
    assert.match(String(row(result.structuredContent).error), /Permission denied: export/);
    assert.deepEqual(denied.gateway.nativeReads, []);
    assert.deepEqual(readdirSync(directory), []);
  } finally { await denied.close(); }

  const wrongSession = await harness({ permissions: ['export'] });
  try {
    const result = await wrongSession.client.callTool({
      name: 'export_track_automation_curve',
      arguments: { track_id: 'track-17', expected_session_path: '/Sessions/Other.ptx', output_directory: directory, file_name: 'wrong-session.json' },
    });
    assert.equal(result.isError, true);
    assert.match(String(row(result.structuredContent).error), /currently open session/);
    assert.deepEqual(wrongSession.gateway.nativeReads, []);
    assert.deepEqual(readdirSync(directory), []);
  } finally {
    await wrongSession.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('automation curve export rejects private-API denial, unsafe names, and existing targets without altering files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pt-automation-curve-export-'));
  const directory = join(root, 'exports');
  mkdirSync(directory);
  const outsidePath = join(root, 'escape.json');
  const h = await harness({ permissions: ['export'] });
  try {
    h.gateway.nativeFailure = command => command.name === 'GetTrackControlBreakpoints'
      ? failedHostCommand(command.name, 135, 'Private API has not been enabled in this session.') : undefined;
    const unauthorized = await h.client.callTool({
      name: 'export_track_automation_curve',
      arguments: { track_id: 'track-17', expected_session_path: sessionPath, output_directory: directory, file_name: 'private.json' },
    });
    assertMcpError(unauthorized, 'private_api_not_enabled');
    assert.deepEqual(readdirSync(directory), []);

    h.gateway.nativeFailure = undefined;
    const unsafeName = await h.client.callTool({
      name: 'export_track_automation_curve',
      arguments: { track_id: 'track-17', expected_session_path: sessionPath, output_directory: directory, file_name: '../escape.json' },
    });
    assert.equal(unsafeName.isError, true);
    assert.equal(existsSync(outsidePath), false);
    assert.deepEqual(readdirSync(directory), []);

    const existingPath = join(directory, 'existing.json');
    writeFileSync(existingPath, 'keep this file');
    const existing = await h.client.callTool({
      name: 'export_track_automation_curve',
      arguments: { track_id: 'track-17', expected_session_path: sessionPath, output_directory: directory, file_name: 'existing.json' },
    });
    assert.equal(existing.isError, true);
    assert.equal(readFileSync(existingPath, 'utf8'), 'keep this file');
    assert.deepEqual(readdirSync(directory), ['existing.json']);
  } finally {
    await h.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('automation curve export rejects sample positions outside signed int64 without publishing a file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pt-automation-curve-export-'));
  const directory = join(root, 'exports');
  mkdirSync(directory);
  const h = await harness({ permissions: ['export'] });
  try {
    h.gateway.breakpoints = [{ time: { location: '9223372036854775808', time_type: 'TLType_Samples' }, value: 0.25 }];
    const result = await h.client.callTool({
      name: 'export_track_automation_curve',
      arguments: { track_id: 'track-17', expected_session_path: sessionPath, output_directory: directory, file_name: 'overflow.json' },
    });
    assert.equal(result.isError, true);
    assert.match(String(row(result.structuredContent).error), /outside signed int64/);
    assert.equal(h.gateway.requests.some(call => call.command === 'GetTimeAsType'), false);
    assert.deepEqual(readdirSync(directory), []);
  } finally {
    await h.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('automation curve export does not publish if the session or selected directory changes during export', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pt-automation-curve-export-'));
  const directory = join(root, 'exports');
  const movedDirectory = join(root, 'exports-before-replacement');
  const outsideDirectory = join(root, 'replacement-target');
  mkdirSync(directory);
  mkdirSync(outsideDirectory);
  const sessionChange = await harness({ permissions: ['export'] });
  try {
    sessionChange.gateway.afterNativeRead = command => {
      if (command.name === 'GetTrackControlBreakpoints') sessionChange.gateway.path = '/Sessions/Changed.ptx';
    };
    const result = await sessionChange.client.callTool({
      name: 'export_track_automation_curve',
      arguments: { track_id: 'track-17', expected_session_path: sessionPath, output_directory: directory, file_name: 'session-change.json' },
    });
    assert.equal(result.isError, true);
    assertMcpError(result, 'session_changed');
    assert.deepEqual(readdirSync(directory), []);
  } finally { await sessionChange.close(); }

  const directoryChange = await harness({ permissions: ['export'] });
  try {
    directoryChange.gateway.afterRequest = command => {
      if (command === 'GetPTSLVersion') {
        renameSync(directory, movedDirectory);
        symlinkSync(outsideDirectory, directory);
      }
    };
    const result = await directoryChange.client.callTool({
      name: 'export_track_automation_curve',
      arguments: { track_id: 'track-17', expected_session_path: sessionPath, output_directory: directory, file_name: 'directory-change.json' },
    });
    assert.equal(result.isError, true);
    assert.match(String(row(result.structuredContent).error), /output_directory changed/);
    assert.ok(lstatSync(directory).isSymbolicLink(), 'the gateway must reach and execute the directory swap');
    assert.deepEqual(readdirSync(movedDirectory), []);
    assert.deepEqual(readdirSync(outsideDirectory), []);
  } finally {
    await directoryChange.close();
    rmSync(root, { recursive: true, force: true });
  }
});