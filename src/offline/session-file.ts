import { createHash } from 'node:crypto';
import { open, readdir, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { parsePtxContainer, readPtxModel, type PtxModel, type PtxPlacement, type PtxTrack } from './ptx.js';

type Row = Record<string, unknown>;

const MAX_SESSION_BYTES = 256 * 1024 * 1024;
export const SESSION_FILE_SECTIONS = ['summary', 'tracks', 'placements', 'clips', 'media', 'markers', 'io'] as const;
export const SESSION_COMPARE_SECTIONS = ['tracks', 'placements', 'clips', 'media', 'markers', 'io'] as const;

export interface LoadedSession { path: string; byte_length: number; modified: string; sha256: string; model: PtxModel }

/**
 * Read a session file once and make sure it did not change underneath the read: Pro Tools replaces the
 * file when it saves, and a half-written copy must not be reported as a session.
 */
export async function loadSessionFile(path: unknown, label: string, signal?: AbortSignal): Promise<LoadedSession> {
  signal?.throwIfAborted();
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new Error(`${label} must be an absolute file path`);
  if (!path.toLowerCase().endsWith('.ptx')) throw new Error(`${label} must be a Pro Tools session file ending in .ptx`);
  const file = await open(path, 'r');
  let raw: Buffer, modified: Date;
  try {
    const before = await file.stat();
    if (!before.isFile()) throw new Error(`${label} is not a regular file`);
    if (before.size > MAX_SESSION_BYTES) throw new Error(`${label} is larger than 256 MiB; that is not a plausible session file`);
    raw = await file.readFile(signal ? { signal } : undefined);
    const after = await file.stat(), current = await stat(path);
    if (raw.length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || current.ino !== before.ino || current.size !== before.size) {
      throw new Error(`${label} changed while it was read (Pro Tools may be saving). Call again.`);
    }
    modified = before.mtime;
  } finally { await file.close(); }
  return { path, byte_length: raw.length, modified: modified.toISOString(), sha256: createHash('sha256').update(raw).digest('hex'), model: readPtxModel(parsePtxContainer(raw)) };
}

const fold = (value: string): string => value.normalize('NFKC').toLowerCase();
const tally = <T>(items: T[], key: (item: T) => string): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const item of items) counts[key(item)] = (counts[key(item)] ?? 0) + 1;
  return counts;
};

export function sessionCounts(model: PtxModel): Row {
  const regions = model.placements.filter(placement => placement.is_fade !== true);
  const ends = regions.map(placement => placement.end).filter((end): end is number => end !== null);
  const starts = regions.map(placement => placement.position).filter((position): position is number => position !== null);
  return {
    tracks: model.tracks.length, tracks_by_type: tally(model.tracks, track => track.type),
    clips: model.clips.length, audio_clips: model.clips.filter(clip => clip.kind === 'audio').length, midi_clips: model.clips.filter(clip => clip.kind === 'midi').length,
    media_files: model.media.length, placements: regions.length, fades: model.placements.length - regions.length, markers: model.markers.length,
    first_placement_sample: starts.length ? Math.min(...starts) : null, last_placement_end_sample: ends.length ? Math.max(...ends) : null,
  };
}

const NOTES = [
  'This is what the file held when it was last saved. Edits made in Pro Tools since then are not in it; read the open session with the PTSL tools instead.',
  'Positions and lengths are samples from the start of the session timeline at the session sample rate.',
];
const SECTION_NOTES: Record<string, string[]> = {
  placements: ['Only audio placements carry a track; a playlist that could not be tied to exactly one saved track has track_name null and keeps its playlist_name.',
    'The file stores every playlist of a track, so alternate playlists appear beside the main one and cannot be told apart here. Fades are separate entries, off by default; only their position is known, not their shape.'],
  clips: ['This is the clip list of the session, including clips that are not on the timeline.'],
  media: ['The file names media but does not say whether the files are online or where they are.'],
  markers: ['Entries are memory locations in file order. flags is stored as-is; not every entry is a point marker.'],
  io: ['Names only: the paths, channels and plug-ins the session knows about. How tracks are routed and which track holds which plug-in is not decoded.'],
  tracks: ['id is the identifier Pro Tools reports for the same track, so rows can be matched with get_track_list.'],
};

