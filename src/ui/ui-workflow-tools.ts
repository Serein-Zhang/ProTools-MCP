import { randomUUID } from 'node:crypto';
import { mkdir, open, rmdir, stat, unlink } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { explicit } from '../tools/edit-tools.js';
import { ExperimentalError } from '../ptsl/experimental-ptsl.js';
import { TRACK_FORMATS } from '../tools/track-tools.js';
import type { UiTools } from './ui-tools.js';

type Row = Record<string, unknown>;
export interface UiWorkflowContext {
  ui: UiTools;
  tracks(): Promise<Row[]>;
  select(ids: string[], onDispatch: () => void, retainLock: () => () => Promise<void>): Promise<Row>;
  editSelection(): Promise<Row>;
  trackOutputs(ids: string[]): Promise<Row>;
  assertSession(): Promise<void>;
  transport(): Promise<Row>;
  beginWrite(): void;
  holdPending(settled: Promise<void>): void;
  hasPermission(permission: 'routing'): boolean;
  acquireLock?: () => Promise<() => Promise<void>>;
  /** Delay between track-structure readback attempts; tests set 0. */
  structureSettleMs?: number;
}
const rec = (value: unknown): Row => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
function sampleText(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 19 || !/^(?:0|[1-9]\d*)$/.test(value)) return false;
  return BigInt(value) <= 9223372036854775807n;
}
function requiredAxes(tool: string, action: unknown): string[] {
  if (tool === 'ui_clip_gain_experimental') return ['clip_identity', action === 'read' || action === 'set_absolute' ? 'gain'
    : action === 'set_display' ? 'display' : action === 'set_bypass' ? 'bypass' : 'envelope'];
  if (tool === 'ui_send_experimental') return action === 'assign' ? ['slot_assignment'] : ['slot_assignment', 'level'];
  if (tool === 'ui_plugin_experimental') return action === 'insert' || action === 'remove' ? ['insert_slot']
    : action === 'open' ? ['insert_slot', 'plugin_window'] : ['insert_slot', 'plugin_window', 'parameter'];
  if (tool === 'ui_track_structure_experimental') return action === 'reorder' ? ['track_parent', 'track_order'] : ['track_parent'];
  return action === 'assign_object' ? ['track_object_path', 'track_object_mode'] : ['output_path', 'renderer_mapping', 'track_object_path', 'track_object_mode'];
}
const axis = (status: string, evidence?: Row): Row => evidence ? { status, evidence } : { status };
const selected = (track: Row): boolean => explicit(rec(track.track_attributes).is_selected);
const parent = (track: Row): string | null => track.parent_folder_id === '' || track.parent_folder_id == null ? null : typeof track.parent_folder_id === 'string' ? track.parent_folder_id : null;
const equalSet = (left: string[], right: string[]): boolean => left.length === right.length && left.every(value => right.includes(value));
/** Per-track main outputs; one host read per track because a multi-track read returns one unattributed list. */
async function outputsByTrack(context: UiWorkflowContext, ids: string[]): Promise<Map<string, string[]> | undefined> {
  const outputs = new Map<string, string[]>();
  try {
    for (const id of ids) {
      const value = (await context.trackOutputs([id])).signalpath_ids;
      if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) return undefined;
      outputs.set(id, value as string[]);
    }
  } catch { return undefined; }
  return outputs;
}
/** Every moved track feeds one shared path that none of them used before: the folder's new input bus. */
function folderInput(before: Map<string, string[]>, after: Map<string, string[]>): string | undefined {
  const paths = new Set([...after.values()].flat());
  const [path] = paths;
  if (paths.size !== 1 || [...after.values()].some(value => value.length !== 1)) return undefined;
  return [...before.values()].some(value => value.includes(path!)) ? undefined : path;
}
const lockPath = '/tmp/cw-pt-ui.lock';
async function lockUi(): Promise<() => Promise<void>> {
  try { await mkdir(lockPath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ExperimentalError('ui_busy', 'Another workflow owns the Pro Tools UI lock.');
    throw new ExperimentalError('ui_bridge_unavailable', 'Could not acquire the Pro Tools UI lock.');
  }
  const marker = `${lockPath}/owner-${randomUUID()}`;
  let identity: Awaited<ReturnType<typeof stat>>;
  try { identity = await stat(lockPath); const file = await open(marker, 'wx', 0o600); await file.close(); }
  catch (error) { try { await rmdir(lockPath); } catch {} throw error; }
  return async () => {
    try {
      const current = await stat(lockPath);
      if (current.dev !== identity.dev || current.ino !== identity.ino) return;
      await unlink(marker);
      await rmdir(lockPath);
    } catch { /* Never remove a replacement lock or another owner's files. */ }
  };
}
function ensureTransport(state: Row): void {
  if (state.state !== 'TState_TransportStopped' || state.record_armed !== false) {
    throw new ExperimentalError('stopped_unarmed_transport_required', 'The transport must be exactly stopped and not record-armed.');
  }
}
function ensureUi(state: Row): void {
  if (state.trusted !== true) throw new ExperimentalError('accessibility_permission_required', 'The helper does not have Accessibility permission.');
  if (state.running !== true || typeof state.pid !== 'number' || !Number.isInteger(state.pid) || state.pid <= 0 || state.pid > 2147483647 ||
      typeof state.sessionToken !== 'string' || !/^[a-f0-9]{64}$/.test(state.sessionToken)) {
    throw new ExperimentalError('ui_bridge_unavailable', 'A unique Pro Tools process and session token are required.');
  }
  if (state.modal !== false || state.textFocus !== false) throw new ExperimentalError('context_not_safe', 'An existing or unobservable dialog or text focus prevents the workflow.');
}
function tracksFor(ids: string[], tracks: Row[]): Row[] {
  return ids.map(id => {
    const matches = tracks.filter(track => track.id === id);
    if (!matches.length) throw new ExperimentalError('target_not_found', `Track ${id} was not found.`);
    if (matches.length !== 1 || typeof matches[0]!.name !== 'string' || tracks.filter(track => track.name === matches[0]!.name).length !== 1) {
      throw new ExperimentalError('target_ambiguous', 'Track IDs and names must be unique for the selected workflow.');
    }
    return matches[0]!;
  });
}
function validateStructure(args: Row, tracks: Row[], targets: Row[]): Row | undefined {
  if (tracks.some(track => track.parent_folder_id != null && typeof track.parent_folder_id !== 'string')) {
    throw new ExperimentalError('unsupported_ui_structure', 'Track parent identities are not readable.');
  }
  // 26.11.2 实机：折叠的文件夹里的轨道不在界面上，拿不到选中令牌，原先只报含糊的 selection_changed。
  for (const track of targets) {
    for (let parentId = parent(track), depth = 0; parentId && depth < 64; depth += 1) {
      const folder = tracks.find(row => row.id === parentId);
      if (!folder) break;
      if (rec(folder.track_attributes).is_open === false) {
        throw new ExperimentalError('track_in_closed_folder', `Track "${String(track.name)}" is inside the closed folder "${String(folder.name)}". Open it first with set_track_state state "open" enabled true on track_id ${String(folder.id)}, then retry.`);
      }
      parentId = parent(folder);
    }
  }
  if (args.action === 'reorder') {
    // 26.11.2 实机：Pro Tools 不理会按进程发送的拖拽事件，只认移动真实光标的系统级拖拽；
    // 而系统级拖拽在展开的文件夹边界处会把“某轨之前”理解成“上一个文件夹的末尾”，落点不可靠。发送前拒绝。
    throw new ExperimentalError('reorder_unavailable', 'Reordering tracks is not available: Pro Tools ignores drags sent to its process, and a real-cursor drag next to an open folder drops into that folder. Drag the track in the Tracks list by hand, or use move_to_folder / move_to_top_level (a track moved to the top level lands right after the folder it left).');
  }
  if (args.action === 'move_to_new_folder') return undefined;
  if (args.action === 'move_to_top_level') {
    if (targets.some(track => parent(track) === null)) throw new ExperimentalError('invalid_request', 'Every track must be inside a folder to move it to the top level.');
    return undefined;
  }
  const id = args.action === 'move_to_folder' ? args.folder_id : args.anchor_track_id;
  const anchor = tracksFor([String(id)], tracks)[0]!;
  if (targets.some(track => track.id === anchor.id)) throw new ExperimentalError('invalid_request', 'The anchor cannot be one of the source tracks.');
  if (args.action === 'move_to_folder') {
    if (!['TType_BasicFolder', 'TType_RoutingFolder'].includes(String(anchor.type))) throw new ExperimentalError('target_not_found', 'The destination is not a folder.');
    let cursor: Row | undefined = anchor;
    const seen = new Set<unknown>();
    while (cursor) {
      if (targets.some(track => track.id === cursor!.id) || seen.has(cursor.id)) throw new ExperimentalError('invalid_request', 'A folder cannot be moved into itself or its descendant.');
      seen.add(cursor.id); const parentId = parent(cursor); cursor = parentId ? tracks.find(track => track.id === parentId) : undefined;
      if (parentId && !cursor) throw new ExperimentalError('unsupported_ui_structure', 'The folder ancestry is incomplete.');
    }
  } else {
    if (targets.some(track => parent(track) !== parent(anchor))) throw new ExperimentalError('invalid_request', 'Reordering requires the same parent for every source and the anchor.');
    const indices = tracks.map(track => track.index);
    if (indices.some(index => typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) || new Set(indices).size !== indices.length) {
      throw new ExperimentalError('unsupported_ui_structure', 'A complete unique indexed track order is required before reordering.');
    }
  }
  return anchor;
}
function localOrder(tracks: Row[], args: Row, targets: Row[], anchor?: Row): string[] {
  const parentId = anchor ? parent(anchor) : targets.length ? parent(targets[0]!) : null;
  return tracks.filter(track => parent(track) === parentId && typeof track.index === 'number')
    .sort((a, b) => Number(a.index) - Number(b.index)).map(track => String(track.id));
}
function structureReadback(args: Row, before: Row[], after: Row[], targets: Row[], anchor?: Row): Row {
  const ids = targets.map(track => String(track.id));
  const actual = ids.map(id => after.find(track => track.id === id));
  if (actual.some(track => !track)) return { track_parent: axis('unavailable'), track_order: axis('unavailable') };
  if (args.action === 'move_to_top_level') return { track_parent: axis(actual.every(track => parent(track!) === null) ? 'matched' : 'mismatch'), track_order: axis('not_applicable') };
  if (args.action === 'move_to_folder') return { track_parent: axis(actual.every(track => parent(track!) === args.folder_id) ? 'matched' : 'mismatch'), track_order: axis('not_applicable') };
  if (args.action === 'move_to_new_folder') {
    const oldIds = new Set(before.map(track => track.id));
    const routing = args.folder_type === 'routing';
    const folders = after.filter(track => typeof track.id === 'string' && track.id.length > 0 && !oldIds.has(track.id) &&
      track.name === args.folder_name && track.type === (routing ? 'TType_RoutingFolder' : 'TType_BasicFolder'));
    const folder = folders.length === 1 ? folders[0] : undefined;
    const format = folder?.format;
    return {
      track_parent: axis(folder && actual.every(track => parent(track!) === folder.id) ? 'matched' : 'mismatch', folder ? { folder_id: folder.id } : undefined),
      track_order: axis('not_applicable'),
      folder_format: !routing ? axis('not_applicable') : typeof format === 'string' && TRACK_FORMATS.includes(format)
        ? axis(format === args.folder_format ? 'matched' : 'mismatch', { format }) : axis('unavailable'),
      // Membership does not prove signal routing, and no independent assignment readback exists here.
      folder_routing: axis(routing && args.assign_tracks_to_folder === true ? 'unavailable' : 'not_applicable'),
    };
  }
  const beforeOrder = localOrder(before, args, targets, anchor), afterOrder = localOrder(after, args, targets, anchor);
  const sourceOrder = beforeOrder.filter(id => ids.includes(id));
  const anchorPosition = afterOrder.indexOf(String(anchor?.id));
  const adjacent = args.position === 'before' ? afterOrder.slice(anchorPosition - ids.length, anchorPosition) : afterOrder.slice(anchorPosition + 1, anchorPosition + 1 + ids.length);
  const matched = anchorPosition >= 0 && actual.every(track => parent(track!) === parent(anchor!)) && isDeepStrictEqual(adjacent, sourceOrder);
  return { track_parent: axis(actual.every(track => parent(track!) === parent(anchor!)) ? 'matched' : 'mismatch'),
    track_order: axis(matched ? 'matched' : 'mismatch', { before: beforeOrder.filter(id => ids.includes(id) || id === anchor?.id), after: afterOrder.filter(id => ids.includes(id) || id === anchor?.id) }) };
}
export async function runUiWorkflow(tool: string, args: Row, context: UiWorkflowContext): Promise<Row> {
  const release = await (context.acquireLock ?? lockUi)();
  let settlement: Promise<void> | undefined;
  const stages: Row[] = [];
  let selectionPending = false;
  let selectionRetainsLock = false;
  try {
    let state: Row;
    try { state = await context.ui.workflowSnapshot(); } catch { throw new ExperimentalError('ui_bridge_unavailable', 'The UI helper did not provide a passive snapshot.'); }
    ensureUi(state); stages.push({ phase: 'guard', effect: 'navigation', status: 'observed' });
    await context.assertSession(); ensureTransport(await context.transport());
    const before = await context.tracks();
    const clip = rec(args.expected_clip);
    const ids = tool === 'ui_track_structure_experimental' ? args.track_ids as string[] : [String(tool === 'ui_clip_gain_experimental' ? clip.track_id : args.track_id)];
    const targets = tracksFor(ids, before);
    if (tool === 'ui_atmos_object_experimental' && (targets[0]!.format !== 'TFormat_Mono' ||
        !['TType_Audio', 'TType_Aux', 'TType_Instrument'].includes(String(targets[0]!.type)))) {
      throw new ExperimentalError('unsupported_ui_structure', 'The Object target must be an identifiable mono audio, aux or instrument track.');
    }
    const anchor = tool === 'ui_track_structure_experimental' ? validateStructure(args, before, targets) : undefined;
    const routedFolder = tool === 'ui_track_structure_experimental' && args.action === 'move_to_new_folder' && args.folder_type === 'routing' && args.assign_tracks_to_folder === true;
    const outputsBefore = routedFolder ? await outputsByTrack(context, ids) : undefined;
    if (args.action === 'move_to_folder' && anchor?.type === 'TType_RoutingFolder' && !context.hasPermission('routing')) {
      throw new ExperimentalError('permission_denied', 'Moving into a Routing Folder requires routing permission.');
    }
    if (tool === 'ui_send_experimental' || tool === 'ui_plugin_experimental') {
      if (!equalSet(before.filter(selected).map(track => String(track.id)), ids)) throw new ExperimentalError('selection_changed', 'The single selected track must exactly match track_id.');
    } else {
      const selection = await context.select(ids, () => { selectionPending = true; }, () => {
        selectionRetainsLock = true;
        return release;
      });
      selectionPending = false;
      stages.push({ phase: 'select_tracks', effect: 'navigation', status: selection.changed === true ? 'acknowledged' : 'not_needed' });
    }
    await context.assertSession(); ensureTransport(await context.transport());
    const selectedTracks = await context.tracks();
    if (!equalSet(selectedTracks.filter(selected).map(track => String(track.id)), ids)) throw new ExperimentalError('selection_changed', 'The selected track set changed before the workflow.');
    const fresh = await context.ui.workflowSnapshot(); ensureUi(fresh);
    if (fresh.pid !== state.pid || fresh.sessionToken !== state.sessionToken) throw new ExperimentalError('session_changed', 'The UI process or session changed before dispatch.');
    state = fresh;
    const expectedSelectionToken = ids.length === 1 ? state.selectedTrackToken : state.selectedTracksToken;
    if (typeof expectedSelectionToken !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSelectionToken)) {
      throw new ExperimentalError('selection_changed', 'A fresh native token for exactly the selected tracks is required.');
    }
    const evidence: Row = { expectedSelectedTrackToken: expectedSelectionToken, selectedTracks: targets.map(track => ({ id: track.id, name: track.name })) };
    if (anchor) evidence.anchor = { id: anchor.id, name: anchor.name, parentId: parent(anchor) };
    if (tool === 'ui_clip_gain_experimental') {
      const selection = await context.editSelection();
      if (!sampleText(selection.in_time) || !sampleText(selection.out_time) || BigInt(selection.in_time) > BigInt(selection.out_time) ||
          typeof state.editCounterToken !== 'string' || !/^[a-f0-9]{64}$/.test(state.editCounterToken)) {
        throw new ExperimentalError('selection_changed', 'A readable edit selection and fresh edit-counter token are required.');
      }
      evidence.editSelection = { startSample: selection.in_time, endSample: selection.out_time };
      evidence.expectedEditCounterToken = state.editCounterToken;
    }
    await context.assertSession(); const transport = await context.transport(); ensureTransport(transport);
    const observedAt = Date.now();
    const workflow = ({ ui_clip_gain_experimental: 'clip_gain', ui_send_experimental: 'send', ui_plugin_experimental: 'plugin', ui_track_structure_experimental: 'track_structure', ui_atmos_object_experimental: 'atmos_object' } as Record<string, string>)[tool];
    const { expected_session_path: _path, acknowledge_foreground_control: _ack, ...business } = args;
    context.beginWrite();
    let dispatch: { response: Promise<Row>; settled: Promise<void> };
    try { dispatch = context.ui.workflow({ workflowVersion: 1, workflow, arguments: business, targetEvidence: evidence, expectedPid: state.pid,
      expectedSessionToken: state.sessionToken, acknowledgeForegroundControl: true, transportState: 'TransportStopped', recordArmed: false,
      transportObservedAt: observedAt, deadline: observedAt + 8000 }); }
    catch (error) { throw new ExperimentalError('ui_bridge_unavailable', error instanceof Error ? error.message : String(error)); }
    settlement = dispatch.settled;
    context.holdPending(settlement);
    let response: Row;
    try { response = await dispatch.response; }
    catch (error) { return { ok: false, experimental: true, delivered: null, verified: false, outcome: 'outcome_unknown', error_code: 'outcome_unknown',
      error: error instanceof Error ? error.message : String(error), verification_scope: [], readback: {}, stages, foreground_effect: null }; }
    if (response.error === 'unknown_command' && response.delivered === false) throw new ExperimentalError('ui_bridge_unavailable', 'The installed helper does not support workflows.');
    if (typeof response.ok !== 'boolean' || ![true, false, null].includes(response.delivered as boolean | null) || typeof response.verified !== 'boolean' ||
        typeof response.outcome !== 'string' || !Array.isArray(response.stages) || response.readback === null || typeof response.readback !== 'object' || Array.isArray(response.readback)) {
      return { ok: false, experimental: true, delivered: null, verified: false, outcome: 'outcome_unknown', error_code: 'outcome_unknown',
        error: 'The native workflow returned an invalid response.', verification_scope: [], readback: {}, stages, foreground_effect: null };
    }
    const outcome = response.outcome;
    const consistent = outcome === 'not_sent' ? response.ok === false && response.delivered === false && response.verified === false
      : outcome === 'observed' || outcome === 'already_satisfied' ? response.ok === true && response.delivered === false && response.verified === true
      : outcome === 'verified' ? response.ok === true && response.delivered === true && response.verified === true
      : outcome === 'delivered_unverified' ? response.ok === true && response.delivered === true && response.verified === false
      : outcome === 'outcome_unknown' && response.ok === false && response.delivered !== false && response.verified === false;
    const axes = rec(response.readback);
    const stagesValid = (response.stages as unknown[]).every(stage => {
      const entry = rec(stage);
      return typeof entry.phase === 'string' && ['foreground', 'navigation', 'target'].includes(String(entry.effect)) &&
        ['observed', 'not_needed', 'acknowledged', 'uncertain', 'blocked'].includes(String(entry.status));
    });
    if (!consistent || !stagesValid || response.verified === true && requiredAxes(tool, args.action).some(key => rec(axes[key]).status !== 'matched')) {
      return { ok: false, experimental: true, delivered: null, verified: false, outcome: 'outcome_unknown', error_code: 'outcome_unknown',
        error: 'The native workflow returned inconsistent delivery or verification evidence.', verification_scope: [], readback: {}, stages, foreground_effect: null };
    }
    const result: Row = { ...rec(response.details), ok: response.ok, experimental: true, delivered: response.delivered, verified: response.verified,
      outcome: response.outcome, error_code: response.error ?? null, ...(response.causeCode ? { cause_code: response.causeCode } : {}),
      ...(response.error ? { error: String(response.error) } : {}), verification_scope: [], readback: rec(response.readback),
      stages: [...stages, ...response.stages], foreground_effect: response.foregroundEffect ?? null };
    if (outcome === 'not_sent') return result;
    try {
      await context.assertSession(); ensureTransport(await context.transport());
      const after = await context.tracks();
      const finalTargets = tracksFor(ids, after);
      if (finalTargets.some((track, index) => track.name !== targets[index]!.name)) throw new ExperimentalError('target_changed', 'A workflow target changed during readback.');
      // 26.11.2 实机：发送到“新轨道...”时，Pro Tools 会把新建的辅助轨一并选中。只放行这一条新轨。
      const newAuxDestination = tool === 'ui_send_experimental' && args.action === 'assign' && rec(args.destination).kind === 'new_aux';
      const createdAux = newAuxDestination ? after.filter(track => !before.some(old => old.id === track.id) && track.name === rec(args.destination).name && track.type === 'TType_Aux')
        .map(track => String(track.id)) : [];
      const allowedSelection = [...ids, ...createdAux];
      const afterSelected = after.filter(selected).map(track => String(track.id));
      if (tool !== 'ui_track_structure_experimental' && !(equalSet(afterSelected, ids) || (createdAux.length === 1 && equalSet(afterSelected, allowedSelection)))) {
        throw new ExperimentalError('selection_changed', 'The selected track changed during the workflow.');
      }
      const afterSelection = tool === 'ui_clip_gain_experimental' ? await context.editSelection() : undefined;
      if (tool !== 'ui_track_structure_experimental') {
        const afterState = await context.ui.workflowSnapshot();
        const selectionTokenChanged = afterState.selectedTrackToken !== expectedSelectionToken && !(createdAux.length === 1 && equalSet(afterSelected, allowedSelection));
        if (afterState.pid !== state.pid || afterState.sessionToken !== state.sessionToken || selectionTokenChanged) {
          throw new ExperimentalError('selection_changed', 'The UI process, session or selected-track token changed during readback.');
        }
        if (afterSelection && (afterSelection.in_time !== rec(evidence.editSelection).startSample ||
            afterSelection.out_time !== rec(evidence.editSelection).endSample || afterState.editCounterToken !== state.editCounterToken)) {
          throw new ExperimentalError('selection_changed', 'The clip selection or its edit-counter token changed during readback.');
        }
      }
      if (tool === 'ui_send_experimental' && args.action === 'assign' && rec(args.destination).kind === 'new_aux' && response.delivered === true) {
        const destination = rec(args.destination), oldIds = new Set(before.map(track => track.id));
        const created = after.filter(track => !oldIds.has(track.id) && track.name === destination.name && track.type === 'TType_Aux' &&
          track.format === (destination.format === 'mono' ? 'TFormat_Mono' : 'TFormat_Stereo'));
        result.readback = { ...rec(result.readback), new_aux_track: created.length === 1
          ? axis('matched', { track_id: created[0]!.id, name: created[0]!.name }) : axis('unavailable') };
        // 槽读回的名字只有在确有一条本次新建、同名的辅助轨时才算核对通过。
        if (created.length !== 1 && result.verified === true) { result.verified = false; result.outcome = 'delivered_unverified'; }
        else if (created.length === 1 && result.verified === true) result.verification_scope = ['slot_assignment', 'new_aux_track'];
      }
      if (tool === 'ui_atmos_object_experimental') {
        try {
          const outputs = await context.trackOutputs(ids);
          await context.assertSession();
          const usable = Array.isArray(outputs.signalpath_ids) && outputs.signalpath_ids.every(value => typeof value === 'string');
          result.readback = { ...rec(result.readback), track_main_outputs: usable
            ? axis('matched', { response: outputs, role: 'context_only' }) : axis('unavailable') };
        } catch {
          await context.assertSession();
          result.readback = { ...rec(result.readback), track_main_outputs: axis('unavailable') };
        }
      }
      if (tool === 'ui_track_structure_experimental' && response.delivered === true) {
        let structural = structureReadback(args, before, after, targets, anchor);
        // 26.11.2 实机：动作发出后，PTSL 轨道列表要过一会儿才反映新的父文件夹（进路由文件夹时尤其慢），
        // 第一次读到的还是旧结构。读不符时再读几次，等它稳定；始终不符才算不符。
        const settleMs = context.structureSettleMs ?? 400;
        for (let attempt = 0; attempt < 6 && Object.values(structural).some(value => rec(value).status === 'mismatch'); attempt += 1) {
          await new Promise(resolve => setTimeout(resolve, settleMs));
          await context.assertSession();
          structural = structureReadback(args, before, await context.tracks(), targets, anchor);
        }
        // 26.11.2 实机：勾选“将轨道分配至新文件夹”后，Pro Tools 新建一条与文件夹同名的内部总线，
        // 被移动的轨道全部改输出到它。输出读数会滞后几秒，所以读到稳定为止。
        if (routedFolder && rec(structural.track_parent).status === 'matched') {
          let input: string | undefined, outputsAfter: Map<string, string[]> | undefined;
          for (let attempt = 0; attempt < 8 && outputsBefore; attempt += 1) {
            if (attempt) await new Promise(resolve => setTimeout(resolve, settleMs));
            await context.assertSession();
            outputsAfter = await outputsByTrack(context, ids);
            input = outputsAfter && folderInput(outputsBefore, outputsAfter);
            if (input || !outputsAfter) break;
          }
          structural.folder_routing = !outputsBefore || !outputsAfter ? axis('unavailable')
            : input ? axis('matched', { signalpath_id: input }) : axis('mismatch', { outputs: Object.fromEntries(outputsAfter) });
        }
        result.readback = { ...rec(result.readback), ...structural };
        const mismatch = Object.values(structural).some(value => rec(value).status === 'mismatch');
        if (mismatch) { result.ok = false; result.verified = false; result.outcome = 'outcome_unknown'; result.error_code = 'readback_mismatch'; result.error = 'Track structure readback did not match.'; }
        else if (response.ok === true) {
          const matched = Object.values(structural).every(value => ['matched', 'not_applicable'].includes(String(rec(value).status)));
          result.verified = matched;
          result.outcome = matched ? 'verified' : 'delivered_unverified';
          if (matched) result.verification_scope = Object.entries(structural).filter(([, value]) => rec(value).status === 'matched').map(([key]) => key);
          const order = rec(rec(structural.track_order).evidence);
          if (order.before !== undefined) result.order_before = order.before;
          if (order.after !== undefined) result.order_after = order.after;
          const folder = rec(rec(structural.track_parent).evidence).folder_id;
          if (typeof folder === 'string') result.folder_id = folder;
        }
      } else if (result.verified === true) result.verification_scope = Object.entries(rec(result.readback))
        .filter(([key, value]) => key !== 'track_main_outputs' && rec(value).status === 'matched').map(([key]) => key);
      return result;
    } catch (error) {
      return { ...result, ok: false, delivered: result.delivered === true ? true : null, verified: false, outcome: 'outcome_unknown', error_code: 'outcome_unknown',
        cause_code: error instanceof ExperimentalError ? error.code : 'session_changed', error: error instanceof Error ? error.message : String(error), verification_scope: [], readback: {} };
    }
  } catch (error) {
    const code = error instanceof ExperimentalError ? error.code : error instanceof Error && /permission denied/i.test(error.message) ? 'permission_denied' : 'outcome_unknown';
    if (selectionPending) stages.push({ phase: 'select_tracks', effect: 'navigation', status: 'uncertain' });
    return { ok: false, experimental: true, delivered: selectionPending ? null : false, verified: false,
      outcome: selectionPending ? 'outcome_unknown' : 'not_sent', error_code: selectionPending ? 'outcome_unknown' : code,
      ...(selectionPending ? { cause_code: code } : {}), error: error instanceof Error ? error.message : String(error),
      verification_scope: [], readback: {}, stages, foreground_effect: false };
  } finally {
    if (settlement) void settlement.then(release, release); else if (!selectionRetainsLock) await release();
  }
}
