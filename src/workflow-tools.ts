import path from 'node:path';
import { readdir, stat } from 'node:fs/promises';
import type { PtslCatalog } from './catalog.js';
import { PtslCommandError, type PtslResult } from './ptsl.js';
import { commandPolicy, type Permission } from './policy.js';
import { workflowCommand } from './workflows.js';
import { readWavInfo } from './offline/wav.js';
import { paceActivationRunning, sessionFiles, sessionWrites, type HostProbe } from './host-probe.js';
import { importAudioNotes, importAudioProblems, importSessionProblems, trackDataPresets, TRACK_DATA_PRESET_HELP } from './import-preflight.js';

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
/** macOS hands back paths in either Unicode normalization; a Chinese session name must still compare equal. */
function samePath(a: string, b: string): boolean { return a.normalize('NFC') === b.normalize('NFC'); }
function validPath(v: unknown): string {
  const p = str(v, 'expected_session_path');
  if (!path.isAbsolute(p) || path.normalize(p) !== p || !p.toLowerCase().endsWith('.ptx')) throw new Error('Session path must be an exact absolute .ptx path');
  return p;
}

/** Lists files an export or bounce wrote: names starting with file_name in location_info.directory,
 * modified since the command started, with WAV format and duration when the header is readable. */
export async function exportedFiles(params: Row, startedAt: number): Promise<Row> {
  const directory = rec(params.location_info).directory, prefix = params.file_name;
  if (typeof directory !== 'string' || !directory || typeof prefix !== 'string' || !prefix) {
    return { checked: false, reason: 'params.location_info.directory and params.file_name are needed to find the output; inspect the destination yourself.' };
  }
  let names: string[];
  try { names = await readdir(directory); }
  catch (error) { return { checked: false, directory, reason: `Destination folder could not be listed: ${error instanceof Error ? error.message : String(error)}` }; }
  const files: Row[] = [];
  for (const name of names.filter(n => n.startsWith(prefix)).sort()) {
    const file = path.join(directory, name), info = await stat(file).catch(() => null);
    if (!info?.isFile() || info.mtimeMs < startedAt - 5000) continue;
    let audio: Row | null = null;
    if (/\.(wav|bwf)$/i.test(name)) {
      try { const wav = await readWavInfo(file); audio = { channels: wav.channels, sample_rate: wav.sample_rate, bit_depth: wav.bit_depth, duration_seconds: wav.duration_seconds }; }
      catch (error) { audio = { error: error instanceof Error ? error.message : String(error) }; }
    }
    files.push({ name, bytes: info.size, ...(audio ? { audio } : {}) });
  }
  return { checked: true, directory, file_name_prefix: prefix, files,
    note: files.length ? 'Files written since the command started. Compare channels and duration with what you exported; nothing was listened to.' : 'No new file starting with file_name was found in the destination folder.' };
}

export class WorkflowTools {
  constructor(private readonly context: WorkflowContext) {}