/** Inspect one saved session file. Read-only; Pro Tools is never contacted and does not need to be running. */
export async function inspectSessionFile(args: Row, signal?: AbortSignal): Promise<Row> {
  const allowed = ['file_path', 'section', 'query', 'track', 'start_sample', 'end_sample', 'include_fades', 'offset', 'limit'];
  const unknown = Object.keys(args).filter(key => !allowed.includes(key));
  if (unknown.length) throw new Error(`Unknown argument: ${unknown.join(', ')}`);
  const section = args.section === undefined ? 'summary' : args.section as typeof SESSION_FILE_SECTIONS[number];
  if (!SESSION_FILE_SECTIONS.includes(section)) throw new Error(`section must be one of ${SESSION_FILE_SECTIONS.join(', ')}`);
  const offset = args.offset === undefined ? 0 : args.offset as number, limit = args.limit === undefined ? 100 : args.limit as number;
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('offset must be >= 0 and limit 1–1000');
  if (args.query !== undefined && (typeof args.query !== 'string' || args.query.length > 256)) throw new Error('query must be text of at most 256 characters');
  if (args.track !== undefined && (typeof args.track !== 'string' || !args.track)) throw new Error('track must be an exact track name');
  for (const key of ['start_sample', 'end_sample']) if (args[key] !== undefined && (!Number.isSafeInteger(args[key]) || (args[key] as number) < 0)) throw new Error(`${key} must be a non-negative integer`);
  if (section !== 'placements') for (const key of ['track', 'start_sample', 'end_sample', 'include_fades']) if (args[key] !== undefined) throw new Error(`${key} only applies to section "placements"`);
  if (section === 'summary') for (const key of ['query', 'offset', 'limit']) if (args[key] !== undefined) throw new Error(`${key} does not apply to the summary`);

  const session = await loadSessionFile(args.file_path, 'file_path', signal);
  const { model } = session;
  const head: Row = {
    file: { path: session.path, byte_length: session.byte_length, modified: session.modified, sha256: session.sha256 },
    source: 'saved_file', format_version: model.format_version, sample_rate: model.sample_rate, bit_depth: model.bit_depth,
  };
  if (section === 'summary') {
    return { ...head, counts: sessionCounts(model), unmatched_playlists: model.unmatched_playlists,
      folders: model.tracks.filter(track => track.type.endsWith('Folder')).map(track => ({ name: track.name, members: model.tracks.filter(member => member.parent_index === track.index).length })),
      sections: SESSION_FILE_SECTIONS.filter(name => name !== 'summary'),
      notes: [...NOTES, 'Automation, plug-in settings, sends, clip gain, tempo and meter changes are in the file but are not decoded by this tool.',
        ...(model.format_version !== 12 || model.byte_order !== 'little' ? ['This file uses a format version or byte order that has not been checked against Pro Tools; treat every value as unverified.'] : [])] };
  }
  const query = typeof args.query === 'string' ? fold(args.query) : '';
  const named = <T>(rows: T[], name: (row: T) => string | null): T[] => query ? rows.filter(row => fold(name(row) ?? '').includes(query)) : rows;
  let rows: unknown[];
  let extra: Row = {};
  switch (section) {
    case 'tracks': rows = named(model.tracks, track => track.name); break;
    case 'clips': rows = named(model.clips, clip => clip.name); break;
    case 'media': rows = named(model.media, file => file.name); break;
    case 'markers': rows = named(model.markers, marker => marker.name); extra = { declared_count: model.marker_count_declared }; break;
    case 'io': {
      const lists = { io_paths: model.io_paths, io_channels: model.io_channels, plugins: model.plugins };
      rows = Object.entries(lists).flatMap(([kind, names]) => named(names.map(name => ({ kind, name })), row => row.name));
      extra = { counts: { io_paths: model.io_paths.length, io_channels: model.io_channels.length, plugins: model.plugins.length } };
      break;
    }
    default: {
      const start = args.start_sample as number | undefined, end = args.end_sample as number | undefined;
      if (start !== undefined && end !== undefined && end <= start) throw new Error('end_sample must be greater than start_sample');
      if (typeof args.track === 'string' && !model.tracks.some(track => track.name === args.track) && !model.placements.some(placement => placement.playlist_name === args.track)) {
        throw new Error('No saved track or playlist has that exact name. Read section "tracks" for the names.');
      }
      rows = named(model.placements, placement => placement.clip_name)
        .filter(placement => (args.include_fades === true || placement.is_fade !== true)
          && (args.track === undefined || placement.track_name === args.track || placement.playlist_name === args.track)
          && (end === undefined || (placement.position ?? 0) < end)
          && (start === undefined || (placement.end ?? placement.position ?? 0) > start))
        .map((placement, sequence) => ({ placement, sequence }))
        // Saved track order, then position; playlists without a track go last.
        .sort((a, b) => (a.placement.track_index ?? Number.MAX_SAFE_INTEGER) - (b.placement.track_index ?? Number.MAX_SAFE_INTEGER)
          || (a.placement.position ?? 0) - (b.placement.position ?? 0) || a.sequence - b.sequence)
        .map(item => item.placement);
      extra = { unmatched_playlists: model.unmatched_playlists };
    }
  }
  return { ...head, section, ...extra, total: rows.length, [section === 'io' ? 'names' : section]: rows.slice(offset, offset + limit), offset, limit, has_more: offset + limit < rows.length,
    ...(offset + limit < rows.length ? { next_offset: offset + limit } : {}), notes: [...NOTES, ...(SECTION_NOTES[section] ?? [])] };
}

