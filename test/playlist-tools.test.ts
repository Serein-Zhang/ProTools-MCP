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

type Row = Record<string, unknown>;
type RequestCommand = Parameters<PtslGateway['request']>[0];
type NativeCommand = { id: number; name: string; effect: string };

const sessionPath = '/Sessions/PlaylistFixture.ptx';
const timelineTypes = [
  'TLType_Samples', 'TLType_TimeCode', 'TLType_MinSecs', 'TLType_FeetFrames',
  'TLType_BarsBeats', 'TLType_Ticks', 'TLType_Frames', 'TLType_Seconds',
] as const;

function field(name: string, number: number, type: string, extra: Partial<CatalogField> = {}): CatalogField {
  return { name, number, type, ...extra };
}

function message(name: string, fields: CatalogField[]): CatalogMessage {
  return { name, fields };
}

function enumeration(name: string, values: Array<[string, number]>): CatalogEnum {
  return { name, allowAlias: false, values: values.map(([valueName, number]) => ({ name: valueName, number })) };
}

function playlistCatalog(options: { includeTrackPlaylists?: boolean; includePlaylistElements?: boolean } = {}): PtslCatalog {
  const commands: CatalogCommand[] = [];
  if (options.includeTrackPlaylists !== false) commands.push({
    id: 154, name: 'GetTrackPlaylists', aliases: ['CId_GetTrackPlaylists'], evidence: 'descriptor-only',
    requestType: 'ptsl.GetTrackPlaylistsRequestBody', responseType: 'ptsl.GetTrackPlaylistsResponseBody',
  });
  if (options.includePlaylistElements !== false) commands.push({
    id: 158, name: 'GetPlaylistElements', aliases: ['CId_GetPlaylistElements'], evidence: 'descriptor-only',
    requestType: 'ptsl.GetPlaylistElementsRequestBody', responseType: 'ptsl.GetPlaylistElementsResponseBody',
  });
  const timelineType = enumeration('ptsl.TimelineLocationType', [
    ['TLType_Unknown', 0], ...timelineTypes.map((name, index) => [name, index + 1] as [string, number]),
  ]);
  const data: CatalogData = {
    schemaVersion: 1,
    source: { kind: 'test-fixture', applicationVersion: '26.11.1.270' },
    package: 'ptsl',
    commands,
    messages: {
      'ptsl.PaginationRequest': message('ptsl.PaginationRequest', [field('limit', 1, 'int32'), field('offset', 2, 'int32')]),
      'ptsl.PaginationResponse': message('ptsl.PaginationResponse', [field('total', 1, 'int32'), field('limit', 2, 'int32'), field('offset', 3, 'int32')]),
      'ptsl.TimelineLocation': message('ptsl.TimelineLocation', [
        field('location', 1, 'string'), field('time_type', 2, 'enum', { typeName: 'ptsl.TimelineLocationType' }),
      ]),
      'ptsl.Playlist': message('ptsl.Playlist', [
        field('playlist_id', 1, 'string'), field('playlist_name', 2, 'string'), field('is_target', 3, 'bool'),
        field('is_solo_comp_lane_on', 4, 'bool'), field('playlist_type', 5, 'enum', { typeName: 'ptsl.PlaylistType' }),
      ]),
      'ptsl.PlaylistElement': message('ptsl.PlaylistElement', [
        field('element_location', 1, 'message', { typeName: 'ptsl.TimelineLocation' }),
        field('start_time', 2, 'message', { typeName: 'ptsl.TimelineLocation' }),
        field('play_time', 3, 'message', { typeName: 'ptsl.TimelineLocation' }),
        field('stop_time', 4, 'message', { typeName: 'ptsl.TimelineLocation' }),
        field('end_time', 5, 'message', { typeName: 'ptsl.TimelineLocation' }),
        field('channel_clips', 6, 'message', { typeName: 'ptsl.PlaylistElementClip', repeated: true }),
        field('clip_instance_attributes', 7, 'message', { typeName: 'ptsl.ClipInstanceAttributes' }),
      ]),
      'ptsl.PlaylistElementClip': message('ptsl.PlaylistElementClip', [
        field('is_null', 1, 'bool'), field('clip_id', 2, 'string'), field('fade_info', 3, 'message', { typeName: 'ptsl.FadeInfo' }),
        field('is_online', 4, 'bool'),
      ]),
      'ptsl.ClipInstanceAttributes': message('ptsl.ClipInstanceAttributes', [
        field('color_index', 1, 'int32'), field('is_muted', 2, 'bool'),
      ]),
      'ptsl.FadeInfo': message('ptsl.FadeInfo', []),
      'ptsl.GetTrackPlaylistsRequestBody': message('ptsl.GetTrackPlaylistsRequestBody', [
        field('track_id', 1, 'string'), field('track_name', 2, 'string'),
        field('pagination_request', 3, 'message', { typeName: 'ptsl.PaginationRequest' }),
      ]),
      'ptsl.GetTrackPlaylistsResponseBody': message('ptsl.GetTrackPlaylistsResponseBody', [
        field('playlists', 1, 'message', { typeName: 'ptsl.Playlist', repeated: true }),
        field('pagination_response', 2, 'message', { typeName: 'ptsl.PaginationResponse' }),
      ]),
      'ptsl.GetPlaylistElementsRequestBody': message('ptsl.GetPlaylistElementsRequestBody', [
        field('playlist_id', 1, 'string'), field('playlist_name', 2, 'string'),
        field('start_time', 3, 'message', { typeName: 'ptsl.TimelineLocation' }),
        field('end_time', 4, 'message', { typeName: 'ptsl.TimelineLocation' }),
        field('time_format', 5, 'enum', { typeName: 'ptsl.TimelineLocationType' }),
        field('pagination_request', 6, 'message', { typeName: 'ptsl.PaginationRequest' }),
      ]),
      'ptsl.GetPlaylistElementsResponseBody': message('ptsl.GetPlaylistElementsResponseBody', [
        field('elements_list', 1, 'message', { typeName: 'ptsl.PlaylistElement', repeated: true }),
        field('pagination_response', 2, 'message', { typeName: 'ptsl.PaginationResponse' }),
      ]),
    },
    enums: {
      'ptsl.TimelineLocationType': timelineType,
      'ptsl.PlaylistType': enumeration('ptsl.PlaylistType', [
        ['PType_Unknown', 0], ['PType_Main', 1], ['PType_Alternate', 2],
      ]),
    },
  };
  return new PtslCatalog(data);
}

