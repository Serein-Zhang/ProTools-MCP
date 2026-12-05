import { isDeepStrictEqual } from 'node:util';

export type TrackToolRow = Record<string, unknown>;
type Row = TrackToolRow;

/** The service supplies its existing queue, permission/path guard, schema validation,
 * and pending-task handling around this context. tracks() must read a fresh,
 * complete list or throw; this module deliberately does not implement pagination. */
export interface TrackToolsContext {
  request(command: string, params?: Row): Promise<Row>;
  tracks(): Promise<Row[]>;
  assertIdentity(): Promise<void>;
  requireStopped(): Promise<void>;
  /** Waits between output readbacks; tests replace it. */
  sleep?(ms: number): Promise<void>;
}

export const TRACK_TYPES = ['TType_Midi', 'TType_Audio', 'TType_Aux', 'TType_Vca', 'TType_Instrument',
  'TType_Master', 'TType_BasicFolder', 'TType_RoutingFolder'] as const;
export const TRACK_FORMATS = ['Mono', 'Stereo', 'LCR', 'LCRS', 'Quad', '5_0', '5_1', '5_0_2', '5_1_2', '5_0_4',
  '5_1_4', '6_0', '6_1', '7_0', '7_1', '7_0_SDDS', '7_1_SDDS', '7_0_2', '7_1_2', '7_0_4', '7_1_4', '7_0_6',
  '7_1_6', '9_0_4', '9_1_4', '9_0_6', '9_1_6', '1stOrderAmbisonics', '2ndOrderAmbisonics', '3rdOrderAmbisonics',
  '4thOrderAmbisonics', '5thOrderAmbisonics', '6thOrderAmbisonics', '7thOrderAmbisonics', 'None', '2_1', 'Overhead'].map(v => `TFormat_${v}`);
export const TRACK_TIMEBASES = ['TTimebase_Samples', 'TTimebase_Ticks', 'TTimebase_None'] as const;
export const TRACK_HEIGHTS = ['THeight_Micro', 'THeight_Mini', 'THeight_Small', 'THeight_Medium', 'THeight_Large',
  'THeight_Jumbo', 'THeight_Extreme', 'THeight_FitToWindow'] as const;
export const trackInsertionPositions = ['TIPoint_Before', 'TIPoint_After', 'TIPoint_First', 'TIPoint_Last'] as const;
type TrackInsertionPosition = typeof trackInsertionPositions[number];
type TrackInsertionErrorCode = 'invalid_insertion' | 'reference_track_not_found' | 'ambiguous_reference_track' | 'insertion_unverified';

export class TrackInsertionError extends Error {
  constructor(readonly errorCode: TrackInsertionErrorCode, message: string) {
    super(message);
    this.name = 'TrackInsertionError';
  }
}

const isTrackInsertionPosition = (value: unknown): value is TrackInsertionPosition =>
  typeof value === 'string' && trackInsertionPositions.some(position => position === value);
const parentFolderId = (track: Row): string | undefined => {
  const value = track.parent_folder_id;
  return value === null || value === undefined || value === '' ? '' : typeof value === 'string' ? value : undefined;
};
function knownNewTrackIds(response: Row, created: Row[] = []): string[] {
  const returned = Array.isArray(response.created_track_ids) ? response.created_track_ids.filter((id): id is string => typeof id === 'string') : [];
  const readback = created.flatMap(track => typeof track.id === 'string' ? [track.id] : []);
  return [...new Set([...returned, ...readback])];
}

const INVALID_TRACK_INDEX = 'The complete track snapshot must have a unique, non-negative integer index for every track';
function tracksInIndexOrder(tracks: Row[]): Row[] | undefined {
  const indices = new Set<number>();
  let previous = -1;
  let ordered = true;
  for (const track of tracks) {
    const index = track.index;
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || indices.has(index)) return undefined;
    indices.add(index);
    if (index < previous) ordered = false;
    previous = index;
  }
  return ordered ? tracks : [...tracks].sort((a, b) => (a.index as number) - (b.index as number));
}