interface Listed<T> { total: number; items: T[]; truncated?: true }
const capped = <T>(items: T[], limit: number): Listed<T> => ({ total: items.length, items: items.slice(0, limit), ...(items.length > limit ? { truncated: true as const } : {}) });

/** Multiset difference by key: what is only in `after` (added) and only in `before` (removed). */
function multiset<T>(before: T[], after: T[], key: (item: T) => string): { added: T[]; removed: T[] } {
  const remaining = new Map<string, T[]>();
  for (const item of before) { const k = key(item), list = remaining.get(k); if (list) list.push(item); else remaining.set(k, [item]); }
  const added: T[] = [];
  for (const item of after) { const list = remaining.get(key(item)); if (list?.length) list.shift(); else added.push(item); }
  return { added, removed: [...remaining.values()].flat() };
}

const where = (placement: PtxPlacement): string => placement.track_name ?? placement.playlist_name ?? '';

/** Compare the decoded contents of two session models. Pure; exported for tests. */
export function compareSessionModels(before: PtxModel, after: PtxModel, sections: readonly string[], limit: number): Row {
  const result: Row = {};
  const settings = (['format_version', 'sample_rate', 'bit_depth'] as const).filter(key => before[key] !== after[key]).map(key => ({ setting: key, old: before[key], new: after[key] }));
  if (settings.length) result.settings = settings;
  let changes = settings.length;
  if (sections.includes('tracks')) {
    const old = new Map(before.tracks.map(track => [track.id, track])), now = new Map(after.tracks.map(track => [track.id, track]));
    const brief = (track: PtxTrack): Row => ({ name: track.name, type: track.type, id: track.id, index: track.index, parent_name: track.parent_name });
    const added = after.tracks.filter(track => !old.has(track.id)).map(brief), removed = before.tracks.filter(track => !now.has(track.id)).map(brief);
    const changed: Row[] = [];
    for (const track of after.tracks) {
      const was = old.get(track.id);
      if (!was) continue;
      const fields = (['name', 'type', 'channels', 'parent_name'] as const).filter(key => was[key] !== track[key]);
      if (fields.length) changed.push({ id: track.id, name: track.name, changes: Object.fromEntries(fields.map(key => [key, { old: was[key], new: track[key] }])) });
    }
    // Order is compared on the tracks both files have, so adding or removing a track is not also reported as a reorder.
    const kept = (tracks: PtxTrack[], other: Map<string, PtxTrack>): string[] => tracks.filter(track => other.has(track.id)).map(track => track.id);
    const reordered = kept(before.tracks, now).join() !== kept(after.tracks, old).join();
    changes += added.length + removed.length + changed.length + Number(reordered);
    result.tracks = { added: capped(added, limit), removed: capped(removed, limit), changed: capped(changed, limit), reordered };
  }
  if (sections.includes('markers')) {
    const old = new Map(before.markers.map(marker => [marker.number, marker])), now = new Map(after.markers.map(marker => [marker.number, marker]));
    const added = after.markers.filter(marker => !old.has(marker.number)), removed = before.markers.filter(marker => !now.has(marker.number));
    const changed: Row[] = [];
    for (const marker of after.markers) {
      const was = old.get(marker.number);
      if (!was) continue;
      const fields = (['name', 'start_sample', 'end_sample'] as const).filter(key => was[key] !== marker[key]);
      if (fields.length) changed.push({ number: marker.number, name: marker.name, changes: Object.fromEntries(fields.map(key => [key, { old: was[key], new: marker[key] }])) });
    }
    changes += added.length + removed.length + changed.length;
    result.markers = { added: capped(added, limit), removed: capped(removed, limit), changed: capped(changed, limit) };
  }
  if (sections.includes('media')) {
    const diff = multiset(before.media, after.media, file => `${file.name}\0${file.length_samples}\0${file.sample_rate}`);
    const brief = (file: PtxModel['media'][number]): Row => ({ name: file.name, format: file.format, sample_rate: file.sample_rate, length_samples: file.length_samples });
    changes += diff.added.length + diff.removed.length;
    result.media = { added: capped(diff.added.map(brief), limit), removed: capped(diff.removed.map(brief), limit) };
  }
  if (sections.includes('clips')) {
    const diff = multiset(before.clips, after.clips, clip => [clip.kind, clip.name, clip.audio_file, clip.source_offset, clip.duration].join('\0'));
    const brief = (clip: PtxModel['clips'][number]): Row => ({ kind: clip.kind, name: clip.name, audio_file: clip.audio_file, source_offset: clip.source_offset, duration: clip.duration });
    changes += diff.added.length + diff.removed.length;
    result.clips = { added: capped(diff.added.map(brief), limit), removed: capped(diff.removed.map(brief), limit) };
  }
  if (sections.includes('placements')) {
    const identity = (placement: PtxPlacement): string => [placement.kind, where(placement), placement.clip_name, placement.source_offset, placement.duration, placement.is_fade].join('\0');
    const diff = multiset(before.placements.filter(p => p.is_fade !== true), after.placements.filter(p => p.is_fade !== true), placement => `${identity(placement)}\0${placement.position}`);
    // A clip that left one position and appeared at another on the same track, unchanged otherwise, moved.
    const gone = new Map<string, PtxPlacement[]>();
    for (const placement of diff.removed) { const k = identity(placement), list = gone.get(k); if (list) list.push(placement); else gone.set(k, [placement]); }
    const moved: Row[] = [], added: PtxPlacement[] = [];
    for (const placement of diff.added) {
      const candidates = gone.get(identity(placement));
      if (!candidates?.length || placement.position === null) { added.push(placement); continue; }
      // Pair with the nearest former position so a block of identical clips is not crossed over.
      let nearest = 0;
      candidates.forEach((candidate, index) => { if (Math.abs((candidate.position ?? 0) - placement.position!) < Math.abs((candidates[nearest]!.position ?? 0) - placement.position!)) nearest = index; });
      const [from] = candidates.splice(nearest, 1);
      moved.push({ track: where(placement), clip_name: placement.clip_name, old_position: from!.position, new_position: placement.position, offset: placement.position - (from!.position ?? 0), duration: placement.duration });
    }
    const removed = [...gone.values()].flat();
    const brief = (placement: PtxPlacement): Row => ({ track: where(placement), clip_name: placement.clip_name, position: placement.position, duration: placement.duration, source_offset: placement.source_offset });
    const fades = multiset(before.placements.filter(p => p.is_fade === true), after.placements.filter(p => p.is_fade === true), placement => `${where(placement)}\0${placement.position}`);
    const touched = tally([...added.map(where), ...removed.map(where), ...moved.map(row => row.track as string)], name => name);
    changes += added.length + removed.length + moved.length + fades.added.length + fades.removed.length;
    result.placements = { added: capped(added.map(brief), limit), removed: capped(removed.map(brief), limit), moved: capped(moved, limit),
      fades: { added: fades.added.length, removed: fades.removed.length }, changes_by_track: touched };
  }
  if (sections.includes('io')) {
    const names = (old: string[], now: string[]): Row => { const diff = multiset(old, now, name => name); changes += diff.added.length + diff.removed.length; return { added: capped(diff.added, limit), removed: capped(diff.removed, limit) }; };
    result.io = { io_paths: names(before.io_paths, after.io_paths), io_channels: names(before.io_channels, after.io_channels), plugins: names(before.plugins, after.plugins) };
  }
  // Report only what differs: empty lists and untouched sections would bury the changes.
  const empty = (value: unknown): boolean => typeof value === 'object' && value !== null && 'total' in value && (value as Listed<unknown>).total === 0;
  const unchanged: string[] = [];
  for (const section of sections) {
    const body = result[section] as Row;
    for (const [key, value] of Object.entries(body)) {
      if (empty(value) || value === false || key === 'note') delete body[key];
      else if (typeof value === 'object' && value !== null && !('total' in value)) {
        for (const [inner, innerValue] of Object.entries(value as Row)) {
          if (empty(innerValue) || innerValue === 0) delete (value as Row)[inner];
          else if (typeof innerValue === 'object' && innerValue !== null && Object.values(innerValue).every(empty)) delete (value as Row)[inner];
        }
        if (!Object.keys(value as Row).length) delete body[key];
      }
    }
    if (Object.keys(body).length) continue;
    delete result[section];
    unchanged.push(section);
  }
  return { change_count: changes, unchanged_sections: unchanged, ...result };
}

