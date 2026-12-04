import { z } from 'zod';

// These are canonical prefixed enum spellings from the local PTSL descriptor.
// Aliases with the same wire value are intentionally not duplicated here.
const automationDataOptions = [
  'ADOptions_AllAutomation', 'ADOptions_PanAutomation', 'ADOptions_PlugInAutomation',
  'ADOptions_ClipGain', 'ADOptions_ClipEffects',
] as const;
const pasteSpecialOptions = [
  'PSOptions_MergeMidi', 'PSOptions_RepeatToFillSelection',
  'PSOptions_ToCurrentAutomationType', 'PSOptions_MergeMarkers',
] as const;
const trackOffsetOptions = [
  'TOOptions_BarsBeats', 'TOOptions_MinSecs', 'TOOptions_TimeCode',
  'TOOptions_FeetFrames', 'TOOptions_Samples',
] as const;
const spotLocationTypes = ['SLType_Start', 'SLType_SyncPoint', 'SLType_End'] as const;
const timelineLocationTypes = [
  'TLType_Samples', 'TLType_Ticks', 'TLType_Frames', 'TLType_MinSecs',
  'TLType_TimeCode', 'TLType_BarsBeats', 'TLType_FeetFrames', 'TLType_Seconds',
] as const;
const basicTimeTypes = ['BTType_Samples', 'BTType_Ticks', 'BTType_Frames'] as const;
const clipLocations = ['CLocation_ClipsList', 'CLocation_Timeline'] as const;
const stemFormats = [
  'SFormat_Mono', 'SFormat_Stereo', 'SFormat_LCR', 'SFormat_LCRS', 'SFormat_Quad',
  'SFormat_5_0', 'SFormat_5_1', 'SFormat_5_0_2', 'SFormat_5_1_2', 'SFormat_5_0_4', 'SFormat_5_1_4',
  'SFormat_6_0', 'SFormat_6_1', 'SFormat_7_0', 'SFormat_7_1', 'SFormat_7_0_SDDS', 'SFormat_7_1_SDDS',
  'SFormat_7_0_2', 'SFormat_7_1_2', 'SFormat_7_0_4', 'SFormat_7_1_4', 'SFormat_7_0_6', 'SFormat_7_1_6',
  'SFormat_9_0_4', 'SFormat_9_1_4', 'SFormat_9_0_6', 'SFormat_9_1_6',
  'SFormat_1stOrderAmbisonics', 'SFormat_2ndOrderAmbisonics', 'SFormat_3rdOrderAmbisonics',
  'SFormat_4thOrderAmbisonics', 'SFormat_5thOrderAmbisonics', 'SFormat_6thOrderAmbisonics',
  'SFormat_7thOrderAmbisonics', 'SFormat_None', 'SFormat_2_1', 'SFormat_Overhead',
] as const;
const stemChannels = [
  'SChannel_Mono', 'SChannel_Left', 'SChannel_Right', 'SChannel_Center', 'SChannel_LeftSurround',
  'SChannel_CenterSurround', 'SChannel_RightSurround', 'SChannel_Surround', 'SChannel_LeftCenter',
  'SChannel_RightCenter', 'SChannel_LeftSide', 'SChannel_RightSide', 'SChannel_LeftFrontHeight',
  'SChannel_RightFrontHeight', 'SChannel_LeftTopMiddle', 'SChannel_RightTopMiddle', 'SChannel_LeftTopFront',
  'SChannel_RightTopFront', 'SChannel_LeftTopRear', 'SChannel_RightTopRear', 'SChannel_LeftWide',
  'SChannel_RightWide', 'SChannel_LFE',
  'SChannel_0', 'SChannel_1', 'SChannel_2', 'SChannel_3', 'SChannel_4', 'SChannel_5', 'SChannel_6',
  'SChannel_7', 'SChannel_8', 'SChannel_9', 'SChannel_10', 'SChannel_11', 'SChannel_12', 'SChannel_13',
  'SChannel_14', 'SChannel_15', 'SChannel_16', 'SChannel_17', 'SChannel_18', 'SChannel_19', 'SChannel_20',
  'SChannel_21', 'SChannel_22', 'SChannel_23', 'SChannel_24', 'SChannel_25', 'SChannel_26', 'SChannel_27',
  'SChannel_28', 'SChannel_29', 'SChannel_30', 'SChannel_31', 'SChannel_32', 'SChannel_33', 'SChannel_34',
  'SChannel_35', 'SChannel_36', 'SChannel_37', 'SChannel_38', 'SChannel_39', 'SChannel_40', 'SChannel_41',
  'SChannel_42', 'SChannel_43', 'SChannel_44', 'SChannel_45', 'SChannel_46', 'SChannel_47', 'SChannel_48',
  'SChannel_49', 'SChannel_50', 'SChannel_51', 'SChannel_52', 'SChannel_53', 'SChannel_54', 'SChannel_55',
  'SChannel_56', 'SChannel_57', 'SChannel_58', 'SChannel_59', 'SChannel_60', 'SChannel_61', 'SChannel_62',
  'SChannel_63',
] as const;

