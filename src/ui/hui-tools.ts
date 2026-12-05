import type { Permission } from '../policy.js';
import type { UiGateway } from './ui-bridge.js';

type Row = Record<string, unknown>;
export const huiToolNames = ['hui_get_state', 'hui_set_fader', 'hui_write_fader_ramp', 'hui_strip_switch', 'hui_bank'] as const;
export const huiStripSwitches = { select: 1, mute: 2, solo: 3 } as const;
const rec = (value: unknown): Row => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
export interface HuiContext {
  transport(): Promise<{ state: string; record_armed: boolean }>;
  assertIdentity(): Promise<void>;
  beginWrite?(): void;
}
const SETUP = 'In Pro Tools open Setup > Peripherals > MIDI Controllers and add one controller: Type HUI, Receive From "Pro Tools MCP HUI (to Pro Tools)", Send To "Pro Tools MCP HUI (from Pro Tools)", # Ch\'s 8. If "Pro Tools MCP HUI (to Pro Tools)" is missing from the Receive list, first tick it in Setup > MIDI > MIDI Input Devices. With several HUIs configured, each covers the next eight visible tracks in controller order. The two ports exist only while this server is running.';

/**
 * A virtual HUI control surface, not an automation-curve reader. Pro Tools shows
 * eight tracks at a time; every write names the strip it expects to address.
 * Fader values are raw 14-bit HUI positions (0–16383), not decibels.
 */
export class HuiTools {
  constructor(private readonly hui: UiGateway) {}

  permissionFor(tool: string, args: Row): Permission | undefined {
    if (tool === 'hui_get_state') return undefined;
    if (tool === 'hui_bank') return 'navigation';
    if (tool === 'hui_strip_switch') {
      if (!Object.hasOwn(huiStripSwitches, String(args.switch))) throw new Error(`Unknown strip switch; use one of ${Object.keys(huiStripSwitches).join(', ')}`);
      return args.switch === 'select' ? 'navigation' : 'mix';
    }
    return 'mix';
  }

  private async state(): Promise<Row> {
    const response = await this.hui.request('status', {}, 4000);
    if (response.error === 'hui_in_use_by_another_client') {
      throw new Error('Another AI client is using the virtual HUI. Only one Pro Tools MCP server can own its MIDI ports at a time; finish there or close that client first.');
    }
    if (response.ok !== true) throw new Error(`The HUI helper is unavailable: ${String(response.error ?? 'unknown error')}`);
    return rec(response.state);
  }

  private assertStrip(state: Row, args: Row): void {
    const channel = args.channel;
    if (typeof channel !== 'number' || !Number.isInteger(channel) || channel < 0 || channel > 7) throw new Error('channel must be an integer from 0 to 7 (the strip position in the current bank)');
    if (state.host_connected !== true) throw new Error(`Pro Tools is not talking to the virtual HUI. ${SETUP}`);
    const strip = rec((state.strips as unknown[] | undefined)?.[channel]);
    if (typeof args.expected_strip_name !== 'string' || !args.expected_strip_name) throw new Error('expected_strip_name is required: the name hui_get_state shows for that strip');
    if (strip.name !== args.expected_strip_name) {
      throw new Error(`Strip ${channel} shows ${JSON.stringify(strip.name ?? '')}, not the expected ${JSON.stringify(args.expected_strip_name)}; the bank may have changed. Nothing was sent.`);
    }
  }

  private async send(op: string, fields: Row, state: Row, timeoutMs: number, context: HuiContext): Promise<Row> {
    if (typeof state.bank_token !== 'string' || !state.bank_token) throw new Error('The HUI helper does not support guarded writes. Rebuild the native HUI helper.');
    await context.assertIdentity();
    context.beginWrite?.();
    const response = await this.hui.request(op, { ...fields, expected_bank_token: state.bank_token }, timeoutMs);
    if (response.ok !== true) {
      const error = String(response.error ?? 'unknown error');
      const progress = typeof response.sent_messages !== 'number' ? ''
        : ` ${response.sent_messages} MIDI messages were sent before the stop. The touch or button release ${response.release_sent === true ? 'was sent' : 'could not be confirmed'}.`;
      throw new Error(`The HUI helper stopped ${op}: ${error}.${progress}`);
    }
    const { id: _id, ok: _ok, ...rest } = response;
    return rest;
  }

  private async readback(state: Row, args: Row, beforeRevision: unknown, control: string): Promise<unknown> {
    if (typeof beforeRevision !== 'number') return null;
    const after = await this.state();
    const index = args.channel as number;
    const strip = rec((after.strips as unknown[] | undefined)?.[index]);
    if (after.host_connected !== true || after.bank_token !== state.bank_token || strip.name !== args.expected_strip_name) return null;
    const feedback = rec((after.feedback as unknown[] | undefined)?.[index]);
    const revision = control === 'fader' ? feedback.fader_revision : rec(feedback.led_revisions)[control];
    return typeof revision === 'number' && revision > beforeRevision
      ? (control === 'fader' ? strip.fader : rec(strip.leds)[control]) ?? null : null;
  }

