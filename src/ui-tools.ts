import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import type { Permission } from './policy.js';
import type { UiGateway } from './ui-bridge.js';

type Row = Record<string, unknown>;
export const uiAdjustControls = ['selected_fader', 'selected_pan', 'clip_gain', 'horizontal_zoom', 'waveform_zoom'] as const;
export const uiToolNames = ['ui_get_state', 'ui_request_permission', 'ui_invoke', 'ui_adjust'] as const;
const AUTOMATION_MODES = new Set(['automation_read', 'automation_touch', 'automation_latch', 'automation_touch_latch', 'automation_trim', 'automation_off']);
/** Commands whose press processes audio. They need an explicit acknowledgement on every call. */
const AUDIO_PROCESSING: Record<string, string> = {
  audiosuite_render: 'Render processes the current selection with the open AudioSuite plug-in: it writes new audio files and replaces the selected audio on the timeline.',
  audiosuite_analyze: 'Analyze runs the open AudioSuite plug-in\'s analysis on the current selection; RX Connect uses it to send the selected audio to RX.',
};
const CATEGORY_PERMISSION: Record<string, Permission> = { edit: 'editing', repair: 'editing', automation: 'mix', mix: 'mix',
  session: 'session', window: 'navigation', tracks: 'tracks', transport: 'transport' };
const ADJUST_PERMISSION: Record<typeof uiAdjustControls[number], Permission> = { selected_fader: 'mix', selected_pan: 'mix', clip_gain: 'editing', horizontal_zoom: 'navigation', waveform_zoom: 'navigation' };
export interface UiCommand { id: string; label: string; category: string; description: string }
export interface UiContext {
  /** Fresh PTSL transport observation taken by the caller after its session-identity check. */
  transport(): Promise<{ state: string; record_armed: boolean }>;
  assertIdentity(): Promise<void>;
  /** Check for cancellation immediately before the first native action. */
  beginWrite?(): void;
  /** Fresh PTSL edit selection (samples and per-track selection flags) for comparing before and after a clip-gain nudge. */
  editSelection?(): Promise<unknown>;
}
const rec = (value: unknown): Row => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};

export function loadUiCatalog(path: string): UiCommand[] {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { commands?: unknown };
  if (!Array.isArray(parsed.commands)) throw new Error('UI command catalog has no commands array');
  return parsed.commands.map(entry => {
    const row = rec(entry);
    if (typeof row.id !== 'string' || typeof row.category !== 'string') throw new Error('UI command catalog entry lacks id or category');
    return { id: row.id, label: String(row.label ?? row.id), category: row.category, description: String(row.description ?? '') };
  });
}

/**
 * Accessibility-based operations for what PTSL does not expose: menu commands, plug-in
 * windows, automation modes and selected-track control nudges. Every action is bound to
 * the process and document identity read immediately before it, and is sent once.
 */
export class UiTools {
  private readonly commands: Map<string, UiCommand>;
  constructor(private readonly ui: UiGateway, catalog: readonly UiCommand[]) { this.commands = new Map(catalog.map(command => [command.id, command])); }

  /** Permission a tool call needs before any helper or host contact; undefined for reads. */
  permissionFor(tool: string, args: Row): Permission | undefined {
    if (tool === 'ui_invoke') {
      const command = this.commands.get(String(args.command));
      if (!command) throw new Error(`Unknown UI command: ${String(args.command)}. Use ui_get_state to list commands.`);
      return CATEGORY_PERMISSION[command.category] ?? 'advanced';
    }
    if (tool === 'ui_adjust') {
      if (!(uiAdjustControls as readonly unknown[]).includes(args.control)) throw new Error(`Unknown control; use one of ${uiAdjustControls.join(', ')}`);
      return ADJUST_PERMISSION[args.control as typeof uiAdjustControls[number]];
    }
    return undefined;
  }

  private async snapshot(): Promise<Row> {
    const response = await this.ui.request('snapshot', {}, 6000);
    if (response.ok !== true) throw new Error(`UI state is unavailable: ${String(response.error ?? 'unknown error')}`);
    return rec(response.state);
  }

  private ready(state: Row): void {
    if (state.running !== true) throw new Error('Pro Tools is not running');
    if (state.trusted !== true) throw new Error('The UI helper has no Accessibility permission. Allow "Pro Tools MCP UI Bridge" under System Settings > Privacy & Security > Accessibility (named "System & App Protection Override" on macOS 27), or call ui_request_permission to show the system prompt.');
    if (state.modal !== false) throw new Error('A dialog is open in Pro Tools, or its dialog state is unknown; close it first');
    if (state.textFocus !== false) throw new Error('A text field has keyboard focus in Pro Tools, or focus is unknown; finish editing first');
    if (!Number.isInteger(state.pid) || typeof state.sessionToken !== 'string' || !/^[a-f0-9]{64}$/.test(state.sessionToken)) throw new Error('The front document could not be identified; no action was sent');
  }