const int32 = z.number().int().min(-2_147_483_648).max(2_147_483_647);
const int64 = z.union([
  z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
  z.string().regex(/^-?(?:0|[1-9]\d*)$/).max(20),
]).refine(value => {
  const integer = BigInt(value);
  return integer >= -9_223_372_036_854_775_808n && integer <= 9_223_372_036_854_775_807n;
}, 'Expected a signed int64 value');
const timelineLocation = z.strictObject({
  location: z.string().min(1).describe('PTSL TimelineLocation.location; descriptor type string.'),
  time_type: z.enum(timelineLocationTypes).describe('PTSL TimelineLocation.time_type; descriptor enum ptsl.TimelineLocationType.'),
});
const mediaTimePosition = z.strictObject({
  position: int64.describe('PTSL MediaTimePosition.position is int64; accepts a safe JSON integer or decimal string to avoid precision loss.'),
  time_type: z.enum(basicTimeTypes).describe('PTSL MediaTimePosition.time_type; descriptor enum ptsl.BasicTimeType.'),
});
const audioClipSourcePosition = z.strictObject({
  position: z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER)
    .describe('Use a safe JSON integer number (live-validated with 0 and 48000 samples); do not use a decimal string, which Pro Tools rejected for this source range.'),
  time_type: z.enum(basicTimeTypes).describe('PTSL MediaTimePosition.time_type; descriptor enum ptsl.BasicTimeType.'),
});
const stemChannelId = z.strictObject({
  name: z.enum(stemChannels).optional().describe('PTSL StemChannelId.name; descriptor enum ptsl.StemChannel.'),
  index: int32.optional().describe('PTSL StemChannelId.index is int32. Its relationship to name is not documented in the available descriptor/example; prefer name.'),
}).refine(value => (value.name === undefined) !== (value.index === undefined),
  'Provide exactly one StemChannelId selector; the descriptor does not establish combined name/index behavior.');
const createAudioClipInfo = z.strictObject({
  file_id: z.string().min(1).describe('Source file ID from the Clip List; required by the demonstrated CreateAudioClips recipe.'),
  src_start_point: audioClipSourcePosition.describe('Source range start; use a numeric JSON position, not a decimal string.'),
  src_end_point: audioClipSourcePosition.describe('Source range end; use a numeric JSON position, not a decimal string.'),
  src_sync_point: mediaTimePosition.optional(),
  src_channel: stemChannelId.optional(),
  dst_channel: stemChannelId.describe('Destination channel mapping; the live-verified mono recipe uses name SChannel_Mono with channel_format SFormat_Mono.'),
  start_point: mediaTimePosition.optional(),
  end_point: mediaTimePosition.optional(),
  transpose_semitones: int32.optional(),
  transpose_cents: int32.optional(),
});

/**
 * Descriptor evidence: .local/ptsl-descriptor.json lists these request/response bodies;
 * available command descriptors mark every request field optional, so required fields below
 * are the wrapper's explicit minimums for non-ambiguous operations, not claims about protobuf requiredness.
 */
