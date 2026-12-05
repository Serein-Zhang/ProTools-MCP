import path from 'node:path';
import type { BigIntStats } from 'node:fs';
import { readdir } from 'node:fs/promises';
import type { PtslCatalog } from '../catalog.js';
import { PtslCommandError, type PtslResult } from '../ptsl.js';
import { commandPolicy, type Permission } from '../policy.js';
import { workflowCommand } from './workflows.js';
import { readWavInfo } from '../offline/wav.js';
import { paceActivationRunning, sessionFiles, sessionWrites, type HostProbe } from '../lib/host-probe.js';
import { importAudioNotes, importAudioProblems, importSessionProblems, trackDataPresets, TRACK_DATA_PRESET_HELP } from './import-preflight.js';
import { readableSessionFile, regularFileStat, samePath, sameSessionFile } from '../lib/session-path.js';

type Row = Record<string, unknown>;
type WorkflowCatalogAccess = Pick<PtslCatalog, 'search' | 'describe' | 'describeType' | 'validateRequest' | 'getCommand'>;
export interface WorkflowIdentity { name: string; path: string }

export interface WorkflowContext {
  hasPermission(permission: Permission): boolean;
  hasConfiguredPath(): boolean;
  assertNoPendingWrite(): void;
  requireStopped(): Promise<void>;
  requireCatalog(): WorkflowCatalogAccess;
  hasKnownCommandTransport(): boolean;
  requestKnownCommand(
    command: { id: number; name: string; effect: string },
    body: Row,
    options?: { timeoutMs?: number },
  ): Promise<PtslResult>;
  executeCommand(args: Row, timeoutMs?: number): Promise<Row>;
  identityOrNone(): Promise<WorkflowIdentity | null>;
  rememberPendingWrite(error: unknown, write: boolean, command: string): void;
  setPendingOpen(openPath: string): void;
  clearPendingWrite(): void;
  pendingOpenPath(): string | undefined;
  pushWarnings(warnings: unknown[]): void;
  getWarnings(): unknown[];
  readonly host: HostProbe;
  dialogs(): Promise<{ modal: boolean | null; titles: string[] | null }>;
}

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
function validPath(v: unknown): string {
  const p = str(v, 'expected_session_path');
  if (!path.isAbsolute(p) || path.normalize(p) !== p || !p.toLowerCase().endsWith('.ptx')) throw new Error('Session path must be an exact absolute .ptx path');
  return p;
}

interface ExportDestination { directory: string; prefix: string }
type ExportSnapshot = { destination: ExportDestination; files: Map<string, BigIntStats> } | { reason: string };

function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }

async function snapshotOutput({ directory, prefix }: ExportDestination): Promise<Map<string, BigIntStats>> {
  const files = new Map<string, BigIntStats>();
  for (const name of (await readdir(directory)).filter(name => name.startsWith(prefix)).sort()) {
    const info = await regularFileStat(path.join(directory, name));
    if (info) files.set(name, info);
  }
  return files;
}

async function exportSnapshot(params: Row, bouncing: boolean): Promise<ExportSnapshot> {
  const prefixField = bouncing ? 'file_name_prefix' : 'file_name';
  const directory = rec(params.location_info).directory, prefix = params[prefixField];
  if (typeof directory !== 'string' || !directory || typeof prefix !== 'string' || !prefix) {
    return { reason: `params.location_info.directory and params.${prefixField} are needed to compare destination files.` };
  }
  const destination = { directory, prefix };
  try { return { destination, files: await snapshotOutput(destination) }; }
  catch (error) { return { reason: `Could not read the destination before export: ${errorMessage(error)}` }; }
}

async function clipExportSnapshot(params: Row): Promise<ExportSnapshot> {
  const directory = params.file_path ?? params.filePath;
  if (typeof directory !== 'string' || !directory) return { reason: 'params.file_path is needed to compare destination files.' };
  const destination = { directory, prefix: '' };
  try { return { destination, files: await snapshotOutput(destination) }; }
  catch (error) { return { reason: `Could not read the destination before export: ${errorMessage(error)}` }; }
}

function outputChanged(before: BigIntStats | undefined, after: BigIntStats): boolean {
  return !before || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs;
}

