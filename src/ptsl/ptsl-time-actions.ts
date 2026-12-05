import { z } from 'zod';

const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;

const signedInt64 = z.union([
  z.number().int().refine(Number.isSafeInteger, 'Use a decimal string for values outside JavaScript safe-integer range.'),
  z.string()
    .regex(/^-?(0|[1-9]\d*)$/, 'Expected a decimal integer string.')
    .refine((value) => {
      const integer = BigInt(value);
      return integer >= INT64_MIN && integer <= INT64_MAX;
    }, 'Value must fit in signed int64.'),
]);

const timelineLocationType = z.union([
  z.enum([
    'TLType_Unknown',
    'TLType_Samples',
    'TLType_Ticks',
    'TLType_Frames',
    'TLType_MinSecs',
    'TLType_TimeCode',
    'TLType_BarsBeats',
    'TLType_FeetFrames',
    'TLType_Seconds',
  ]),
  z.number().int().min(0).max(8),
]);

const basicTimeType = z.union([
  z.enum(['BTType_Unknown', 'BTType_Samples', 'BTType_Ticks', 'BTType_Frames']),
  z.number().int().min(0).max(3),
]);

const timelineLocation = z.strictObject({
  location: z.string().min(1).max(256).describe('Native TimelineLocation.location text; retained as supplied.'),
  time_type: timelineLocationType.describe('Native TimelineLocationType; no unit conversion is applied.'),
});

const mediaTimePosition = z.strictObject({
  position: signedInt64.describe('Native signed int64 position; use a decimal string beyond JavaScript safe-integer range.'),
  time_type: basicTimeType.describe('Native BasicTimeType; no unit conversion is applied.'),
});

const timeLength = z.strictObject({
  length: signedInt64.describe('Native signed int64 length; use a decimal string beyond JavaScript safe-integer range.'),
  time_type: basicTimeType.describe('Native BasicTimeType; no unit conversion is applied.'),
});

/**
 * PTSL 26.11.1 descriptor evidence:
 * - SubtractLocations returns `length` (TimeLength).
 * - AddLengthToLocation returns `result_location` (TimelineLocation).
 * - SubtractPositions returns `length` (TimeLength).
 * - AddLengthToPosition returns `result_position` (MediaTimePosition).
 * The native response is passed through unchanged by the action dispatcher.
 */
export const timeNativeActions = {
  convert_time: {
    subtract_locations: {
      command: 'SubtractLocations',
      params: z.strictObject({
        first_location: timelineLocation,
        second_location: timelineLocation,
        desired_length_type: basicTimeType,
      }),
    },
    add_length_to_location: {
      command: 'AddLengthToLocation',
      params: z.strictObject({
        location: timelineLocation,
        length: timeLength,
      }),
    },
    subtract_positions: {
      command: 'SubtractPositions',
      params: z.strictObject({
        first_position: mediaTimePosition,
        second_position: mediaTimePosition,
      }),
    },
    add_length_to_position: {
      command: 'AddLengthToPosition',
      params: z.strictObject({
        position: mediaTimePosition,
        length: timeLength,
      }),
    },
  },
  get_session_info: {
    get_ids: {
      command: 'GetSessionIDs',
      params: z.strictObject({}),
    },
    get_delay_info: {
      command: 'GetSessionSystemDelayInfo',
      params: z.strictObject({}),
    },
  },
} as const;