export const editNativeActions = {
  edit_timeline: {
    cut_special: {
      command: 'CutSpecial',
      params: z.strictObject({
        automation_data_option: z.enum(automationDataOptions).describe('Required here to avoid relying on an unconfirmed host default; enum ptsl.AutomationDataOptions (descriptor aliases collapsed to canonical prefixed names).'),
      }),
      selection: true,
      readback: 'selection',
    },
    copy_special: {
      command: 'CopySpecial',
      params: z.strictObject({
        automation_data_option: z.enum(automationDataOptions).describe('Required here to avoid relying on an unconfirmed host default; enum ptsl.AutomationDataOptions (descriptor aliases collapsed to canonical prefixed names).'),
      }),
      selection: true,
      readback: 'selection',
    },
    clear_special: {
      command: 'ClearSpecial',
      params: z.strictObject({
        automation_data_option: z.enum(automationDataOptions).describe('Required here to avoid relying on an unconfirmed host default; enum ptsl.AutomationDataOptions (descriptor aliases collapsed to canonical prefixed names).'),
      }),
      selection: true,
      readback: 'selection',
    },
    paste_special: {
      command: 'PasteSpecial',
      params: z.strictObject({
        paste_special_option: z.enum(pasteSpecialOptions).describe('Required here to avoid relying on an unconfirmed host default; enum ptsl.PasteSpecialOptions (descriptor aliases collapsed to canonical prefixed names).'),
      }),
      selection: true,
      readback: 'selection',
    },
    spot: {
      command: 'Spot',
      params: z.strictObject({
        track_offset_options: z.enum(trackOffsetOptions).describe('Enum ptsl.TrackOffsetOptions. Required by this wrapper so the time-unit behavior is explicit; its interaction with location_data.location_options is not documented.'),
        location_data: z.strictObject({
          location_type: z.enum(spotLocationTypes).describe('Enum ptsl.SpotLocationType; selects Start, SyncPoint, or End as the source anchor.'),
          location_value: z.string().optional().describe('Descriptor type string; its meaning/format is not established by local examples. Prefer the typed location field when specifying a timeline position.'),
          location_options: z.enum(trackOffsetOptions).optional().describe('Enum ptsl.TrackOffsetOptions; descriptor confirms the field, but its relationship to top-level track_offset_options is unverified.'),
          location: timelineLocation.describe('Explicit destination timeline location; .local examples use TimelineLocation with samples.'),
        }),
      }),
      selection: true,
      readback: 'timeline',
    },
    rename_selected_clip: {
      command: 'RenameSelectedClip',
      params: z.strictObject({
        clip_location: z.literal(clipLocations[1]).describe('Restricted to the timeline: the current expected edit-selection guard cannot identify a Clip List item. PTSL enum ptsl.ClipLocation.'),
        new_name: z.string().min(1),
        rename_file: z.literal(false).describe('File renaming is intentionally disabled; descriptor permits true but that would modify source-file naming beyond this clip rename.'),
      }),
      selection: true,
      readback: 'clips',
    },
    create_audio_clips: {
      command: 'CreateAudioClips',
      params: z.strictObject({
        clip_list: z.array(z.strictObject({
          name: z.string().min(1),
          channel_format: z.enum(stemFormats).describe('Enum ptsl.StemFormat; the live-verified CreateAudioClips recipe uses SFormat_Mono with dst_channel.name SChannel_Mono; support of other listed formats remains unverified.'),
          original_timestamp: timelineLocation.optional(),
          user_timestamp: timelineLocation.optional(),
          clip_info: z.array(createAudioClipInfo).min(1),
        })).min(1),
      }),
      readback: 'clips',
    },
  },
  history_command: {
    undo_all: {
      command: 'UndoAll',
      params: z.strictObject({}),
      confirm: true,
    },
    redo_all: {
      command: 'RedoAll',
      params: z.strictObject({}),
      confirm: true,
    },
    clear_undo_queue: {
      command: 'ClearUndoQueue',
      params: z.strictObject({}),
      confirm: true,
    },
  },
} as const;