async function describeOutput(file: string, info: BigIntStats): Promise<Row> {
  const name = path.basename(file), result: Row = { name, bytes: Number(info.size) };
  if (/\.(wav|bwf)$/i.test(name)) {
    try {
      const wav = await readWavInfo(file);
      result.audio = { channels: wav.channels, sample_rate: wav.sample_rate, bit_depth: wav.bit_depth, duration_seconds: wav.duration_seconds };
    } catch (error) { result.audio = { error: errorMessage(error) }; }
  }
  return result;
}

/** BounceTrack returns exact paths; inspect those even where no before snapshot was possible. */
async function reportedBounceFiles(paths: unknown[], before: ExportSnapshot): Promise<Row> {
  const files: Row[] = [], unreadable: Row[] = [];
  for (const file of new Set(paths)) {
    if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0')) {
      unreadable.push({ path: file, reason: 'Expected an absolute file path' });
      continue;
    }
    try {
      const info = await regularFileStat(file);
      if (!info) { unreadable.push({ path: file, reason: 'No regular file at the reported path' }); continue; }
      const name = path.basename(file);
      const observed = 'destination' in before && name.startsWith(before.destination.prefix) &&
        samePath(path.dirname(path.resolve(file)), path.resolve(before.destination.directory));
      files.push({ ...await describeOutput(file, info), path: file, changed_since_start: observed ? outputChanged(before.files.get(name), info) : null });
    } catch (error) { unreadable.push({ path: file, reason: errorMessage(error) }); }
  }
  return { checked: unreadable.length === 0, source: 'response.file_paths', files,
    ...(unreadable.length ? { unreadable_file_paths: unreadable } : {}),
    note: 'Files inspected at the paths Pro Tools reported. A null changed_since_start means the file was outside the pre-bounce snapshot. WAV metadata comes from file headers.' };
}

async function exportedFiles(before: ExportSnapshot, reportedPaths: unknown): Promise<Row> {
  if (Array.isArray(reportedPaths) && reportedPaths.length) return reportedBounceFiles(reportedPaths, before);
  if ('reason' in before) return { checked: false, reason: before.reason };
  const { directory, prefix } = before.destination;
  const destination = { directory, file_name_prefix: prefix };
  try {
    const files: Row[] = [];
    for (const [name, info] of await snapshotOutput(before.destination)) {
      if (outputChanged(before.files.get(name), info)) files.push(await describeOutput(path.join(directory, name), info));
    }
    return { checked: true, ...destination, files,
      note: files.length ? 'Matching files created or changed between destination reads. WAV metadata comes from file headers.' : 'No matching files were created or changed between destination reads.' };
  } catch (error) { return { checked: false, ...destination, reason: `Could not read the destination after export: ${errorMessage(error)}` }; }
}

export class WorkflowTools {
  constructor(private readonly context: WorkflowContext) {}

