export type PlaylistTool = 'get_track_playlists' | 'get_playlist_elements';
export type PlaylistCommand = 'GetTrackPlaylists' | 'GetPlaylistElements';
export type PlaylistErrorCode =
  | 'invalid_track'
  | 'track_not_found'
  | 'ambiguous_track'
  | 'invalid_playlist'
  | 'invalid_range'
  | 'invalid_time_format'
  | 'invalid_pagination'
  | 'catalog_unavailable'
  | 'unsupported_command'
  | 'private_api_not_enabled'
  | 'session_changed'
  | 'invalid_host_response';

export const playlistTimeFormats = [
  'TLType_Samples',
  'TLType_Ticks',
  'TLType_Frames',
  'TLType_MinSecs',
  'TLType_TimeCode',
  'TLType_BarsBeats',
  'TLType_FeetFrames',
  'TLType_Seconds',
] as const;

export type PlaylistTimeFormat = typeof playlistTimeFormats[number];
export type PlaylistRow = Record<string, unknown>;

export class PlaylistError extends Error {
  constructor(readonly errorCode: PlaylistErrorCode, message: string, readonly command?: PlaylistCommand, cause?: unknown) {
    super(message, { cause });
    this.name = 'PlaylistError';
  }
}

export interface PlaylistToolsContext {
  tracks(): Promise<PlaylistRow[]>;
  read(command: PlaylistCommand, body: PlaylistRow): Promise<PlaylistRow>;
}

const INT32_MAX = 2_147_483_647;
const MAX_TEXT_LENGTH = 256;
const TIME_FORMATS: ReadonlySet<string> = new Set(playlistTimeFormats);

type TrackSelector = { key: 'track_id' | 'track_name'; value: string };
type PlaylistSelector = { key: 'playlist_id' | 'playlist_name'; value: string };
interface TimelineLocation { location: string; time_type: PlaylistTimeFormat }
interface PageMetadata {
  playlistsOrElements: PlaylistRow[];
  paginationResponse: PlaylistRow;
  hasMore: boolean;
  nextOffset: number | null;
}

function isRow(value: unknown): value is PlaylistRow {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(code: PlaylistErrorCode, message: string, command: PlaylistCommand): never {
  throw new PlaylistError(code, message, command);
}

function inputText(value: unknown, field: string, command: PlaylistCommand): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > MAX_TEXT_LENGTH) {
    fail(command === 'GetTrackPlaylists' ? 'invalid_track' : 'invalid_playlist', `Invalid ${field}; provide a nonblank string without NUL bytes.`, command);
  }
  return value;
}

function requestInteger(value: unknown, fallback: number, minimum: number, maximum: number, field: string, command: PlaylistCommand): number {
  const resolved = value === undefined ? fallback : value;
  if (typeof resolved !== 'number' || !Number.isInteger(resolved) || resolved < minimum || resolved > maximum) {
    fail('invalid_pagination', `Invalid ${field}; use an integer from ${minimum} through ${maximum}.`, command);
  }
  return resolved;
}

function readTrackSelector(args: PlaylistRow): TrackSelector {
  const hasId = args.track_id !== undefined;
  const hasName = args.track_name !== undefined;
  if (hasId === hasName) fail('invalid_track', 'Give exactly one of track_id or track_name.', 'GetTrackPlaylists');
  const key = hasId ? 'track_id' : 'track_name';
  const value = inputText(args[key], key, 'GetTrackPlaylists');
  return { key, value };
}

function readPlaylistSelector(args: PlaylistRow): PlaylistSelector {
  const hasId = args.playlist_id !== undefined;
  const hasName = args.playlist_name !== undefined;
  if (hasId === hasName) fail('invalid_playlist', 'Give exactly one of playlist_id or playlist_name.', 'GetPlaylistElements');
  const key = hasId ? 'playlist_id' : 'playlist_name';
  const value = inputText(args[key], key, 'GetPlaylistElements');
  return { key, value };
}

