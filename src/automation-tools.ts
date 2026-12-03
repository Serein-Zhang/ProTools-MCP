import type { CatalogCommand, PtslCatalog } from './catalog.js';
import {
  InvalidAutomationBreakpoints,
  orderAutomationBreakpoints,
  orderAutomationBreakpointsWithSamples,
} from './automation-breakpoints.js';
import { commandPolicy } from './policy.js';
import { PtslCommandError, ptslErrorDetails } from './ptsl.js';

type Row = Record<string, unknown>;
type ErrorCode = 'invalid_track' | 'track_not_found' | 'ambiguous_track' | 'invalid_control' | 'catalog_unavailable'
  | 'private_api_not_enabled' | 'unsupported_command' | 'session_changed' | 'invalid_host_response';

export class AutomationCurveError extends Error {
  constructor(readonly errorCode: ErrorCode, message: string, readonly command?: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'AutomationCurveError';
  }
}

export function automationCurveErrorDetails(error: unknown): Row | undefined {
  if (!(error instanceof AutomationCurveError)) return undefined;
  return {
    ...ptslErrorDetails(error.cause), error_code: error.errorCode,
    ...(error.command ? { command: error.command } : {}),
    ...(error.errorCode === 'private_api_not_enabled' ? { authorization: {
      contact: 'audiosdk@avid.com', sdk_url: 'https://developer.avid.com/scripting/',
      instructions: 'Ask Avid about Private API eligibility, required licenses or certificates, and the official enablement process for these two commands and your Pro Tools/PTSL versions. A public SDK download alone does not grant Private API access.',
    } } : {}),
  };
}

// IDs verified against the installed 2026.4 and 2026.11 descriptors. The configured
// catalog supplies request schemas but cannot remap a read-only tool to other IDs.
const commandIds = { GetTrackControlInfo: 148, GetTrackControlBreakpoints: 149 } as const;
type AutomationCommand = keyof typeof commandIds;
interface AutomationContext {
  catalog: Pick<PtslCatalog, 'getCommand' | 'validateRequest'>;
  tracks(): Promise<Row[]>;
  assertIdentity(): Promise<void>;
  nativeRead(command: CatalogCommand, body: Row): Promise<Row>;
  request(command: 'GetPTSLVersion' | 'GetTimeAsType', body?: Row): Promise<Row>;
}