  async execute(tool: string, args: Row, context: UiContext): Promise<Row> {
    if (tool === 'ui_request_permission') {
      context.beginWrite?.();
      const response = await this.ui.request('requestPermission', {}, 6000);
      if (response.ok !== true) return this.outcome(response, {});
      return { trusted: response.trusted === true, full_disk_access: typeof response.fullDiskAccess === 'boolean' ? response.fullDiskAccess : null,
        full_disk_access_settings_opened: response.fullDiskAccessPaneOpened === true,
        note: 'macOS shows its Accessibility (macOS 27: "System & App Protection Override") prompt only when permission is missing. Full Disk Access has no prompt: when it is missing, System Settings opens at Full Disk Access and Finder selects the helper app so it can be dragged into the list. Only the person at the computer can allow either.' };
    }
    const state = await this.snapshot();
    if (tool === 'ui_get_state') return this.describe(state, args);
    this.ready(state);
    await context.assertIdentity();
    return tool === 'ui_invoke' ? this.invoke(state, args, context) : this.adjust(state, args, context);
  }

  /**
   * Passive read of whether Pro Tools shows a dialog, for reporting while PTSL is busy (a session still loading).
   * Titles come from the helper's `dialogs` list when it provides one; older helpers report only modal true/false.
   * Never throws: a helper that cannot answer gives modal null.
   */
  async dialogs(): Promise<{ modal: boolean | null; titles: string[] | null; running: boolean | null }> {
    try {
      const state = await this.snapshot();
      return { modal: typeof state.modal === 'boolean' ? state.modal : null, titles: this.dialogTitles(state.dialogs), running: typeof state.running === 'boolean' ? state.running : null };
    } catch { return { modal: null, titles: null, running: null }; }
  }

  private dialogTitles(raw: unknown): string[] | null {
    if (!Array.isArray(raw)) return null;
    return raw.map(entry => typeof entry === 'string' ? entry : String(rec(entry).title ?? '')).filter(Boolean);
  }

  private describe(state: Row, args: Row): Row {
    const commands = rec(state.commands), controls = rec(state.controls);
    const dialogTitles = this.dialogTitles(state.dialogs);
    const mixGroups = Array.isArray(state.mixGroups)
      ? state.mixGroups.map(entry => {
        const row = rec(entry);
        return { name: String(row.name ?? ''), symbol: String(row.symbol ?? ''), active: row.active === true, all_group: row.allGroup === true };
      }).filter(group => group.name.length > 0)
      : null;
    const activeMixGroups = mixGroups ? mixGroups.filter(group => group.active).map(group => group.name) : null;
    const base = { running: state.running === true, accessibility_permission: state.trusted === true, full_disk_access: typeof state.fullDiskAccess === 'boolean' ? state.fullDiskAccess : null, frontmost: state.frontmost ?? null, app_active: state.appActive ?? null,
      window_kind: state.windowKind ?? null, dialog_open: state.modal ?? null, dialog_titles: dialogTitles, text_field_focused: state.textFocus ?? null, session_open: state.sessionOpen ?? null,
      document_identified: typeof state.sessionToken === 'string' && state.sessionToken !== 'no-session', selected_track_name: state.selectedTrackName ?? null,
      mix_groups: mixGroups, active_mix_groups: activeMixGroups,
      ...(mixGroups ? { mix_groups_note: 'Read from the Edit window Group List (EdGp). Global Suspend All Groups (⌘⇧G) is not readable here.' } : {}),
      menu_scan_complete: state.menuScanComplete ?? null,
      ...(state.trusted === true ? {} : { how_to_enable: 'Allow "Pro Tools MCP UI Bridge" under System Settings > Privacy & Security > Accessibility (named "System & App Protection Override" on macOS 27), or call ui_request_permission.' }) };
    if (args.command !== undefined) {
      const command = this.commands.get(String(args.command));
      if (!command) throw new Error(`Unknown UI command: ${String(args.command)}`);
      return { ...base, command: { ...command, permission: CATEGORY_PERMISSION[command.category] ?? 'advanced', ...rec(commands[command.id]) } };
    }
    const category = args.category === undefined ? undefined : String(args.category);
    const listed = [...this.commands.values()].filter(command => category === undefined || command.category === category);
    const unavailable: Record<string, number> = {};
    const available = listed.flatMap(command => {
      const live = rec(commands[command.id]);
      if (live.available === true) return [{ id: command.id, label: command.label, category: command.category, state: live.state ?? null }];
      const reason = String(live.reason ?? 'not_reported'); unavailable[reason] = (unavailable[reason] ?? 0) + 1; return [];
    });
    return { ...base, categories: [...new Set([...this.commands.values()].map(command => command.category))], available_commands: available, unavailable_command_reasons: unavailable,
      controls: Object.fromEntries(uiAdjustControls.map(id => [id, rec(controls[id])])),
      note: 'available means the menu item or control exists and is enabled now. It is not evidence that the command has been tested end to end.' };
  }