function ptslResult(body: Row, warnings: unknown[] = []): PtslResult {
  return { body, header: { status: 3 }, warnings };
}

class PlaylistGateway implements PtslGateway {
  readonly requests: Array<{ command: RequestCommand; body: Row }> = [];
  readonly nativeReads: Array<{ command: NativeCommand; body: Row }> = [];
  tracks: Row[] = [{ id: 'track-17', name: 'Dialogue' }, { id: 'track-29', name: 'Music' }];
  playlists: Row[] = [{
    playlist_id: 'playlist-main', playlist_name: 'Dialogue', is_target: true,
    is_solo_comp_lane_on: false, playlist_type: 'PType_Main',
  }];
  elements: Row[] = [];
  playlistPages = new Map<number, Row>();
  elementPages = new Map<number, Row>();
  path = sessionPath;
  nativeFailure?: (command: NativeCommand, body: Row) => PtslCommandError | undefined;
  afterNativeRead?: (command: NativeCommand, body: Row) => void;

  close(): void {}

  async request(command: RequestCommand, body: Row = {}): Promise<PtslResult> {
    this.requests.push({ command, body: structuredClone(body) });
    switch (command) {
      case 'GetSessionName': return ptslResult({ session_name: 'Playlist Fixture' });
      case 'GetSessionPath': return ptslResult({ session_path: { path: this.path } });
      case 'GetTrackList': return ptslResult({
        track_list: structuredClone(this.tracks),
        pagination_response: { total: this.tracks.length, offset: 0, limit: 500 },
      });
      default: return ptslResult({});
    }
  }

  async requestKnownCommand(command: NativeCommand, body: Row = {}): Promise<PtslResult> {
    const copiedBody = structuredClone(body);
    this.nativeReads.push({ command, body: copiedBody });
    const failure = this.nativeFailure?.(command, copiedBody);
    if (failure) throw failure;
    this.afterNativeRead?.(command, copiedBody);
    const pagination = body.pagination_request as Row | undefined;
    const offset = typeof pagination?.offset === 'number' ? pagination.offset : 0;
    if (command.name === 'GetTrackPlaylists') {
      return ptslResult(structuredClone(this.playlistPages.get(offset) ?? {
        playlists: this.playlists,
        pagination_response: { total: this.playlists.length, offset, limit: pagination?.limit ?? 50 },
      }));
    }
    if (command.name === 'GetPlaylistElements') {
      return ptslResult(structuredClone(this.elementPages.get(offset) ?? {
        elements_list: this.elements,
        pagination_response: { total: this.elements.length, offset, limit: pagination?.limit ?? 50 },
      }));
    }
    return ptslResult({});
  }
}

