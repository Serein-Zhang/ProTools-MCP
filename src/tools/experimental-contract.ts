import { z } from 'zod';
import { TRACK_FORMATS } from './track-tools.js';

type Row = Record<string, unknown>;
const text = z.string().min(1).max(256).refine(value => value.trim().length > 0 && !/[\u0000-\u001f\u007f-\u009f]/u.test(value));
const path = z.string().min(1).max(4096).refine(value => !/[\u0000-\u001f\u007f-\u009f]/u.test(value));
const finite = z.number().finite();
const nativeEnum = z.union([text, z.number().int().min(-2147483648).max(2147483647)]);
const sample = z.string().regex(/^(?:0|[1-9]\d*)$/).max(19).refine(value => value.length <= 19 && /^(?:0|[1-9]\d*)$/.test(value) && BigInt(value) <= 9223372036854775807n);
const guard = { expected_session_path: path.optional(), acknowledge_foreground_control: z.literal(true).optional() };
const slot = z.enum(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J']);
const trackIds = z.array(text).min(1).max(16).refine(ids => new Set(ids).size === ids.length);
const clip = z.strictObject({ track_id: text, name: text, start_sample: sample, end_sample: sample })
  .refine(value => value.start_sample.length <= 19 && value.end_sample.length <= 19 &&
    /^(?:0|[1-9]\d*)$/.test(value.start_sample) && /^(?:0|[1-9]\d*)$/.test(value.end_sample) && BigInt(value.start_sample) < BigInt(value.end_sample));
const clipBase = { ...guard, expected_clip: clip };
const clipPoint = z.strictObject({ sample, gain_db: finite });
const clipSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...clipBase, action: z.literal('read') }),
  z.strictObject({ ...clipBase, action: z.literal('set_absolute'), gain_db: finite }),
  z.strictObject({ ...clipBase, action: z.literal('set_display'), view: z.enum(['line', 'info']), visible: z.boolean() }),
  z.strictObject({ ...clipBase, action: z.literal('set_bypass'), bypassed: z.boolean() }),
  z.strictObject({ ...clipBase, action: z.literal('clear_envelope') }),
  z.strictObject({ ...clipBase, action: z.literal('set_envelope_points'), points: z.array(clipPoint).min(1).max(16) }),
]).superRefine((value, ctx) => {
  if (value.action !== 'set_envelope_points') return;
  if (value.expected_clip.start_sample.length > 19 || value.expected_clip.end_sample.length > 19 ||
      !/^(?:0|[1-9]\d*)$/.test(value.expected_clip.start_sample) || !/^(?:0|[1-9]\d*)$/.test(value.expected_clip.end_sample) ||
      value.points.some(point => point.sample.length > 19 || !/^(?:0|[1-9]\d*)$/.test(point.sample))) return;
  let previous = -1n;
  for (const point of value.points) {
    const current = BigInt(point.sample);
    if (current <= previous || current < BigInt(value.expected_clip.start_sample) || current >= BigInt(value.expected_clip.end_sample)) {
      ctx.addIssue({ code: 'custom', message: 'Envelope samples must be unique, ascending and inside the clip.' });
      break;
    }
    previous = current;
  }
});
const sendBase = { ...guard, track_id: text, slot };
const destination = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('bus'), name: text }),
  z.strictObject({ kind: z.literal('output'), name: text }),
  z.strictObject({ kind: z.literal('new_aux'), name: text, format: z.enum(['mono', 'stereo']) }),
]);
const sendSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...sendBase, action: z.literal('assign'), destination }),
  z.strictObject({ ...sendBase, action: z.literal('read_level') }),
  z.strictObject({ ...sendBase, action: z.literal('set_level'), value: finite, value_unit: z.enum(['db', 'ax_value']) }),
]);
const pluginBase = { ...guard, track_id: text, slot, plugin_name: text };
const pluginSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...pluginBase, action: z.literal('insert') }),
  z.strictObject({ ...pluginBase, action: z.literal('remove') }),
  z.strictObject({ ...pluginBase, action: z.literal('open') }),
  z.strictObject({ ...pluginBase, action: z.literal('read_parameter'), parameter_label: text }),
  z.strictObject({ ...pluginBase, action: z.literal('set_parameter'), parameter_label: text, value: z.union([finite, z.boolean(), text]) }),
]);
const trackBase = { ...guard, track_ids: trackIds };
const trackSchema = z.union([
  z.strictObject({ ...trackBase, action: z.literal('move_to_new_folder'), folder_name: text, folder_type: z.literal('basic') }),
  z.strictObject({ ...trackBase, action: z.literal('move_to_new_folder'), folder_name: text, folder_type: z.literal('routing'), folder_format: z.enum(TRACK_FORMATS as [string, ...string[]]), assign_tracks_to_folder: z.boolean() }),
  z.strictObject({ ...trackBase, action: z.literal('move_to_folder'), folder_id: text }),
  z.strictObject({ ...trackBase, action: z.literal('move_to_top_level') }),
  z.strictObject({ ...trackBase, action: z.literal('reorder'), anchor_track_id: text, position: z.enum(['before', 'after']) })
    .refine(value => !value.track_ids.includes(value.anchor_track_id)),
]);
const atmosSchema = z.union([
  z.strictObject({ ...guard, action: z.literal('create_map_and_assign'), track_id: text, output_name: text,
    object_name: text, renderer_id: z.number().int().min(1).max(128), object_group: text.optional(), acknowledge_track_is_not_lfe: z.literal(true) }),
  // 渲染器里已经建好并映射的对象：只在轨道上选对象并切到对象模式。
  z.strictObject({ ...guard, action: z.literal('assign_object'), track_id: text, object_name: text, acknowledge_track_is_not_lfe: z.literal(true) }),
]);
const atmosPublished = z.strictObject({ ...guard,
  action: z.enum(['create_map_and_assign', 'assign_object'])
    .describe('assign_object needs only track_id, object_name and the LFE acknowledgement and uses an Object already defined and mapped on the I/O Renderer page; create_map_and_assign also needs output_name and renderer_id.'),
  track_id: text, object_name: text, output_name: text.optional(), renderer_id: z.number().int().min(1).max(128).optional(),
  object_group: text.optional(), acknowledge_track_is_not_lfe: z.literal(true) });
