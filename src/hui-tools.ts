import type { Permission } from './policy.js';
import type { UiGateway } from './ui-bridge.js';

type Row = Record<string, unknown>;
export const huiToolNames = ['hui_get_state', 'hui_set_fader', 'hui_write_fader_ramp', 'hui_strip_switch', 'hui_bank'] as const;
export const huiStripSwitches = { select: 1, mute: 2, solo: 3 } as const;
const rec = (value: unknown): Row => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
export interface HuiContext {
  transport(): Promise<{ state: string; record_armed: boolean }>;
  assertIdentity(): Promise<void>;
}
const SETUP = 'In Pro Tools open Setup > Peripherals > MIDI Controllers and add one controller: Type HUI, Receive From "Pro Tools MCP HUI (to Pro Tools)", Send To "Pro Tools MCP HUI (from Pro Tools)", # Ch\'s 8. The two ports exist only while this server is running.';

/**
 * A virtual HUI control surface: the public substitute for the private track-control
 * and automation-breakpoint API. Pro Tools shows eight tracks at a time on a HUI; every
 * write names the strip it expects so a changed bank cannot redirect it to another track.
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

  private strip(state: Row, args: Row): Row {
    const channel = args.channel;
    if (typeof channel !== 'number' || !Number.isInteger(channel) || channel < 0 || channel > 7) throw new Error('channel must be an integer from 0 to 7 (the strip position in the current bank)');
    if (state.host_connected !== true) throw new Error(`Pro Tools is not talking to the virtual HUI. ${SETUP}`);
    const strip = rec((state.strips as unknown[] | undefined)?.[channel]);
    if (typeof args.expected_strip_name !== 'string' || !args.expected_strip_name) throw new Error('expected_strip_name is required: the name hui_get_state shows for that strip');
    if (strip.name !== args.expected_strip_name) {
      throw new Error(`Strip ${channel} shows ${JSON.stringify(strip.name ?? '')}, not the expected ${JSON.stringify(args.expected_strip_name)}; the bank may have changed. Nothing was sent.`);
    }
    return strip;
  }

  private async send(op: string, fields: Row, timeoutMs: number): Promise<Row> {
    const response = await this.hui.request(op, fields, timeoutMs);
    if (response.ok !== true) throw new Error(`The HUI helper refused ${op}: ${String(response.error ?? 'unknown error')}`);
    const { id: _id, ok: _ok, ...rest } = response;
    return rest;
  }

  async execute(tool: string, args: Row, context: HuiContext): Promise<Row> {
    const state = await this.state();
    if (tool === 'hui_get_state') {
      return { ...state, fader_unit: 'raw 14-bit HUI position, 0–16383; not decibels',
        ...(state.host_connected === true ? {} : { how_to_connect: SETUP }),
        note: 'A HUI shows eight tracks at a time, with names shortened to four characters. A fader or light is null until Pro Tools has sent it.' };
    }
    await context.assertIdentity();
    if (tool === 'hui_bank') {
      if (state.host_connected !== true) throw new Error(`Pro Tools is not talking to the virtual HUI. ${SETUP}`);
      if (args.direction !== 'left' && args.direction !== 'right') throw new Error('direction must be "left" or "right"');
      if (args.by !== undefined && args.by !== 'bank' && args.by !== 'channel') throw new Error('by must be "bank" or "channel"');
      const names = (strips: unknown): unknown[] => (strips as Row[] | undefined ?? []).map(strip => strip.name);
      const sent = await this.send('bank', { direction: args.direction, by: args.by ?? 'bank' }, 3000);
      // Pro Tools redraws the strips after a bank change; give it a moment before reading them back.
      await new Promise(resolve => setTimeout(resolve, 400));
      const after = await this.state();
      return { ...sent, strip_names_before: names(state.strips), strip_names_after: names(after.strips), verified: JSON.stringify(names(state.strips)) !== JSON.stringify(names(after.strips)) };
    }
    const strip = this.strip(state, args);
    const transport = await context.transport();
    if (transport.record_armed || /record/i.test(transport.state)) throw new Error('Transport is record-armed or recording; HUI mix writes are refused');
    if (tool === 'hui_strip_switch') {
      const port = huiStripSwitches[args.switch as keyof typeof huiStripSwitches];
      const before = rec(strip.leds)[String(args.switch)] ?? null;
      const sent = await this.send('switch', { zone: args.channel, port, action: 'click' }, 3000);
      await new Promise(resolve => setTimeout(resolve, 300));
      const after = rec(rec(((await this.state()).strips as unknown[])[args.channel as number]).leds)[String(args.switch)] ?? null;
      return { ...sent, switch: args.switch, light_before: before, light_after: after, verified: before !== null && after !== null && before !== after,
        note: 'The switch toggles. verified means the strip light changed; with groups or solo modes other tracks can change too.' };
    }
    if (tool === 'hui_set_fader') {
      const value = args.value;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 16383) throw new Error('value must be an integer HUI position from 0 to 16383');
      const sent = await this.send('fader', { channel: args.channel, value, touch: true }, 3000);
      await new Promise(resolve => setTimeout(resolve, 300));
      const after = rec(((await this.state()).strips as unknown[])[args.channel as number]).fader ?? null;
      // HUI faders resolve about ten bits, so Pro Tools echoes a nearby value rather than the exact one.
      return { ...sent, fader_before: strip.fader ?? null, fader_after: after, verified: typeof after === 'number' && Math.abs(after - value) <= 32,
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
      const sent = await this.send('ramp', { channel: args.channel, points }, last + 5000);
      const end = await context.transport();
      return { ...sent, transport_at_start: transport.state, transport_at_end: end.state, verified: false,
        note: 'The fader was moved in real time while touched. Whether automation was recorded depends on the track automation mode and write-enables; check the volume lane or play it back. Nothing was retried.' };
    }
    throw new Error(`Unknown HUI tool: ${tool}`);
  }
}