async function harness(options: {
  catalog?: 'full' | 'missing-track-playlists' | 'missing-playlist-elements' | 'unavailable';
  tracks?: Row[];
} = {}) {
  const gateway = new PlaylistGateway();
  if (options.tracks) gateway.tracks = options.tracks;
  const config = loadConfig({ PT_MCP_PERMISSIONS: '' });
  const catalog = options.catalog === 'unavailable' ? undefined : playlistCatalog({
    includeTrackPlaylists: options.catalog !== 'missing-track-playlists',
    includePlaylistElements: options.catalog !== 'missing-playlist-elements',
  });
  const service = new ProToolsService(gateway, { catalog, permissions: config.permissions });
  const server = createServer(service, config);
  const client = new Client({ name: 'playlist-tools-test', version: '1' });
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

function assertMcpError(result: CompatibilityCallToolResult, expectedCode: string): Row {
  assert.equal(result.isError, true);
  const details = row(result.structuredContent);
  assert.equal(details.error_code, expectedCode, String(details.error));
  assert.equal(details.verified, false);
  return details;
}

async function assertServiceError(service: ProToolsService, name: string, args: Row, expectedCode: string): Promise<void> {
  await assert.rejects(service.execute(name, args), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal((error as Error & { errorCode?: unknown }).errorCode, expectedCode);
    return true;
  });
}

function assertNoWrites(gateway: PlaylistGateway): void {
  assert.ok(gateway.requests.every(call => COMMANDS[call.command].effect === 'read'));
  assert.ok(gateway.nativeReads.every(call => call.command.effect === 'read'));
}

function assertNativeCommands(gateway: PlaylistGateway, expected: Array<{ id: number; name: string }>): void {
  assert.deepEqual(gateway.nativeReads.map(({ command }) => ({ id: command.id, name: command.name })), expected);
  assert.equal(gateway.requests.some(call => ['ExportSessionInfoAsText', 'GetTimelineClips'].includes(call.command)), false);
}

function failedHostCommand(command: string, type: string | number, message: string): PtslCommandError {
  return new PtslCommandError(`PTSL ${command} failed`, {
    command, outcome: 'failed', header: { status: 4 },
    commandErrors: [{ command_error_type: type, command_error_message: message, is_warning: false }],
  });
}

test('GetTrackPlaylists uses command 154, resolves selectors to an exact track ID, and preserves the raw page', async () => {
  const h = await harness();
  try {
    for (const selector of [{ track_id: 'track-17' }, { track_name: 'Dialogue' }]) {
      const firstRead = h.gateway.nativeReads.length;
      const result = await h.client.callTool({ name: 'get_track_playlists', arguments: selector });
      assert.equal(result.isError, undefined);
      const data = row(result.structuredContent);
      assert.equal(data.track_id, 'track-17');
      assert.equal(data.track_name, 'Dialogue');
      assert.deepEqual(data.playlists, h.gateway.playlists);
      assert.deepEqual(data.pagination_response, { total: 1, offset: 0, limit: 50 });
      assert.equal(data.offset, 0);
      assert.equal(data.limit, 50);
      assert.equal(data.has_more, false);
      assert.equal(data.next_offset, null);
      assert.deepEqual(data.session, { name: 'Playlist Fixture', path: sessionPath });
      assert.deepEqual(data.warnings, []);

      const native = h.gateway.nativeReads.slice(firstRead);
      assert.equal(native.length, 1);
      assert.deepEqual(native[0]?.command, { id: 154, name: 'GetTrackPlaylists', effect: 'read' });
      assert.deepEqual(native[0]?.body, { track_id: 'track-17', pagination_request: { offset: 0, limit: 50 } });
    }
    assertNoWrites(h.gateway);
  } finally { await h.close(); }
});

