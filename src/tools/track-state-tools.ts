import { isDeepStrictEqual } from 'node:util';
import { COMMANDS } from '../commands.js';
import type { PtslGateway } from '../ptsl.js';

type Row = Record<string, unknown>;
type CommandName = Parameters<PtslGateway['request']>[0];

export const trackStates = {
  mute: { command: 'SetTrackMuteState', attribute: 'is_muted', permission: 'mix' },
  hidden: { command: 'SetTrackHiddenState', attribute: 'is_hidden', permission: 'navigation' },
  inactive: { command: 'SetTrackInactiveState', attribute: 'is_inactive', permission: 'tracks' },
  solo: { command: 'SetTrackSoloState', attribute: 'is_soloed', permission: 'mix' },
  solo_safe: { command: 'SetTrackSoloSafeState', attribute: 'is_soloed_safe', permission: 'mix' },
  record_enabled: { command: 'SetTrackRecordEnableState', attribute: 'is_record_enabled', permission: 'recording' },
  record_safe: { command: 'SetTrackRecordSafeEnableState', attribute: 'is_record_enabled_safe', permission: 'recording' },
  input_monitor: { command: 'SetTrackInputMonitorState', attribute: 'is_input_monitoring_on', permission: 'recording' },
  smart_dsp: { command: 'SetTrackSmartDspState', attribute: 'is_smart_dsp_on', permission: 'tracks' },
  dsp_safe: { command: 'SetTrackDSPModeSafeState', attribute: 'is_smart_dsp_on_safe', permission: 'tracks' },
  frozen: { command: 'SetTrackFrozenState', attribute: 'is_frozen', permission: 'tracks' },
  online: { command: 'SetTrackOnlineState', attribute: 'is_online', permission: 'tracks' },
  open: { command: 'SetTrackOpenState', attribute: 'is_open', permission: 'navigation' },
} as const;

export function trackState(value: unknown): typeof trackStates[keyof typeof trackStates] {
  if (typeof value !== 'string' || !Object.hasOwn(trackStates, value)) throw new Error('Unsupported track state');
  return trackStates[value as keyof typeof trackStates];
}

export interface TrackStateContext {
  request(command: CommandName, body?: Row): Promise<Row>;
  requestNative(name: string, body?: Row): Promise<Row>;
  tracks(): Promise<Row[]>;
  assertIdentity(): Promise<void>;
  requireStopped(): Promise<void>;
  pushWarning(warning: Row): void;
}

const rec = (v: unknown): Row => typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Row : {};
function str(v: unknown, label: string, allowEmpty = false): string {
  if (typeof v !== 'string' || (!allowEmpty && !v.trim()) || v.includes('\0')) throw new Error(`Invalid ${label}`);
  return v;
}

export class TrackStateTools {
  constructor(private readonly context: TrackStateContext) {}

  trackState(value: unknown): typeof trackStates[keyof typeof trackStates] {
    return trackState(value);
  }

  effectiveTrackState(track: Row, attribute: string): boolean {
    const value = rec(track.track_attributes)[attribute];
    if (!['is_hidden', 'is_inactive', 'is_input_monitoring_on'].includes(attribute) && typeof value === 'boolean') return value;
    if (['is_hidden', 'is_inactive', 'is_input_monitoring_on'].includes(attribute)) {
      if (typeof value === 'boolean') return value;
      if (value === 'TAState_None' || value === 1) return false;
      if (['SetExplicitly', 'TAState_SetExplicitly', 'SetImplicitly', 'TAState_SetImplicitly', 'SetExplicitlyAndImplicitly', 'TAState_SetExplicitlyAndImplicitly'].includes(String(value)) || [2, 3, 4].includes(value as number)) return true;
    }
    throw new Error(`Missing or unknown ${attribute} for track ${String(track.id)}; refusing to infer its state`);
  }

  findTrack(tracks: Row[], id: string): Row {
    const track = tracks.find(t => t.id === id);
    if (!track) throw new Error(`Track ID ${id} does not exist`);
    const name = String(track.name).toLocaleLowerCase();
    if (tracks.some(t => t.id !== id && String(t.name).toLocaleLowerCase() === name)) throw new Error('Target track name is ambiguous; refusing to mutate it');
    return track;
  }

  async trackPreflight(before: Row[]): Promise<void> {
    await this.context.assertIdentity();
    if (!isDeepStrictEqual(await this.context.tracks(), before)) throw new Error('Tracks changed during preflight; no track command sent');
    await this.context.requireStopped();
  }