/** Compare two saved session files, typically a backup and the current file. Read-only. */
export async function compareSessionFiles(args: Row, signal?: AbortSignal): Promise<Row> {
  const unknown = Object.keys(args).filter(key => !['old_path', 'new_path', 'sections', 'limit'].includes(key));
  if (unknown.length) throw new Error(`Unknown argument: ${unknown.join(', ')}`);
  const sections = args.sections === undefined ? SESSION_COMPARE_SECTIONS : args.sections as string[];
  if (!Array.isArray(sections) || !sections.length || sections.some(section => !(SESSION_COMPARE_SECTIONS as readonly string[]).includes(section))) {
    throw new Error(`sections must list one or more of ${SESSION_COMPARE_SECTIONS.join(', ')}`);
  }
  const limit = args.limit === undefined ? 100 : args.limit as number;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('limit must be an integer from 1 to 1000');
  const before = await loadSessionFile(args.old_path, 'old_path', signal), after = await loadSessionFile(args.new_path, 'new_path', signal);
  const describe = (session: LoadedSession): Row => ({ path: session.path, byte_length: session.byte_length, modified: session.modified, sha256: session.sha256, counts: sessionCounts(session.model) });
  const identical = before.sha256 === after.sha256;
  const diff = compareSessionModels(before.model, after.model, sections, limit);
  return {
    old: describe(before), new: describe(after), source: 'saved_files', files_identical: identical, sections, ...diff,
    notes: [
      'A structural comparison of what the two files store. It shows what differs, not which edit caused it or in what order things happened.',
      ...(!identical && diff.change_count === 0 ? ['The files differ only in parts this tool does not decode (for example window layout, automation, plug-in settings, clip gain or tempo). Pro Tools also rewrites some of those on every save.'] : []),
      'Clips are matched by name, source file, offset and length, and placements also by track, so a renamed, trimmed or split clip shows as removed plus added.',
      'Automation, plug-in settings, sends, clip gain, fade shapes, tempo and meter are not compared. Positions and lengths are samples at each file\'s session sample rate.',
    ],
  };
}

