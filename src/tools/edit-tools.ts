import { isDeepStrictEqual } from 'node:util';

type Row = Record<string, unknown>;
export interface EditContext {
  request(command: string, params?: Row): Promise<Row>;
  tracks(): Promise<Row[]>;
  clips(): Promise<Row[]>;
  assertIdentity(): Promise<void>;
  requireStopped(): Promise<void>;
}
export const EDIT_ACTIONS = {
  duplicate: 'DuplicateSelection', repeat: 'RepeatSelection', clear: 'Clear', cut: 'Cut', copy: 'Copy', paste: 'Paste',
  trim: 'TrimToSelection', consolidate: 'ConsolidateClip', group: 'GroupClips', ungroup: 'UngroupClips',
  ungroup_all: 'UngroupAllClips', regroup: 'RegroupClips', fades: 'CreateFadesBasedOnPreset',
} as const;
function str(v: unknown, name: string): string {
  if (typeof v !== 'string' || !v.trim() || v.includes('\0')) throw new Error(`Invalid ${name}`);
  return v;
}
function sample(v: unknown, name: string): string {
  const text = str(v, name);
  if (!/^(?:0|[1-9]\d*)$/.test(text) || BigInt(text) > 9223372036854775807n) throw new Error(`Invalid nonnegative int64 ${name}`);
  return text;
}
function ids(v: unknown, name = 'track_ids'): string[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > 128) throw new Error(`Invalid ${name} array`);
  const result = v.map(x => str(x, name));
  if (new Set(result).size !== result.length) throw new Error(`Duplicate ${name}`);
  return result;
}
function attr(t: Row): Row { return (t.track_attributes ?? {}) as Row; }
export function explicit(v: unknown): boolean {
  if ([2, 4, 'SetExplicitly', 'SetExplicitlyAndImplicitly', 'TAState_SetExplicitly', 'TAState_SetExplicitlyAndImplicitly'].includes(v as string | number)) return true;
  if ([1, 3, 'None', 'SetImplicitly', 'TAState_None', 'TAState_SetImplicitly'].includes(v as string | number)) return false;
  throw new Error('Unknown track selection attribute; refusing to infer targets');
}
function active(v: unknown): boolean {
  if ([1, 'None', 'TAState_None'].includes(v as string | number)) return false;
  if ([2, 3, 4, 'SetExplicitly', 'SetImplicitly', 'SetExplicitlyAndImplicitly', 'TAState_SetExplicitly', 'TAState_SetImplicitly', 'TAState_SetExplicitlyAndImplicitly'].includes(v as string | number)) return true;
  throw new Error('Unknown edit selection attribute; refusing to infer targets');
}
function sorted(v: string[]): string[] { return [...v].sort(); }
function countsBy(rows: Row[], key: string): Map<unknown, number> {
  const counts = new Map<unknown, number>();
  for (const row of rows) counts.set(row[key], (counts.get(row[key]) ?? 0) + 1);
  return counts;
}
interface CollapsedFolder { track_id: string; track_name: string; folder_id: string; folder_name: string }
/**
 * Closed folders (is_open false) above each track, following parent_folder_id. Pro Tools selects such a
 * track and accepts an edit on it, but changes nothing there and drops it from the edit selection.
 */
function collapsedAncestors(tracks: Row[], trackIds: readonly string[]): CollapsedFolder[] {
  const byId = new Map(tracks.map(t => [String(t.id), t]));
  const found: CollapsedFolder[] = [];
  for (const id of trackIds) {
    const track = byId.get(id);
    if (!track) continue;
    const seen = new Set<string>();
    for (let parent = String(track.parent_folder_id ?? ''); parent && !seen.has(parent);) {
      seen.add(parent);
      const folder = byId.get(parent);
      if (!folder) break;
      if (attr(folder).is_open === false) found.push({ track_id: id, track_name: String(track.name), folder_id: parent, folder_name: String(folder.name) });
      parent = String(folder.parent_folder_id ?? '');
    }
  }
  return found;
}
function collapsedMessage(found: CollapsedFolder[]): string {
  const folders = [...new Map(found.map(f => [f.folder_id, f.folder_name])).entries()];
  return `${[...new Set(found.map(f => `"${f.track_name}"`))].join(', ')} ${found.length > 1 ? 'are' : 'is'} inside closed folder${folders.length > 1 ? 's' : ''} `
    + `${folders.map(([id, name]) => `"${name}" (${id})`).join(', ')}. Pro Tools accepts edits there but changes nothing and drops the track from the edit selection. `
    + `Open ${folders.length > 1 ? 'each folder' : 'the folder'} first with set_track_state state:"open" enabled:true, then read get_edit_selection again.`;
}

