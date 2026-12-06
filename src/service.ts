import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { normalizeTaskStatus, PtslCommandError, ptslReadRejection, type PtslGateway, type PtslResult } from './ptsl.js';
import { COMMANDS, type CommandEffect } from './commands.js';
import type { CatalogCommand, PtslCatalog } from './catalog.js';
import { assertCatalogCommandAllowed as assertCommandAllowedByPolicy, commandPolicy as basePolicy, type CommandPolicy, type Permission } from './policy.js';
import { SecurityState } from './security.js';
import type { SessionSnapshots } from './lib/session-snapshots.js';
import { frameRate, noAudioPull, parseTimecode, sampleRate, samplesToTimecode } from './lib/timecode.js';
import { TrackTools } from './tools/track-tools.js';
import { SettingsTools, settingsToolNames } from './tools/settings-tools.js';
import { EditTools, explicit } from './tools/edit-tools.js';
import { CAPABILITY_FAMILIES, getCapabilityForCommand } from './ptsl/capabilities.js';
import { systemHost, type HostProbe } from './lib/host-probe.js';
import { uiToolNames, type UiTools } from './ui/ui-tools.js';
import { huiToolNames, type HuiTools } from './ui/hui-tools.js';
import { MarkerTools, type MarkerContext } from './tools/marker-tools.js';
import { WorkflowTools, type WorkflowContext } from './tools/workflow-tools.js';
import { InspectionTools, fieldList, pickField, type InspectionContext } from './tools/inspection-tools.js';
import { PlaylistError, readPlaylistPage, type PlaylistCommand, type PlaylistTool } from './tools/playlist-tools.js';
import { TrackStateTools, trackState, type TrackStateContext } from './tools/track-state-tools.js';
import { samePath } from './lib/session-path.js';
import { experimentalFailure, experimentalToolDefinitions, experimentalToolNames } from './tools/experimental-contract.js';
import { createSignalPath, ExperimentalError } from './ptsl/experimental-ptsl.js';
import { runUiWorkflow } from './ui/ui-workflow-tools.js';
import { SessionChangeTracker } from './tools/change-tools.js';
import { encodeEventParams, findNativeAction, nativeActionToolNames, nativeInput, nativeOnlyTools, resolveNativeAction, type NativeAction, type NativeEventParams } from './ptsl/ptsl-native-actions.js';

export type { Permission } from './policy.js';
export type CatalogAccess = Pick<PtslCatalog, 'search' | 'describe' | 'describeType' | 'validateRequest' | 'getCommand'>;
export interface ServiceOptions {
  permissions?: Permission[]; expectedSessionPath?: string; catalog?: CatalogAccess; ui?: UiTools; hui?: HuiTools; host?: HostProbe;
  /** 安全档位；不给时按 GUARDED（全部检查都开）。 */
  security?: SecurityState;
  /** 界面动作自动重试之间的等待；测试里设 0。 */
  uiRetryDelayMs?: number;
  uiWorkflowLock?: () => Promise<() => Promise<void>>
  /** Delay between track-structure readback attempts; tests set 0. */
  uiStructureSettleMs?: number
  /** 写前快照：第一次写入每个已存盘版本前复制磁盘上的 .ptx。不给就不做（测试默认不做）。 */
  snapshots?: SessionSnapshots
}
type Row = Record<string, unknown>;
type CommandName = Parameters<PtslGateway['request']>[0];
interface Identity { name: string; path: string }
interface SessionTiming { timecode_rate: unknown; start_time: unknown; sample_rate: unknown }
type ListCommand = 'GetTrackList' | 'GetMemoryLocations' | 'GetClipList';
interface Page { rows: Row[]; complete: boolean; total: number | null }
const permissionFor: Record<string, Permission> = {
  set_timeline_selection: 'navigation', create_marker: 'markers', edit_marker: 'markers',
  delete_marker: 'markers', play: 'transport', stop: 'transport',
  rename_track: 'tracks',
  create_tracks: 'tracks', delete_tracks: 'tracks', set_track_outputs: 'routing', clear_track_outputs: 'routing',
  set_editor_settings: 'navigation', set_session_settings: 'session',
  select_tracks: 'navigation', set_timeline_range: 'navigation', rename_clip: 'editing', edit_timeline: 'editing', spot_clips: 'editing',
};
const STOP_READBACK_INTERVAL_MS = 100;
const STOP_READBACK_TIMEOUT_MS = 2500;
const timeTypes = {
  samples: 'TLType_Samples', ticks: 'TLType_Ticks', frames: 'TLType_Frames', min_secs: 'TLType_MinSecs',
  timecode: 'TLType_TimeCode', bars_beats: 'TLType_BarsBeats', feet_frames: 'TLType_FeetFrames', seconds: 'TLType_Seconds'
} as const;
// Pin read-only native IDs independently of the configured descriptor.
const playlistCommandIds: Record<PlaylistCommand, number> = { GetTrackPlaylists: 154 };
const tools = new Set(['get_session_info', 'get_track_list', 'get_timeline_clips', 'get_session_report', 'get_timeline_selection',
  'get_markers', 'get_transport_state', 'get_session_changes', 'get_clip_list', 'convert_time', 'get_task_status', 'set_track_state',
  'get_capabilities', 'get_track_outputs', 'get_signal_paths', 'set_track_properties', 'get_edit_selection',
  'get_track_playlists',
  ...nativeActionToolNames,
  'session_command', 'media_command', 'history_command', ...settingsToolNames,
  'list_commands', 'describe_command', 'execute_command', ...uiToolNames, ...huiToolNames, ...experimentalToolNames, ...Object.keys(permissionFor)]);
const rec = (v: unknown): Row => typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Row : {};
function str(v: unknown, label: string, allowEmpty = false): string {
  if (typeof v !== 'string' || (!allowEmpty && !v.trim()) || v.includes('\0')) throw new Error(`Invalid ${label}`);
  return v;
}
function int(v: unknown, fallback: number, min: number, max: number, label: string): number {
  const n = v === undefined ? fallback : v;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < min || n > max) throw new Error(`Invalid ${label}`);
  return n;
}
function matchesQuery(r: Row, query: string): boolean {
  return [r.name, r.comments, r.track_name, r.clip_full_name, r.clip_root_name, r.source_file, r.manufacturer].some(v => typeof v === 'string' && v.toLocaleLowerCase().includes(query));
}
const NO_PERMISSIONS: ReadonlySet<Permission> = new Set();
/** 不在 permissionFor 里、但同样要带工程路径的写工具。 */
const guardedTools = new Set(['set_track_state', 'set_track_properties', 'set_transport_modes', 'set_editor_settings', 'set_session_settings',
  'ui_invoke', 'ui_adjust', 'hui_set_fader', 'hui_write_fader_ramp', 'hui_strip_switch', 'hui_bank']);
/** 界面桥与界面流程里“发出之前就拒绝”的瞬时原因：等一下再来通常就过了。 */
const UI_TRANSIENT_CODES = new Set(['context_not_safe', 'context_changed', 'state_changed', 'selection_changed', 'target_changed', 'session_changed',
  'session_open_state_unknown', 'session_changed_or_unknown', 'automation_focus_changed', 'audio_suite_context_changed', 'edit_window_not_frontmost',
  'transport_surface_ambiguous', 'ui_busy']);
const UI_NOT_SENT_ERRORS = /dialog is open in Pro Tools|text field has keyboard focus|front document could not be identified/i;
function uiResultNotSent(result: Row): boolean {
  if (result.ok !== false || result.delivered !== false) return false;
  return [result.error_code, result.cause_code, result.error, result.reason].some(code => typeof code === 'string' && UI_TRANSIENT_CODES.has(code));
}
function same(a: Identity, b: Identity): boolean { return a.name.normalize('NFC') === b.name.normalize('NFC') && samePath(a.path, b.path); }
function validPath(v: unknown): string {
  if (v === undefined) throw new Error('Invalid expected_session_path: it is required; pass the exact path from get_session_info (security levels RELAXED and FULL fill it in for you)');
  const p = str(v, 'expected_session_path');
  if (!path.isAbsolute(p) || path.normalize(p) !== p || !p.toLowerCase().endsWith('.ptx')) throw new Error('Session path must be an exact absolute .ptx path');
  return p;
}

/** One queue per server: a request cannot interleave its guard, action and readback with another tool. */
export class ProToolsService {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly grantedPermissions: Set<Permission>;
  private readonly security: SecurityState;
  private readonly uiRetryDelayMs: number;
  private readonly configuredPath?: string;
  private readonly catalog?: CatalogAccess;
  private readonly ui?: UiTools;
  private readonly hui?: HuiTools;
  private warnings: unknown[] = [];
  private preflightSignal?: AbortSignal;
  private lastIdentity?: Identity;
  private pendingWrite?: { command: string; taskId?: string; openPath?: string };
  private pendingSelectionRelease?: () => Promise<void>;
  private uiWorkflowPending = false;
  private readonly changes = new SessionChangeTracker();
  private readonly host: HostProbe;
  private readonly uiWorkflowLock?: () => Promise<() => Promise<void>>;
  private readonly uiStructureSettleMs?: number;
  private readonly snapshots?: SessionSnapshots;

  constructor(private readonly gateway: PtslGateway, options: ServiceOptions = {}) {
    this.grantedPermissions = new Set(options.permissions ?? []);
    this.security = options.security ?? new SecurityState();
    this.uiRetryDelayMs = options.uiRetryDelayMs ?? 800;
    this.ui = options.ui;
    this.hui = options.hui;
    this.configuredPath = options.expectedSessionPath === undefined ? undefined : validPath(options.expectedSessionPath);
    this.uiWorkflowLock = options.uiWorkflowLock;
    this.uiStructureSettleMs = options.uiStructureSettleMs;
    this.snapshots = options.snapshots;
    this.catalog = options.catalog;
    this.host = options.host ?? systemHost;
  }

