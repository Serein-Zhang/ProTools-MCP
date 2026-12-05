import { isDeepStrictEqual } from 'node:util';
import type { CatalogCommand, PtslCatalog } from '../catalog.js';
import { PtslCommandError, ptslReadRejection, type PtslResult } from '../ptsl.js';

type Row = Record<string, unknown>;
type Catalog = Pick<PtslCatalog, 'getCommand' | 'validateRequest' | 'describeType'>;
export interface ExperimentalPtslContext {
  catalog: Catalog;
  tracks(): Promise<Row[]>;
  assertSession(): Promise<void>;
  requireStopped(): Promise<void>;
  read(command: CatalogCommand, body: Row): Promise<Row>;
  send(command: CatalogCommand, body: Row, permission: 'mix' | 'routing'): Promise<PtslResult>;
}
export class ExperimentalError extends Error {
  constructor(readonly code: string, message: string, readonly causeCode?: string) { super(message); }
}
const object = (value: unknown): Row => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
const axis = (status: string, evidence?: Row): Row => evidence ? { status, evidence } : { status };
const ids: Record<string, number> = { CreateSignalPath: 146, GetTrackControlInfo: 148, GetTrackControlBreakpoints: 149, SetTrackControlBreakpoints: 150,
  GetExportMixSourceList: 128, GetRendererOutSignalPath: 163, GetTrackMainOutputAssignments: 165 };