function object(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveCommand(catalog: AutomationContext['catalog'], name: AutomationCommand): CatalogCommand {
  let command: CatalogCommand;
  try { command = catalog.getCommand(name); }
  catch (error) {
    throw new AutomationCurveError('unsupported_command', `The configured PTSL catalog does not define ${name}; use a catalog matching the host.`, name, error);
  }
  if (command.id !== commandIds[name] || command.name.replace(/^CId_/, '') !== name || !command.requestType || commandPolicy(command.name).permission !== 'read') {
    throw new AutomationCurveError('catalog_unavailable', `The configured PTSL catalog does not match the verified read-only contract for ${name}.`, name);
  }
  return command;
}

function classifyHostError(error: unknown, name: AutomationCommand): unknown {
  if (!(error instanceof PtslCommandError) || error.outcome !== 'failed' || error.command.replace(/^CId_/, '') !== name) return error;
  let unsupported = false;
  for (const detail of error.commandErrors) {
    if (!object(detail)) continue;
    const type = detail.command_error_type ?? detail.type;
    const message = detail.command_error_message ?? detail.message;
    if ((type === 135 || type === 'CEType_PT_CannotBeDone' || type === 'PT_CannotBeDone') &&
        typeof message === 'string' && /^Private API has not been enabled in this session\.?$/i.test(message.trim())) {
      return new AutomationCurveError('private_api_not_enabled', `Pro Tools denied ${name}: Private API is not enabled for this PTSL session. Obtain access through Avid; no HUI result was substituted.`, name, error);
    }
    if (type === 133 || type === 'CEType_PT_UnsupportedCommand' || type === 'PT_UnsupportedCommand') unsupported = true;
  }
  return unsupported ? new AutomationCurveError('unsupported_command', `This Pro Tools host does not support ${name}.`, name, error) : error;
}

export async function readAutomationCurve(args: Row, context: AutomationContext, includeSamplePositions = false): Promise<Row> {
  const byId = args.track_id !== undefined;
  const selector = byId ? args.track_id : args.track_name;
  if (byId === (args.track_name !== undefined) || typeof selector !== 'string' || !selector.trim() || selector.includes('\0') || selector.length > 256) {
    throw new AutomationCurveError('invalid_track', 'Give exactly one nonempty track_id or track_name.');
  }
  if (args.control_type !== undefined && (args.control_type !== 'volume' || args.control_id !== undefined) ||
      args.control_id !== undefined && !object(args.control_id)) {
    throw new AutomationCurveError('invalid_control', 'Give control_type:"volume" or a native control_id object, not both.');
  }
  const requestedControl = args.control_id ?? { section: 'TSId_MainOut', control_type: 'TCType_Volume' };
  const infoCommand = resolveCommand(context.catalog, 'GetTrackControlInfo');
  const pointsCommand = resolveCommand(context.catalog, 'GetTrackControlBreakpoints');
  const tracks = await context.tracks();
  await context.assertIdentity();
  const target = byId ? selector : selector.normalize('NFC');
  let track: Row | undefined;
  for (const candidate of tracks) {
    const name = candidate.name;
    if (byId ? candidate.id !== target : typeof name !== 'string' || name.normalize('NFC') !== target) continue;
    if (track) throw new AutomationCurveError('ambiguous_track', 'The track selector is ambiguous. Use a unique track_id from get_track_list.');
    track = candidate;
  }
  if (!track) throw new AutomationCurveError('track_not_found', 'The requested track was not found in the current session.');
  const trackId = track.id;
  const trackName = track.name;

  let infoParams: Row;
  let pointsParams: Row;
  try {
    infoParams = context.catalog.validateRequest(infoCommand.name, { track_ids: [trackId], control_id: requestedControl });
    pointsParams = context.catalog.validateRequest(pointsCommand.name, { track_id: trackId, control_id: requestedControl });
  } catch (error) {
    throw new AutomationCurveError('invalid_control', error instanceof Error ? error.message : 'Invalid native control_id.', undefined, error);
  }
  const control = pointsParams.control_id;
  if (!object(control) || control.section === undefined || control.section === 0 || control.section === 'TSId_Unknown' ||
      control.control_type === undefined || control.control_type === 0 || control.control_type === 'TCType_Unknown') {
    throw new AutomationCurveError('invalid_control', 'A native control_id must name a known section and control_type.');
  }

  let info: Row;
  let points: Row;
  try { info = await context.nativeRead(infoCommand, infoParams); }
  catch (error) { throw classifyHostError(error, 'GetTrackControlInfo'); }
  await context.assertIdentity();
  try { points = await context.nativeRead(pointsCommand, pointsParams); }
  catch (error) { throw classifyHostError(error, 'GetTrackControlBreakpoints'); }

  const controlInfo = info.control_info === undefined ? [] : info.control_info;
  if (!Array.isArray(controlInfo) || !controlInfo.every(object)) {
    throw new AutomationCurveError('invalid_host_response', 'Pro Tools returned an invalid control_info list.', 'GetTrackControlInfo');
  }
  let breakpoints: Row[];
  let samplePositions: string[] | undefined;
  const toSamples = async (time: Row): Promise<unknown> => {
    const response = await context.request('GetTimeAsType', { location: { location: time.location, time_type: time.time_type }, time_type: 'TLType_Samples' });
    const converted = response.converted_location;
    if (!object(converted) || converted.time_type !== 1 && converted.time_type !== 'TLType_Samples') {
      throw new AutomationCurveError('invalid_host_response', 'Pro Tools did not return a sample location for breakpoint ordering.', 'GetTimeAsType');
    }
    return converted.location;
  };
  try {
    if (includeSamplePositions) {
      const ordered = await orderAutomationBreakpointsWithSamples(points.breakpoints, toSamples);
      breakpoints = ordered.breakpoints;
      samplePositions = ordered.samplePositions;
    } else {
      breakpoints = await orderAutomationBreakpoints(points.breakpoints, toSamples);
    }
  } catch (error) {
    if (!(error instanceof InvalidAutomationBreakpoints)) throw error;
    throw new AutomationCurveError('invalid_host_response', error.message, 'GetTrackControlBreakpoints', error);
  }
  const ptsl = await context.request('GetPTSLVersion');
  await context.assertIdentity();
  const result: Row = { track_id: trackId, track_name: trackName, control_id: control, control_info: controlInfo, breakpoints,
    source: 'ptsl', exact: true, value_unit: 'host_unspecified', ptsl };
  if (samplePositions !== undefined) result.sample_positions = samplePositions;
  return result;
}