  private async transportEvidence(context: UiContext, requireStopped: boolean): Promise<Row> {
    const transport = await context.transport(), observedAt = Date.now();
    if (transport.record_armed || /record/i.test(transport.state)) throw new Error('Transport is record-armed or recording; UI mix and automation actions are refused');
    const stopped = /stopped/i.test(transport.state), playing = /playing/i.test(transport.state);
    if (requireStopped ? !stopped : !stopped && !playing) throw new Error(`Transport state ${transport.state} does not allow this action${requireStopped ? '; stop playback first' : ''}`);
    return { transportStopped: stopped, transportState: stopped ? 'TransportStopped' : 'TransportPlaying', recordArmed: false, transportObservedAt: observedAt };
  }

  private outcome(response: Row, extra: Row): Row {
    const { id: _id, state, ...result } = response;
    // Identity tokens are internal to one helper process and mean nothing to a caller.
    if (result.displayObservation) { const { originSessionToken: _token, ...shown } = rec(result.displayObservation); result.displayObservation = shown; }
    // On a refusal, say what the helper saw so the caller can tell focus loss from a dialog or a changed document.
    const seen = rec(state);
    const seenDialogs = this.dialogTitles(seen.dialogs);
    const helperState = response.ok === true ? {} : { helper_state: { frontmost: seen.frontmost ?? null, dialog_open: seen.modal ?? null,
      ...(seenDialogs?.length ? { dialog_titles: seenDialogs } : {}),
      text_field_focused: seen.textFocus ?? null, session_open: seen.sessionOpen ?? null, document_identified: typeof seen.sessionToken === 'string' } };
    const delivered = typeof response.delivered === 'boolean' ? response.delivered : null;
    return { ...extra, ...result, ...helperState, ok: response.ok === true, delivered, verified: response.verified === true,
      note: response.verified === true ? 'The helper observed the expected menu, control or window change.'
        : delivered === null ? 'The helper could not confirm delivery. Inspect Pro Tools before repeating the action.'
        : delivered === false ? 'The helper reported that it did not deliver the action.'
        : 'macOS accepted the action. Read the affected state to check whether the edit, save, export or render finished.' };
  }

  private async invoke(state: Row, args: Row, context: UiContext): Promise<Row> {
    const command = this.commands.get(String(args.command))!;
    const effect = AUDIO_PROCESSING[command.id];
    if (effect && args.confirm_audio_processing !== true) {
      throw new Error(`${effect} Nothing was sent. Check the selection and the plug-in window first, then repeat with confirm_audio_processing:true.`);
    }
    const live = rec(rec(state.commands)[command.id]);
    if (live.available !== true) throw new Error(`UI command ${command.id} is not available now: ${String(live.reason ?? 'not reported by Pro Tools')}`);
    const fields: Row = { command: command.id, expectedPid: state.pid, expectedSessionToken: state.sessionToken };
    // Window toggles are sent against the visibility just observed, so a second caller cannot flip it back unnoticed.
    if (typeof live.state === 'boolean' && (command.category === 'repair' || command.id === 'window_mix')) {
      fields.expectedWindowVisible = live.state;
      if (command.id === 'window_mix' && live.state) fields.expectedWindowId = live.targetWindowId;
    }
    if (AUTOMATION_MODES.has(command.id)) Object.assign(fields, await this.transportEvidence(context, false));
    context.beginWrite?.();
    const response = await this.ui.request('invoke', { ...fields, deadline: Date.now() + 8000, requestSentAt: Date.now() }, 9000);
    return this.outcome(response, { command: command.id, label: command.label, state_before: live.state ?? null,
      ...(effect && response.delivered === true ? { audio_processing: 'The button press was sent once. Whether processing finished, and what it produced, was not checked: compare the clip list and timeline before and after, and listen. Pro Tools Undo reverts a render on the timeline; the rendered files stay on disk.' } : {}) });
  }