function playlistRange(args: PlaylistRow): { start?: TimelineLocation; end?: TimelineLocation } {
  const hasStart = args.start_time !== undefined;
  const hasEnd = args.end_time !== undefined;
  if (hasStart !== hasEnd) fail('invalid_range', 'Give both start_time and end_time, or omit both.', 'GetPlaylistElements');
  if (!hasStart) return {};

  const start = timelineLocation(args.start_time, 'start_time');
  const end = timelineLocation(args.end_time, 'end_time');
  if (start.time_type !== end.time_type) {
    fail('invalid_range', 'start_time and end_time must use the same time_type.', 'GetPlaylistElements');
  }
  if (start.time_type === 'TLType_Samples' || start.time_type === 'TLType_Ticks' || start.time_type === 'TLType_Frames') {
    if (!/^-?\d+$/.test(start.location) || !/^-?\d+$/.test(end.location)) {
      fail('invalid_range', 'Timeline bounds in samples, ticks or frames must be integer strings.', 'GetPlaylistElements');
    }
    if (BigInt(start.location) > BigInt(end.location)) {
      fail('invalid_range', 'start_time must not be after end_time.', 'GetPlaylistElements');
    }
  }
  return { start, end };
}

function timelineLocation(value: unknown, field: string): TimelineLocation {
  if (!isRow(value) || Object.keys(value).length !== 2 || !Object.hasOwn(value, 'location') || !Object.hasOwn(value, 'time_type')) {
    fail('invalid_range', `${field} must contain exactly location and time_type.`, 'GetPlaylistElements');
  }
  const location = value.location;
  if (typeof location !== 'string' || !location.trim() || location.includes('\0') || location.length > MAX_TEXT_LENGTH) {
    fail('invalid_range', `${field}.location must be a nonblank string without NUL bytes.`, 'GetPlaylistElements');
  }
  if (typeof value.time_type !== 'string' || !TIME_FORMATS.has(value.time_type)) {
    fail('invalid_range', `${field}.time_type must be one of the named PTSL timeline types.`, 'GetPlaylistElements');
  }
  return { location, time_type: value.time_type as PlaylistTimeFormat };
}

function timeFormat(value: unknown): PlaylistTimeFormat {
  const selected = value === undefined ? 'TLType_Samples' : value;
  if (typeof selected !== 'string' || !TIME_FORMATS.has(selected)) {
    fail('invalid_time_format', `time_format must be one of: ${playlistTimeFormats.join(', ')}.`, 'GetPlaylistElements');
  }
  return selected as PlaylistTimeFormat;
}

async function resolveTrack(selector: TrackSelector, context: PlaylistToolsContext): Promise<{ id: string; name: string }> {
  const snapshot: unknown = await context.tracks();
  if (!Array.isArray(snapshot)) fail('invalid_host_response', 'The complete track snapshot is not an array.', 'GetTrackPlaylists');

  const seenIds = new Set<string>();
  const matches: { id: string; name: string }[] = [];
  for (const value of snapshot) {
    if (!isRow(value)) fail('invalid_host_response', 'The complete track snapshot contains an invalid track row.', 'GetTrackPlaylists');
    const id = hostText(value.id, 'track ID');
    const name = hostText(value.name, 'track name');
    if (seenIds.has(id)) fail('ambiguous_track', 'The complete track snapshot contains duplicate track IDs; refusing an ambiguous target.', 'GetTrackPlaylists');
    seenIds.add(id);
    if (selector.key === 'track_id' ? id === selector.value : name === selector.value) matches.push({ id, name });
  }
  if (matches.length === 0) fail('track_not_found', `No track exactly matches ${selector.key}.`, 'GetTrackPlaylists');
  if (matches.length > 1) fail('ambiguous_track', `More than one track exactly matches ${selector.key}.`, 'GetTrackPlaylists');
  return matches[0]!;
}

function hostText(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > MAX_TEXT_LENGTH) {
    fail('invalid_host_response', `The track snapshot contains an invalid ${field}.`, 'GetTrackPlaylists');
  }
  return value;
}