  /** IDs of every track nested under folderId, following parent_folder_id (the parent's track ID). */
  descendants(tracks: Row[], folderId: string): Set<string> {
    const children = new Map<string, string[]>();
    for (const track of tracks) {
      const parent = String(track.parent_folder_id ?? ''), id = String(track.id);
      const list = children.get(parent);
      if (list) list.push(id);
      else children.set(parent, [id]);
    }
    const found = new Set<string>();
    const pending = [folderId];
    for (let i = 0; i < pending.length; i++) {
      for (const id of children.get(pending[i]!) ?? []) {
        if (id === folderId || found.has(id)) continue;
        found.add(id);
        pending.push(id);
      }
    }
    return found;
  }

  /** Changed field paths between two snapshots of one track, e.g. ["track_attributes.is_muted"]. */
  changedFields(before: Row, after: Row | undefined): string[] {
    if (!after) return ['(missing)'];
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].flatMap(key => {
      if (isDeepStrictEqual(before[key], after[key])) return [];
      if (key !== 'track_attributes') return [key];
      const a = rec(before[key]), b = rec(after[key]);
      return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => !isDeepStrictEqual(a[k], b[k])).map(k => `${key}.${k}`);
    });
  }

  /** Other tracks may change only inside `expected` (fields Pro Tools derives from the target, on its folder
   * descendants); those are reported as a warning. Anything else, such as mute/solo carried by a group, fails. */
  verifyOtherTracks(before: Row[], after: Row[], targetId: string, expected?: { tracks: Set<string>; fields: string[]; code: string; message: string }): void {
    const beforeIds = new Set(before.map(t => t.id)), afterById = new Map(after.map(t => [t.id, t]));
    if (before.length !== after.length || beforeIds.size !== before.length || afterById.size !== after.length ||
        before.some(t => !afterById.has(t.id))) throw new Error('Track set changed after mutation; inspect Pro Tools before retrying');
    const changed: Array<{ id: unknown; fields: string[] }> = []; const derived: string[] = [];
    for (const t of before) {
      if (t.id === targetId) continue;
      const fields = this.changedFields(t, afterById.get(t.id));
      if (!fields.length) continue;
      if (expected?.tracks.has(String(t.id)) && fields.every(f => expected.fields.includes(f))) derived.push(String(t.id));
      else changed.push({ id: t.id, fields });
    }
    if (changed.length) {
      // Observed on a real session: with an enabled mix group covering the track (including <ALL>),
      // Pro Tools applies mute and solo to every member. PTSL cannot read or suspend groups.
      const plan = this.restorePlan(before, after, changed.map(c => String(c.id)));
      throw new Error(`Collateral changes detected on ${changed.length} other track(s): ${JSON.stringify(changed.slice(0, 20))}${changed.length > 20 ? ' …' : ''}. The requested mutation applied, and Pro Tools carried it to these tracks as well; an enabled mix group does this for mute and solo. No rollback was attempted: sending the opposite state would spread the same way and not restore the earlier per-track states.${plan} Suspend groups before changing single tracks: ui_invoke command "track_suspend_groups" sends ⌘⇧G, which toggles suspension and cannot be read back, so confirm in Pro Tools that the group names are greyed.`);
    }
    if (derived.length && expected) this.context.pushWarning({ code: expected.code, message: `${expected.message} (${derived.length} track(s))`, track_ids: derived.slice(0, 20) });
  }

  /**
   * The pre-write mute/solo state of every track a spread touched, so the caller can put them back one by one
   * once groups are suspended (set_track_state … groups_suspended:true). Empty when no mute/solo spread.
   */
  restorePlan(before: Row[], after: Row[], ids: string[]): string {
    const afterById = new Map(after.map(t => [String(t.id), t]));
    const restore: Array<{ track_id: string; name: string; state: 'mute' | 'solo'; enabled: boolean }> = [];
    for (const id of ids) {
      const was = before.find(t => String(t.id) === id), now = afterById.get(id);
      if (!was || !now) continue;
      for (const [state, attribute] of [['mute', 'is_muted'], ['solo', 'is_soloed']] as const) {
        const old = rec(was.track_attributes)[attribute], current = rec(now.track_attributes)[attribute];
        if (typeof old === 'boolean' && typeof current === 'boolean' && old !== current) restore.push({ track_id: id, name: String(was.name), state, enabled: old });
      }
    }
    if (!restore.length) return '';
    return ` Pre-write states of the ${restore.length} spread mute/solo value(s), to restore after suspending groups (set_track_state with groups_suspended:true, one call per entry, re-read get_track_list afterwards): ${JSON.stringify(restore.slice(0, 200))}${restore.length > 200 ? ' … (list cut at 200; compare get_track_list with the pre-write state)' : ''}.`;
  }

  async setTrackState(args: Row): Promise<Row> {
    const state = trackState(args.state);
    if (typeof args.enabled !== 'boolean') throw new Error('enabled must be a boolean');
    const id = str(args.track_id, 'track_id');
    await this.context.requireStopped();
    const before = await this.context.tracks();
    const target = this.findTrack(before, id);
    if (this.effectiveTrackState(target, state.attribute) === args.enabled) return { changed: false, track: target, state: args.state, enabled: args.enabled, verified: true };
    await this.trackPreflight(before);
    const params = state.command === 'SetTrackOnlineState' ? { track_id: id, enabled: args.enabled } : { track_ids: [id], enabled: args.enabled };
    if (Object.hasOwn(COMMANDS, state.command)) await this.context.request(state.command as CommandName, params);
    else await this.context.requestNative(state.command, params);
    await this.context.assertIdentity();
    const after = await this.context.tracks();
    // Opening or closing a folder moves selection between the folder and its members (observed:
    // members turn TAState_SetImplicitly). Selection is derived navigation state, not a mix change.
    const selection = ['is_selected', 'has_edit_selection'];
    const folderToggle = state.attribute === 'is_open';
    this.verifyOtherTracks(before, after, id, folderToggle ? { tracks: this.descendants(before, id),
      fields: selection.map(k => `track_attributes.${k}`), code: 'FOLDER_SELECTION_CHANGED',
      message: 'Opening or closing the folder changed the derived selection of its member tracks' } : undefined);
    const actual = this.findTrack(after, id);
    if (actual.name !== target.name || this.effectiveTrackState(actual, state.attribute) !== args.enabled) throw new Error('Track state readback did not match; inspect Pro Tools before retrying');
    const otherBefore = { ...rec(target.track_attributes) }; const otherAfter = { ...rec(actual.track_attributes) };
    // 26.11.2 实机：轨道待录会让 Pro Tools 自己把输入监听置为 TAState_SetImplicitly，取消待录时再清掉。
    // 这是待录本身的一部分，不算连带改动。
    const recordImplied = state.attribute === 'is_record_enabled' ? ['is_input_monitoring_on'] : [];
    for (const key of [state.attribute, ...(folderToggle ? selection : []), ...recordImplied]) { delete otherBefore[key]; delete otherAfter[key]; }
    if (!isDeepStrictEqual(otherBefore, otherAfter)) throw new Error(`Collateral changes detected in other attributes of track ID ${id}. No automatic rollback was attempted.`);
    if (folderToggle && selection.some(k => !isDeepStrictEqual(rec(target.track_attributes)[k], rec(actual.track_attributes)[k]))) {
      this.context.pushWarning({ code: 'FOLDER_SELECTION_CHANGED', message: 'Opening or closing the folder changed its own selection state', track_ids: [id] });
    }
    return { changed: true, track: actual, state: args.state, enabled: args.enabled, verified: true };
  }

  async renameTrack(args: Row): Promise<Row> {
    const id = str(args.track_id, 'track_id');
    const name = str(args.new_name, 'new_name');
    if (name.length > 128) throw new Error('Track name must be at most 128 characters');
    await this.context.requireStopped();
    const before = await this.context.tracks();
    const target = this.findTrack(before, id);
    if (before.some(t => t.id !== id && String(t.name).toLocaleLowerCase() === name.toLocaleLowerCase())) throw new Error('Track name already exists; refusing a collision');
    if (target.name === name) return { changed: false, track: target, verified: true };
    await this.trackPreflight(before);
    await this.context.request('RenameTargetTrack', { track_id: id, current_name: target.name, new_name: name });
    await this.context.assertIdentity();
    const after = await this.context.tracks();
    // Members of a renamed folder report the new name in parent_folder_name; that is the rename itself.
    this.verifyOtherTracks(before, after, id, { tracks: this.descendants(before, id), fields: ['parent_folder_name', 'parent_folder_id'],
      code: 'FOLDER_MEMBERS_UPDATED', message: 'Folder members now report the new parent folder name' });
    const actual = this.findTrack(after, id);
    if (actual.name !== name || !isDeepStrictEqual(actual.track_attributes, target.track_attributes)) throw new Error('Track rename readback did not match; inspect Pro Tools before retrying');
    return { changed: true, track: actual, verified: true };
  }
}