export class EditTools {
  constructor(private readonly ctx: EditContext) {}
  async execute(name: string, args: Row): Promise<Row> {
    switch (name) {
      case 'get_edit_selection': return this.getSelection();
      case 'select_tracks': return this.selectTracks(args);
      case 'set_timeline_range': return this.setRange(args);
      case 'rename_clip': return this.renameClip(args);
      case 'edit_timeline': return this.edit(args);
      case 'spot_clips': return this.spot(args);
      default: throw new Error(`Unknown edit tool: ${name}`);
    }
  }
  private async preflight(): Promise<void> { await this.ctx.assertIdentity(); await this.ctx.requireStopped(); }
  private async getSelection(): Promise<Row> {
    const selection = await this.ctx.request('GetEditSelection', { location_type: 'TLType_Samples' });
    const tracks = await this.ctx.tracks();
    return { in_sample: sample(selection.in_time, 'edit start'), out_sample: sample(selection.out_time, 'edit end'),
      track_ids: tracks.filter(t => active(attr(t).has_edit_selection)).map(t => t.id),
      selected_track_ids: tracks.filter(t => explicit(attr(t).is_selected)).map(t => t.id), time_unit: 'samples_from_session_start' };
  }

  async assertExpectedNativeSelection(value: Row): Promise<void> {
    const inSample = sample(value.in_sample, 'in_sample');
    const outSample = sample(value.out_sample, 'out_sample');
    const trackIds = sorted(ids(value.track_ids));
    if (BigInt(inSample) > BigInt(outSample)) throw new Error('Edit range reversed');
    const actual = await this.getSelection();
    if (actual.in_sample !== inSample || actual.out_sample !== outSample
        || !isDeepStrictEqual(sorted(actual.track_ids as string[]), trackIds)) {
      throw new Error('Edit selection does not match expected sample range and track IDs; no edit sent');
    }
    const collapsed = collapsedAncestors(await this.ctx.tracks(), trackIds);
    if (collapsed.length) throw new Error(`Edit refused; nothing was sent. ${collapsedMessage(collapsed)}`);
  }
  private async selectTracks(args: Row): Promise<Row> {
    const targetIds = ids(args.track_ids), mode = str(args.mode, 'mode');
    if (!['replace', 'add', 'subtract'].includes(mode)) throw new Error('Unknown track selection mode');
    await this.preflight();
    const before = await this.ctx.tracks();
    const byId = new Map(before.map(t => [t.id, t])), nameCounts = countsBy(before, 'name');
    const idCounts = countsBy(before, 'id'), requested = new Set(targetIds);
    const targets = targetIds.map(id => {
      const target = byId.get(id);
      if (!target || idCounts.get(id) !== 1 || nameCounts.get(target.name) !== 1) throw new Error('Missing or ambiguous track ID or track name');
      return target;
    });
    const old = before.filter(t => explicit(attr(t).is_selected)).map(t => String(t.id));
    const expected = mode === 'replace' ? targetIds : mode === 'add' ? [...new Set([...old, ...targetIds])] : old.filter(id => !requested.has(id));
    await this.preflight();
    if (!isDeepStrictEqual(await this.ctx.tracks(), before)) throw new Error('Tracks changed before selection; no command sent');
    if (!isDeepStrictEqual(sorted(old), sorted(expected))) await this.ctx.request('SelectTracksByName', {
      track_names: targets.map(t => t.name), selection_mode: { replace: 'SMode_Replace', add: 'SMode_Add', subtract: 'SMode_Subtract' }[mode],
    });
    const after = await this.ctx.tracks();
    const actual = after.filter(t => explicit(attr(t).is_selected)).map(t => String(t.id));
    if (!isDeepStrictEqual(sorted(actual), sorted(expected))) throw new Error('Track selection readback mismatch; inspect linked/group selection before retrying');
    const collapsed = collapsedAncestors(after, targetIds);
    return { selected_track_ids: actual, changed: !isDeepStrictEqual(sorted(old), sorted(actual)), verified: true, verification_scope: 'explicit track selection IDs',
      ...(collapsed.length ? { collapsed_folders: collapsed, collapsed_folder_warning: `Selected, but edits will not apply: ${collapsedMessage(collapsed)}` } : {}) };
  }
  private async setRange(args: Row): Promise<Row> {
    const start = sample(args.start_sample, 'start_sample'), end = sample(args.end_sample, 'end_sample');
    if (BigInt(start) > BigInt(end)) throw new Error('Selection end precedes start');
    await this.preflight();
    const before = await this.ctx.request('GetTimelineSelection', { location_type: 'TLType_Samples' });
    for (const key of ['play_start_marker_time', 'in_time', 'out_time', 'pre_roll_start_time', 'post_roll_stop_time']) sample(before[key], key);
    for (const key of ['pre_roll_enabled', 'post_roll_enabled']) if (typeof before[key] !== 'boolean') throw new Error('Incomplete roll state');
    // Roll positions are absolute. Carrying the old ones to a new range would put pre-roll after
    // the selection start, so keep the roll lengths instead and let them follow the range.
    const preLength = BigInt(String(before.in_time)) - BigInt(String(before.pre_roll_start_time)), postLength = BigInt(String(before.post_roll_stop_time)) - BigInt(String(before.out_time));
    const preStart = BigInt(start) - (preLength > 0n ? preLength : 0n);
    const moved = start !== before.in_time || end !== before.out_time;
    const desired = { ...before, in_time: start, out_time: end,
      ...(moved ? { pre_roll_start_time: (preStart > 0n ? preStart : 0n).toString(), post_roll_stop_time: (BigInt(end) + (postLength > 0n ? postLength : 0n)).toString() } : {}),
      play_start_marker_time: args.play_start_sample === undefined ? before.play_start_marker_time : sample(args.play_start_sample, 'play_start_sample') };
    await this.preflight();
    if (!isDeepStrictEqual(await this.ctx.request('GetTimelineSelection', { location_type: 'TLType_Samples' }), before)) throw new Error('Selection changed before write; no command sent');
    if (!isDeepStrictEqual(before, desired)) await this.ctx.request('SetTimelineSelection', {
      ...desired, pre_roll_enabled: before.pre_roll_enabled ? 'TBool_True' : 'TBool_False',
      post_roll_enabled: before.post_roll_enabled ? 'TBool_True' : 'TBool_False',
      location_type: 'TLType_Samples', propagate_to_satellites: 'TBool_False',
    });
    const after = await this.ctx.request('GetTimelineSelection', { location_type: 'TLType_Samples' });
    // The range, play start and roll switches are what the caller asked for; the host may
    // still place the roll boundaries itself (for example at the session start).
    const strict = ['in_time', 'out_time', 'play_start_marker_time', 'pre_roll_enabled', 'post_roll_enabled'] as const;
    const wrong = strict.filter(key => !isDeepStrictEqual(after[key], (desired as Row)[key]));
    if (wrong.length) {
      throw new Error(`Sample selection readback mismatch in ${wrong.map(key => `${key} (wanted ${String((desired as Row)[key])}, host has ${String(after[key])})`).join(', ')}; the selection may have changed. Inspect it before retrying.`);
    }
    const rollsMoved = after.pre_roll_start_time !== desired.pre_roll_start_time || after.post_roll_stop_time !== desired.post_roll_stop_time;
    return { changed: !isDeepStrictEqual(before, after), selection: after, time_unit: 'samples_from_session_start', verified: true,
      ...(rollsMoved ? { roll_positions_set_by_host: true } : {}) };
  }
  private async renameClip(args: Row): Promise<Row> {
    const id = str(args.clip_id, 'clip_id'), expected = str(args.expected_name, 'expected_name'), name = str(args.new_name, 'new_name');
    if (name.length > 128) throw new Error('Clip name exceeds 128 characters');
    await this.preflight();
    const before = await this.ctx.clips(), beforeById = new Map(before.map(c => [c.clip_id, c])), target = beforeById.get(id);
    if (beforeById.size !== before.length) throw new Error('Clip ID/name missing, changed or ambiguous');
    if (!target || target.clip_full_name !== expected || before.filter(c => c.clip_full_name === expected).length !== 1) throw new Error('Clip ID/name missing, changed or ambiguous');
    if (before.some(c => c.clip_id !== id && c.clip_full_name === name)) throw new Error('Clip name already exists');
    if (name === expected) return { changed: false, clip: target, verified: true };
    await this.preflight();
    if (!isDeepStrictEqual(await this.ctx.clips(), before)) throw new Error('Clip list changed before rename; no command sent');
    await this.ctx.request('RenameTargetClip', { clip_name: expected, new_name: name, rename_file: false });
    const after = await this.ctx.clips(), afterById = new Map(after.map(c => [c.clip_id, c])), actual = afterById.get(id);
    if (!actual || actual.clip_full_name !== name || after.length !== before.length || afterById.size !== after.length ||
        before.some(c => !afterById.has(c.clip_id))) throw new Error('Clip rename identity/name readback mismatch; no automatic retry');
    for (const c of before) if (c.clip_id !== id && !isDeepStrictEqual(c, afterById.get(c.clip_id))) throw new Error('Clip rename changed other clips; inspect linked multichannel names before retrying');
    const withoutNames = (c: Row) => Object.fromEntries(Object.entries(c).filter(([k]) => !['clip_full_name', 'clip_root_name'].includes(k)));
    if (!isDeepStrictEqual(withoutNames(target), withoutNames(actual))) throw new Error('Clip rename changed non-name metadata');
    return { changed: true, clip: actual, renamed_source_file: false, verified: true };
  }
  private async edit(args: Row): Promise<Row> {
    const action = str(args.action, 'action') as keyof typeof EDIT_ACTIONS;
    if (!Object.hasOwn(EDIT_ACTIONS, action)) throw new Error('Unsupported editing action');
    const expected = args.expected_selection as Row;
    if (!expected || typeof expected !== 'object') throw new Error('Expected edit selection is required');
    const wanted = { in_sample: sample(expected.in_sample, 'in_sample'), out_sample: sample(expected.out_sample, 'out_sample'), track_ids: sorted(ids(expected.track_ids)) };
    if (BigInt(wanted.in_sample) > BigInt(wanted.out_sample)) throw new Error('Edit range reversed');
    const params: Row = {};
    if (action === 'repeat') {
      if (!Number.isInteger(args.repeats) || (args.repeats as number) < 1 || (args.repeats as number) > 1000) throw new Error('repeats must be 1..1000');
      params.num_repeats = args.repeats;
    } else if (args.repeats !== undefined) throw new Error('repeats only applies to repeat');
    if (action === 'fades') {
      params.fade_preset_name = str(args.fade_preset_name, 'fade_preset_name');
      if (typeof args.auto_adjust_bounds !== 'boolean') throw new Error('Explicit auto_adjust_bounds required');
      params.auto_adjust_bounds = args.auto_adjust_bounds;
    } else if (args.fade_preset_name !== undefined || args.auto_adjust_bounds !== undefined) throw new Error('Fade options only apply to fades');
    if (args.clear_first !== undefined && (action !== 'paste' || typeof args.clear_first !== 'boolean')) throw new Error('clear_first is a boolean for paste only');
    const clearFirst = args.clear_first === true;
    const match = async () => {
      const s = await this.getSelection();
      if (!isDeepStrictEqual({ in_sample: s.in_sample, out_sample: s.out_sample, track_ids: sorted(s.track_ids as string[]) }, wanted)) throw new Error('Edit selection does not match expected sample range and track IDs; no edit sent');
      return s;
    };
    await this.preflight(); const before = await match();
    const collapsed = collapsedAncestors(await this.ctx.tracks(), wanted.track_ids);
    if (collapsed.length) throw new Error(`Edit refused; nothing was sent. ${collapsedMessage(collapsed)}`);
    // With layered editing on, Paste keeps existing clips wherever the pasted material is empty.
    let layered: boolean | null = null;
    if (action === 'paste' && !clearFirst) {
      try { const options = (await this.ctx.request('GetEditModeOptions')).edit_mode_options as Row | undefined; layered = typeof options?.layered_editing === 'boolean' ? options.layered_editing : null; }
      catch { layered = null; }
    }
    await this.preflight(); await match();
    let cleared: Row | undefined;
    if (clearFirst) {
      cleared = await this.ctx.request('Clear', {});
      // 26.11.2 实测：Clear 之后范围选区会收成起点处的插入点，轨道不变；两种读回都算目标未变。
      const stillOnTarget = async () => {
        const s = await this.getSelection();
        const tracksMatch = isDeepStrictEqual(sorted(s.track_ids as string[]), wanted.track_ids);
        const sameRange = s.in_sample === wanted.in_sample && s.out_sample === wanted.out_sample;
        const collapsedToStart = s.in_sample === wanted.in_sample && s.out_sample === wanted.in_sample;
        if (!tracksMatch || !(sameRange || collapsedToStart)) throw new Error('Edit selection does not match expected sample range and track IDs; no edit sent');
      };
      try { await this.preflight(); await stillOnTarget(); }
      catch (error) { throw new Error(`Clear was done, but ${error instanceof Error ? error.message : String(error)}; Paste was not sent. Inspect the timeline; nothing was undone.`); }
    }
    const response = await this.ctx.request(EDIT_ACTIONS[action], params);
    const after = await this.getSelection();
    const selected = new Set(after.track_ids as string[]);
    const lost = (before.track_ids as string[]).filter(id => !selected.has(id));
    if (lost.length && !(after.track_ids as string[]).length) {
      throw new Error(`${EDIT_ACTIONS[action]} was accepted, but the edit selection lost all its tracks (before ${JSON.stringify(before.track_ids)}, after none). `
        + 'Pro Tools most likely changed nothing, as it does for tracks inside a closed folder or hidden tracks. Check the timeline; nothing was retried or undone.');
    }
    return { command: EDIT_ACTIONS[action], response, selection_before: before, selection_after: after, verified: false,
      ...(cleared ? { cleared_first: true, clear_response: cleared } : {}),
      ...(layered === true ? { layered_editing_note: 'Layered editing is on: wherever the pasted material is empty, clips already on the track stay (for example an uncovered, unfaded tail). Pass clear_first:true to clear the range before pasting.' }
        : layered === null && action === 'paste' && !clearFirst ? { layered_editing_note: 'Layered editing state could not be read; if it is on, clips under empty parts of the pasted material stay.' } : {}),
      ...(lost.length ? { tracks_dropped_from_selection: lost } : {}),
      verification_note: 'Host accepted the edit on the checked selection. This does not verify resulting audio, clip placements, clipboard contents or rendered files. No automatic retry or undo.' };
  }
  private async spot(args: Row): Promise<Row> {
    const clipIds = ids(args.clip_ids, 'clip_ids'), trackId = str(args.track_id, 'track_id'), location = sample(args.start_sample, 'start_sample');
    await this.preflight();
    const tracks = await this.ctx.tracks(), clips = await this.ctx.clips();
    const track = tracks.find(t => t.id === trackId);
    if (!track || !['TType_Audio', 'TT_Audio', 'AudioTrack'].includes(String(track.type))) throw new Error('Destination must be a fresh audio track ID');
    const clipCounts = countsBy(clips, 'clip_id');
    for (const id of clipIds) if (clipCounts.get(id) !== 1) throw new Error('Missing or ambiguous source clip ID');
    await this.preflight();
    if (!isDeepStrictEqual(await this.ctx.tracks(), tracks) || !isDeepStrictEqual(await this.ctx.clips(), clips)) throw new Error('Tracks or clips changed before placement');
    const response = await this.ctx.request('SpotClipsByID', { src_clips: clipIds, dst_track_id: trackId,
      dst_location_data: { location_type: 'SLType_Start', location: { location, time_type: 'TLType_Samples' } } });
    return { response, clip_ids: clipIds, track_id: trackId, requested_start_sample: location, verified: false,
      verification_note: 'Host accepted placement; query timeline clips to verify placements. Source clip IDs are not timeline instance IDs.' };
  }
}