test('GetPlaylistElements uses command 158 and forwards selector, strict time shapes, and time format unchanged', async () => {
  const h = await harness();
  try {
    const element = {
      element_location: { location: '00012', time_type: 'TLType_Ticks' },
      start_time: { location: '001200', time_type: 'TLType_Samples' },
      play_time: { location: '000480', time_type: 'TLType_Samples' },
      stop_time: { location: '001680', time_type: 'TLType_Samples' },
      end_time: { location: '001920', time_type: 'TLType_Samples' },
      channel_clips: [{ is_null: false, clip_id: 'clip-11', fade_info: { fade_in: 'kept' }, is_online: true }],
      clip_instance_attributes: { color_index: 7, is_muted: false },
    };
    h.gateway.elements = [element];
    const start = { location: '001200', time_type: 'TLType_Samples' };
    const end = { location: '009600', time_type: 'TLType_Samples' };
    const args = {
      playlist_id: 'playlist-main', start_time: start, end_time: end,
      time_format: 'TLType_Ticks', offset: 3, limit: 7,
    };
    const result = await h.client.callTool({ name: 'get_playlist_elements', arguments: args });
    assert.equal(result.isError, undefined);
    const data = row(result.structuredContent);
    assert.equal(data.playlist_id, 'playlist-main');
    assert.equal(data.playlist_name, undefined);
    assert.equal(data.time_format, 'TLType_Ticks');
    assert.deepEqual(data.elements_list, [element]);
    assert.deepEqual(data.pagination_response, { total: 1, offset: 3, limit: 7 });
    assert.equal(data.offset, 3);
    assert.equal(data.limit, 7);
    assert.equal(data.has_more, false);
    assert.equal(data.next_offset, null);
    assert.deepEqual(data.session, { name: 'Playlist Fixture', path: sessionPath });
    assert.deepEqual(data.warnings, []);
    assert.deepEqual(h.gateway.nativeReads, [{
      command: { id: 158, name: 'GetPlaylistElements', effect: 'read' },
      body: {
        playlist_id: 'playlist-main', start_time: start, end_time: end, time_format: 'TLType_Ticks',
        pagination_request: { offset: 3, limit: 7 },
      },
    }]);
    assertNoWrites(h.gateway);
  } finally { await h.close(); }
});

test('playlist element name selector stays exact and defaults to samples with offset zero and limit fifty', async () => {
  const h = await harness();
  try {
    const playlistName = ' Alt Playlist ';
    const result = await h.client.callTool({ name: 'get_playlist_elements', arguments: { playlist_name: playlistName } });
    assert.equal(result.isError, undefined);
    const data = row(result.structuredContent);
    assert.equal(data.playlist_id, undefined);
    assert.equal(data.playlist_name, playlistName);
    assert.equal(data.time_format, 'TLType_Samples');
    assert.deepEqual(data.elements_list, []);
    assert.deepEqual(data.pagination_response, { total: 0, offset: 0, limit: 50 });
    assert.deepEqual(h.gateway.nativeReads, [{
      command: { id: 158, name: 'GetPlaylistElements', effect: 'read' },
      body: { playlist_name: playlistName, time_format: 'TLType_Samples', pagination_request: { offset: 0, limit: 50 } },
    }]);
    assertNoWrites(h.gateway);
  } finally { await h.close(); }
});