  private async adjust(state: Row, args: Row, context: UiContext): Promise<Row> {
    const control = args.control as typeof uiAdjustControls[number];
    const ticks = args.ticks;
    if (typeof ticks !== 'number' || !Number.isInteger(ticks) || ticks === 0 || Math.abs(ticks) > 10) throw new Error('ticks must be a non-zero integer from -10 to 10');
    const live = rec(rec(state.controls)[control]);
    if (live.available !== true) throw new Error(`Control ${control} is not available now: ${String(live.reason ?? 'not reported by Pro Tools')}`);
    const fields: Row = { control, ticks, expectedPid: state.pid, expectedSessionToken: state.sessionToken };
    if (control === 'selected_fader' || control === 'selected_pan' || control === 'clip_gain') {
      if (typeof state.selectedTrackToken !== 'string') throw new Error('Exactly one track must be selected for this control');
      if (args.expected_track_name !== undefined && args.expected_track_name !== state.selectedTrackName) {
        throw new Error(`Selected track is ${JSON.stringify(state.selectedTrackName)}, not the expected ${JSON.stringify(args.expected_track_name)}; no adjustment was sent`);
      }
      fields.expectedSelectedTrackToken = state.selectedTrackToken;
      Object.assign(fields, await this.transportEvidence(context, control === 'clip_gain'));
      if (control === 'clip_gain') {
        if (typeof state.editCounterToken !== 'string') throw new Error('The edit selection could not be identified for a clip-gain adjustment');
        fields.expectedEditCounterToken = state.editCounterToken;
      }
    }
    const selectionBefore = control === 'clip_gain' ? await context.editSelection?.() : undefined;
    context.beginWrite?.();
    let response = await this.ui.request('adjust', { ...fields, deadline: Date.now() + 8000 }, 9000);
    let continued: Row | undefined;
    const first = response.stepsCompleted;
    // Observed: the first clip-gain nudge after a selection change stops part-way with
    // clip_gain_selection_changed although PTSL shows the same range and tracks. The edit window's
    // counters refresh only once the helper brings it forward, so the token taken before was stale.
    // The stop is exact (stepsCompleted keys were sent), so when PTSL confirms nothing changed the
    // remaining steps are sent once against a fresh token.
    if (control === 'clip_gain' && response.outcome === 'clip_gain_selection_changed' && typeof first === 'number' && Number.isInteger(first) &&
        first >= 0 && first < Math.abs(ticks) && response.delivered === (first > 0) && selectionBefore !== undefined) {
      const selectionAfter = await context.editSelection!();
      const fresh = await this.snapshot();
      const same = isDeepStrictEqual(selectionBefore, selectionAfter) && fresh.sessionToken === state.sessionToken && fresh.pid === state.pid &&
        fresh.selectedTrackToken === state.selectedTrackToken && typeof fresh.editCounterToken === 'string' && fresh.modal === false && fresh.textFocus === false;
      continued = { first_outcome: response.outcome, first_steps: first, selection_unchanged: same };
      if (same) {
        await context.assertIdentity();
        const remaining = Math.sign(ticks) * (Math.abs(ticks) - first);
        const second = await this.ui.request('adjust', { ...fields, ticks: remaining, expectedEditCounterToken: fresh.editCounterToken,
          ...await this.transportEvidence(context, true), deadline: Date.now() + 8000 }, 9000);
        response = { ...second, stepsCompleted: first + Number(second.stepsCompleted ?? 0), delivered: first > 0 ? true : second.delivered };
      }
    }
    const steps = Number(response.stepsCompleted ?? 0);
    return this.outcome(response, { control, ticks, selected_track_name: state.selectedTrackName ?? null,
      ...(control === 'clip_gain'
        // The helper reports the control's label here ("Clip Gain"), not a level; the clip's dB is not readable through it.
        ? { value_before: typeof live.value === 'number' ? live.value : null, estimated_change_db: Number.isInteger(steps) ? Math.sign(ticks) * steps * 0.5 : null,
          estimate_note: 'Assumes the Pro Tools default Clip Gain Nudge of 0.5 dB per step (Preferences > Editing); the clip\'s absolute gain is not read.',
          ...(continued ? { continued_after_selection_check: continued, ...(continued.selection_unchanged ? {} : { remaining_ticks: Math.sign(ticks) * (Math.abs(ticks) - Number(first)) }) } : {}) }
        : { value_before: live.value ?? null }) });
  }
}
