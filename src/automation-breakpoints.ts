export const MAX_AUTOMATION_BREAKPOINTS = 100_000;

export class InvalidAutomationBreakpoints extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAutomationBreakpoints';
  }
}

interface ParsedBreakpoint {
  breakpoint: Record<string, unknown>;
  time: Record<string, unknown>;
  timelineType: number;
  location: string;
  index: number;
  key: bigint;
}

export interface OrderedAutomationBreakpointsWithSamples {
  breakpoints: Record<string, unknown>[];
  samplePositions: string[];
}

const CANONICAL_TIMELINE_TYPE_IDS: Record<string, number> = {
  TLType_Samples: 1,
  TLType_Ticks: 2,
  TLType_Frames: 3,
  TLType_MinSecs: 4,
  TLType_TimeCode: 5,
  TLType_BarsBeats: 6,
  TLType_FeetFrames: 7,
  TLType_Seconds: 8,
};

function isNonArrayObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function timelineTypeId(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 && value <= 8 ? value : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const id = CANONICAL_TIMELINE_TYPE_IDS[value];
  return typeof id === 'number' ? id : undefined;
}

function parseIntegerLocation(value: string, errorMessage: string): bigint {
  const normalized = value.trim();
  if (!/^[+-]?\d+$/u.test(normalized)) {
    throw new InvalidAutomationBreakpoints(errorMessage);
  }
  return BigInt(normalized);
}

async function sortAutomationBreakpoints(
  raw: unknown,
  toSamples: (time: Record<string, unknown>) => Promise<unknown>,
  includeSamplePositions: boolean,
): Promise<ParsedBreakpoint[]> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new InvalidAutomationBreakpoints('Automation breakpoints must be an array');
  }
  if (includeSamplePositions && raw.length > MAX_AUTOMATION_BREAKPOINTS) {
    throw new InvalidAutomationBreakpoints(`Automation breakpoints exceed the maximum of ${MAX_AUTOMATION_BREAKPOINTS}`);
  }

  const rawBreakpoints: unknown[] = raw;
  const parsed: ParsedBreakpoint[] = [];
  for (let index = 0; index < rawBreakpoints.length; index += 1) {
    const candidate = rawBreakpoints[index];
    if (!isNonArrayObject(candidate)) {
      throw new InvalidAutomationBreakpoints(`Automation breakpoint at index ${index} must be an object`);
    }
    const breakpoint = candidate;
    const rawTime = breakpoint.time;
    if (!isNonArrayObject(rawTime)) {
      throw new InvalidAutomationBreakpoints(`Automation breakpoint at index ${index} must have a time object`);
    }
    const time = rawTime;
    const location = time.location;
    if (typeof location !== 'string' || !location.trim()) {
      throw new InvalidAutomationBreakpoints(`Automation breakpoint at index ${index} must have a non-empty string location`);
    }
    const timelineType = timelineTypeId(time.time_type);
    if (timelineType === undefined) {
      throw new InvalidAutomationBreakpoints(`Automation breakpoint at index ${index} has an unknown TimelineLocationType`);
    }
    const value = breakpoint.value;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new InvalidAutomationBreakpoints(`Automation breakpoint at index ${index} must have a finite numeric value`);
    }
    parsed.push({ breakpoint, time, timelineType, location, index, key: 0n });
  }

  if (parsed.length === 0) return [];

  const firstTimelineType = parsed[0]!.timelineType;
  const sameIntegerTimelineType =
    (firstTimelineType === 1 || firstTimelineType === 2 || firstTimelineType === 3)
    && parsed.every((entry) => entry.timelineType === firstTimelineType);

  if (sameIntegerTimelineType && !includeSamplePositions) {
    for (const entry of parsed) {
      entry.key = parseIntegerLocation(
        entry.location,
        `Automation breakpoint at index ${entry.index} has an invalid integer time location`,
      );
    }
  } else {
    const convertedByType = new Map<number, Map<string, bigint>>();
    for (const entry of parsed) {
      if (entry.timelineType === 1) {
        entry.key = parseIntegerLocation(
          entry.location,
          `Automation breakpoint at index ${entry.index} has an invalid sample location`,
        );
        continue;
      }

      let convertedLocations = convertedByType.get(entry.timelineType);
      if (convertedLocations === undefined) {
        convertedLocations = new Map<string, bigint>();
        convertedByType.set(entry.timelineType, convertedLocations);
      }
      const cachedKey = convertedLocations.get(entry.location);
      if (cachedKey !== undefined) {
        entry.key = cachedKey;
        continue;
      }

      const converted = await toSamples(entry.time);
      if (typeof converted === 'string') {
        entry.key = parseIntegerLocation(
          converted,
          `Sample conversion for automation breakpoint at index ${entry.index} returned an invalid location`,
        );
      } else if (typeof converted === 'number' && Number.isSafeInteger(converted)) {
        entry.key = BigInt(converted);
      } else {
        throw new InvalidAutomationBreakpoints(
          `Sample conversion for automation breakpoint at index ${entry.index} must return an integer location string or safe integer`,
        );
      }
      convertedLocations.set(entry.location, entry.key);
    }
  }

  parsed.sort((left, right) => {
    if (left.key < right.key) return -1;
    if (left.key > right.key) return 1;
    return left.index - right.index;
  });
  return parsed;
}

export async function orderAutomationBreakpoints(
  raw: unknown,
  toSamples: (time: Record<string, unknown>) => Promise<unknown>,
): Promise<Record<string, unknown>[]> {
  const parsed = await sortAutomationBreakpoints(raw, toSamples, false);
  return parsed.map((entry) => entry.breakpoint);
}

export async function orderAutomationBreakpointsWithSamples(
  raw: unknown,
  toSamples: (time: Record<string, unknown>) => Promise<unknown>,
): Promise<OrderedAutomationBreakpointsWithSamples> {
  const parsed = await sortAutomationBreakpoints(raw, toSamples, true);
  return {
    breakpoints: parsed.map((entry) => entry.breakpoint),
    samplePositions: parsed.map((entry) => entry.key.toString()),
  };
}