function insertionMismatch(before: Row[], after: Row[], created: Row[], position: TrackInsertionPosition,
  referenceId: string | undefined, expectedParentId: string): string | undefined {
  const previousIds = new Set(before.map(track => track.id));
  const survivingIds = after.filter(track => previousIds.has(track.id)).map(track => track.id);
  if (!isDeepStrictEqual(survivingIds, before.map(track => track.id))) return 'Existing track order changed';
  const afterById = new Map(after.map(track => [track.id, track]));
  for (const old of before) {
    const oldParent = parentFolderId(old), actual = afterById.get(old.id);
    const actualParent = actual ? parentFolderId(actual) : undefined;
    if (oldParent === undefined || actualParent === undefined || oldParent !== actualParent) return `Parent folder changed for existing track ${String(old.id)}`;
  }
  if (created.some(track => parentFolderId(track) !== expectedParentId)) return 'New tracks were not read back in the requested parent folder';
  const previousSiblings = before.filter(track => parentFolderId(track) === expectedParentId).map(track => track.id);
  const actualSiblings = after.filter(track => parentFolderId(track) === expectedParentId).map(track => track.id);
  const insertedIds = after.filter(track => !previousIds.has(track.id) && parentFolderId(track) === expectedParentId).map(track => track.id);
  let insertionIndex: number;
  if (position === 'TIPoint_First') insertionIndex = 0;
  else if (position === 'TIPoint_Last') insertionIndex = previousSiblings.length;
  else {
    const referenceIndex = previousSiblings.indexOf(referenceId);
    if (referenceIndex < 0) return 'Reference track was not present in its expected parent folder';
    insertionIndex = referenceIndex + (position === 'TIPoint_After' ? 1 : 0);
  }
  const expectedSiblings = [...previousSiblings];
  expectedSiblings.splice(insertionIndex, 0, ...insertedIds);
  if (!isDeepStrictEqual(actualSiblings, expectedSiblings)) return 'New tracks were not read back at the requested sibling position';
  return undefined;
}

