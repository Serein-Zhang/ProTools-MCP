import { createHash } from 'node:crypto';
import { MAX_AUTOMATION_BREAKPOINTS } from './automation-breakpoints.js';

type Row = Record<string, unknown>;

const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const SAMPLE_RATES: Record<number, true> = {
  44_100: true, 48_000: true, 88_200: true, 96_000: true, 176_400: true, 192_000: true,
};
const TIME_TYPES: Record<string, true> = {
  TLType_Samples: true, TLType_Ticks: true, TLType_Frames: true, TLType_MinSecs: true,
  TLType_TimeCode: true, TLType_BarsBeats: true, TLType_FeetFrames: true, TLType_Seconds: true,
};

function isRow(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireSingleLine(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`The PTSL curve has an invalid ${field}.`);
  }
  return value;
}

function isTimelineType(value: unknown): boolean {
  return typeof value === 'number'
    ? Number.isInteger(value) && value >= 1 && value <= 8
    : typeof value === 'string' && TIME_TYPES[value] === true;
}

export function parseAutomationSamplePosition(value: unknown): bigint {
  if (typeof value !== 'string' || value.length > 20 || !/^(0|-?[1-9][0-9]{0,18})$/u.test(value)) {
    throw new Error('The PTSL curve contains a non-canonical sample position.');
  }
  const parsed = BigInt(value);
  if (parsed < INT64_MIN || parsed > INT64_MAX) {
    throw new Error('The PTSL curve contains a sample position outside signed int64.');
  }
  return parsed;
}

function samplePosition(value: unknown): string {
  return parseAutomationSamplePosition(value).toString();
}

function warningCode(warning: unknown): string {
  if (!isRow(warning)) return 'PTSL_HOST_WARNING';
  const type = warning.command_error_type ?? warning.type;
  if (typeof type === 'number' && Number.isSafeInteger(type) && type >= 0 && type <= 999_999) {
    return `PTSL_WARNING_TYPE_${type}`;
  }
  switch (type) {
    case 'CEType_PT_CannotBeDone':
    case 'PT_CannotBeDone':
      return 'PTSL_WARNING_CANNOT_BE_DONE';
    case 'CEType_PT_UnsupportedCommand':
    case 'PT_UnsupportedCommand':
      return 'PTSL_WARNING_UNSUPPORTED_COMMAND';
    default:
      return 'PTSL_HOST_WARNING';
  }
}

function summarizeWarnings(warnings: readonly unknown[]): Row[] {
  const counts = new Map<string, number>();
  let additionalCount = 0;
  for (const warning of warnings) {
    const code = warningCode(warning);
    const count = counts.get(code);
    if (count !== undefined) {
      counts.set(code, count + 1);
    } else if (counts.size < 31) {
      counts.set(code, 1);
    } else {
      additionalCount += 1;
    }
  }
  const summarized = Array.from(counts, ([code, count]) => ({
    code,
    message: `Pro Tools reported ${count} host warning(s) of this type; private details were omitted.`,
  }));
  if (additionalCount > 0) {
    summarized.push({
      code: 'PTSL_OTHER_WARNINGS',
      message: `Pro Tools reported ${additionalCount} additional host warning(s); private details were omitted.`,
    });
  }
  return summarized;
}

export function createPtslCurveDocument(
  curve: Record<string, unknown>,
  session: { name: string; path: string },
  sampleRateHz: number,
  warnings: readonly unknown[],
): Row & { schema_version: 1; points: readonly Row[] } {
  if (curve.source !== 'ptsl' || curve.exact !== true || curve.value_unit !== 'host_unspecified') {
    throw new Error('Only an exact PTSL automation curve can be exported as this document.');
  }
  if (!Number.isFinite(sampleRateHz) || SAMPLE_RATES[sampleRateHz] !== true) {
    throw new Error('The PTSL session has an unsupported sample rate.');
  }
  const sessionName = requireSingleLine(session.name, 'session name');
  if (typeof session.path !== 'string' || session.path.length === 0) {
    throw new Error('The PTSL session has an invalid path.');
  }
  const pathSha256 = createHash('sha256').update(session.path.normalize('NFC'), 'utf8').digest('hex');
  const trackId = requireSingleLine(curve.track_id, 'track ID');
  const trackName = requireSingleLine(curve.track_name, 'track name');

  const rawBreakpoints = curve.breakpoints;
  const rawSamplePositions = curve.sample_positions;
  if (!Array.isArray(rawBreakpoints) || rawBreakpoints.length > MAX_AUTOMATION_BREAKPOINTS) {
    throw new Error(`The PTSL curve must contain at most ${MAX_AUTOMATION_BREAKPOINTS} breakpoints.`);
  }
  if (!Array.isArray(rawSamplePositions) || rawSamplePositions.length !== rawBreakpoints.length) {
    throw new Error('The PTSL curve sample positions do not match its breakpoints.');
  }

  const points: Row[] = [];
  for (let index = 0; index < rawBreakpoints.length; index += 1) {
    const breakpoint = rawBreakpoints[index];
    if (!isRow(breakpoint) || !isRow(breakpoint.time)) {
      throw new Error(`The PTSL curve has an invalid breakpoint at index ${index}.`);
    }
    const time = breakpoint.time;
    if (!isTimelineType(time.time_type)) {
      throw new Error(`The PTSL curve has an invalid time type at index ${index}.`);
    }
    const value = breakpoint.value;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`The PTSL curve has an invalid value at index ${index}.`);
    }
    points.push({
      sample_position: samplePosition(rawSamplePositions[index]),
      position_basis: time.time_type === 1 || time.time_type === 'TLType_Samples' ? 'host_native' : 'host_converted',
      host_location: {
        time_type: time.time_type,
        location: requireSingleLine(time.location, `host location at index ${index}`),
      },
      value,
    });
  }

  return {
    schema_version: 1,
    source: 'ptsl',
    exact: true,
    session: { path_sha256: pathSha256, name: sessionName },
    track: { id: trackId, name: trackName },
    control: { kind: 'track_volume', id: 'main_out_volume', name: 'Volume' },
    timebase: {
      unit: 'samples',
      origin: 'ptsl_timeline',
      sample_rate_hz: sampleRateHz,
      resolution: 'host_breakpoints',
    },
    value_unit: 'host_unspecified',
    points,
    warnings: summarizeWarnings(warnings),
    limitations: [
      { code: 'HOST_VALUE_SCALE_UNSPECIFIED', message: 'PTSL values are preserved as returned; their scale is host-unspecified.' },
      { code: 'SAMPLE_CONVERSION_ROUNDING', message: 'Non-sample positions use Pro Tools conversion and may round or collide; raw host locations and all points are retained.' },
      { code: 'SESSION_PATH_HASH', message: 'The NFC SHA-256 path hash is a local identity hint, not a host GUID or anonymization.' },
    ],
  };
}