/**
 * List the session files Pro Tools keeps for a session: the main file and the copies in `Session File Backups`.
 * With `summarize` each one is decoded and its counts shown, which makes the save history readable at a glance.
 */
export async function listSessionBackups(args: Row, signal?: AbortSignal): Promise<Row> {
  const unknown = Object.keys(args).filter(key => !['session_path', 'summarize', 'limit'].includes(key));
  if (unknown.length) throw new Error(`Unknown argument: ${unknown.join(', ')}`);
  const path = args.session_path;
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') || !path.toLowerCase().endsWith('.ptx')) throw new Error('session_path must be the absolute path of a .ptx session file');
  const limit = args.limit === undefined ? 30 : args.limit as number;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('limit must be an integer from 1 to 200');
  const mainInfo = await stat(path);
  if (!mainInfo.isFile()) throw new Error('session_path is not a regular file');
  const folder = join(dirname(path), 'Session File Backups'), stem = basename(path).slice(0, -4);
  let names: string[] = [];
  let folderFound = true;
  try { names = await readdir(folder); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    folderFound = false;
  }
  const backups: { name: string; path: string; number: number; byte_length: number; modified: Date; same_session_name: boolean }[] = [];
  for (const name of names) {
    signal?.throwIfAborted();
    const match = /^(.*)\.bak\.(\d+)\.ptx$/i.exec(name);
    if (!match) continue;
    const info = await stat(join(folder, name));
    if (info.isFile()) backups.push({ name, path: join(folder, name), number: Number(match[2]), byte_length: info.size, modified: info.mtime, same_session_name: match[1] === stem });
  }
  // Newest first by modification time; the number in the name is a rotation slot, not an age.
  backups.sort((a, b) => b.modified.getTime() - a.modified.getTime() || b.number - a.number);
  const shown = backups.slice(0, limit);
  const summarize = async (file: string): Promise<Row> => {
    try {
      const session = await loadSessionFile(file, 'session file', signal);
      return { sha256: session.sha256, counts: sessionCounts(session.model) };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { unreadable: error instanceof Error ? error.message : String(error) };
    }
  };
  const main: Row = { name: basename(path), path, byte_length: mainInfo.size, modified: mainInfo.mtime.toISOString(), ...(args.summarize === true ? await summarize(path) : {}) };
  const rows: Row[] = [];
  for (const backup of shown) {
    rows.push({ name: backup.name, path: backup.path, number: backup.number, byte_length: backup.byte_length, modified: backup.modified.toISOString(),
      same_session_name: backup.same_session_name, ...(args.summarize === true ? await summarize(backup.path) : {}) });
  }
  if (args.summarize === true) {
    // Mark where the decoded counts or the bytes differ from the next older file, so the history can be scanned.
    // The session file takes its place by time: auto-backups written after the last save are newer than it.
    const chain = [main, ...rows].sort((a, b) => Date.parse(b.modified as string) - Date.parse(a.modified as string));
    chain.forEach((row, index) => {
      const older = chain[index + 1];
      if (!older || !row.counts || !older.counts) return;
      row.older_file = older.name;
      row.same_bytes_as_older = row.sha256 === older.sha256;
      row.counts_changed_from_older = JSON.stringify(row.counts) !== JSON.stringify(older.counts);
    });
  }
  const newerBackups = backups.filter(backup => backup.modified.getTime() > mainInfo.mtime.getTime()).length;
  return {
    session: main, backup_folder: folder, backup_folder_found: folderFound, backup_count: backups.length, backups_newer_than_session: newerBackups, backups: rows,
    has_more: backups.length > shown.length, source: 'saved_files',
    notes: [
      'Every backup is a complete session file, not a difference. Listed newest first by modification time; the number in the name is a rotation slot.',
      'Use compare_session_files on two of these paths to see what differs, and inspect_session_file to read one. Never write to these files.',
      'A backup newer than the session file was written by auto-backup after the last save, so it can hold work the session file does not. Nothing here shows the state of a session that is open right now.',
    ],
  };
}