test('pagination follows the returned row count, including a full page whose total equals its size and the next empty page', async () => {
  const h = await harness();
  try {
    const playlists = [
      { playlist_id: 'p1', playlist_name: 'Main', is_target: true, is_solo_comp_lane_on: false, playlist_type: 'PType_Main' },
      { playlist_id: 'p2', playlist_name: 'Alt', is_target: false, is_solo_comp_lane_on: false, playlist_type: 'PType_Alternate' },
    ];
    h.gateway.playlistPages.set(0, { playlists, pagination_response: { total: 2, offset: 0, limit: 2 } });
    h.gateway.playlistPages.set(2, { playlists: [], pagination_response: { total: 2, offset: 2, limit: 2 } });
    const first = await h.client.callTool({ name: 'get_track_playlists', arguments: { track_id: 'track-17', limit: 2 } });
    assert.equal(first.isError, undefined);
    const firstData = row(first.structuredContent);
    assert.deepEqual(firstData.playlists, playlists);
    assert.equal(firstData.has_more, true);
    assert.equal(firstData.next_offset, 2);

    const second = await h.client.callTool({ name: 'get_track_playlists', arguments: { track_id: 'track-17', offset: 2, limit: 2 } });
    assert.equal(second.isError, undefined);
    const secondData = row(second.structuredContent);
    assert.deepEqual(secondData.playlists, []);
    assert.equal(secondData.has_more, false);
    assert.equal(secondData.next_offset, null);
    assert.deepEqual(h.gateway.nativeReads.map(call => row(call.body.pagination_request)), [
      { offset: 0, limit: 2 }, { offset: 2, limit: 2 },
    ]);

    h.gateway.elementPages.set(0, {
      elements_list: [{ element_location: { location: '0', time_type: 'TLType_Samples' } }, { element_location: { location: '1', time_type: 'TLType_Samples' } }],
      pagination_response: { total: 2, offset: 0, limit: 2 },
    });
    h.gateway.elementPages.set(2, { elements_list: [], pagination_response: { total: 2, offset: 2, limit: 2 } });
    const elementsFirst = await h.client.callTool({ name: 'get_playlist_elements', arguments: { playlist_id: 'playlist-main', limit: 2 } });
    assert.equal(elementsFirst.isError, undefined);
    assert.equal(row(elementsFirst.structuredContent).has_more, true);
    assert.equal(row(elementsFirst.structuredContent).next_offset, 2);
    const elementsSecond = await h.client.callTool({ name: 'get_playlist_elements', arguments: { playlist_id: 'playlist-main', offset: 2, limit: 2 } });
    assert.equal(elementsSecond.isError, undefined);
    assert.equal(row(elementsSecond.structuredContent).has_more, false);
    assert.equal(row(elementsSecond.structuredContent).next_offset, null);
    assert.deepEqual(h.gateway.nativeReads.slice(2).map(call => row(call.body.pagination_request)), [
      { offset: 0, limit: 2 }, { offset: 2, limit: 2 },
    ]);
    assertNoWrites(h.gateway);
  } finally { await h.close(); }
});

test('duplicate tracks, invalid selectors, ranges, time formats, and pagination fail before a private read', async () => {
  const duplicate = await harness({ tracks: [{ id: 'track-a', name: 'Same' }, { id: 'track-b', name: 'Same' }] });
  try {
    await assertServiceError(duplicate.service, 'get_track_playlists', { track_name: 'Same' }, 'ambiguous_track');
    assert.equal(duplicate.gateway.nativeReads.length, 0);
  } finally { await duplicate.close(); }

  const h = await harness();
  try {
    const invalid = [
      ['get_track_playlists', { track_id: 'track-17', track_name: 'Dialogue' }, 'invalid_track'],
      ['get_track_playlists', { track_id: 'missing' }, 'track_not_found'],
      ['get_playlist_elements', { playlist_id: 'playlist-main', playlist_name: 'Main' }, 'invalid_playlist'],
      ['get_playlist_elements', { playlist_id: 'playlist-main', end_time: { location: '1', time_type: 'TLType_Samples' } }, 'invalid_range'],
      ['get_playlist_elements', {
        playlist_id: 'playlist-main', start_time: { location: '0', time_type: 'TLType_Samples' },
        end_time: { location: '1', time_type: 'TLType_Ticks' },
      }, 'invalid_range'],
      ['get_playlist_elements', { playlist_id: 'playlist-main', time_format: 'TLType_Unknown' }, 'invalid_time_format'],
      ['get_playlist_elements', { playlist_id: 'playlist-main', offset: 2_147_483_648 }, 'invalid_pagination'],
      ['get_playlist_elements', { playlist_id: 'playlist-main', limit: 501 }, 'invalid_pagination'],
    ] as const;
    for (const [name, args, code] of invalid) await assertServiceError(h.service, name, args, code);
    assert.equal(h.gateway.nativeReads.length, 0);
    assertNoWrites(h.gateway);
  } finally { await h.close(); }
});

test('catalog absence and missing command are distinct, fail closed, and do not fall back', async () => {
  const unavailable = await harness({ catalog: 'unavailable' });
  try {
    const result = await unavailable.client.callTool({ name: 'get_playlist_elements', arguments: { playlist_id: 'playlist-main' } });
    assertMcpError(result, 'catalog_unavailable');
    assert.equal(unavailable.gateway.nativeReads.length, 0);
  } finally { await unavailable.close(); }

  const missingElements = await harness({ catalog: 'missing-playlist-elements' });
  try {
    const result = await missingElements.client.callTool({ name: 'get_playlist_elements', arguments: { playlist_id: 'playlist-main' } });
    assertMcpError(result, 'unsupported_command');
    assert.equal(missingElements.gateway.nativeReads.length, 0);
  } finally { await missingElements.close(); }

  const missingPlaylists = await harness({ catalog: 'missing-track-playlists' });
  try {
    const result = await missingPlaylists.client.callTool({ name: 'get_track_playlists', arguments: { track_id: 'track-17' } });
    assertMcpError(result, 'unsupported_command');
    assert.equal(missingPlaylists.gateway.nativeReads.length, 0);
  } finally { await missingPlaylists.close(); }
});