  async execute(tool: string, args: Row, context: HuiContext): Promise<Row> {
    const state = await this.state();
    if (tool === 'hui_get_state') {
      const { bank_token: _token, feedback: _feedback, ...surface } = state;
      return { ...surface, fader_unit: 'raw 14-bit HUI position, 0–16383; not decibels',
        ...(state.host_connected === true ? {} : { how_to_connect: SETUP }),
        note: 'A HUI shows eight tracks at a time, with names shortened to four characters. A fader or light is null until Pro Tools has sent it.' };
    }
    if (tool === 'hui_bank') {
      if (state.host_connected !== true) throw new Error(`Pro Tools is not talking to the virtual HUI. ${SETUP}`);
      if (args.direction !== 'left' && args.direction !== 'right') throw new Error('direction must be "left" or "right"');
      if (args.by !== undefined && args.by !== 'bank' && args.by !== 'channel') throw new Error('by must be "bank" or "channel"');
      const names = (strips: unknown): unknown[] => (strips as Row[] | undefined ?? []).map(strip => strip.name);
      const sent = await this.send('bank', { direction: args.direction, by: args.by ?? 'bank' }, state, 3000, context);
      // Pro Tools redraws the strips after a bank change; give it a moment before reading them back.
      await new Promise(resolve => setTimeout(resolve, 400));
      const after = await this.state();
      return { ...sent, strip_names_before: names(state.strips), strip_names_after: names(after.strips), verified: after.host_connected === true && JSON.stringify(names(state.strips)) !== JSON.stringify(names(after.strips)) };
    }
    this.assertStrip(state, args);
    const transport = await context.transport();
    if (transport.record_armed || /record/i.test(transport.state)) throw new Error('Transport is record-armed or recording; HUI mix writes are refused');
    const target = { expected_strip_name: args.expected_strip_name };
    if (tool === 'hui_strip_switch') {
      const port = huiStripSwitches[args.switch as keyof typeof huiStripSwitches];
      const { before_value: before, before_revision: revision, ...sent } = await this.send('switch', { ...target, zone: args.channel, port, action: 'click' }, state, 3000, context);
      await new Promise(resolve => setTimeout(resolve, 300));
      const after = await this.readback(state, args, revision, String(args.switch));
      return { ...sent, switch: args.switch, light_before: before ?? null, light_after: after, verified: typeof before === 'boolean' && typeof after === 'boolean' && before !== after,
        note: 'The switch toggles. verified means the strip light changed; with groups or solo modes other tracks can change too.' };
    }
    if (tool === 'hui_set_fader') {
      const value = args.value;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 16383) throw new Error('value must be an integer HUI position from 0 to 16383');
      const { before_value: before, before_revision: revision, ...sent } = await this.send('fader', { ...target, channel: args.channel, value, touch: true }, state, 3000, context);
      await new Promise(resolve => setTimeout(resolve, 300));
      const after = await this.readback(state, args, revision, 'fader');
      // HUI faders resolve about ten bits, so Pro Tools echoes a nearby value rather than the exact one.
      return { ...sent, fader_before: before ?? null, fader_after: after, // 26.11.2 实机：Pro Tools 回显的推子位置都是 32 的整数倍（512 级），与请求值相差 0–48（如 10000→9952、14000→13952），容差取两级。
        verified: typeof after === 'number' && Math.abs(after - value) <= 64,
        note: 'With the track in an automation write mode and transport playing this writes automation; otherwise it sets the current level only.' };
    }
    if (tool === 'hui_write_fader_ramp') {
      const points = args.points;
      if (!Array.isArray(points) || points.length < 2 || points.length > 2000) throw new Error('points must hold 2–2000 {ms, value} entries');
      let last = -1;
      for (const [index, raw] of points.entries()) {
        const point = rec(raw);
        if (!Number.isInteger(point.ms) || !Number.isInteger(point.value) || (point.value as number) < 0 || (point.value as number) > 16383) throw new Error(`points[${index}] needs integer ms and a value from 0 to 16383`);
        if (index === 0 ? point.ms !== 0 : (point.ms as number) <= last) throw new Error('points must start at ms 0 and increase strictly');
        last = point.ms as number;
      }
      if (last > 600_000) throw new Error('One ramp may last at most 10 minutes');
      if (args.while_stopped !== true && !/playing/i.test(transport.state)) {
        throw new Error('Transport is not playing, so no automation would be written. Start playback with the track in Touch or Latch, or pass while_stopped:true to move the fader anyway.');
      }
      const sent = await this.send('ramp', { ...target, channel: args.channel, points }, state, last + 5000, context);
      const end = await context.transport();
      return { ...sent, transport_at_start: transport.state, transport_at_end: end.state, verified: false,
        note: 'The fader was moved in real time while touched. Whether automation was recorded depends on the track automation mode and write-enables; check the volume lane or play it back. Nothing was retried.' };
    }
    throw new Error(`Unknown HUI tool: ${tool}`);
  }
}