  async workflow(tool: string, args: Row): Promise<Row> {
    const command = workflowCommand(tool, args.action), policy = commandPolicy(command);
    if (!this.context.hasPermission(policy.permission as Permission)) throw new Error(`Permission denied: ${policy.permission}`);
    this.context.assertNoPendingWrite();
    const params = this.context.requireCatalog().validateRequest(command, tool === 'history_command'
      ? { levels: int(args.levels, 1, 1, 100, 'levels') } : args.params ?? {});
    const opening = tool === 'session_command' && args.action === 'open';
    if (args.save_current !== undefined && (!opening || typeof args.save_current !== 'boolean')) throw new Error('save_current is a boolean for session_command open only');
    // Offline exports and bounces run as long as the material; PTSL answers only when they finish,
    // so they wait up to an hour by default instead of the 10 s used for every other command.
    // Opening a session blocks PTSL while it loads (30 s to minutes), so open waits up to 10 minutes.
    const bouncing = command === 'BounceTrack';
    const long = command === 'ExportMix' || bouncing;
    if (args.wait_seconds !== undefined && tool !== 'media_command' && !opening) throw new Error('wait_seconds applies to media_command and session_command open only');
    const waitSeconds = args.wait_seconds === undefined ? (long ? 3600 : opening ? 600 : undefined) : int(args.wait_seconds, 0, 10, 14400, 'wait_seconds');
    if (tool === 'media_command' && args.action === 'import_data') {
      const problems = await importSessionProblems(params);
      if (problems.length) {
        const presets = await trackDataPresets();
        throw new Error(`Import of session data is incomplete; Pro Tools would report these one per attempt:\n- ${problems.join('\n- ')}\n${TRACK_DATA_PRESET_HELP}`
          + (presets.length ? `\nTrack data presets found: ${presets.join(', ')}` : '\nNo track data preset was found under ~/Documents/Pro Tools/Pro Tools Presets.'));
      }
      const audioProblems = importAudioProblems(params);
      if (audioProblems.length) throw new Error(`Audio import is incomplete; nothing was sent:\n- ${audioProblems.join('\n- ')}`);
    }
    // 26.11.2 实机：这两条命令的目录参数不带结尾的斜杠时，Pro Tools 直接报内部断言
    // （Sys_FileLocMacOS.cpp line 127）而不是参数错误。发送前补上。
    const directoryFields = command === 'ExportSelectedTracksAsAAFOMF'
      ? ['container_file_location', 'asset_file_location', 'containerFileLocation', 'assetFileLocation']
      : command === 'ExportClipsAsFiles' ? ['file_path', 'filePath'] : [];
    for (const field of directoryFields) {
      const value = (params as Row)[field];
      if (typeof value === 'string' && value.length && !value.endsWith('/')) (params as Row)[field] = `${value}/`;
    }
    const importNotes = command === 'Import' ? await importAudioNotes(params) : [];
    // 26.11.2 实机：CreateSession 不带 is_cloud_project 时主机只回“CEType_PT_UnknownError: is_cloud_project”。
    // 本地新建工程就是 false；调用方没给时补上并在结果里说明。
    let cloudDefaulted = false;
    if (command === 'CreateSession' && (params as Row).is_cloud_project === undefined && (params as Row).isCloudProject === undefined) {
      try { this.context.requireCatalog().validateRequest(command, { ...params, is_cloud_project: false }); (params as Row).is_cloud_project = false; cloudDefaulted = true; }
      catch { /* 这台主机的命令目录没有这个字段，就不补。 */ }
    }
    // Creation/opening can operate from an explicitly confirmed no-session state.
    if (args.expected_session_path !== null) { validPath(args.expected_session_path); await this.context.requireStopped(); }
    if (opening) return this.openSession(args, params, waitSeconds! * 1000);
    const closing = tool === 'session_command' && args.action === 'close' && typeof args.expected_session_path === 'string';
    const filesBefore = closing ? await sessionFiles(args.expected_session_path as string) : undefined;
    const clipExport = command === 'ExportClipsAsFiles';
    const outputBefore = long ? await exportSnapshot(params, bouncing) : clipExport ? await clipExportSnapshot(params) : undefined;
    let result: Row;
    try { result = await this.context.executeCommand({ command, params, expected_session_path: args.expected_session_path }, waitSeconds === undefined ? undefined : waitSeconds * 1000); }
    catch (error) {
      if (long && error instanceof Error && /deadline exceeded/.test(error.message)) {
        error.message += ` Pro Tools may still be ${args.action === 'export_mix' ? 'exporting' : 'bouncing'} after the ${waitSeconds} s wait: watch its progress window and the destination folder, and pass a larger wait_seconds next time. Do not resubmit while it runs.`;
      }
      throw error;
    }
    // 新建：读回的工程名与路径（位置/名称/名称.ptx）一致且文件在盘上，才算核对通过。关闭：之后确认没有工程打开。
    if (command === 'CreateSession') {
      const after = rec(result.session_after), name = (params as Row).session_name;
      const file = typeof after.path === 'string' ? after.path : '';
      const matched = typeof name === 'string' && after.name === name && file.endsWith(`/${name}/${name}.ptx`) && await regularFileStat(file) !== undefined;
      result = { ...result, verified: matched, verification_note: matched ? 'The open session has the requested name and its .ptx exists at <location>/<name>/<name>.ptx.' : result.verification_note,
        ...(cloudDefaulted ? { defaulted: { is_cloud_project: false } } : {}) };
    }
    if (closing && result.session_after === null) result = { ...result, verified: true, verification_note: 'No session is open after the close.' };
    const reportedPaths = bouncing ? rec(rec(result.response).body).file_paths : undefined;
    const outputCheck = outputBefore ? await exportedFiles(outputBefore, reportedPaths) : undefined;
    // 26.11.2 实机：没有选中片段时，ExportClipsAsFiles 照样报完成，但一个文件也不写。
    // 时间线上的范围选区不算选中片段（除非片段列表跟随编辑选区），要先 select_tracks 的 select_all_clips。
    if (clipExport && outputCheck?.checked === true && Array.isArray(outputCheck.files) && outputCheck.files.length === 0) {
      outputCheck.note = 'No file was written. Export Clips as Files exports clips that are selected as clips; a timeline range selection is not enough unless the Clip List follows the edit selection. Select the clips (select_tracks action select_all_clips, or select them in the Clip List) and export again.';
      result.warnings = [...(Array.isArray(result.warnings) ? result.warnings : []), { code: 'CLIP_EXPORT_WROTE_NOTHING', message: outputCheck.note }];
    }
    return { ...result, action: args.action, workflow: tool, ...(importNotes.length ? { import_notes: importNotes } : {}), ...(outputCheck ? { output_check: outputCheck } : {}),
      ...(filesBefore ? { disk_check: { ...sessionWrites(filesBefore, await sessionFiles(filesBefore.file)), note: 'file_modified compares the .ptx modification time before and after; ptx_written lists .ptx files created or rewritten beside it.' } } : {}) };
  }