  async workflow(tool: string, args: Row): Promise<Row> {
    const command = workflowCommand(tool, args.action), policy = commandPolicy(command);
    if (!this.context.hasPermission(policy.permission as Permission)) throw new Error(`Permission denied: ${policy.permission}`);
    this.context.assertNoPendingWrite();
    let params = args.params ?? {};
    if (tool === 'history_command') {
      params = { levels: int(args.levels, 1, 1, 100, 'levels') };
    }
    this.context.requireCatalog().validateRequest(command, params as Row);
    const opening = tool === 'session_command' && args.action === 'open';
    if (args.save_current !== undefined && (!opening || typeof args.save_current !== 'boolean')) throw new Error('save_current is a boolean for session_command open only');
    // Offline exports and bounces run as long as the material; PTSL answers only when they finish,
    // so they wait up to an hour by default instead of the 10 s used for every other command.
    // Opening a session blocks PTSL while it loads (30 s to minutes), so open waits up to 10 minutes.
    const long = tool === 'media_command' && (args.action === 'export_mix' || args.action === 'bounce_track');
    if (args.wait_seconds !== undefined && tool !== 'media_command' && !opening) throw new Error('wait_seconds applies to media_command and session_command open only');
    const waitSeconds = args.wait_seconds === undefined ? (long ? 3600 : opening ? 600 : undefined) : int(args.wait_seconds, 0, 10, 14400, 'wait_seconds');
    if (tool === 'media_command' && args.action === 'import_data') {
      const problems = await importSessionProblems(rec(params));
      if (problems.length) {
        const presets = await trackDataPresets();
        throw new Error(`Import of session data is incomplete; Pro Tools would report these one per attempt:\n- ${problems.join('\n- ')}\n${TRACK_DATA_PRESET_HELP}`
          + (presets.length ? `\nTrack data presets found: ${presets.join(', ')}` : '\nNo track data preset was found under ~/Documents/Pro Tools/Pro Tools Presets.'));
      }
      const audioProblems = importAudioProblems(rec(params));
      if (audioProblems.length) throw new Error(`Audio import is incomplete; nothing was sent:\n- ${audioProblems.join('\n- ')}`);
    }
    const importNotes = tool === 'media_command' && args.action === 'import_data' ? await importAudioNotes(rec(params)) : [];
    // Creation/opening can operate from an explicitly confirmed no-session state.
    if (args.expected_session_path !== null) { validPath(args.expected_session_path); await this.context.requireStopped(); }
    if (opening) return this.openSession(args, rec(params), waitSeconds! * 1000);
    const closing = tool === 'session_command' && args.action === 'close' && typeof args.expected_session_path === 'string';
    const filesBefore = closing ? await sessionFiles(args.expected_session_path as string) : undefined;
    const startedAt = Date.now();
    let result: Row;
    try { result = await this.context.executeCommand({ command, params, expected_session_path: args.expected_session_path }, waitSeconds === undefined ? undefined : waitSeconds * 1000); }
    catch (error) {
      if (long && error instanceof Error && /deadline exceeded/.test(error.message)) {
        error.message += ` Pro Tools may still be ${args.action === 'export_mix' ? 'exporting' : 'bouncing'} after the ${waitSeconds} s wait: watch its progress window and the destination folder, and pass a larger wait_seconds next time. Do not resubmit while it runs.`;
      }
      throw error;
    }
    return { ...result, action: args.action, workflow: tool, ...(importNotes.length ? { import_notes: importNotes } : {}), ...(long ? { output_check: await exportedFiles(rec(params), startedAt) } : {}),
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
    if (typeof target !== 'string' || !path.isAbsolute(target) || !target.toLowerCase().endsWith('.ptx')) throw new Error('params.session_path must be the absolute path of the .ptx to open');
    if (this.context.hasConfiguredPath()) throw new Error('No-session writes are disabled by the server fixed session restriction');
    if (!this.context.hasKnownCommandTransport()) throw new Error('This PTSL connection does not support validated catalog commands');
    const host = this.context.host, started = host.now(), saveCurrent = args.save_current === true;
    const before = await this.context.identityOrNone();
    if (args.expected_session_path === null && before !== null) throw new Error('expected_session_path:null requires no open session; a saved session is currently open');
    if (args.expected_session_path !== null && before === null) throw new Error('No session is open; pass expected_session_path:null to open one');
    if (before && before.path !== args.expected_session_path) throw new Error('Expected session does not match the currently open session');
    if (before && samePath(before.path, target)) throw new Error(`${target} is already open; nothing was sent`);
    let previous: Row | null = null;
    if (before) {
      const files = await sessionFiles(before.path);
      const closed = await this.context.executeCommand({ command: 'CloseSession', params: { save_on_close: saveCurrent }, expected_session_path: before.path });
      if (closed.session_after !== null) throw new Error(`CloseSession answered but a session is still open (${JSON.stringify(closed.session_after)}); nothing was opened`);
      previous = { ...before, closed: true, save_requested: saveCurrent, ...sessionWrites(files, await sessionFiles(before.path)) };
    }
    const closedNote = () => !previous ? '' : ` The previous session ${String(previous.path)} was closed${previous.file_modified === true ? ' and its file was rewritten' : previous.file_modified === false ? ' without writing its file' : ''}.`;
    const catalog = this.context.requireCatalog(), descriptor = catalog.getCommand('OpenSession'), body = catalog.validateRequest('OpenSession', params);
    let response: Row | null = null;
    try {
      const answer = await this.context.requestKnownCommand({ id: descriptor.id, name: descriptor.name, effect: 'session' }, body, { timeoutMs: Math.min(waitMs, 15_000) });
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
    if (opened && !samePath(opened.path, target)) throw new Error(`Pro Tools opened ${opened.path}, not ${target}.${closedNote()} Inspect Pro Tools before anything else.`);
    if (!opened) {
      this.context.setPendingOpen(target);
      const seen = (pace ? ' The PACE/iLok "Software Activation" window is open: loading waits until it is dismissed, and it is a separate process the Pro Tools UI tools cannot see.' : '')
        + (dialog.modal === true ? ` Pro Tools shows a dialog${dialog.titles?.length ? ` (${dialog.titles.join(' | ')})` : ' (its title is not available from this UI helper)'}; loading waits until it is answered, for example the missing-files dialog.`
          : dialog.modal === false ? ' No Pro Tools dialog was seen; it may still be loading.' : ' Whether Pro Tools shows a dialog is unknown (no UI helper answer).');
      throw new Error(`${target} is not open after ${waited} s.${seen}${closedNote()} Do not send open again. Once the dialog is handled or loading finishes, call get_session_info: it reports when the session is open and lifts the block on other changes.`);
    }
    return { action: 'open', workflow: 'session_command', session_before: before, previous_session: previous, session_after: opened,
      response, waited_seconds: waited, verified: true,
      verification_note: `The open session path matches params.session_path.${response ? '' : ' OpenSession itself did not answer within 15 s; the open was confirmed by polling the session path.'} Choices made in dialogs while loading (missing files) are not reported.`,
      warnings: this.context.getWarnings() };
  }

  /** get_session_info settles an open that was still loading when session_command open returned. */
  async settlePendingOpen(current: WorkflowIdentity | null): Promise<Row | undefined> {
    const openPath = this.context.pendingOpenPath();
    if (!openPath) return undefined;
    if (current === null) {
      // No session and PTSL answering: the open ended without loading, unless a blocking window is still up.
      const pace = await paceActivationRunning(this.context.host), dialog = await this.context.dialogs();
      if (pace === true || dialog.modal === true) {
        return { path: openPath, status: 'blocked', pace_activation: pace, dialog_open: dialog.modal, dialog_titles: dialog.titles, note: 'A blocking window is still open; changes stay blocked.' };
      }
      this.context.clearPendingWrite();
      return { path: openPath, status: 'not_open', note: 'No session is open and Pro Tools is answering: the open ended without loading (cancelled or failed). It is safe to open again.' };
    }
    this.context.clearPendingWrite();
    return samePath(current.path, openPath) ? { path: openPath, status: 'opened' } : { path: openPath, status: 'other_session_open', note: `${current.path} is open instead.` };
  }
}