function pageMetadata(response: PlaylistRow, listKey: 'playlists' | 'elements_list', offset: number, limit: number, command: PlaylistCommand): PageMetadata {
  const rawRows = response[listKey];
  if (!Array.isArray(rawRows) || !rawRows.every(isRow)) {
    fail('invalid_host_response', `PTSL returned no valid ${listKey} array.`, command);
  }
  const rows = rawRows as PlaylistRow[];
  if (rows.length > limit) fail('invalid_host_response', 'PTSL returned more rows than the requested page limit.', command);

  const rawPagination = response.pagination_response;
  if (!isRow(rawPagination)) fail('invalid_host_response', 'PTSL returned no pagination_response object.', command);
  const responseOffset = rawPagination.offset;
  const responseLimit = rawPagination.limit;
  const total = rawPagination.total;
  if (typeof responseOffset !== 'number' || !Number.isInteger(responseOffset) || responseOffset < 0 || responseOffset > INT32_MAX || responseOffset !== offset) {
    fail('invalid_host_response', 'PTSL returned a pagination offset that does not match the request.', command);
  }
  if (typeof responseLimit !== 'number' || !Number.isInteger(responseLimit) || responseLimit < 1 || responseLimit > 500 || responseLimit !== limit) {
    fail('invalid_host_response', 'PTSL returned a pagination limit that does not match the request.', command);
  }
  if (typeof total !== 'number' || !Number.isInteger(total) || total > INT32_MAX || total < rows.length) {
    fail('invalid_host_response', 'PTSL returned an invalid pagination total.', command);
  }

  const nextOffset = offset + rows.length;
  if (nextOffset > INT32_MAX) fail('invalid_host_response', 'PTSL returned rows beyond the supported int32 pagination range.', command);
  if (total > rows.length && nextOffset > total) {
    fail('invalid_host_response', 'PTSL returned rows beyond the declared pagination total.', command);
  }
  if (rows.length === 0 && total > offset) {
    fail('invalid_host_response', 'PTSL returned an empty page before its declared pagination total.', command);
  }
  if (rows.length > 0 && rows.length < limit && total > rows.length && nextOffset < total) {
    fail('invalid_host_response', 'PTSL returned a short page before its declared pagination total.', command);
  }

  // Some PTSL versions report the current page size as total. A full page with
  // total equal to its row count therefore needs one more request to prove EOF.
  const hasMore = rows.length === limit && (total <= rows.length || nextOffset < total);
  return { playlistsOrElements: rows, paginationResponse: rawPagination, hasMore, nextOffset: hasMore ? nextOffset : null };
}

export async function readPlaylistPage(tool: PlaylistTool, args: PlaylistRow, context: PlaylistToolsContext): Promise<PlaylistRow> {
  const command: PlaylistCommand = tool === 'get_track_playlists' ? 'GetTrackPlaylists' : 'GetPlaylistElements';
  const offset = requestInteger(args.offset, 0, 0, INT32_MAX, 'offset', command);
  const limit = requestInteger(args.limit, 50, 1, 500, 'limit', command);
  if (tool === 'get_track_playlists') {
    const selector = readTrackSelector(args);
    const track = await resolveTrack(selector, context);
    const response = await context.read(command, { track_id: track.id, pagination_request: { offset, limit } });
    if (!isRow(response)) fail('invalid_host_response', 'PTSL returned an invalid playlist response.', command);
    const page = pageMetadata(response, 'playlists', offset, limit, command);
    const playlistIds = new Set<string>();
    for (const row of page.playlistsOrElements) {
      if (!Object.hasOwn(row, 'playlist_id')) continue;
      const playlistId = row.playlist_id;
      if (typeof playlistId !== 'string' || !playlistId.trim() || playlistId.includes('\0') || playlistId.length > MAX_TEXT_LENGTH) {
        fail('invalid_host_response', 'PTSL returned an invalid playlist_id.', command);
      }
      if (playlistIds.has(playlistId)) fail('invalid_host_response', 'PTSL returned duplicate playlist_id values on one page.', command);
      playlistIds.add(playlistId);
    }
    return {
      track_id: track.id,
      track_name: track.name,
      playlists: page.playlistsOrElements,
      pagination_response: page.paginationResponse,
      offset,
      limit,
      has_more: page.hasMore,
      next_offset: page.nextOffset,
    };
  }

  const selector = readPlaylistSelector(args);
  const range = playlistRange(args);
  const selectedTimeFormat = timeFormat(args.time_format);
  const body: PlaylistRow = {
    [selector.key]: selector.value,
    ...(range.start ? { start_time: range.start, end_time: range.end } : {}),
    time_format: selectedTimeFormat,
    pagination_request: { offset, limit },
  };
  const response = await context.read(command, body);
  if (!isRow(response)) fail('invalid_host_response', 'PTSL returned an invalid playlist-element response.', command);
  const page = pageMetadata(response, 'elements_list', offset, limit, command);
  return {
    [selector.key]: selector.value,
    time_format: selectedTimeFormat,
    elements_list: page.playlistsOrElements,
    pagination_response: page.paginationResponse,
    offset,
    limit,
    has_more: page.hasMore,
    next_offset: page.nextOffset,
  };
}