  /**
   * Opening while a session is open makes Pro Tools save the current one without asking (and a backup
   * opened from Session File Backups gets a "Save As" that writes X.恢复.ptx). So the current session is
   * closed first, saved only with save_current:true, and what changed on disk is reported.
   * OpenSession blocks PTSL until loading ends; after a short first wait the open is confirmed by polling
   * the session path, and if it does not finish the PACE activation window and Pro Tools dialogs are reported.
   */
  async openSession(args: Row, params: Row, waitMs: number): Promise<Row> {
    const target = params.session_path;
    if (typeof target !== 'string' || !path.isAbsolute(target) || !target.toLowerCase().endsWith('.ptx') || target.includes('\0')) throw new Error('params.session_path must be the absolute path of the .ptx to open');
    if (this.context.hasConfiguredPath()) throw new Error('No-session writes are disabled by the server fixed session restriction');
    if (!this.context.hasKnownCommandTransport()) throw new Error('This PTSL connection does not support validated catalog commands');
    const host = this.context.host, started = host.now(), saveCurrent = args.save_current === true;
    const before = await this.context.identityOrNone();
    if (args.expected_session_path === null && before !== null) throw new Error('expected_session_path:null requires no open session; a saved session is currently open');
    if (args.expected_session_path !== null && before === null) throw new Error('No session is open; pass expected_session_path:null to open one');
    if (before && !samePath(before.path, String(args.expected_session_path))) throw new Error('Expected session does not match the currently open session');
    const descriptor = this.context.requireCatalog().getCommand('OpenSession');
    const targetInfo = await readableSessionFile(target);
    if (before && await sameSessionFile(before.path, target, targetInfo)) throw new Error(`${target} is already open; nothing was sent`);
    let previous: Row | null = null;
    if (before) {
      const files = await sessionFiles(before.path);
      const closed = await this.context.executeCommand({ command: 'CloseSession', params: { save_on_close: saveCurrent }, expected_session_path: before.path });
      if (closed.session_after !== null) throw new Error(`CloseSession answered but a session is still open (${JSON.stringify(closed.session_after)}); nothing was opened`);
      previous = { ...before, closed: true, save_requested: saveCurrent, ...sessionWrites(files, await sessionFiles(before.path)) };
    }
    const closedNote = () => !previous ? '' : ` The previous session ${String(previous.path)} was closed${previous.file_modified === true ? ' and its file was rewritten' : previous.file_modified === false ? ' without writing its file' : ''}.`;
    let response: Row | null = null;
    try {
      const answer = await this.context.requestKnownCommand({ id: descriptor.id, name: descriptor.name, effect: 'session' }, params, { timeoutMs: Math.min(waitMs, 15_000) });
      this.context.pushWarnings(answer.warnings);
      response = { header: answer.header, body: answer.body };
    } catch (error) {
      this.context.rememberPendingWrite(error, true, 'OpenSession');
      const sent = !(error instanceof PtslCommandError && error.command.replace(/^CId_/, '') === 'RegisterConnection');
      if (!(error instanceof PtslCommandError && /deadline exceeded/.test(error.message) && sent)) {
        if (error instanceof Error) error.message += `${sent ? '' : ' OpenSession was not sent.'}${closedNote()}`;
        throw error;
      }
    }
    // Loading: poll the open session until it is the target, PACE's activation window appears, or the wait ends.
    let opened: WorkflowIdentity | null | undefined, pace: boolean | null = null, dialog: { modal: boolean | null; titles: string[] | null } = { modal: null, titles: null };
    for (;;) {
      try { opened = await this.context.identityOrNone(); } catch { opened = undefined; }
      if (opened) break;
      pace = await paceActivationRunning(host);
      dialog = await this.context.dialogs();
      if (pace === true || host.now() - started >= waitMs) break;
      await host.sleep(3000);
    }
    const waited = Math.round((host.now() - started) / 1000);
    if (opened && !(await sameSessionFile(opened.path, target))) throw new Error(`Pro Tools opened ${opened.path}, not ${target}.${closedNote()} Inspect Pro Tools before anything else.`);
    if (!opened) {
      this.context.setPendingOpen(target);
      const seen = (pace ? ' The PACE/iLok "Software Activation" window is open: loading waits until it is dismissed, and it is a separate process the Pro Tools UI tools cannot see.' : '')
        + (dialog.modal === true ? ` Pro Tools shows a dialog${dialog.titles?.length ? ` (${dialog.titles.join(' | ')})` : ' (its title is not available from this UI helper)'}; loading waits until it is answered, for example the missing-files dialog.`
          : dialog.modal === false ? ' No Pro Tools dialog was seen; it may still be loading.' : ' Whether Pro Tools shows a dialog is unknown (no UI helper answer).');
      throw new Error(`${target} is not open after ${waited} s.${seen}${closedNote()} Do not send open again. Once the dialog is handled or loading finishes, call get_session_info: it reports when the session is open and lifts the block on other changes.`);
    }
    if (!response) this.context.clearPendingWrite(); // The exact target path independently confirms the timed-out open.
    return { action: 'open', workflow: 'session_command', session_before: before, previous_session: previous, session_after: opened,
      response, waited_seconds: waited, verified: true,
      verification_note: `The open session refers to the file at params.session_path.${response ? '' : ' OpenSession itself did not answer within 15 s; the open was confirmed by polling the session path.'} Choices made in dialogs while loading (missing files) are not reported.`,
      warnings: this.context.getWarnings() };
  }

  /** get_session_info settles an open that was still loading when session_command open returned. */
  async settlePendingOpen(current: WorkflowIdentity | null): Promise<Row | undefined> {
    const openPath = this.context.pendingOpenPath();
    if (!openPath) return undefined;
    if (current === null) {
      // No session and PTSL answering: the open ended without loading, unless a blocking window is still up.
      const pace = await paceActivationRunning(this.context.host), dialog = await this.context.dialogs();
      if (pace === true || dialog.modal !== false) {
        return { path: openPath, status: 'blocked', pace_activation: pace, dialog_open: dialog.modal, dialog_titles: dialog.titles, note: 'A blocking window is open or cannot be ruled out; changes stay blocked.' };
      }
      this.context.clearPendingWrite();
      return { path: openPath, status: 'not_open', note: 'No session is open and Pro Tools is answering: the open ended without loading (cancelled or failed). It is safe to open again.' };
    }
    if (!(await sameSessionFile(current.path, openPath))) {
      return { path: openPath, status: 'other_session_open', note: `${current.path} is open instead; the original open is not settled and writes stay blocked.` };
    }
    this.context.clearPendingWrite();
    return { path: openPath, status: 'opened' };
  }
}