const obj = (value: unknown): Row => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
const tracksById = (tracks: Row[]): Map<unknown, Row> => new Map(tracks.map(track => [track.id, track]));
function text(value: unknown, name: string, max = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > max) throw new Error(`Invalid ${name}`);
  return value;
}
function integer(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}; use ${min}–${max}`);
  return value;
}
function choice(value: unknown, name: string, values: readonly string[]): string {
  const selected = text(value, name);
  if (!values.includes(selected)) throw new Error(`Unsupported ${name}: ${selected}`);
  return selected;
}
function strings(value: unknown, name: string, min = 1, max = 32, unique = true): string[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw new Error(`Invalid ${name}; provide ${min}–${max} items`);
  const result = value.map(v => text(v, name));
  if (unique && new Set(result).size !== result.length) throw new Error(`Duplicate ${name}`);
  return result;
}
function canonical(value: unknown, kind: 'type' | 'format' | 'timebase' | 'height'): string | undefined {
  const values: readonly string[] = kind === 'format' ? TRACK_FORMATS : kind === 'timebase' ? TRACK_TIMEBASES : kind === 'height' ? TRACK_HEIGHTS :
    ['TType_Midi', 'TType_Audio', 'TType_Aux', 'TType_Video', 'TType_Vca', 'TType_Tempo', 'TType_Markers', 'TType_Meter', 'TType_KeySignature', 'TType_ChordSymbols', 'TType_Instrument', 'TType_Master', 'TType_Heat', 'TType_BasicFolder', 'TType_RoutingFolder', 'TType_CompLane'];
  if (typeof value === 'number' && Number.isInteger(value)) return values[value - 1];
  if (typeof value !== 'string') return undefined;
  if (values.includes(value)) return value;
  const alias = kind === 'type' ? `TType_${value.replace(/^(TT_|TType_)/, '').replace(/^AudioTrack$/, 'Audio').replace(/^VideoTrack$/, 'Video')}` :
    kind === 'format' ? value.replace(/^TF_/, 'TFormat_') : kind === 'timebase' ? value.replace(/^TTB_/, 'TTimebase_') : value;
  return values.includes(alias) ? alias : undefined;
}

/** Track types without an output section; asking the host for their outputs fails. */
const NO_MAIN_OUTPUT_TYPES = new Set(['TType_BasicFolder', 'TType_Video']);
/** Output assignments can read stale for a few seconds after a routing change (observed after the UI's
 * Move to New Folder), so a readback that does not match yet is re-read before it counts as a failure. */
const READBACK_ATTEMPTS = 5, READBACK_DELAY_MS = 800;
const MIX_SOURCE_TYPES = { bus: 'EMSType_Bus', output: 'EMSType_Output', physical_out: 'EMSType_PhysicalOut', renderer: 'EMSType_Renderer' } as const;
/** true/false from track_attributes.is_inactive (boolean or TAState enum); undefined when unrecognized. */
function inactiveState(track: Row): boolean | undefined {
  const value = obj(track.track_attributes).is_inactive;
  if (typeof value === 'boolean') return value;
  if (value === 'TAState_None' || value === 'None' || value === 1) return false;
  if (['TAState_SetExplicitly', 'SetExplicitly', 'TAState_SetImplicitly', 'SetImplicitly', 'TAState_SetExplicitlyAndImplicitly', 'SetExplicitlyAndImplicitly', 2, 3, 4].includes(value as string | number)) return true;
  return undefined;
}

/** Public track APIs with target-specific readback. No automatic retry, rollback,
 * recursive deletion, session save, or implicit signal-path creation. */
export class TrackTools {
  constructor(private readonly context: TrackToolsContext) {}

  async execute(tool: string, args: Row): Promise<Row> {
    switch (tool) {
      case 'create_tracks': return this.create(args);
      case 'delete_tracks': return this.delete(args);
      case 'set_track_properties': return this.property(args);
      case 'get_track_outputs': return this.outputs(args, 'get');
      case 'set_track_outputs': return this.outputs(args, 'set');
      case 'clear_track_outputs': return this.outputs(args, 'clear');
      case 'get_signal_paths': return this.signalPaths();
      default: throw new Error(`Unknown track tool: ${tool}`);
    }
  }

  private async snapshot(): Promise<Row[]> {
    const tracks = await this.context.tracks();
    if (!Array.isArray(tracks)) throw new Error('Complete track snapshot is unavailable');
    const ids = new Set<string>();
    for (const track of tracks) {
      const id = text(track.id, 'track ID'); text(track.name, 'track name');
      if (ids.has(id)) throw new Error('Duplicate track IDs in snapshot; refusing ambiguous targets');
      ids.add(id);
    }
    return structuredClone(tracks);
  }

  private target(tracks: Row[], id: string): Row {
    const target = tracks.find(t => t.id === id);
    if (!target) throw new Error(`Track ID ${id} does not exist`);
    return target;
  }

  private async preflight(before: Row[], orderByIndex = false): Promise<void> {
    await this.context.assertIdentity();
    const snapshot = await this.snapshot();
    const current = orderByIndex ? tracksInIndexOrder(snapshot) : snapshot;
    if (!current) throw new TrackInsertionError('invalid_insertion', `${INVALID_TRACK_INDEX}; no mutation was sent`);
    if (!isDeepStrictEqual(current, before)) throw new Error('Tracks changed during preflight; no mutation was sent');
    await this.context.requireStopped();
  }

  private assertSurvivors(before: Row[], after: ReadonlyMap<unknown, Row>, deleted?: ReadonlySet<string>): void {
    for (const old of before) {
      if (deleted?.has(String(old.id))) continue;
      const actual = after.get(old.id);
      if (!actual || actual.name !== old.name) throw new Error(`Collateral track identity change detected for ID ${String(old.id)}; inspect Pro Tools`);
    }
  }

  private async create(args: Row): Promise<Row> {
    const count = integer(args.count, 'count', 1, 32);
    const name = text(args.name, 'name', 128);
    const type = choice(args.type, 'type', TRACK_TYPES);
    const format = choice(args.format, 'format', TRACK_FORMATS);
    const timebase = choice(args.timebase, 'timebase', TRACK_TIMEBASES);
    const explicitInsertion = args.insertion_point_position !== undefined;
    let insertionPosition: TrackInsertionPosition = 'TIPoint_Last';
    let referenceName: string | undefined;
    if (explicitInsertion) {
      if (!isTrackInsertionPosition(args.insertion_point_position)) {
        throw new TrackInsertionError('invalid_insertion', 'Invalid insertion_point_position');
      }
      insertionPosition = args.insertion_point_position;
      const needsReference = insertionPosition === 'TIPoint_Before' || insertionPosition === 'TIPoint_After';
      if (needsReference) {
        try {
          referenceName = text(args.insertion_point_track_name, 'insertion_point_track_name');
        } catch {
          throw new TrackInsertionError('invalid_insertion', 'Before/After insertion requires a valid insertion_point_track_name');
        }
      } else if (Object.hasOwn(args, 'insertion_point_track_name')) {
        throw new TrackInsertionError('invalid_insertion', 'First/Last insertion does not accept insertion_point_track_name');
      }
    } else if (Object.hasOwn(args, 'insertion_point_track_name')) {
      throw new TrackInsertionError('invalid_insertion', 'insertion_point_track_name requires an explicit Before/After insertion position');
    }

    await this.context.requireStopped();
    const before = await this.snapshot();
    let orderedBefore = before;
    let reference: Row | undefined;
    let expectedParentId = '';
    if (explicitInsertion) {
      const ordered = tracksInIndexOrder(before);
      if (!ordered) throw new TrackInsertionError('invalid_insertion', `${INVALID_TRACK_INDEX}; no mutation was sent`);
      orderedBefore = ordered;
      if (before.some(track => parentFolderId(track) === undefined)) {
        throw new TrackInsertionError('invalid_insertion', 'The complete track snapshot has an unreadable parent folder ID');
      }
      if (referenceName !== undefined) {
        const matches = before.filter(track => track.name === referenceName);
        if (matches.length === 0) throw new TrackInsertionError('reference_track_not_found', `No track has the exact name "${referenceName}"`);
        if (matches.length > 1) throw new TrackInsertionError('ambiguous_reference_track', `More than one track has the exact name "${referenceName}"`);
        reference = matches[0]!;
        expectedParentId = parentFolderId(reference)!;
      }
    }
    await this.preflight(orderedBefore, explicitInsertion);
    const params: Row = { number_of_tracks: count, track_name: name, track_type: type, track_format: format,
      track_timebase: timebase, insertion_point_position: insertionPosition };
    if (referenceName !== undefined) params.insertion_point_track_name = referenceName;
    const response = await this.context.request('CreateNewTracks', params);
    const insertionFailure = (reason: string, created: Row[] = []): TrackInsertionError => {
      const ids = knownNewTrackIds(response, created);
      const knownIds = ids.length ? JSON.stringify(ids) : 'unavailable from the host response and track-list readback';
      return new TrackInsertionError('insertion_unverified', `${reason}. New track IDs: ${knownIds}. Do not resubmit automatically.`);
    };
    try {
      await this.context.assertIdentity();
    } catch (error) {
      if (!explicitInsertion) throw error;
      throw insertionFailure(`Track creation returned, but session identity could not be verified: ${String(error instanceof Error ? error.message : error)}`);
    }
    let after: Row[];
    try {
      after = await this.snapshot();
    } catch (error) {
      if (!explicitInsertion) throw error;
      throw insertionFailure(`Track creation could not be verified because the complete track snapshot failed: ${String(error instanceof Error ? error.message : error)}`);
    }
    const previousIds = new Set(before.map(track => track.id));
    if (explicitInsertion) {
      const ordered = tracksInIndexOrder(after);
      if (!ordered) {
        throw insertionFailure(`Track creation could not be verified: ${INVALID_TRACK_INDEX}`,
          after.filter(track => !previousIds.has(track.id)));
      }
      after = ordered;
    }
    const created = after.filter(track => !previousIds.has(track.id));
    try {
      this.assertSurvivors(before, tracksById(after));
    } catch (error) {
      if (!explicitInsertion) throw error;
      throw insertionFailure(String(error instanceof Error ? error.message : error), created);
    }
    let mismatch = created.length !== count || after.length !== before.length + count;
    if (response.number_of_tracks !== undefined && response.number_of_tracks !== count) mismatch = true;
    // 26.11.2 实测：基础文件夹没有声道格式和时基，读回是 TFormat_None / TTimebase_None，与请求值无关。
    const basicFolder = type === 'TType_BasicFolder';
    for (const track of created) {
      const formatOk = canonical(track.format, 'format') === format || (basicFolder && track.format === 'TFormat_None');
      const timebaseOk = canonical(track.timebase, 'timebase') === timebase || (basicFolder && track.timebase === 'TTimebase_None');
      if (!String(track.name).startsWith(name) || canonical(track.type, 'type') !== type || !formatOk || !timebaseOk) mismatch = true;
    }
    for (const [field, key] of [['created_track_ids', 'id'], ['created_track_names', 'name']] as const) {
      if (response[field] !== undefined) {
        const returned = response[field];
        if (!Array.isArray(returned) || returned.length !== count || new Set(returned).size !== count ||
            !isDeepStrictEqual([...returned].sort(), created.map(track => track[key]).sort())) mismatch = true;
      }
    }
    const placementMismatch = explicitInsertion
      ? insertionMismatch(orderedBefore, after, created, insertionPosition, reference?.id as string | undefined, expectedParentId)
      : undefined;
    if (mismatch || placementMismatch) {
      if (explicitInsertion) {
        throw insertionFailure(`Track creation readback did not match count/type/format/timebase/returned IDs or requested placement${placementMismatch ? `: ${placementMismatch}` : ''}`, created);
      }
      throw new Error(`Track creation readback did not match count/type/format/timebase or returned IDs. New track IDs: ${JSON.stringify(created.map(track => track.id))}. Do not resubmit automatically.`);
    }
    const insertion = explicitInsertion
      ? { insertion_point_position: insertionPosition,
        ...(reference ? { insertion_point_track_id: reference.id, insertion_point_track_name: reference.name } : {}) }
      : undefined;
    return { changed: true, created_tracks: created, requested_name: name,
      exact_names: created.every(track => track.name === name), response, ...(insertion ? { insertion } : {}),
      verified: true, ...await this.defaultRouting(created, before),
      verification_scope: explicitInsertion
        ? 'New track identities, count, name prefix, type, format and timebase; the complete track readback verified the requested parent folder and sibling position, with existing track order and parent folders unchanged. Pro Tools may suffix names and change selection. default_outputs are read once and reported, not chosen by this tool.'
        : 'New track identities, count, name prefix, type, format and timebase. Pro Tools may suffix names and change selection. default_outputs are read once and reported, not chosen by this tool.' };
  }

  private async delete(args: Row): Promise<Row> {
    const ids = strings(args.track_ids, 'track_ids');
    const names = strings(args.expected_track_names, 'expected_track_names', 1, 32, false);
    if (ids.length !== names.length) throw new Error('expected_track_names must match track_ids one-to-one and in order');
    if (args.keep_folder_members !== undefined && args.keep_folder_members !== true) throw new Error('keep_folder_members must be true; recursive folder deletion is not supported');
    for (const key of ['keep_alternate_playlists', 'coalesce_automation']) if (typeof args[key] !== 'boolean') throw new Error(`${key} must be an explicit boolean`);
    await this.context.requireStopped();
    const before = await this.snapshot();
    const beforeById = tracksById(before);
    ids.forEach((id, i) => {
      const track = beforeById.get(id);
      if (!track) throw new Error(`Track ID ${id} does not exist`);
      if (track.name !== names[i]) throw new Error(`Expected track name does not match ID ${id}; no deletion sent`);
    });
    await this.preflight(before);
    const response = await this.context.request('DeleteTracks', { track_ids: ids,
      delete_track_behavior_options: { keep_folder_members: true, keep_alternate_playlists: args.keep_alternate_playlists, coalesce_automation: args.coalesce_automation } });
    await this.context.assertIdentity();
    const after = await this.snapshot();
    const byId = tracksById(after);
    this.assertSurvivors(before, byId, new Set(ids));
    const remaining = ids.filter(id => byId.has(id));
    if (remaining.length || after.length !== before.length - ids.length || response.success_count !== ids.length) {
      throw new Error(`Track deletion was partial or unverified; remaining requested IDs: ${JSON.stringify(remaining)}. No automatic retry was attempted.`);
    }
    return { changed: true, deleted_track_ids: ids, deleted_track_names: names, keep_folder_members: true,
      response, verified: true, verification_scope: 'Requested track absence and surviving track identities; folder members were retained. Playlist/media deletion and automation content are not independently inspected.' };
  }

  private async property(args: Row): Promise<Row> {
    const id = text(args.track_id, 'track_id');
    const fields = ['height', 'timebase', 'color_index'].filter(k => args[k] !== undefined);
    if (fields.length !== 1) throw new Error('Specify exactly one of height, timebase or color_index');
    const field = fields[0]!;
    const value: string | number = field === 'height' ? choice(args.height, 'height', TRACK_HEIGHTS) : field === 'timebase' ?
      choice(args.timebase, 'timebase', TRACK_TIMEBASES) : integer(args.color_index, 'color_index', 1, 1000000);
    await this.context.requireStopped();
    const before = await this.snapshot(); const target = this.target(before, id);
    let expected = value;
    if (field === 'color_index') {
      const palette = await this.context.request('GetColorPalette', { color_palette_target: 'CPTarget_Tracks' });
      if (!Array.isArray(palette.color_list) || (value as number) > palette.color_list.length) throw new Error('color_index is outside the current track color palette');
      expected = text(palette.color_list[(value as number) - 1], 'palette color');
    }
    const key = field === 'color_index' ? 'color' : field;
    const matches = (track: Row): boolean => field === 'color_index' ? track.color === expected : canonical(track[key], field as 'height' | 'timebase') === value;
    if (target[key] === undefined) throw new Error(`Track snapshot has no ${key}; cannot verify property changes`);
    if (matches(target)) return { changed: false, track: target, property: field, value, verified: true };
    await this.preflight(before);
    const command = field === 'height' ? 'SetTrackHeight' : field === 'timebase' ? 'SetTrackTimebase' : 'SetTrackColor';
    const response = await this.context.request(command, { track_ids: [id], [field === 'color_index' ? 'color_index' : field]: value });
    await this.context.assertIdentity();
    const after = await this.snapshot(), byId = tracksById(after);
    this.assertSurvivors(before, byId);
    const actual = this.target(after, id);
    if (after.length !== before.length || !matches(actual) || response.success_count !== 1) throw new Error('Track property readback did not match; inspect Pro Tools before retrying');
    const otherBefore = { ...target }; const otherAfter = { ...actual };
    delete otherBefore[key]; delete otherAfter[key];
    if (!isDeepStrictEqual(otherBefore, otherAfter)) throw new Error(`Collateral changes detected in other properties of track ID ${id}; no automatic rollback was attempted`);
    const collateral = before.filter(t => t.id !== id && !isDeepStrictEqual(t, byId.get(t.id))).map(t => t.id);
    if (collateral.length) throw new Error(`Collateral changes detected on other track IDs ${JSON.stringify(collateral)}; no automatic rollback was attempted`);
    return { changed: true, track: actual, property: field, value, response, verified: true,
      verification_scope: 'Target property and other track snapshots; content affected by a timebase change is not independently inspected.' };
  }

  private async readOutputs(id: string): Promise<{ ids: string[]; raw: Row }> {
    const raw = await this.context.request('GetTrackMainOutputAssignments', { track_ids: [id] });
    if (!Array.isArray(raw.signalpath_ids) || !raw.signalpath_ids.every(v => typeof v === 'string' && !v.includes('\0'))) throw new Error('Malformed track output assignment response');
    const rawIds = raw.signalpath_ids as string[];
    // This host uses [""] for an unassigned single track; retain its raw reply.
    const ids = rawIds.length === 1 && rawIds[0] === '' ? [] : [...rawIds];
    if (ids.some(id => !id.trim()) || new Set(ids).size !== ids.length) throw new Error('Ambiguous track output assignments');
    return { ids, raw };
  }

  private sleep(ms: number): Promise<void> {
    return this.context.sleep ? this.context.sleep(ms) : new Promise(done => setTimeout(done, ms));
  }

  /** Reads every listed track's outputs, one request per track; tracks without an output section are skipped. */
  private async outputUsage(tracks: Row[]): Promise<{ users: Map<string, Row[]>; skipped: Row[] }> {
    const users = new Map<string, Row[]>(); const skipped: Row[] = [];
    for (const track of tracks) {
      const type = canonical(track.type, 'type') ?? track.type;
      if (NO_MAIN_OUTPUT_TYPES.has(String(type))) continue;
      try {
        for (const id of (await this.readOutputs(String(track.id))).ids) {
          const list = users.get(id);
          if (list) list.push(track);
          else users.set(id, [track]);
        }
      }
      catch (error) { skipped.push({ track_id: track.id, track_name: track.name, reason: 'read_failed', message: String(error instanceof Error ? error.message : error).slice(0, 200) }); }
    }
    return { users, skipped };
  }

  /** PTSL cannot read a routing folder's input bus. When every track that outputs to a signal path sits
   * directly in the same routing folder, that path is most likely the folder's input bus. */
  private folderInput(users: Row[], tracks: ReadonlyMap<unknown, Row>): Row | null {
    const parent = String(users[0]?.parent_folder_id ?? '');
    if (!parent || users.some(t => String(t.parent_folder_id ?? '') !== parent)) return null;
    const folder = tracks.get(parent);
    return folder && canonical(folder.type, 'type') === 'TType_RoutingFolder' ? { track_id: folder.id, track_name: folder.name } : null;
  }

  /** PTSL gives signal-path names (export source list) and IDs (track outputs) separately, with no mapping. */
  private async signalPaths(): Promise<Row> {
    const before = await this.snapshot();
    const names: Row = {}; const nameErrors: Row = {};
    for (const [key, type] of Object.entries(MIX_SOURCE_TYPES)) {
      try {
        const list = (await this.context.request('GetExportMixSourceList', { type })).source_list;
        names[key] = Array.isArray(list) ? list.filter(v => typeof v === 'string') : [];
      } catch (error) { nameErrors[key] = String(error instanceof Error ? error.message : error).slice(0, 200); }
    }
    const { users, skipped } = await this.outputUsage(before);
    await this.context.assertIdentity();
    const after = await this.snapshot();
    if (!isDeepStrictEqual(after.map(t => [t.id, t.name, t.parent_folder_id]), before.map(t => [t.id, t.name, t.parent_folder_id]))) throw new Error('Tracks changed while reading signal paths; retry the read');
    const byId = tracksById(before);
    const inUse = [...users].map(([signalpath_id, list]) => ({ signalpath_id, track_count: list.length,
      tracks: list.slice(0, 10).map(t => ({ track_id: t.id, track_name: t.name })), likely_folder_input: this.folderInput(list, byId) }));
    return { names, ...(Object.keys(nameErrors).length ? { name_errors: nameErrors } : {}), in_use: inUse, ...(skipped.length ? { skipped } : {}), verified: true,
      note: 'PTSL exposes signal-path names (names, from the export source list) and IDs (track outputs) separately and gives no mapping between them. likely_folder_input is an inference: every track using that ID sits directly in that routing folder. Unused buses have no ID here.' };
  }

  /** Reports where new tracks send their output. Pro Tools picks it, and it can be another folder's bus. */
  private async defaultRouting(created: Row[], existing: Row[]): Promise<Row> {
    try {
      const outputs: Array<{ track_id: unknown; track_name: unknown; signalpath_ids: string[] }> = [];
      for (const track of created) {
        if (NO_MAIN_OUTPUT_TYPES.has(String(canonical(track.type, 'type')))) continue;
        outputs.push({ track_id: track.id, track_name: track.name, signalpath_ids: (await this.readOutputs(String(track.id))).ids });
      }
      const warnings: string[] = [];
      if (outputs.some(o => o.signalpath_ids.length) && existing.some(t => canonical(t.type, 'type') === 'TType_RoutingFolder')) {
        const { users } = await this.outputUsage(existing);
        const existingById = tracksById(existing), createdById = tracksById(created);
        const inferredFolders = new Map([...users].map(([id, list]) => [id, this.folderInput(list, existingById)]));
        for (const output of outputs) for (const id of output.signalpath_ids) {
          const folder = inferredFolders.get(id);
          const createdTrack = createdById.get(output.track_id)!;
          if (folder && folder.track_id !== createdTrack.parent_folder_id) warnings.push(`"${String(output.track_name)}" outputs to ${id}, which the members of routing folder "${String(folder.track_name)}" also use (likely that folder's input bus)${canonical(createdTrack.type, 'type') === 'TType_RoutingFolder' ? '; a routing folder feeding another folder\'s bus can form a feedback loop' : ''}. Set its output with set_track_outputs.`);
        }
      }
      return { default_outputs: outputs, ...(warnings.length ? { routing_warnings: warnings } : {}),
        routing_note: 'Pro Tools chooses new tracks\' outputs; tracks created inside a routing folder are not routed to its bus. Check default_outputs and set outputs explicitly.' };
    } catch (error) {
      return { default_outputs: null, routing_note: `The tracks were created, but their default outputs could not be read: ${String(error instanceof Error ? error.message : error).slice(0, 200)}` };
    }
  }

  /** GetTrackMainOutputAssignments answers one flat signalpath_ids list, so several tracks per request
   * cannot be told apart; and one track without an output section fails the whole request
   * (CEType_PT_CannotBeDone, observed with a basic folder). Read one track per request instead. */
  private async batchOutputs(args: Row): Promise<Row> {
    if (args.track_id !== undefined) throw new Error('Give either track_id or track_ids, not both');
    const ids = strings(args.track_ids, 'track_ids', 1, 256);
    const before = await this.snapshot(), byId = tracksById(before), requestedIds = new Set(ids);
    const tracks: Row[] = []; const skipped: Row[] = [];
    for (const id of ids) {
      const track = byId.get(id);
      if (!track) { skipped.push({ track_id: id, reason: 'not_found' }); continue; }
      const type = canonical(track.type, 'type') ?? track.type;
      if (NO_MAIN_OUTPUT_TYPES.has(String(type))) { skipped.push({ track_id: id, track_name: track.name, type, reason: 'no_output_section' }); continue; }
      try { tracks.push({ track_id: id, track_name: track.name, signalpath_ids: (await this.readOutputs(id)).ids }); }
      catch (error) { skipped.push({ track_id: id, track_name: track.name, type, reason: 'read_failed', message: String(error instanceof Error ? error.message : error).slice(0, 200) }); }
    }
    await this.context.assertIdentity();
    const after = await this.snapshot();
    const identity = (rows: Row[]) => rows.filter(t => requestedIds.has(String(t.id))).map(t => [t.id, t.name, t.type]);
    if (!isDeepStrictEqual(identity(after), identity(before))) throw new Error('Tracks changed while reading output assignments; retry the read');
    return { tracks, skipped, verified: true,
      verification_scope: 'One host read per track; track IDs, names and types unchanged across the read. Signal-path IDs do not verify physical routing or sound.' };
  }

  private async setInactive(id: string, inactive: boolean, before: Row[]): Promise<Row[]> {
    await this.context.requireStopped();
    await this.context.request('SetTrackInactiveState', { track_ids: [id], enabled: inactive });
    await this.context.assertIdentity();
    const after = await this.snapshot(); this.assertSurvivors(before, tracksById(after));
    if (after.length !== before.length || inactiveState(this.target(after, id)) !== inactive) {
      throw new Error(`Track ${inactive ? 'deactivation' : 'activation'} readback did not match for ID ${id}; inspect Pro Tools`);
    }
    return after;
  }

  private async outputs(args: Row, action: 'get' | 'set' | 'clear'): Promise<Row> {
    if (action === 'get' && args.track_ids !== undefined) return this.batchOutputs(args);
    const id = text(args.track_id, 'track_id');
    const desired = action === 'set' ? strings(args.signalpath_ids, 'signalpath_ids') : [];
    if (args.activate_temporarily !== undefined && (action === 'get' || typeof args.activate_temporarily !== 'boolean')) throw new Error('activate_temporarily must be a boolean on set/clear_track_outputs');
    if (action !== 'get') await this.context.requireStopped();
    let before = await this.snapshot(); let target = this.target(before, id);
    // Pro Tools refuses output assignments on inactive tracks (CEType_PT_Forbidden "must be active").
    const inactive = action !== 'get' && inactiveState(target) === true;
    if (inactive && args.activate_temporarily !== true) {
      throw new Error(`Track "${String(target.name)}" (ID ${id}) is inactive, and Pro Tools only changes outputs on active tracks; nothing was sent. Either pass activate_temporarily:true (activate → change output → make inactive again, each read back), or call set_track_state state:"inactive" enabled:false, change the output, then set_track_state state:"inactive" enabled:true.`);
    }
    if (inactive) {
      await this.preflight(before);
      before = await this.setInactive(id, false, before); target = this.target(before, id);
      let result: Row;
      try { result = await this.writeOutputs(action as 'set' | 'clear', id, desired, before, target); }
      catch (error) {
        if (error instanceof Error) error.message += ` The track was activated for this change and has been left ACTIVE; inspect it, then restore with set_track_state state:"inactive" enabled:true.`;
        throw error;
      }
      try { await this.setInactive(id, true, await this.snapshot()); }
      catch (error) {
        if (error instanceof Error) error.message = `The output change was applied and verified, but making the track inactive again failed: ${error.message}. The track may still be active; restore it with set_track_state state:"inactive" enabled:true.`;
        throw error;
      }
      return { ...result, temporarily_activated: true, restored_inactive: true,
        verification_scope: 'Activation, this track output assignment, and deactivation were each read back. Clearing assignments does not delete signal paths or buses.' };
    }
    return action === 'get' ? this.readTrackOutputs(id, target) : this.writeOutputs(action, id, desired, before, target);
  }

  private async readTrackOutputs(id: string, target: Row): Promise<Row> {
    const initial = await this.readOutputs(id);
    await this.context.assertIdentity();
    const actual = this.target(await this.snapshot(), id);
    if (!isDeepStrictEqual(actual, target)) throw new Error('Track changed while reading output assignments; retry the read');
    return { track_id: id, track_name: target.name, signalpath_ids: initial.ids, native_response: initial.raw, verified: true };
  }

  private async writeOutputs(action: 'set' | 'clear', id: string, desired: string[], before: Row[], target: Row): Promise<Row> {
    const initial = await this.readOutputs(id);
    if (isDeepStrictEqual(initial.ids, desired)) return { changed: false, track_id: id, track_name: target.name,
      signalpath_ids: initial.ids, native_response: initial.raw, verified: true };
    await this.preflight(before);
    const checked = await this.readOutputs(id);
    if (!isDeepStrictEqual(checked.ids, initial.ids)) throw new Error('Track output assignments changed during preflight; no mutation sent');
    await this.context.requireStopped();
    const response = await this.context.request(action === 'set' ? 'SetTrackMainOutputAssignments' : 'ClearTrackMainOutputAssignments',
      { track_ids: [id], ...(action === 'set' ? { signalpath_ids: desired } : {}) });
    await this.context.assertIdentity();
    let actual = await this.readOutputs(id), readbacks = 1;
    for (; !isDeepStrictEqual(actual.ids, desired) && readbacks < READBACK_ATTEMPTS; readbacks++) { await this.sleep(READBACK_DELAY_MS); actual = await this.readOutputs(id); }
    const after = await this.snapshot(); this.assertSurvivors(before, tracksById(after));
    if (after.length !== before.length || !isDeepStrictEqual(actual.ids, desired) || action === 'clear' && response.success_count !== 1) throw new Error(`Track output readback did not match after ${readbacks} reads over ${((readbacks - 1) * READBACK_DELAY_MS / 1000).toFixed(1)} s (now ${JSON.stringify(actual.ids)}); inspect Pro Tools before retrying`);
    return { changed: true, track_id: id, track_name: target.name, signalpath_ids: actual.ids,
      native_response: actual.raw, response, verified: true, readback_attempts: readbacks,
      verification_scope: 'This track output assignment only; clearing assignments does not delete signal paths or buses.' };
  }
}