test('private denial, UnsupportedCommand, and ordinary CannotBeDone stay distinct with no fallback', async () => {
  const h = await harness();
  try {
    h.gateway.nativeFailure = command => command.name === 'GetPlaylistElements'
      ? failedHostCommand(command.name, 135, 'Private API has not been enabled in this session.') : undefined;
    const denied = await h.client.callTool({ name: 'get_playlist_elements', arguments: { playlist_id: 'playlist-main' } });
    const denial = assertMcpError(denied, 'private_api_not_enabled');
    assert.deepEqual(denial.errors, [{
      command_error_type: 135,
      command_error_message: 'Private API has not been enabled in this session.',
      is_warning: false,
    }]);
    assert.equal(row(denial.authorization).contact, 'audiosdk@avid.com');
    assertNativeCommands(h.gateway, [{ id: 158, name: 'GetPlaylistElements' }]);

    h.gateway.nativeFailure = command => command.name === 'GetPlaylistElements'
      ? failedHostCommand(command.name, 133, 'Unsupported command ID') : undefined;
    const unsupported = await h.client.callTool({ name: 'get_playlist_elements', arguments: { playlist_id: 'playlist-main' } });
    const unsupportedDetails = assertMcpError(unsupported, 'unsupported_command');
    assert.equal(unsupportedDetails.status, 4);
    assert.deepEqual(unsupportedDetails.errors, [{
      command_error_type: 133, command_error_message: 'Unsupported command ID', is_warning: false,
    }]);
    assertNativeCommands(h.gateway, [
      { id: 158, name: 'GetPlaylistElements' }, { id: 158, name: 'GetPlaylistElements' },
    ]);

    h.gateway.nativeFailure = command => command.name === 'GetPlaylistElements'
      ? failedHostCommand(command.name, 135, 'The requested operation cannot be completed.') : undefined;
    const ordinary = await h.client.callTool({ name: 'get_playlist_elements', arguments: { playlist_id: 'playlist-main' } });
    const ordinaryDetails = row(ordinary.structuredContent);
    assert.equal(ordinary.isError, true);
    assert.notEqual(ordinaryDetails.error_code, 'private_api_not_enabled');
    assert.deepEqual(ordinaryDetails.errors, [{
      command_error_type: 135, command_error_message: 'The requested operation cannot be completed.', is_warning: false,
    }]);
    assertNativeCommands(h.gateway, [
      { id: 158, name: 'GetPlaylistElements' }, { id: 158, name: 'GetPlaylistElements' },
      { id: 158, name: 'GetPlaylistElements' },
    ]);
    assertNoWrites(h.gateway);
  } finally { await h.close(); }
});

test('a session change during a private playlist read is reported without retrying or falling back', async () => {
  const h = await harness();
  try {
    h.gateway.afterNativeRead = command => {
      if (command.name === 'GetPlaylistElements') h.gateway.path = '/Sessions/Changed.ptx';
    };
    const result = await h.client.callTool({ name: 'get_playlist_elements', arguments: { playlist_id: 'playlist-main' } });
    assertMcpError(result, 'session_changed');
    assertNativeCommands(h.gateway, [{ id: 158, name: 'GetPlaylistElements' }]);
    assertNoWrites(h.gateway);
  } finally { await h.close(); }
});

test('malformed playlist pagination responses are rejected instead of being reported as verified data', async () => {
  const h = await harness();
  try {
    h.gateway.playlistPages.set(0, {
      playlists: h.gateway.playlists,
      pagination_response: { total: 1, offset: 1, limit: 50 },
    });
    const result = await h.client.callTool({ name: 'get_track_playlists', arguments: { track_id: 'track-17' } });
    assertMcpError(result, 'invalid_host_response');
    assertNativeCommands(h.gateway, [{ id: 154, name: 'GetTrackPlaylists' }]);
    assertNoWrites(h.gateway);
  } finally { await h.close(); }
});