// MCP 的工具清单要求顶层是 object；上面四个按 action 分支的联合类型直接发布会变成空参数表，
// 客户端就没法传对象和数组。这里给清单用一份摊平的定义，真正的校验仍由上面的联合类型在调用时完成。
const clipPublished = z.strictObject({ ...clipBase,
  action: z.enum(['read', 'set_absolute', 'set_display', 'set_bypass', 'clear_envelope', 'set_envelope_points'])
    .describe('read and clear_envelope take no extra field; set_absolute needs gain_db; set_display needs view and visible; set_bypass needs bypassed; set_envelope_points needs points.'),
  gain_db: finite.optional(), view: z.enum(['line', 'info']).optional(), visible: z.boolean().optional(), bypassed: z.boolean().optional(),
  points: z.array(clipPoint).min(1).max(16).optional().describe('Ascending samples inside the clip.') });
const sendPublished = z.strictObject({ ...sendBase,
  action: z.enum(['assign', 'read_level', 'set_level']).describe('assign needs destination; read_level takes no extra field; set_level needs value and value_unit.'),
  destination: destination.optional(), value: finite.optional(), value_unit: z.enum(['db', 'ax_value']).optional() });
const pluginPublished = z.strictObject({ ...pluginBase,
  action: z.enum(['insert', 'remove', 'open', 'read_parameter', 'set_parameter']).describe('read_parameter needs parameter_label; set_parameter needs parameter_label and value.'),
  parameter_label: text.optional(), value: z.union([finite, z.boolean(), text]).optional() });
const trackPublished = z.strictObject({ ...trackBase,
  action: z.enum(['move_to_new_folder', 'move_to_folder', 'move_to_top_level', 'reorder'])
    .describe('move_to_new_folder needs folder_name and folder_type (routing also needs folder_format and assign_tracks_to_folder); move_to_folder needs folder_id; move_to_top_level takes no extra field and moves tracks out of their folders; reorder needs anchor_track_id and position.'),
  folder_name: text.optional(), folder_type: z.enum(['basic', 'routing']).optional(), folder_format: z.enum(TRACK_FORMATS as [string, ...string[]]).optional(),
  assign_tracks_to_folder: z.boolean().optional(), folder_id: text.optional(), anchor_track_id: text.optional(), position: z.enum(['before', 'after']).optional() });
const signalSchema = z.strictObject({ expected_session_path: path.optional(), acknowledge_host_limitations: z.literal(true).optional(),
  params: z.strictObject({ name: text, type: nativeEnum, format: nativeEnum }) });

export const experimentalToolDefinitions = [
  { name: 'create_signal_path_experimental', description: 'Experimental native signal-path creation. Requires routing permission. Does not create external Atmos mappings; no retry or save.', schema: signalSchema, read: false },
  { name: 'ui_clip_gain_experimental', description: 'Experimental foreground Clip Gain read or edit bound to an exact selected clip. Requires editing and navigation permissions. Unsupported structures fail closed.', schema: clipSchema, published: clipPublished, read: false, destructive: true },
  { name: 'ui_send_experimental', description: 'Experimental foreground Send assignment or static level on the selected track and slot. Requires routing permission.', schema: sendSchema, published: sendPublished, read: false, destructive: true },
  { name: 'ui_plugin_experimental', description: 'Experimental foreground insert or parameter operation bound to the selected track, insert slot and plugin. Requires mix permission.', schema: pluginSchema, published: pluginPublished, read: false, destructive: true },
  { name: 'ui_track_structure_experimental', description: 'Experimental foreground move to folder or reorder. Requires tracks and navigation permissions; routing permission is additionally required for routing folder assignment.', schema: trackSchema, published: trackPublished, read: false },
  { name: 'ui_atmos_object_experimental', description: 'Experimental foreground external Renderer output mapping and Object assignment. Requires routing and navigation permissions and verification that the track is not LFE.', schema: atmosSchema, published: atmosPublished, read: false },
] as const;
export const experimentalToolNames: readonly string[] = experimentalToolDefinitions.map(definition => definition.name);
export const isExperimentalTool = (name: string): boolean => experimentalToolNames.includes(name);
export function experimentalFailure(code: string, message: string, details: Row = {}): Row {
  return { ok: false, experimental: true, delivered: false, verified: false, outcome: 'not_sent', error_code: code,
    verification_scope: [], readback: {}, error: message, warnings: [], ...details };
}