type DescriptorField = readonly [name: string, type: string, typeName?: string, repeated?: boolean];
const descriptorFields: Record<string, readonly DescriptorField[]> = {
  'ptsl.CreateSignalPathRequestBody': [
    ['signalpath_name', 'string'], ['signalpath_type', 'enum', 'ptsl.SignalPathType'], ['signalpath_format', 'enum', 'ptsl.StemFormat'],
  ],
  'ptsl.GetTrackControlInfoRequestBody': [
    ['track_ids', 'string', undefined, true], ['track_names', 'string', undefined, true], ['control_id', 'message', 'ptsl.TrackControlId'],
  ],
  'ptsl.GetTrackControlBreakpointsRequestBody': [
    ['track_id', 'string'], ['track_name', 'string'], ['control_id', 'message', 'ptsl.TrackControlId'],
  ],
  'ptsl.SetTrackControlBreakpointsRequestBody': [
    ['track_id', 'string'], ['track_name', 'string'], ['control_id', 'message', 'ptsl.TrackControlId'],
    ['breakpoints', 'message', 'ptsl.TrackControlBreakpoint', true], ['start_time', 'message', 'ptsl.TimelineLocation'],
    ['end_time', 'message', 'ptsl.TimelineLocation'], ['track_role', 'enum', 'ptsl.TrackRole'],
  ],
  'ptsl.TrackControlId': [
    ['section', 'enum', 'ptsl.TrackSectionId'], ['control_type', 'enum', 'ptsl.TrackControlType'],
    ['pan', 'message', 'ptsl.PanControlInfo'], ['plugin', 'message', 'ptsl.PluginControlInfo'],
  ],
  'ptsl.PanControlInfo': [
    ['pan_space', 'enum', 'ptsl.PanSpace'], ['parameter', 'enum', 'ptsl.PanControlParameter'], ['channel', 'enum', 'ptsl.StemChannel'],
  ],
  'ptsl.PluginControlInfo': [['multimono_index', 'int32'], ['control_id', 'string'], ['control_name', 'string']],
  'ptsl.TrackControlBreakpoint': [['time', 'message', 'ptsl.TimelineLocation'], ['value', 'float']],
  'ptsl.TimelineLocation': [['location', 'string'], ['time_type', 'enum', 'ptsl.TimelineLocationType']],
};
function assertDescriptor(catalog: Catalog, type: string): void {
  const expected = descriptorFields[type];
  if (!expected) return;
  let described: Row;
  try { described = catalog.describeType(type); } catch { throw new ExperimentalError('catalog_unavailable', `Missing descriptor ${type}.`); }
  const schema = object(described.schema);
  const fields = Array.isArray(schema.fields) ? schema.fields.map(object) : [];
  if (described.kind !== 'message' || schema.name !== type || fields.length !== expected.length || schema.totalFields !== expected.length ||
      expected.some(([name, fieldType, typeName, repeated], index) => {
        const found = fields.filter(field => field.name === name);
        const field = found[0];
        return found.length !== 1 || field!.number !== index + 1 || field!.type !== fieldType ||
          (field!.typeName ?? undefined) !== typeName || (field!.repeated === true) !== (repeated === true) ||
          field!.required === true || field!.oneof != null;
      })) throw new ExperimentalError('catalog_unavailable', `Descriptor ${type} does not match the pinned request contract.`);
  for (const [, fieldType, nested] of expected) {
    if (fieldType === 'message' && nested) assertDescriptor(catalog, nested);
  }
}
function command(catalog: Catalog, name: string, requestType: string | undefined): CatalogCommand {
  let value: CatalogCommand;
  try { value = catalog.getCommand(name); } catch { throw new ExperimentalError('unsupported_command', `Catalog does not contain ${name}.`); }
  if (value.id !== ids[name] || value.name.replace(/^CId_/, '') !== name || value.requestType !== requestType) {
    throw new ExperimentalError('catalog_unavailable', `Catalog command identity or request descriptor does not match ${name}.`);
  }
  if (requestType) assertDescriptor(catalog, requestType);
  return value;
}
function validate(catalog: Catalog, cmd: CatalogCommand, input: Row): void {
  try { catalog.validateRequest(cmd.name, input); }
  catch (error) { throw new ExperimentalError('invalid_request', error instanceof Error ? error.message : 'Invalid native request.'); }
}
function enumNumber(catalog: Catalog, type: string, value: unknown): number | null {
  const schema = object(catalog.describeType(type).schema);
  const values = Array.isArray(schema.values) ? schema.values.map(object) : [];
  const entry = values.find(item => item.name === value || item.number === value);
  return typeof entry?.number === 'number' ? entry.number : null;
}
function hostResponse(error: PtslCommandError): Row | null {
  if (!Object.keys(error.header).length && error.body === undefined && !error.commandErrors.length && !error.warnings.length) return null;
  return { header: error.header, body: error.body ?? null, warnings: error.warnings, errors: error.commandErrors };
}
function failureAfterSend(error: unknown, base: Row): Row {
  if (error instanceof PtslCommandError && error.outcome === 'failed' && !error.registrationRequired) {
    return { ...base, ok: false, delivered: true, verified: false, outcome: 'host_rejected', error_code: 'host_rejected',
      host_accepted: false, raw_host_response: hostResponse(error), error: error.message };
  }
  return { ...base, ok: false, delivered: null, verified: false, outcome: 'outcome_unknown', error_code: 'outcome_unknown',
    host_accepted: null, raw_host_response: error instanceof PtslCommandError ? hostResponse(error) : null,
    error: error instanceof Error ? error.message : String(error) };
}
interface Observation { status: 'observed' | 'unavailable'; count: number | null; error_code: string | null; items?: Row[] }
async function observe(context: ExperimentalPtslContext, cmd: CatalogCommand, params: Row, key: string): Promise<Observation> {
  try {
    validate(context.catalog, cmd, params);
    const response = await context.read(cmd, params);
    const value = response[key];
    if (!Array.isArray(value) || value.some(item => item === null || typeof item !== 'object' || Array.isArray(item))) {
      return { status: 'unavailable', count: null, error_code: 'unsupported_ui_structure' };
    }
    return { status: 'observed', count: value.length, error_code: null, items: value as Row[] };
  } catch (error) {
    return { status: 'unavailable', count: null, error_code: ptslReadRejection(error, cmd.name) ?? (error instanceof ExperimentalError ? error.code : 'outcome_unknown') };
  }
}
function summary(info: Observation, points: Observation): Row {
  return { control_info: { status: info.status, count: info.count, error_code: info.error_code },
    breakpoints: { status: points.status, count: points.count, error_code: points.error_code } };
}
function matchesPoints(actual: Row[], submitted: Row[]): boolean {
  if (actual.length !== submitted.length) return false;
  const types = ['TLType_Unknown', 'TLType_Samples', 'TLType_Ticks', 'TLType_Frames', 'TLType_MinSecs', 'TLType_TimeCode', 'TLType_BarsBeats', 'TLType_FeetFrames', 'TLType_Seconds'];
  return actual.every((point, index) => {
    const expected = submitted[index]!, a = object(point.time), b = object(expected.time);
    const an = typeof a.time_type === 'number' ? a.time_type : types.indexOf(String(a.time_type));
    const bn = typeof b.time_type === 'number' ? b.time_type : types.indexOf(String(b.time_type));
    return typeof point.value === 'number' && typeof expected.value === 'number' && Number.isFinite(point.value) &&
      Math.fround(point.value) === Math.fround(expected.value) && typeof a.location === 'string' && a.location === b.location && an > 0 && an === bn;
  });
}
export async function writeAutomation(params: Row, context: ExperimentalPtslContext): Promise<Row> {
  const write = command(context.catalog, 'SetTrackControlBreakpoints', 'ptsl.SetTrackControlBreakpointsRequestBody');
  const info = command(context.catalog, 'GetTrackControlInfo', 'ptsl.GetTrackControlInfoRequestBody');
  const points = command(context.catalog, 'GetTrackControlBreakpoints', 'ptsl.GetTrackControlBreakpointsRequestBody');
  validate(context.catalog, write, params);
  const tracks = await context.tracks();
  const selected = tracks.filter(track => params.track_id !== undefined ? track.id === params.track_id : track.name === params.track_name);
  if (!selected.length) throw new ExperimentalError('target_not_found', 'The exact track selector was not found.');
  if (selected.length !== 1) throw new ExperimentalError('target_ambiguous', 'The exact track selector matches multiple tracks.');
  const track = selected[0]!;
  if (typeof track.id !== 'string' || !track.id || track.id.includes('\0') || tracks.filter(row => row.id === track.id).length !== 1) {
    throw new ExperimentalError('target_ambiguous', 'The track does not have a unique, usable ID.');
  }
  const { track_name: _name, ...writeFields } = params;
  const writeParams = { ...writeFields, track_id: track.id };
  const infoParams = { track_ids: [track.id], control_id: params.control_id };
  const pointParams = { track_id: track.id, control_id: params.control_id };
  validate(context.catalog, write, writeParams);
  validate(context.catalog, info, infoParams); validate(context.catalog, points, pointParams);
  const beforeInfo = await observe(context, info, infoParams, 'control_info');
  const beforePoints = await observe(context, points, pointParams, 'breakpoints');
  const base: Row = { experimental: true, command: write.name, command_id: 150, track_id: track.id, track_name: track.name,
    value_unit: 'host_unspecified', host_accepted: null, raw_host_response: null, snapshot_before: summary(beforeInfo, beforePoints), snapshot_after: null,
    verification_scope: [], readback: { submitted_points: axis('unavailable'), outside_interval_unchanged: axis('unavailable') } };
  await context.assertSession(); await context.requireStopped();
  const current = (await context.tracks()).filter(row => row.id === track.id);
  if (current.length !== 1 || current[0]!.name !== track.name) throw new ExperimentalError('target_changed', 'Track identity changed before the breakpoint write.');
  await context.assertSession(); await context.requireStopped();
  let response: PtslResult;
  try { response = await context.send(write, writeParams, 'mix'); }
  catch (error) { return failureAfterSend(error, base); }
  base.host_accepted = true; base.raw_host_response = { header: response.header, body: response.body, warnings: response.warnings };
  try {
    await context.assertSession();
    const afterInfo = await observe(context, info, infoParams, 'control_info');
    const afterPoints = await observe(context, points, pointParams, 'breakpoints');
    await context.assertSession(); await context.requireStopped();
    const afterTracks = (await context.tracks()).filter(row => row.id === track.id && row.name === track.name);
    if (afterTracks.length !== 1) throw new ExperimentalError('target_changed', 'Track identity changed during readback.');
    base.snapshot_after = summary(afterInfo, afterPoints);
    const submitted = params.breakpoints as Row[];
    const sameControl = (observation: Observation) => observation.items?.length === 1 && isDeepStrictEqual(observation.items[0]?.control_id, params.control_id);
    const evidence = params.track_role !== 1 && params.track_role !== 'TRole_Renderer' && beforePoints.status === 'observed' &&
      sameControl(beforeInfo) && sameControl(afterInfo) && afterPoints.status === 'observed' && submitted.length > 0;
    const range = params.start_time !== undefined;
    const claimed = new Set<number>();
    const matches = evidence && (range
      ? submitted.every(point => {
        let match = -1;
        for (let index = 0; index < afterPoints.items!.length; index++) {
          if (!matchesPoints([afterPoints.items![index]!], [point])) continue;
          if (match !== -1) return false;
          match = index;
        }
        if (match === -1 || claimed.has(match)) return false;
        claimed.add(match);
        return true;
      })
      : matchesPoints(afterPoints.items!, submitted));
    base.readback = { submitted_points: axis(evidence ? matches ? 'matched' : 'mismatch' : 'unavailable', evidence ? { count: submitted.length } : undefined),
      outside_interval_unchanged: axis('unavailable') };
    if (evidence && !matches) return { ...base, ok: false, delivered: true, verified: false, outcome: 'outcome_unknown', error_code: 'readback_mismatch', error: 'The readable curve differs from the submitted points.' };
    if (matches && !range) return { ...base, ok: true, delivered: true, verified: true, outcome: 'verified', error_code: null, verification_scope: ['submitted_points'] };
    return { ...base, ok: true, delivered: true, verified: false, outcome: 'delivered_unverified', error_code: null,
      verification_scope: matches ? ['submitted_points'] : [] };
  } catch (error) {
    return { ...base, snapshot_after: null, readback: { submitted_points: axis('unavailable'), outside_interval_unchanged: axis('unavailable') },
      ok: false, delivered: true, verified: false, outcome: 'outcome_unknown', error_code: 'outcome_unknown',
      cause_code: error instanceof ExperimentalError ? error.code : 'session_changed', error: error instanceof Error ? error.message : String(error) };
  }
}
async function signalSnapshot(context: ExperimentalPtslContext): Promise<Row> {
  const names: Row = {};
  let list: CatalogCommand | undefined;
  try { list = command(context.catalog, 'GetExportMixSourceList', 'ptsl.GetExportMixSourceListRequestBody'); } catch { /* Optional read evidence. */ }
  for (const [key, type] of Object.entries({ bus: 'EMSType_Bus', output: 'EMSType_Output', physical_out: 'EMSType_PhysicalOut', renderer: 'EMSType_Renderer' })) {
    if (!list) { names[key] = null; continue; }
    try { const params = { type }; validate(context.catalog, list, params); const response = await context.read(list, params); names[key] = Array.isArray(response.source_list) ? response.source_list : null; }
    catch { names[key] = null; }
  }
  let renderer: Row | null = null;
  try { const cmd = command(context.catalog, 'GetRendererOutSignalPath', undefined); validate(context.catalog, cmd, {}); const response = await context.read(cmd, {}); const row = object(response.signalpath_info); if (Object.keys(row).length) renderer = row; }
  catch { /* The query is optional evidence, never a fallback write. */ }
  const references: Row[] = [];
  try {
    const tracks = await context.tracks();
    const cmd = command(context.catalog, 'GetTrackMainOutputAssignments', 'ptsl.GetTrackMainOutputAssignmentsRequestBody');
    const trackIds = tracks.slice(0, 128).flatMap(track => typeof track.id === 'string' ? [track.id] : []);
    if (trackIds.length) {
      const params = { track_ids: trackIds }; validate(context.catalog, cmd, params);
      try { references.push({ track_ids: trackIds, response: await context.read(cmd, params), scope: 'unattributed_flat_list' }); } catch { /* Optional evidence. */ }
    }
  } catch { /* Optional evidence. */ }
  return { names, renderer, track_output_references: references };
}
export async function createSignalPath(params: Row, context: ExperimentalPtslContext): Promise<Row> {
  const write = command(context.catalog, 'CreateSignalPath', 'ptsl.CreateSignalPathRequestBody');
  const body = { signalpath_name: params.name, signalpath_type: params.type, signalpath_format: params.format };
  validate(context.catalog, write, body);
  let type: number | null; let format: number | null;
  try { type = enumNumber(context.catalog, 'ptsl.SignalPathType', params.type); format = enumNumber(context.catalog, 'ptsl.StemFormat', params.format); }
  catch { throw new ExperimentalError('catalog_unavailable', 'Signal-path enum descriptors are unavailable.'); }
  if (type === null || format === null || type === 0 || format === 0) throw new ExperimentalError('invalid_request', 'Signal-path type and format must be known non-Unknown descriptor values.');
  const before = await signalSnapshot(context);
  await context.assertSession(); await context.requireStopped();
  const base: Row = { experimental: true, command: write.name, command_id: 146, host_accepted: null, raw_host_response: null,
    signalpath_info: null, snapshot_before: before, snapshot_after: null, verification_scope: [],
    readback: { name_visibility: axis('unavailable'), renderer_path: axis('unavailable'), track_output_references: axis('unavailable') } };
  let response: PtslResult;
  try { response = await context.send(write, body, 'routing'); } catch (error) { return failureAfterSend(error, base); }
  base.host_accepted = true; base.raw_host_response = { header: response.header, body: response.body, warnings: response.warnings };
  const info = response.body.signalpath_info;
  base.signalpath_info = info !== null && typeof info === 'object' && !Array.isArray(info) ? info : null;
  try {
    await context.assertSession();
    const after = await signalSnapshot(context);
    await context.assertSession(); await context.requireStopped();
    base.snapshot_after = after;
    const lists = Object.values(object(after.names)).filter(Array.isArray) as unknown[][];
    const visible = lists.some(list => list.includes(params.name));
    const renderer = object(after.renderer);
    const rendererMatch = renderer.name === params.name && enumNumber(context.catalog, 'ptsl.SignalPathType', renderer.type) === type && enumNumber(context.catalog, 'ptsl.StemFormat', renderer.format) === format;
    base.readback = { name_visibility: axis(visible ? 'matched' : 'unavailable'),
      renderer_path: axis(rendererMatch ? 'matched' : 'unavailable'),
      track_output_references: axis('unavailable', { observed: (after.track_output_references as Row[]).length }) };
    // A name list and one renderer output do not enumerate all IDs that existed before the call.
    return { ...base, ok: true, delivered: true, verified: false, outcome: 'delivered_unverified', error_code: null,
      verification_scope: [...(visible ? ['name_visibility'] : []), ...(rendererMatch ? ['renderer_path'] : [])] };
  } catch (error) {
    return { ...base, snapshot_after: null, readback: { name_visibility: axis('unavailable'), renderer_path: axis('unavailable'), track_output_references: axis('unavailable') },
      ok: false, delivered: true, verified: false, outcome: 'outcome_unknown', error_code: 'outcome_unknown',
      cause_code: error instanceof ExperimentalError ? error.code : 'session_changed', error: error instanceof Error ? error.message : String(error) };
  }
}