  execute(toolName: string, args: Row = {}, signal?: AbortSignal): Promise<Row> {
    const result = this.queue.then(async () => {
      signal?.throwIfAborted();
      this.preflightSignal = signal;
      this.lastIdentity = undefined;
      try { return await this.run(toolName, await this.withSessionPath(toolName, args)); }
      catch (error) {
        // A caller holding a stale path can correct it from the failure itself, without another read.
        const seen = this.lastIdentity as Identity | undefined;
        if (error instanceof Error && seen) Object.assign(error, { currentSession: { name: seen.name, path: seen.path } });
        const opening = this.pendingWrite?.openPath;
        if (error instanceof Error && opening && /deadline exceeded/.test(error.message)) {
          error.message += ` Pro Tools is probably still opening ${opening} (or waiting on a dialog); PTSL does not answer until it finishes. Call get_session_info again later.`;
        }
        throw error;
      } finally { this.preflightSignal = undefined; }
    });
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** READONLY 档位下没有任何写权限；其余档位用配置里启用的权限类别。 */
  private get permissions(): ReadonlySet<Permission> {
    return this.security.profile.writes ? this.grantedPermissions : NO_PERMISSIONS;
  }

  /** FULL 档位把被策略禁止的命令交给主机裁决（连接内部命令除外）。 */
  private assertCommandAllowed(name: string, id?: number): void {
    assertCommandAllowedByPolicy(name, id, this.security.profile.unlockBlockedCommands);
  }

  private policyFor(name: string): CommandPolicy {
    const policy = basePolicy(name);
    return policy.permission === 'blocked' && this.security.profile.unlockBlockedCommands
      ? { ...policy, permission: 'advanced', reason: `${policy.reason} Passed to the host because the security level is FULL.` } : policy;
  }

  /** RELAXED 及以上：写调用没带 expected_session_path 时按当前打开的工程补上（没有工程时补 null）。 */
  private async withSessionPath(toolName: string, args: Row): Promise<Row> {
    if (args.expected_session_path !== undefined || !this.security.profile.autoSessionPath || !this.takesSessionGuard(toolName, args)) return args;
    this.warnings = [];
    const current = await this.identityOrNone();
    if (current) return { ...args, expected_session_path: current.path };
    // 没有工程时只有“新建/打开工程”接受 null；其他工具保持缺省，由各自的检查报出“没有打开的工程”。
    return ['session_command', 'execute_command'].includes(toolName) ? { ...args, expected_session_path: null } : args;
  }

  private takesSessionGuard(toolName: string, args: Row): boolean {
    if (experimentalToolNames.includes(toolName) || ['session_command', 'media_command', 'history_command'].includes(toolName)) return true;
    if (toolName === 'execute_command') return typeof args.command === 'string' && basePolicy(args.command).permission !== 'read';
    try { const native = resolveNativeAction(toolName, args); if (native) return native.write; } catch { return false; }
    return toolName in permissionFor || guardedTools.has(toolName);
  }

  /**
   * 界面动作在发出之前就被拒（失焦、菜单没收起、用户动了鼠标、另一个流程占着界面锁）时，按档位自动重试。
   * 只在确认什么都没发出时重试；已发出或结果未知的动作从不重放。
   */
  private async retryUi(run: () => Promise<Row>): Promise<Row> {
    for (let attempt = 0; ; attempt += 1) {
      let result: Row | undefined, failure: unknown;
      try { result = await run(); } catch (error) { failure = error; }
      const transient = result ? uiResultNotSent(result) : failure instanceof Error && UI_NOT_SENT_ERRORS.test(failure.message);
      if (!transient || attempt >= this.security.profile.uiRetries) {
        if (!result) throw failure;
        return attempt ? { ...result, auto_retries: attempt } : result;
      }
      if (this.uiRetryDelayMs) await new Promise(resolve => setTimeout(resolve, this.uiRetryDelayMs));
    }
  }

  // Once the host receives the first write, finish its readback and any required cleanup.
  private beginWrite(): void {
    this.preflightSignal?.throwIfAborted();
    this.preflightSignal = undefined;
    this.preWriteSnapshot();
  }

  /** 写入前把当前工程已存盘的 .ptx 复制一份（同一存盘版本只复制一次）。失败只记警告，不拦写入。 */
  private preWriteSnapshot(): void {
    const source = this.lastIdentity?.path;
    if (!this.snapshots || !source || !this.security.profile.writes) return;
    const outcome = this.snapshots.take(source);
    if (outcome.taken) {
      this.warnings.push({ code: 'PRE_WRITE_SNAPSHOT', message: 'Before this write the server copied the session file as last saved (unsaved changes are not in it). Compare or restore with compare_session_files / inspect_session_file.', snapshot: outcome.snapshot });
    } else if ('error' in outcome) {
      this.warnings.push({ code: 'PRE_WRITE_SNAPSHOT_FAILED', message: `No pre-write snapshot was taken: ${outcome.error}. The write went ahead; save a version yourself if this change matters.` });
    }
  }

  private async request(command: CommandName, body: Row = {}): Promise<Row> {
    const write = COMMANDS[command].effect !== 'read';
    this.preflightSignal?.throwIfAborted();
    if (write) { this.assertNoPendingWrite(); this.beginWrite(); }
    try {
      const result: PtslResult = await this.gateway.request(command, body);
      this.warnings.push(...result.warnings);
      return result.body;
    } catch (error) {
      this.rememberPendingWrite(error, write, command);
      throw error;
    }
  }

  private rememberPendingWrite(error: unknown, write: boolean, command: string): void {
    if (!write) return;
    if (!(error instanceof PtslCommandError)) {
      if (error instanceof Error && /deadline exceeded/i.test(error.message)) this.pendingWrite = { command };
      return;
    }
    if (error.command.replace(/^CId_/, '') !== command.replace(/^CId_/, '')) return;
    // Preserve task handles even for malformed or otherwise ambiguous responses.
    const status = normalizeTaskStatus(error.header.status);
    if (error.outcome !== 'failed' || status !== undefined && [0, 1, 2, 5].includes(status)) {
      this.pendingWrite = { command: error.command, taskId: error.taskId };
    }
  }

  private assertNoPendingWrite(): void {
    if (this.uiWorkflowPending) throw new Error('Mutations blocked: a native UI workflow is still running after its caller stopped waiting. Do not replay it.');
    if (!this.pendingWrite) return;
    const { command, taskId, openPath } = this.pendingWrite;
    if (!this.security.profile.blockOnUnsettledWrite) {
      this.pendingWrite = undefined;
      this.warnings.push({ code: 'UNSETTLED_WRITE_IGNORED', message: `The outcome of ${command} was never settled${taskId ? ` (task_id ${taskId})` : ''}; security level FULL lets later writes proceed. Check the affected state.` });
      return;
    }
    if (openPath) throw new Error(`Mutations blocked: Pro Tools may still be opening ${openPath}. Call get_session_info; it lifts this block once that session is open or the open has clearly ended. Do not send open again.`);
    throw new Error(`Mutations blocked: the outcome of ${command} is not settled. ${taskId ? `Query task_id ${taskId} with get_task_status; do not resubmit the original command.` : `No task_id was returned. Inspect Pro Tools; this process remains blocked until restart.${this.pendingSelectionRelease ? ' The UI lock must also be recovered manually after confirming Pro Tools is idle.' : ''}`}`);
  }

  private async identity(): Promise<Identity> {
    const name = str((await this.request('GetSessionName')).session_name, 'open session name');
    const response = await this.request('GetSessionPath');
    const p = rec(response.session_path).path ?? response.session_path;
    this.lastIdentity = { name, path: validPath(p) };
    return { ...this.lastIdentity };
  }

  private async assertIdentity(expected: Identity): Promise<void> {
    const current = await this.identity();
    if (!same(expected, current)) throw new Error('Session changed during the operation; discard this result and inspect the current session');
  }

  private async run(toolName: string, args: Row): Promise<Row> {
    if (!tools.has(toolName)) throw new Error(`Unknown tool: ${toolName}`);
    this.warnings = [];
    if (experimentalToolNames.includes(toolName)) return this.runExperimental(toolName, args);
    const nativeAction = resolveNativeAction(toolName, args);
    if (nativeAction) return this.runNativeAction(nativeAction, args);
    if (nativeOnlyTools.has(toolName)) throw new Error(`Missing or unsupported action for ${toolName}`);
    if (toolName === 'list_commands' || toolName === 'describe_command') return this.discover(toolName, args);
    if (toolName === 'execute_command') return this.executeCommand(args);
    if (['session_command', 'media_command', 'history_command'].includes(toolName)) return new WorkflowTools(this.workflowContext()).workflow(toolName, args);
    if (toolName === 'get_capabilities') {
      const query = args.query === undefined ? '' : str(args.query, 'query', true).toLowerCase();
      const families = CAPABILITY_FAMILIES.filter(f => JSON.stringify(f).toLowerCase().includes(query));
      return {
        families: families.map(f => ({ ...f, commands: [...f.reads, ...f.writes, ...f.deletes].map(getCapabilityForCommand) })),
        note: 'Read functions remain read-only. Related write/delete commands are distinct operations; metadata never grants host entitlement.'
      };
    }
    if (toolName === 'get_task_status') return this.getTaskStatus(args);
    if (toolName === 'get_track_playlists') return this.playlistPage(toolName, args);
    const ui = (uiToolNames as readonly string[]).includes(toolName) ? this.requireUi() : undefined;
    // UI state and the permission prompt do not depend on PTSL or an open session.
    if (ui && (toolName === 'ui_get_state' || toolName === 'ui_request_permission')) return { ...await ui.execute(toolName, args, this.uiContext()), warnings: this.warnings };
    const hui = (huiToolNames as readonly string[]).includes(toolName) ? this.requireHui() : undefined;
    if (hui && toolName === 'hui_get_state') return { ...await hui.execute(toolName, args, this.uiContext()), warnings: this.warnings };
    const permission = ui ? ui.permissionFor(toolName, args) : hui ? hui.permissionFor(toolName, args)
      : toolName === 'set_track_state' ? trackState(args.state).permission
        : toolName === 'set_track_properties' ? args.height !== undefined ? 'navigation' : 'tracks'
          : toolName === 'set_transport_modes' ? args.setting === 'record_mode' ? 'recording' : 'transport' : permissionFor[toolName];
    if (permission && !this.permissions.has(permission)) throw new Error(`Permission denied: ${permission}; server is read-only unless explicitly enabled`);
    if (args.activate_temporarily === true && !this.permissions.has('tracks')) throw new Error('Permission denied: tracks; activate_temporarily toggles the track active state');
    if (permission) this.assertNoPendingWrite();
    const expected = permission ? validPath(args.expected_session_path) : undefined;
    if (expected && this.configuredPath && !samePath(expected, this.configuredPath)) throw new Error('Expected session does not match the server session restriction');
    let openReport: Row | undefined;
    let initialSession: Identity | undefined;
    if (toolName === 'get_session_info') {
      // With no session open this is still a valid answer (session: null), not an error.
      const current = await this.identityOrNone();
      openReport = await new WorkflowTools(this.workflowContext()).settlePendingOpen(current);
      if (current === null) {
        return {
          session: null, ptsl: await this.request('GetPTSLVersion'), host: await this.request('HostReadyCheck'), permissions: [...this.permissions], security: this.securityNote(),
          ...(openReport ? { pending_open: openReport } : {}), note: 'No session is open in Pro Tools.', warnings: this.warnings
        };
      }
      initialSession = this.lastIdentity = current;
    }
    const session = initialSession ?? await this.identity();
    if (expected && !samePath(session.path, expected)) throw new Error('Expected session does not match the currently open session');
    let result: Row;
    const context = {
      request: async (command: string, params: Row = {}) => {
        if (this.policyFor(command).permission !== 'read') await this.assertIdentity(session);
        return this.requestNative(command, params);
      },
      tracks: () => this.trackSnapshot(),
      clips: async () => { const p = await this.collect('GetClipList', 'clip_list'); if (!p.complete) throw new Error('Complete clip list required'); return p.rows; },
      assertIdentity: () => this.assertIdentity(session), requireStopped: () => this.requireStopped(),
    };
    if (this.groupSensitive(toolName, args)) await this.mixGroupPreflight(toolName, args);
    switch (toolName) {
      case 'ui_invoke': case 'ui_adjust': result = await this.retryUi(() => ui!.execute(toolName, args, this.uiContext(session))); break;
      case 'hui_set_fader': case 'hui_write_fader_ramp': case 'hui_strip_switch': case 'hui_bank': result = await hui!.execute(toolName, args, this.uiContext(session)); break;
      case 'create_tracks': case 'delete_tracks': case 'set_track_properties': case 'get_track_outputs': case 'set_track_outputs': case 'clear_track_outputs': case 'get_signal_paths':
        result = await new TrackTools(context).execute(toolName, args); break;
      case 'get_editor_settings': case 'set_editor_settings': case 'get_session_settings': case 'set_session_settings': case 'get_transport_modes': case 'set_transport_modes':
        result = await new SettingsTools(context).execute(toolName, args); break;
      case 'get_edit_selection': {
        const time = await this.timeBase();
        result = await new EditTools(context).execute(toolName, args);
        result = { ...result, in_timecode: time.timecode(result.in_sample), out_timecode: time.timecode(result.out_sample), ...(time.note ? { timecode_note: time.note } : {}) };
        break;
      }
      case 'select_tracks': case 'set_timeline_range': case 'rename_clip': case 'edit_timeline': case 'spot_clips':
        result = await new EditTools(context).execute(toolName, args); break;
      case 'get_session_info': {
        const timing = await this.sessionTiming();
        result = {
          ptsl: await this.request('GetPTSLVersion'), host: await this.request('HostReadyCheck'),
          ...timing,
          length: (await this.request('GetSessionLength')).session_length,
          permissions: [...this.permissions], security: this.securityNote(), ...(openReport ? { pending_open: openReport } : {}),
          ...(args.context === false ? {} : { context: await this.sessionContext(timing) })
        };
        break;
      }
      case 'get_track_list': result = await this.listPage('GetTrackList', 'track_list', args, 'tracks'); break;
      case 'get_clip_list': result = { ...await this.listPage('GetClipList', 'clip_list', args, 'clips'), scope: 'session clip list, including unused clips; not timeline placement' }; break;
      case 'convert_time': result = await this.convertTime(args); break;
      case 'set_track_state': result = await new TrackStateTools(this.trackStateContext(session)).setTrackState(args); break;
      case 'rename_track': result = await new TrackStateTools(this.trackStateContext(session)).renameTrack(args); break;
      case 'get_markers': {
        const time = await this.timeBase();
        result = {
          ...await this.listPage('GetMemoryLocations', 'memory_locations', args, 'markers',
            row => ({ ...row, start_timecode: time.timecode(row.start_time), end_timecode: time.timecode(row.end_time) })),
          time_unit: 'samples_from_session_start', ...(time.note ? { timecode_note: time.note } : {})
        };
        break;
      }
      case 'get_timeline_clips': result = await new InspectionTools(this.inspectionContext(session)).timelineClips(args); break;
      case 'get_session_report': result = await new InspectionTools(this.inspectionContext(session)).sessionReport(args); break;
      case 'get_timeline_selection': {
        const samples = await this.selection('TLType_Samples');
        result = {
          selection: await this.selection(), time_unit: 'timecode',
          samples: {
            in_sample: samples.in_time, out_sample: samples.out_time, play_start_sample: samples.play_start_marker_time,
            pre_roll_start_sample: samples.pre_roll_start_time, post_roll_stop_sample: samples.post_roll_stop_time
          }
        };
        break;
      }
      case 'get_transport_state': result = await this.transport(); break;
      case 'get_session_changes': {
        const complete = async (command: ListCommand, key: string): Promise<Row[]> => {
          const page = await this.collect(command, key);
          if (!page.complete) throw new Error('The list is too large to read completely; changes cannot be tracked reliably');
          return page.rows;
        };
        result = await this.changes.run(args, session.path, {
          transport: () => this.transport(), selection: () => this.selection('TLType_Samples'),
          list: kind => kind === 'tracks' ? complete('GetTrackList', 'track_list') : kind === 'markers' ? complete('GetMemoryLocations', 'memory_locations') : complete('GetClipList', 'clip_list'),
          timeline: async () => (await new InspectionTools(this.inspectionContext(session)).sessionText(false)).clips,
          now: () => new Date(),
        });
        break;
      }
      case 'set_timeline_selection': {
        const bySample = args.start_sample !== undefined || args.end_sample !== undefined, byTimecode = args.start_time !== undefined || args.end_time !== undefined;
        if (bySample === byTimecode || (bySample ? args.start_sample === undefined : args.start_time === undefined)) {
          throw new Error('Give either start_time (with optional end_time) in timecode, or start_sample (with optional end_sample) in samples');
        }
        // The sample form is the exact-range writer: it keeps roll settings and needs stopped transport.
        result = bySample
          ? { ...await new EditTools(context).execute('set_timeline_range', { start_sample: args.start_sample, end_sample: args.end_sample ?? args.start_sample }), time_unit: 'samples_from_session_start' }
          : await this.setSelection(session, args);
        break;
      }
      case 'play': case 'stop': result = await this.setTransport(session, toolName === 'play'); break;
      case 'create_marker': case 'edit_marker': case 'delete_marker': result = await new MarkerTools(this.markerContext(session)).execute(toolName, args); break;
      default: throw new Error('Unreachable tool');
    }
    await this.assertIdentity(session);
    return { session, ...result, warnings: this.warnings };
  }

  private async runNativeAction(route: NativeAction, args: Row): Promise<Row> {
    const command = route.command;
    this.assertCommandAllowed(command, route.id);
    const policy = this.policyFor(command);
    if (policy.permission === 'blocked' || policy.unclassified) throw new Error(policy.reason);
    const { params } = nativeInput(route).parse(args);
    const poll = command === 'PollEvents';
    const send = this.gateway.requestKnownCommand;
    const stream = this.gateway.requestKnownCommandStream;
    if (poll ? !stream : !send) throw new Error(`PTSL ${poll ? 'server-streaming' : 'native'} transport unavailable`);
    let expected: string | undefined;
    if (policy.permission !== 'read') {
      if (!this.permissions.has(policy.permission)) throw new Error(`Permission denied: ${policy.permission}; ${policy.reason}`);
      if (!poll) this.assertNoPendingWrite();
      expected = validPath(args.expected_session_path);
      if (this.configuredPath && !samePath(expected, this.configuredPath)) throw new Error('Expected session does not match the server session restriction');
    }
    const session = await this.identity();
    if (expected && !samePath(session.path, expected)) throw new Error('Expected session does not match the currently open session');
    const transport = route.tool === 'transport_command';
    let beforeTransport: Row | undefined;
    if (transport) beforeTransport = await this.transport();
    if (route.write && !transport && route.tool !== 'event_command') await this.requireStopped();
    const editTools = new EditTools({
      request: (name, body) => this.requestNative(name, body), tracks: () => this.trackSnapshot(),
      clips: async () => (await this.collect('GetClipList', 'clip_list')).rows,
      assertIdentity: () => this.assertIdentity(session), requireStopped: () => this.requireStopped()
    });
    if (route.selection) await editTools.assertExpectedNativeSelection(rec(args.expected_selection));
    if (command === 'SelectAllClipsOnTrack') {
      const tracks = await this.trackSnapshot();
      const matches = tracks.filter(t => params.track_id !== undefined ? t.id === params.track_id : t.name === params.track_name);
      if (matches.length !== 1) throw new Error('Expected one uniquely matching track; no selection command sent');
    }
    if (route.write) await this.assertIdentity(session);
    if (beforeTransport) {
      const checked = await this.transport();
      if (!isDeepStrictEqual(beforeTransport, checked)) throw new Error('Transport changed during preflight; no command sent');
      const scrubbing = command === 'ContinueScrub' || command === 'EndScrub';
      const mayBeArmed = command === 'ToggleRecordEnable' || command === 'RecordHalfSpeed';
      if (this.security.profile.requireStoppedTransport && (checked.state !== (scrubbing ? 'TState_TransportScrub' : 'TState_TransportStopped') || checked.record_armed && !mayBeArmed)) {
        throw new Error(scrubbing ? 'Continue/end scrub requires an unarmed transport already in scrub' : 'This action requires a stopped transport in a compatible record-arm state');
      }
    }
    this.preflightSignal?.throwIfAborted();
    if (route.write && !poll) this.beginWrite();
    let response: PtslResult;
    const request = { id: route.id, name: command, effect: policy.permission };
    const pollTimeoutMs = poll && typeof params.timeout_ms === 'number' ? params.timeout_ms : undefined;
    const nativeParams = command === 'SubscribeToEvents' || command === 'UnsubscribeFromEvents'
      ? encodeEventParams(params as NativeEventParams) : params;
    try {
      if (poll) response = await stream!.call(this.gateway, request, {}, {
        ...(pollTimeoutMs === undefined ? {} : { timeoutMs: pollTimeoutMs }), signal: this.preflightSignal,
      });
      else response = await send!.call(this.gateway, request, nativeParams);
    } catch (error) {
      this.rememberPendingWrite(error, route.write && !poll, command);
      if (command === 'ShowRendererWindow' && error instanceof Error && /deadline exceeded/i.test(error.message)) {
        error.message += ' On Pro Tools 26.11.1, when no external Renderer is connected, this command opens a modal I/O Setup window on the Renderer page and blocks PTSL until it is dismissed. If that window is open, click Cancel (not Esc); do not retry this command or send further PTSL requests until it closes. The result is unknown. Query any returned task_id; without one, the service keeps its pending-write lock until the MCP service is restarted.';
      }
      throw error;
    }
    this.warnings.push(...response.warnings);
    let evidence: Row | undefined;
    let verified = false;
    try {
      switch (route.readback) {
        case 'selection':
          evidence = await editTools.execute('get_edit_selection', {});
          break;
        case 'timeline':
          evidence = await this.selection('TLType_Samples');
          break;
        case 'transport': {
          let matches: ((state: Row) => boolean) | undefined;
          switch (command) {
            case 'ToggleRecordEnable': matches = state => state.record_armed === !beforeTransport!.record_armed; break;
            case 'PlayHalfSpeed': matches = state => state.state === 'TState_TransportPlayingHalfSpeed' && state.record_armed === false; break;
            case 'RecordHalfSpeed': matches = state => state.state === 'TState_TransportRecordingHalfSpeed'; break;
            case 'BeginScrub': matches = state => state.state === 'TState_TransportScrub' && state.record_armed === false; break;
            case 'EndScrub': matches = state => state.state === 'TState_TransportStopped'; break;
          }
          if (matches) {
            const readback = await this.waitForTransportReadback(matches);
            evidence = readback.transport;
            verified = readback.confirmed;
            if (!verified) this.warnings.push({
              code: 'TRANSPORT_READBACK_UNCONFIRMED',
              message: `${command} was sent, but its target transport state was unconfirmed after ${STOP_READBACK_TIMEOUT_MS} ms; inspect Pro Tools and do not resend.`
            });
          } else evidence = await this.transport();
          // A scrub-state snapshot cannot show that the requested velocity took effect.
          if (command === 'ContinueScrub') verified = false;
          break;
        }
        case 'marker_mode': {
          const result = await send!.call(this.gateway, { id: 98, name: 'GetMemoryLocationsManageMode', effect: 'read' });
          this.warnings.push(...result.warnings);
          evidence = result.body;
          verified = evidence.enabled === params.enabled;
          break;
        }
        case 'markers': {
          const page = await this.collect('GetMemoryLocations', 'memory_locations');
          evidence = { count: page.rows.length, complete: page.complete };
          verified = page.complete && page.rows.length === 0;
          break;
        }
        case 'clips': {
          const ids = new Set((Array.isArray(response.body.clip_list) ? response.body.clip_list : [])
            .flatMap(row => { const ids = rec(row).clip_ids; return Array.isArray(ids) ? ids : []; }));
          const page = await this.collect('GetClipList', 'clip_list');
          const clips = page.rows.filter(row => ids.has(row.clip_id) || row.clip_full_name === params.new_name || row.clip_root_name === params.new_name);
          evidence = { clips, complete: page.complete };
          verified = command === 'CreateAudioClips' && page.complete && ids.size > 0 && clips.length === ids.size;
          break;
        }
        case 'routing':
          evidence = await new TrackTools({
            request: (name, body) => this.requestNative(name, body),
            tracks: () => this.trackSnapshot(), assertIdentity: () => this.assertIdentity(session), requireStopped: () => this.requireStopped()
          })
            .execute('get_signal_paths', {});
          break;
      }
    } catch (error) {
      this.warnings.push({ code: 'NATIVE_READBACK_FAILED', message: error instanceof Error ? error.message : String(error) });
    }
    await this.assertIdentity(session);
    const timedOutPoll = poll && response.body.timed_out === true;
    return {
      session, command: { id: route.id, name: command }, action: route.action, response: { header: response.header, body: response.body },
      ...(poll ? {
        event: response.body.event ?? null,
        ...(timedOutPoll ? { events: response.body.events, timed_out: true, timeout_source: 'client_deadline', waited_ms: response.body.waited_ms } : {})
      } : {}),
      ...(evidence ? { readback: evidence } : {}), verified, warnings: this.warnings, verification_scope: verified ? route.readback
        : route.readback === 'transport' && evidence && command !== 'ContinueScrub' ? 'transport state was unconfirmed after the command was sent; do not resend'
          : evidence ? `${route.readback} snapshot only, not verification of the complete effect` : 'native response only'
    };
  }

  private async runExperimental(toolName: string, args: Row): Promise<Row> {
    const definition = experimentalToolDefinitions.find(value => value.name === toolName)!;
    const parsed = definition.schema.safeParse(args);
    const isUi = toolName.startsWith('ui_');
    const extra = isUi ? { stages: [], foreground_effect: false }
      : { command: 'CreateSignalPath', command_id: 146, host_accepted: null, raw_host_response: null, signalpath_info: null };
    if (!parsed.success) return experimentalFailure('invalid_request', 'Invalid experimental tool arguments.', extra);
    const permissions: Permission[] = toolName === 'ui_plugin_experimental' ? ['mix']
      : toolName === 'ui_clip_gain_experimental' ? ['editing', 'navigation']
        : toolName === 'ui_track_structure_experimental' ? ['tracks', 'navigation']
          : toolName === 'ui_atmos_object_experimental' ? ['routing', 'navigation'] : ['routing'];
    if (toolName === 'ui_track_structure_experimental' && args.folder_type === 'routing' && args.assign_tracks_to_folder === true) permissions.push('routing');
    try {
      for (const permission of permissions) {
        if (!this.permissions.has(permission)) throw new ExperimentalError('permission_denied', `Permission denied: ${permission}.`);
      }
      try { this.assertNoPendingWrite(); } catch { throw new ExperimentalError('pending_write', 'A previous write is still pending; do not resubmit it.'); }
      let expected: string;
      try { expected = validPath(args.expected_session_path); } catch { throw new ExperimentalError('invalid_request', 'An exact absolute .ptx session path is required.'); }
      if (this.configuredPath && this.configuredPath !== expected) throw new ExperimentalError('session_mismatch', 'The supplied path differs from the fixed session restriction.');
      const session = await this.identityOrNone();
      if (!session) throw new ExperimentalError('session_required', 'An open saved session is required.');
      this.lastIdentity = session;
      if (session.path !== expected) throw new ExperimentalError('session_mismatch', 'The supplied path does not exactly match the current session.');
      const assertSession = async () => {
        const current = await this.identityOrNone();
        if (!current || current.path !== session.path || current.name !== session.name) throw new ExperimentalError('session_changed', 'The session changed during the operation.');
      };
      const requireStopped = async () => {
        try { await this.requireStopped(); } catch { throw new ExperimentalError('stopped_unarmed_transport_required', 'The transport must be exactly stopped and unarmed.'); }
      };
      await assertSession(); await requireStopped();
      let result: Row;
      if (isUi) {
        const helper = this.ui;
        if (!helper) throw new ExperimentalError('ui_bridge_unavailable', 'The UI helper is not available.');
        result = await this.retryUi(() => runUiWorkflow(toolName, args, {
          ui: helper, tracks: () => this.trackSnapshot(), assertSession, transport: () => this.transport(),
          hasPermission: permission => this.permissions.has(permission),
          holdPending: settled => {
            this.uiWorkflowPending = true;
            void settled.then(() => { this.uiWorkflowPending = false; }, () => { this.uiWorkflowPending = false; });
          },
          acquireLock: this.uiWorkflowLock, structureSettleMs: this.uiStructureSettleMs,
          editSelection: () => this.requestNative('GetEditSelection', { location_type: 'TLType_Samples' }),
          trackOutputs: ids => this.requestNative('GetTrackMainOutputAssignments', { track_ids: ids }),
          beginWrite: () => this.beginWrite(),
          select: async (ids, onDispatch, retainLock) => {
            const signal = this.preflightSignal;
            try {
              return await new EditTools({
                request: async (name, body = {}) => {
                  if (name !== 'SelectTracksByName') return this.requestNative(name, body);
                  await assertSession(); await requireStopped();
                  const catalog = this.catalog;
                  if (!catalog || !this.gateway.requestKnownCommand) throw new ExperimentalError('catalog_unavailable', 'Validated selection requires the PTSL catalog.');
                  let command: CatalogCommand;
                  try { command = catalog.getCommand(name); } catch { throw new ExperimentalError('unsupported_command', 'The selection command is not available in the catalog.'); }
                  if (command.id !== 73 || command.name.replace(/^CId_/, '') !== name || command.requestType !== 'ptsl.SelectTracksByNameRequestBody') {
                    throw new ExperimentalError('catalog_unavailable', 'The selection command does not match the expected descriptor.');
                  }
                  const params = catalog.validateRequest(name, body);
                  this.assertNoPendingWrite(); this.beginWrite();
                  onDispatch();
                  try {
                    const response = await this.gateway.requestKnownCommand({ id: command.id, name: command.name, effect: 'navigation' }, params);
                    this.warnings.push(...response.warnings);
                    return response.body;
                  } catch (error) {
                    this.rememberPendingWrite(error, true, command.name);
                    if (this.pendingWrite) {
                      this.pendingSelectionRelease = retainLock();
                      if (error instanceof Error) {
                        const taskId = this.pendingWrite.taskId;
                        error.message += taskId ? ` UI lock retained; query task_id ${taskId} with get_task_status before any further writes.`
                          : ' No task_id was returned. Confirm Pro Tools is idle, then recover the retained /tmp/cw-pt-ui.lock manually and restart the service.';
                      }
                    }
                    throw error;
                  }
                },
                tracks: () => this.trackSnapshot(), clips: async () => [], assertIdentity: assertSession, requireStopped,
              }).execute('select_tracks', { track_ids: ids, mode: 'replace' });
            } finally { this.preflightSignal = signal; }
          },
        }));
      } else {
        if (!this.catalog || !this.gateway.requestKnownCommand) throw new ExperimentalError('catalog_unavailable', 'A matching PTSL catalog and transport are required.');
        const context = {
          catalog: this.catalog, tracks: () => this.trackSnapshot(), assertSession, requireStopped,
          read: (command: CatalogCommand, body: Row) => this.dispatchNative(command, body, 'read'),
          send: async (command: CatalogCommand, body: Row, permission: 'mix' | 'routing') => {
            this.assertCommandAllowed(command.name, command.id);
            this.assertNoPendingWrite(); this.beginWrite();
            try {
              const response = await this.gateway.requestKnownCommand!({ id: command.id, name: command.name, effect: permission }, body);
              this.warnings.push(...response.warnings);
              return response;
            } catch (error) {
              this.rememberPendingWrite(error, true, command.name);
              if (error instanceof PtslCommandError) this.warnings.push(...error.warnings);
              throw error;
            }
          },
        };
        result = await createSignalPath(args.params as Row, context);
      }
      return { ...result, warnings: this.warnings };
    } catch (error) {
      const code = error instanceof ExperimentalError ? error.code
        : error instanceof Error && /permission denied/i.test(error.message) ? 'permission_denied' : 'outcome_unknown';
      return experimentalFailure(code, error instanceof Error ? error.message : String(error), { ...extra, warnings: this.warnings });
    }
  }

  /** mute/solo 写入会被启用中的编组带到整组轨道（实机：<全部> 编组让一条轨的静音扩散到 76 条）。 */
  private groupSensitive(toolName: string, args: Row): boolean {
    if (toolName === 'set_track_state') return args.state === 'mute' || args.state === 'solo';
    if (toolName === 'hui_strip_switch') return args.switch === 'mute' || args.switch === 'solo';
    return false;
  }

  /**
   * 写 mute/solo 之前读编辑窗口的 Group List（EdGp，只读、不开菜单）。有生效中的编组就拒绝，什么都不发。
   * 实机（26.11.2）：编组行只在“启用且未挂起”时读作 active，挂起（⌘⇧G）或停用后都读作未启用，所以挂起后
   * 直接重调就会放行；groups_suspended:true 只是在列表仍显示启用时由调用方担保放行。读不到编组时（例如编辑窗口
   * 没开）照旧执行并给警告，写后对其他轨的读回比对仍会抓住扩散。
   */
  private async mixGroupPreflight(toolName: string, args: Row): Promise<void> {
    if (args.groups_suspended === true) {
      this.warnings.push({ code: 'MIX_GROUPS_ASSERTED_SUSPENDED', message: 'groups_suspended:true skipped the Group List check on the caller\'s word. It is not needed after suspending or deactivating groups: the list then reads no enabled group. Other tracks are still compared after the write; a spread is reported with the states to restore.' });
      return;
    }
    const groups = this.ui ? await this.ui.activeMixGroups() : { known: false, active: [] };
    if (!groups.known) {
      this.warnings.push({ code: 'MIX_GROUPS_UNKNOWN', message: `Enabled mix groups could not be read (${this.ui ? 'the Edit window Group List was not readable' : 'the UI helper is not installed'}). If a group containing this track is enabled, ${toolName === 'hui_strip_switch' ? 'the switch' : 'the change'} spreads to every member; other tracks are compared after the write.` });
      return;
    }
    if (!groups.active.length) return;
    const names = groups.active.map(g => g.all_group ? `${g.name} (ALL group: every track)` : g.name);
    throw new Error(`Refused before sending anything: ${groups.active.length} group(s) are enabled in the Edit window Group List: ${names.slice(0, 10).join(', ')}${names.length > 10 ? ' …' : ''}. With an enabled group that shares mute/solo, Pro Tools applies this ${args.state ?? args.switch} change to every member track, and it cannot be undone per track afterwards. Ask the user whether the change should follow the group. If it should apply to this track only, suspend groups in Pro Tools (Suspend All Groups in the Group List menu, ⌘⇧G; ui_invoke "track_suspend_groups" sends that shortcut) or deactivate those groups, then call again unchanged: a suspended or deactivated group no longer reads as enabled (ui_get_state active_mix_groups becomes empty), so the check passes by itself. Send ⌘⇧G again afterwards to bring the groups back. groups_suspended:true skips this check and is only for the case where the user has confirmed that no enabled group will carry the change while the list still shows one. The Group List does not show which tracks a group holds or whether it shares mute/solo, so this check is deliberately conservative.`);
  }

  private securityNote(): Row {
    const profile = this.security.profile;
    const latest = this.snapshots && this.lastIdentity ? this.snapshots.latest(this.lastIdentity.path) : undefined;
    return { level: profile.level, guidance: profile.guidance,
      ...(this.snapshots ? { pre_write_snapshots: { enabled: profile.writes, dir: this.snapshots.dir, latest: latest ?? null } } : { pre_write_snapshots: { enabled: false } }) };
  }

  private inspectionContext(session: Identity): InspectionContext {
    return {
      sessionName: session.name,
      request: (command, body) => this.request(command, body),
      collect: (command, key) => this.collect(command, key),
      timeBase: () => this.timeBase(),
      paginate: (page, args, key, decorate) => this.paginate(page, args, key, decorate),
    };
  }

  private requireUi(): UiTools {
    if (!this.ui) throw new Error('The UI helper is not available. Build it with native/build.sh in the protools-mcp folder (macOS only), then restart the client.');
    return this.ui;
  }

  private requireHui(): HuiTools {
    if (!this.hui) throw new Error('The virtual HUI helper is not available. Build it with native/build.sh in the protools-mcp folder (macOS only), then restart the client.');
    return this.hui;
  }

  private uiContext(session?: Identity): { beginWrite(): void; transport(): Promise<{ state: string; record_armed: boolean }>; assertIdentity(): Promise<void> } {
    return {
      beginWrite: () => this.beginWrite(), transport: async () => await this.transport() as { state: string; record_armed: boolean },
      assertIdentity: async () => { if (session) await this.assertIdentity(session); }
    };
  }

  private async playlistPage(tool: PlaylistTool, args: Row): Promise<Row> {
    const catalog = this.catalog;
    if (!catalog || !this.gateway.requestKnownCommand) {
      throw new PlaylistError('catalog_unavailable', 'Playlist reads require the validated PTSL catalog transport and a command catalog matching Pro Tools.');
    }
    const name: PlaylistCommand = 'GetTrackPlaylists';
    let command: CatalogCommand;
    try { command = catalog.getCommand(name); }
    catch (error) {
      throw new PlaylistError('unsupported_command', `The configured PTSL catalog does not define ${name}.`, name, error);
    }
    if (command.id !== playlistCommandIds[name] || command.name.replace(/^CId_/, '') !== name ||
      command.requestType !== `ptsl.${name}RequestBody` || this.policyFor(command.name).permission !== 'read') {
      throw new PlaylistError('catalog_unavailable', `The configured PTSL catalog does not match the verified read-only contract for ${name}.`, name);
    }
    const session = await this.identity();
    const assertSession = async () => {
      const current = await this.identityOrNone();
      if (!current || !same(session, current)) {
        throw new PlaylistError('session_changed', 'Session changed during the playlist read; discard the result and inspect the current session.', name);
      }
    };
    const result = await readPlaylistPage(tool, args, {
      tracks: () => this.trackSnapshot(),
      read: async (native, body) => {
        if (native !== name) throw new PlaylistError('catalog_unavailable', 'Unexpected PTSL playlist command.', native);
        let params: Row;
        try { params = catalog.validateRequest(name, body); }
        catch (error) {
          throw new PlaylistError('catalog_unavailable', `The configured PTSL catalog rejected the ${name} request shape.`, name, error);
        }
        await assertSession();
        this.preflightSignal?.throwIfAborted();
        try { return await this.dispatchNative(command, params, 'read'); }
        catch (error) {
          const rejection = ptslReadRejection(error, name);
          if (rejection === 'unsupported_command') {
            throw new PlaylistError(rejection, `This Pro Tools host does not support ${name}.`, name, error);
          }
          throw error;
        }
      },
    });
    await assertSession();
    return { session, ...result, warnings: this.warnings };
  }

  private requireCatalog(): CatalogAccess {
    if (!this.catalog) throw new Error('Full PTSL command catalog is unavailable; configure a matching SDK descriptor or proto before using command discovery or execution');
    return this.catalog;
  }

  private async requestNative(name: string, body: Row = {}): Promise<Row> {
    const catalog = this.requireCatalog(), command = catalog.getCommand(name), policy = this.policyFor(command.name);
    if (policy.permission === 'blocked') throw new Error(`Command ${command.name} is blocked: ${policy.reason}`);
    return this.dispatchNative(command, catalog.validateRequest(command.name, body), policy.permission);
  }

  private async dispatchNative(command: CatalogCommand, params: Row, effect: CommandEffect): Promise<Row> {
    this.assertCommandAllowed(command.name, command.id);
    if (effect !== 'read' && !this.permissions.has(effect)) throw new Error(`Permission denied: ${effect}`);
    const write = effect !== 'read';
    if (write) this.assertNoPendingWrite();
    if (!this.gateway.requestKnownCommand) throw new Error('Catalog command transport unavailable');
    if (write) this.beginWrite();
    try {
      const result = await this.gateway.requestKnownCommand({ id: command.id, name: command.name, effect }, params);
      this.warnings.push(...result.warnings); return result.body;
    } catch (error) { this.rememberPendingWrite(error, write, command.name); throw error; }
  }

  private workflowContext(): WorkflowContext {
    return {
      hasPermission: permission => this.permissions.has(permission),
      hasConfiguredPath: () => this.configuredPath !== undefined,
      assertNoPendingWrite: () => this.assertNoPendingWrite(),
      requireStopped: () => this.requireStopped(),
      requireCatalog: () => this.requireCatalog(),
      hasKnownCommandTransport: () => Boolean(this.gateway.requestKnownCommand),
      requestKnownCommand: (command, body, options) => {
        this.assertCommandAllowed(command.name, command.id);
        this.assertNoPendingWrite(); this.beginWrite();
        return this.gateway.requestKnownCommand!(command, body, options);
      },
      executeCommand: (args, timeoutMs) => this.executeCommand(args, timeoutMs),
      identityOrNone: () => this.identityOrNone(),
      rememberPendingWrite: (error, write, command) => this.rememberPendingWrite(error, write, command),
      setPendingOpen: openPath => { this.pendingWrite = { command: 'OpenSession', openPath, taskId: this.pendingWrite?.taskId }; },
      clearPendingWrite: () => { this.pendingWrite = undefined; },
      pendingOpenPath: () => this.pendingWrite?.openPath,
      pushWarnings: warnings => { this.warnings.push(...warnings); },
      getWarnings: () => this.warnings,
      host: this.host,
      dialogs: () => this.ui ? this.ui.dialogs() : Promise.resolve({ modal: null, titles: null }),
    };
  }

  private discover(tool: string, args: Row): Row {
    const catalog = this.requireCatalog();
    if (tool === 'list_commands') {
      if (args.detail !== undefined && args.detail !== 'compact' && args.detail !== 'full') throw new Error('detail must be "compact" or "full"');
      const full = args.detail === 'full';
      // Full rows are ~1 KB each (a 100-row page exceeded client output limits), so they page in 20s.
      const limit = Math.min(int(args.limit, full ? 10 : 25, 1, 100, 'limit'), full ? 20 : 100);
      const result = catalog.search(args.query === undefined ? '' : str(args.query, 'query', true), limit, int(args.offset, 0, 0, 1000000, 'offset'));
      const commands = result.commands.map(c => {
        const policy = this.policyFor(c.name);
        return full ? { ...c, policy, capability: getCapabilityForCommand(c.name) } : {
          name: c.name, permission: policy.permission,
          read_only: policy.permission === 'read', ...(policy.unclassified ? { unclassified: true } : {})
        };
      });
      return {
        ...result, commands, next_offset: result.offset + limit < result.total ? result.offset + limit : null, detail: full ? 'full' : 'compact',
        capability_status: 'schema_only', note: `Catalog entries describe API schemas; availability and behavior have not been verified for every command on this host.${full ? '' : ' Use describe_command, or detail:"full" (max 20 per page), for IDs, types and policy reasons.'}`
      };
    }
    const command = catalog.getCommand(str(args.command, 'command'));
    if (args.type_name !== undefined) {
      return {
        command: { id: command.id, name: command.name }, type_schema: catalog.describeType(str(args.type_name, 'type_name')),
        policy: this.policyFor(command.name), capability_status: 'schema_only'
      };
    }
    return {
      command_schema: catalog.describe(command.name, { depth: int(args.depth, 1, 0, 2, 'depth') }),
      policy: this.policyFor(command.name), capability: getCapabilityForCommand(command.name), capability_status: 'schema_only'
    };
  }

  private async executeCommand(args: Row, timeoutMs?: number): Promise<Row> {
    const catalog = this.requireCatalog();
    const name = str(args.command, 'command');
    this.assertCommandAllowed(name);
    const command = catalog.getCommand(name);
    this.assertCommandAllowed(command.name, command.id);
    const routed = findNativeAction(command.name, command.id) ?? findNativeAction(name);
    if (routed?.write) throw new Error(`Use ${routed.tool} action ${routed.action}; execute_command cannot bypass its preflight.`);
    const dedicated = command.id === 146 || command.name.replace(/^CId_/, '') === 'CreateSignalPath' ? 'create_signal_path_experimental' : undefined;
    if (dedicated) throw new ExperimentalError('dedicated_tool_required', `Use ${dedicated}; the generic command cannot bypass its safety checks.`);
    const policy = this.policyFor(command.name);
    // Already rejected by the hard-block check; this narrows the effect for the transport.
    if (policy.permission === 'blocked') throw new Error(policy.reason);
    if (args.params !== undefined && (args.params === null || typeof args.params !== 'object' || Array.isArray(args.params))) {
      throw new Error('params must be a JSON object');
    }
    const params = catalog.validateRequest(command.name, (args.params ?? {}) as Row);
    const write = policy.permission !== 'read';
    if (write && !this.permissions.has(policy.permission as Permission)) throw new Error(`Permission denied: ${policy.permission}; ${policy.reason}`);
    if (write) this.assertNoPendingWrite();
    const expectNoSession = args.expected_session_path === null;
    const canOpenWithoutSession = ['OpenSession', 'CreateSession'].includes(command.name);
    const isHostRead = ['HostReadyCheck', 'GetPTSLVersion'].includes(command.name) && policy.permission === 'read';
    if (expectNoSession && !isHostRead && !(write && canOpenWithoutSession)) {
      throw new Error('A null expected_session_path is supported only for OpenSession, CreateSession, HostReadyCheck and GetPTSLVersion');
    }
    if (expectNoSession && write && this.configuredPath) throw new Error('No-session writes are disabled by the server fixed session restriction');
    const expected = expectNoSession ? null : write || args.expected_session_path !== undefined ? validPath(args.expected_session_path) : undefined;
    if (write && expected && this.configuredPath && !samePath(expected, this.configuredPath)) throw new Error('Expected session does not match the server session restriction');
    if (!this.gateway.requestKnownCommand) throw new Error('This PTSL connection does not support validated catalog commands');
    // Explicit null is an assertion that no document is open, not a wildcard path.
    // Only session creation/opening and two session-independent host reads use this branch.
    const before = expectNoSession || isHostRead ? await this.identityOrNone() : await this.identity();
    if (expectNoSession && before !== null) throw new Error('expected_session_path:null requires no open session; a saved session is currently open');
    // Pro Tools saves the open session without asking when another one is opened over it.
    if (command.name === 'OpenSession' && before !== null) throw new Error('OpenSession over an open session makes Pro Tools save that session without asking. Use session_command open (it closes the current session first, saving only with save_current:true) or CloseSession first.');
    if (expected && (!before || !samePath(before.path, expected))) throw new Error('Expected session does not match the currently open session');
    if (before === null && !isHostRead && !(expectNoSession && write && canOpenWithoutSession)) throw new Error('This command requires an open saved session');
    const togglePlayState = command.name.replace(/^CId_/, '') === 'TogglePlayState';
    let transportBefore: Row | undefined;
    if (policy.unclassified) {
      await this.requireStopped();
      await this.assertIdentity(before!);
    } else if (policy.permission === 'transport') {
      transportBefore = await this.transport();
      const stopping = togglePlayState && transportBefore.state !== 'TState_TransportStopped';
      if (!stopping && this.security.profile.requireStoppedTransport && (transportBefore.record_armed || /record/i.test(String(transportBefore.state)))) {
        throw new Error('Transport is record-armed or recording; generic transport controls are blocked');
      }
      await this.assertIdentity(before!);
    }
    let response: PtslResult;
    if (write) this.beginWrite();
    try { response = await this.gateway.requestKnownCommand({ id: command.id, name: command.name, effect: policy.permission }, params, ...(timeoutMs === undefined ? [] : [{ timeoutMs }])); }
    catch (error) { this.rememberPendingWrite(error, write, command.name); throw error; }
    this.warnings.push(...response.warnings);
    const after = command.name === 'CloseSession' || isHostRead ? await this.identityOrNone() : await this.identity();
    const sameSession = before === null && after === null || before !== null && after !== null && same(before, after);
    if (togglePlayState && transportBefore && transportBefore.state !== 'TState_TransportStopped') {
      const readback = await this.waitForTransportReadback(state => state.state === 'TState_TransportStopped');
      const verificationNote = readback.confirmed
        ? 'TogglePlayState was sent as a stop and transport readback confirmed the stopped state.'
        : `TogglePlayState was sent, but transport state was unconfirmed after ${STOP_READBACK_TIMEOUT_MS} ms; inspect Pro Tools and do not resend.`;
      if (!readback.confirmed) this.warnings.push({ code: 'TRANSPORT_READBACK_UNCONFIRMED', message: verificationNote });
      return {
        command: { id: command.id, name: command.name }, policy, session_before: before, session_after: after,
        response: { header: response.header, body: response.body }, warnings: this.warnings,
        capability_status: 'executed', verified: readback.confirmed, verification_note: verificationNote, transport: readback.transport
      };
    }
    if (!policy.changesSession && !sameSession) throw new Error('Session changed during the operation; discard this result and inspect the current session');
    return {
      command: { id: command.id, name: command.name }, policy, session_before: before, session_after: after,
      response: { header: response.header, body: response.body }, warnings: this.warnings,
      capability_status: 'executed', verified: false,
      verification_note: 'PTSL reported completion. This generic command has no command-specific semantic readback; inspect its response and the affected Pro Tools state.'
    };
  }

  private async identityOrNone(): Promise<Identity | null> {
    try {
      const name = (await this.request('GetSessionName')).session_name;
      if (name === '') {
        if ((await this.request('HostReadyCheck')).is_host_ready === true) return null;
        throw new Error('No-session state could not be confirmed: host is not ready');
      }
      const body = await this.request('GetSessionPath');
      return { name: str(name, 'open session name'), path: validPath(rec(body.session_path).path ?? body.session_path) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const noOpenSession = /CEType_PT_NoOpen(?:ed)?(?:Session|Document)\b|\bno (?:currently )?open(?:ed)? (?:session|document)\b|\bno (?:session|document) (?:is )?open\b|\b(?:session|document) (?:is )?not open\b/i.test(message);
      if (noOpenSession && (await this.request('HostReadyCheck')).is_host_ready === true) return null;
      throw error;
    }
  }

  private async getTaskStatus(args: Row): Promise<Row> {
    const taskId = str(args.task_id, 'task_id');
    const body = await this.request('GetTaskStatus', { task_id: taskId });
    if (body.task_id !== undefined && body.task_id !== '' && body.task_id !== taskId) throw new Error('GetTaskStatus returned a different task_id; pending mutation remains blocked');
    const found = body.task_id === taskId;
    const status = found ? normalizeTaskStatus(body.status) : undefined;
    if (found && status === undefined) throw new Error('GetTaskStatus returned an unknown body status; pending mutation remains blocked');
    if (body.progress !== undefined && (typeof body.progress !== 'number' || !Number.isInteger(body.progress) || body.progress < 0 || body.progress > 100)) {
      throw new Error('GetTaskStatus returned invalid progress; pending mutation remains blocked');
    }
    const terminal = status === 3 || status === 4;
    const released = terminal && this.pendingWrite?.taskId === taskId;
    if (released) {
      await this.pendingSelectionRelease?.();
      this.pendingSelectionRelease = undefined;
      this.pendingWrite = undefined;
    }
    return {
      task_id: taskId, task_found: found, status: found ? body.status : null, status_code: status ?? null,
      progress: body.progress ?? null, terminal, completed: status === 3, pending_write_released: released,
      mutation_blocked: this.pendingWrite !== undefined, pending_write: this.pendingWrite ?? null,
      response: body, warnings: this.warnings, verified: false,
      verification_note: 'This is the host task status, not semantic verification of the original command. A missing or expired task does not prove completion; commands are never replayed automatically.'
    };
  }

  private async convertTime(args: Row): Promise<Row> {
    const from = str(args.from_type, 'from_type') as keyof typeof timeTypes;
    const to = str(args.to_type, 'to_type') as keyof typeof timeTypes;
    if (!Object.hasOwn(timeTypes, from) || !Object.hasOwn(timeTypes, to)) throw new Error('Unsupported timeline time type');
    const rate = from === 'timecode' || to === 'timecode' ? frameRate((await this.request('GetSessionTimeCodeRate')).current_setting) : undefined;
    const normalizeLocation = (value: unknown, type: keyof typeof timeTypes): string => {
      // JSON numbers are accepted only when exact. Do not round sample/tick values.
      if (typeof value === 'number') {
        if (type === 'seconds' ? !Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER : !Number.isSafeInteger(value)) throw new Error(`Unsafe numeric ${type} location returned by Pro Tools`);
        value = String(value);
      }
      let location = str(value, `${type} location`).trim();
      if (location.length > 256) throw new Error('Timeline location is too long');
      // The host pads ruler columns for display (for example "    1| 1| 000").
      // Normalize only this spacing; keep the untouched host body below.
      if (type === 'bars_beats') location = location.replace(/\s*\|\s*/g, '|');
      if (['samples', 'ticks', 'frames'].includes(type) && !/^-?\d+$/.test(location)) throw new Error(`Invalid integer ${type} location`);
      if (type === 'seconds' && (!/^-?\d+(?:\.\d+)?$/.test(location) || !Number.isFinite(Number(location)))) throw new Error('Invalid seconds location');
      if (type === 'timecode') {
        // Validate label ranges at the live session rate. Native conversion owns
        // the arithmetic; unsupported rates fail visibly instead of assuming 30.
        parseTimecode(location, rate!);
      }
      if (type === 'min_secs' && !/^-?\d+:[0-5]\d(?:\.\d+)?$/.test(location)) throw new Error('Invalid minutes/seconds location');
      if (type === 'bars_beats' && !/^-?\d+\|\d+\|\d+$/.test(location)) throw new Error('Invalid bars/beats location');
      if (type === 'feet_frames' && !/^-?\d+\+\d+(?:\.\d+)?$/.test(location)) throw new Error('Invalid feet/frames location');
      return location;
    };
    const location = normalizeLocation(str(args.location, 'location'), from);
    const response = await this.request('GetTimeAsType', { location: { location, time_type: timeTypes[from] }, time_type: timeTypes[to] });
    const converted = rec(response.converted_location);
    const enumNumber: Record<keyof typeof timeTypes, number> = { samples: 1, ticks: 2, frames: 3, min_secs: 4, timecode: 5, bars_beats: 6, feet_frames: 7, seconds: 8 };
    if (converted.time_type !== timeTypes[to] && converted.time_type !== enumNumber[to]) throw new Error('Native time conversion returned a missing or mismatched time unit');
    const output = normalizeLocation(converted.location, to);
    if (rate && frameRate((await this.request('GetSessionTimeCodeRate')).current_setting).name !== rate.name) throw new Error('Session timecode rate changed during conversion');
    return {
      input: { location, time_type: timeTypes[from] }, converted_location: { location: output, time_type: timeTypes[to] },
      normalized: output !== converted.location || converted.time_type !== timeTypes[to], native_response: response, verified: false,
      verification_note: 'Pro Tools performed the conversion. converted_location normalizes ruler padding and numeric representation; native_response preserves the original. Format and time unit were validated; arithmetic has not been independently verified.'
    };
  }

  private async trackSnapshot(): Promise<Row[]> {
    const page = await this.collect('GetTrackList', 'track_list');
    if (!page.complete) throw new Error('A complete track list is required to resolve tracks safely');
    for (const track of page.rows) { str(track.id, 'track ID'); str(track.name, 'track name'); }
    return page.rows;
  }

  private async requireStopped(): Promise<void> {
    if (!this.security.profile.requireStoppedTransport) return;
    const state = await this.transport();
    if (state.record_armed || state.state !== 'TState_TransportStopped') throw new Error('Track changes require a stopped, unarmed transport');
  }

  private trackStateContext(session: Identity): TrackStateContext {
    return {
      request: (command, body) => this.request(command, body),
      requestNative: (name, body) => this.requestNative(name, body),
      tracks: () => this.trackSnapshot(),
      assertIdentity: () => this.assertIdentity(session),
      requireStopped: () => this.requireStopped(),
      pushWarning: warning => { this.warnings.push(warning); },
    };
  }

  /** PTSL versions report either the overall size or the current batch size as total. */
  private async *listBatches(command: ListCommand, key: string, start = 0, batch = 500) {
    let expectedTotal: number | null = null;
    const seenIds = new Set<string>();
    for (let offset = start; ; offset += batch) {
      const body = await this.request(command, { pagination_request: { offset, limit: batch } });
      let raw = body[key];
      if (command === 'GetClipList') {
        if (Object.hasOwn(body, 'clip_list') && Object.hasOwn(body, 'clips') && !isDeepStrictEqual(body.clip_list, body.clips)) {
          throw new Error('GetClipList returned conflicting clip_list and clips arrays');
        }
        raw = body.clip_list ?? body.clips;
      }
      if (!Array.isArray(raw)) throw new Error(`Missing ${key} array in ${command} response`);
      const page = raw.map(v => {
        if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error(`Invalid ${key} item`);
        return v as Row;
      });
      const pagination = rec(body.pagination_response ?? body.stats);
      const total = pagination.total;
      if (page.length > batch || (typeof pagination.offset === 'number' && pagination.offset !== offset)) throw new Error('PTSL returned an unexpected page; refusing incomplete list');
      if (page.length > 0 && typeof total === 'number' && Number.isSafeInteger(total) && total >= 0) {
        if (total < page.length) throw new Error('PTSL pagination count is smaller than the returned page');
        // Observed host responses use total as the current page size. Only larger
        // totals can be treated as an overall bound; a full page never proves EOF.
        if (total > page.length) {
          if (expectedTotal !== null && total !== expectedTotal) throw new Error('List changed while paging; retry the read');
          expectedTotal = total;
        }
      }
      for (const row of page) {
        const id = command === 'GetClipList' ? row.clip_id ?? row.id : command === 'GetMemoryLocations' ? row.number : row.id;
        if (typeof id === 'string' || typeof id === 'number') {
          const item = String(id);
          if (seenIds.has(item)) throw new Error('PTSL returned repeated item IDs while paging; refusing duplicated or stale results');
          seenIds.add(item);
        }
      }
      const end = offset + page.length;
      if (expectedTotal !== null && end > expectedTotal && page.length > 0) throw new Error('PTSL pagination count does not match its declared total');
      const short = page.length < batch;
      if (short && expectedTotal !== null && end < expectedTotal) throw new Error('PTSL returned an empty page before its declared total');
      const eof = short || end === expectedTotal;
      // An empty page requested beyond EOF does not reveal where the list ended.
      const reachedEnd = eof && (page.length > 0 || offset !== start || start === 0);
      const totalRows = expectedTotal ?? (reachedEnd ? end : null);
      yield { rows: page, total: totalRows, eof, sourceOffset: offset };
      if (eof) return;
    }
  }

  private async collect(command: ListCommand, key: string): Promise<Page> {
    const rows: Row[] = [];
    for await (const batch of this.listBatches(command, key)) {
      // A full 10,000th row may be the final row on hosts reporting per-page counts.
      // One more read distinguishes exactly 10,000 rows from a truncated write preflight.
      if (rows.length < 10_000) rows.push(...batch.rows);
      if (batch.eof && batch.total === rows.length) return { rows, complete: true, total: rows.length };
      if (rows.length === 10_000 && ((batch.total !== null && batch.total > rows.length) || batch.sourceOffset >= rows.length)) {
        this.warnings.push({ code: 'READ_LIMIT', message: 'Full snapshot stopped at 10,000 rows' });
        return { rows, complete: false, total: batch.total };
      }
    }
    throw new Error('PTSL returned no list response');
  }

  private async listPage(command: ListCommand, sourceKey: string, args: Row, key: string, decorate?: (row: Row) => Row): Promise<Row> {
    const offset = int(args.offset, 0, 0, 2147483647, 'offset'), limit = int(args.limit, 50, 1, 500, 'limit');
    const fields = fieldList(args.fields);
    const query = args.query === undefined ? '' : str(args.query, 'query', true).toLocaleLowerCase();
    const rows: Row[] = [];
    let matched = 0, loaded = 0;
    // Host offsets apply directly to unfiltered lists. Filtered offsets count matching rows.
    for await (const batch of this.listBatches(command, sourceKey, query ? 0 : offset, query ? 500 : Math.min(limit + 1, 500))) {
      loaded += batch.rows.length;
      for (const row of batch.rows) {
        if (query && !matchesQuery(row, query)) continue;
        if ((!query || matched >= offset) && rows.length < limit) rows.push(row);
        matched++;
      }
      const end = offset + rows.length;
      const total = query ? (batch.eof ? matched : null) : batch.total;
      const hasMore = total !== null ? end < total : matched > (query ? offset : 0) + limit;
      if (batch.eof || hasMore && rows.length === limit) {
        return {
          ...this.projectRows(rows, key, fields, decorate), total, source_total: batch.total, loaded_count: loaded,
          offset, limit, next_offset: hasMore ? end : null, complete: total !== null, has_more: hasMore
        };
      }
    }
    throw new Error('PTSL returned no list response');
  }

  private async sessionTiming(): Promise<SessionTiming> {
    return {
      timecode_rate: (await this.request('GetSessionTimeCodeRate')).current_setting,
      start_time: (await this.request('GetSessionStartTime')).session_start_time,
      sample_rate: (await this.request('GetSessionSampleRate')).sample_rate,
    };
  }

  /**
   * Session-relative samples to timecode labels, computed locally so list rows cost no extra host calls.
   * When the session timing cannot be converted exactly, labels are null and `note` says why.
   */
  private async timeBase(timing?: SessionTiming): Promise<{ timecode(samples: unknown): string | null; note?: string }> {
    try {
      const current = timing ?? await this.sessionTiming();
      const rate = frameRate(current.timecode_rate);
      const origin = str(current.start_time, 'session start time');
      const samplesPerSecond = sampleRate(current.sample_rate);
      const pull = (await this.request('GetSessionAudioRatePullSettings')).current_setting;
      if (!noAudioPull(pull)) return { timecode: () => null, note: 'Timecode labels are omitted: the session uses an audio pull rate.' };
      parseTimecode(origin, rate);
      return { timecode: samples => typeof samples === 'string' && /^\d{1,19}$/.test(samples) ? samplesToTimecode(BigInt(samples), origin, rate, samplesPerSecond) : null };
    } catch (error) {
      return { timecode: () => null, note: `Timecode labels are omitted: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** What an agent needs before acting, in the same call that confirms the session. */
  private async sessionContext(timing: SessionTiming): Promise<Row> {
    const time = await this.timeBase(timing), transport = await this.transport(), selection = await this.selection('TLType_Samples');
    const tracks = await this.collect('GetTrackList', 'track_list'), markers = await this.collect('GetMemoryLocations', 'memory_locations');
    let selected: Row[] | null;
    try { selected = tracks.rows.filter(track => explicit(rec(track.track_attributes).is_selected)).map(track => ({ id: track.id, name: track.name })); }
    catch { selected = null; this.warnings.push({ code: 'SELECTION_UNKNOWN', message: 'A track reported an unrecognized selection state; selected_tracks is null' }); }
    return {
      transport,
      timeline_selection: {
        in_sample: selection.in_time, out_sample: selection.out_time, in_timecode: time.timecode(selection.in_time), out_timecode: time.timecode(selection.out_time),
        play_start_sample: selection.play_start_marker_time
      },
      // A select-all would otherwise dominate the reply; the full set is in get_edit_selection.
      selected_tracks: selected?.slice(0, 25) ?? null, selected_track_count: tracks.complete ? selected?.length ?? null : null, track_count: tracks.total, marker_count: markers.total,
      ...(time.note ? { timecode_note: time.note } : {})
    };
  }

  private paginate(page: Page, args: Row, key: string, decorate?: (row: Row) => Row): Row {
    const offset = int(args.offset, 0, 0, 1000000, 'offset');
    const limit = int(args.limit, 50, 1, 500, 'limit');
    const fields = fieldList(args.fields);
    const query = args.query === undefined ? '' : str(args.query, 'query', true).toLocaleLowerCase();
    const rows = query ? page.rows.filter(r => matchesQuery(r, query)) : page.rows;
    const hasMore = offset + limit < rows.length;
    return {
      ...this.projectRows(rows.slice(offset, offset + limit), key, fields, decorate), total: page.complete ? rows.length : null,
      source_total: page.total, loaded_count: page.rows.length, offset, limit, next_offset: hasMore ? offset + limit : null, complete: page.complete,
      has_more: hasMore
    };
  }

  private projectRows(slice: Row[], key: string, fields?: string[], decorate?: (row: Row) => Row): Row {
    if (decorate) slice = slice.map(decorate);
    let unknown: string[] = [];
    if (fields) {
      const wanted = fields;
      unknown = slice.length ? wanted.filter(field => !slice.some(row => pickField(row, field).found)) : [];
      slice = slice.map(row => Object.fromEntries(wanted.flatMap(field => { const hit = pickField(row, field); return hit.found ? [[field, hit.value]] : []; })));
    }
    return { [key]: slice, ...(unknown.length ? { unknown_fields: unknown } : {}) };
  }

  private async selection(locationType = 'TLType_TimeCode'): Promise<Row> {
    const selection = await this.request('GetTimelineSelection', { location_type: locationType });
    for (const key of ['play_start_marker_time', 'in_time', 'out_time', 'pre_roll_start_time', 'post_roll_stop_time']) {
      const value = str(selection[key], `timeline selection ${key}`);
      if (locationType === 'TLType_Samples' && !/^-?\d+$/.test(value)) throw new Error(`Invalid sample selection ${key}`);
    }
    for (const key of ['pre_roll_enabled', 'post_roll_enabled']) {
      if (typeof selection[key] !== 'boolean') throw new Error(`Incomplete timeline selection: ${key}`);
    }
    return selection;
  }
  private async transport(): Promise<Row> {
    const state = (await this.request('GetTransportState')).current_setting;
    const armed = (await this.request('GetTransportArmed')).is_transport_armed;
    if (typeof state !== 'string' || typeof armed !== 'boolean') throw new Error('Unrecognized transport status; refusing to infer safety');
    return { state, record_armed: armed };
  }

  private async waitForTransportReadback(matches: (transport: Row) => boolean): Promise<{ transport: Row; confirmed: boolean }> {
    let elapsed = 0;
    let transport = await this.transport();
    while (!matches(transport) && elapsed < STOP_READBACK_TIMEOUT_MS) {
      await this.host.sleep(STOP_READBACK_INTERVAL_MS);
      elapsed += STOP_READBACK_INTERVAL_MS;
      transport = await this.transport();
    }
    return { transport, confirmed: matches(transport) };
  }
  private async setTransport(session: Identity, playing: boolean): Promise<Row> {
    const before = await this.transport();
    const target = playing ? 'TState_TransportPlaying' : 'TState_TransportStopped';
    if (playing && (before.record_armed || /record/i.test(String(before.state)))) throw new Error('Transport is record-armed or recording; playback controls are blocked');
    if (before.state === target) return { changed: false, transport: before };
    if (playing && !['TState_TransportPlaying', 'TState_TransportStopped', 'TState_TransportPlayingHalfSpeed'].includes(String(before.state))) {
      throw new Error(`Unsupported transition from ${String(before.state)}; wait for a stable stopped or playing transport`);
    }
    if (playing && before.state === 'TState_TransportPlayingHalfSpeed') return { changed: false, transport: before };
    if (!playing && before.state === 'TState_TransportStopped') return { changed: false, transport: before };
    await this.assertIdentity(session);
    // Guard playback again immediately before the toggle; stopping is safe from any active state.
    const checked = await this.transport();
    if (playing && (checked.state !== before.state || checked.record_armed)) throw new Error('Transport changed during preflight; no toggle sent');
    if (!playing && checked.state === 'TState_TransportStopped') return { changed: false, transport: checked };
    await this.request('TogglePlayState');
    await this.assertIdentity(session);
    if (!playing) {
      const readback = await this.waitForTransportReadback(state => state.state === target);
      if (!readback.confirmed) throw new Error(`Stop was sent, but the stopped transport state was unconfirmed after ${STOP_READBACK_TIMEOUT_MS} ms; inspect Pro Tools and do not resend.`);
      return { changed: true, transport: readback.transport };
    }
    // 26.11.2 实测：发出后立刻读，走带还没进入播放状态；和停止一样等它到位。
    const readback = await this.waitForTransportReadback(state => state.state === target || state.record_armed === true);
    const after = readback.transport;
    if (after.record_armed) throw new Error('Transport readback did not match the request; inspect Pro Tools before retrying');
    if (after.state !== target) {
      throw new Error(`Play was sent, but the playing transport state was unconfirmed after ${STOP_READBACK_TIMEOUT_MS} ms (a very short selection may already have finished playing); inspect Pro Tools and do not resend.`);
    }
    return { changed: true, transport: after };
  }

  private async setSelection(session: Identity, args: Row): Promise<Row> {
    const rate = frameRate((await this.request('GetSessionTimeCodeRate')).current_setting);
    const start = parseTimecode(args.start_time, rate);
    const end = parseTimecode(args.end_time ?? args.start_time, rate);
    if (end.hundredthFrames < start.hundredthFrames) throw new Error('end_time precedes start_time');
    const origin = parseTimecode((await this.request('GetSessionStartTime')).session_start_time, rate);
    if (start.hundredthFrames < origin.hundredthFrames) throw new Error('start_time precedes the session start');
    await this.assertIdentity(session);
    if (frameRate((await this.request('GetSessionTimeCodeRate')).current_setting).name !== rate.name) throw new Error('Session frame rate changed during preflight');
    await this.request('SetTimelineSelection', {
      in_time: start.text, out_time: end.text,
      play_start_marker_time: start.text, location_type: 'TLType_TimeCode', propagate_to_satellites: 'TBool_False'
    });
    await this.assertIdentity(session);
    const after = await this.selection();
    if (parseTimecode(after.in_time, rate).hundredthFrames !== start.hundredthFrames || parseTimecode(after.out_time, rate).hundredthFrames !== end.hundredthFrames) {
      throw new Error('Timeline selection readback did not match; inspect Pro Tools before retrying');
    }
    return { changed: true, selection: after, time_unit: 'timecode' };
  }

  private markerContext(session: Identity): MarkerContext {
    return {
      request: (command, body) => this.request(command, body),
      collect: (command, key) => this.collect(command, key),
      selection: locationType => this.selection(locationType),
      assertIdentity: () => this.assertIdentity(session),
    };
  }
}
