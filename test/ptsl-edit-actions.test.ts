import test from 'node:test';
import assert from 'node:assert/strict';
import { editNativeActions } from '../src/ptsl/ptsl-edit-actions.js';

const createAudioClipsParams = editNativeActions.edit_timeline.create_audio_clips.params;

function createAudioClipsInput(sourceStart: number | string, sourceEnd: number | string) {
  return {
    clip_list: [{
      name: 'MCP_TEST_PTSL_CREATED',
      channel_format: 'SFormat_Mono',
      clip_info: [{
        file_id: 'test-file-id',
        src_start_point: { position: sourceStart, time_type: 'BTType_Samples' },
        src_end_point: { position: sourceEnd, time_type: 'BTType_Samples' },
        dst_channel: { name: 'SChannel_Mono' },
      }],
    }],
  };
}

test('CreateAudioClips source sample positions require JSON numbers', () => {
  assert.equal(createAudioClipsParams.safeParse(createAudioClipsInput(0, 48000)).success, true);
  assert.equal(createAudioClipsParams.safeParse(createAudioClipsInput('0', 48000)).success, false);
  assert.equal(createAudioClipsParams.safeParse(createAudioClipsInput(0, '48000')).success, false);
});
