import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspectAutomationCurveFile } from '../src/automation/automation-curve-file.js';
import { MAX_CURVE_BYTES } from '../src/automation/automation-curve-schema.js';

type Row = Record<string, unknown>;

function row(value: unknown): Row {
  assert.equal(typeof value, 'object');
  assert.notEqual(value, null);
  return value as Row;
}

function ptslDocument(): Row {
  return {
    schema_version: 1,
    source: 'ptsl',
    exact: true,
    session: { path_sha256: 'a'.repeat(64), name: 'Offline Session' },
    track: { id: 'track-17', name: 'Dialogue' },
    control: { kind: 'track_volume', id: 'main_out_volume', name: 'Volume' },
    timebase: { unit: 'samples', origin: 'ptsl_timeline', sample_rate_hz: 48000, resolution: 'host_breakpoints' },
    value_unit: 'host_unspecified',
    points: [
      { sample_position: '9007199254740992', position_basis: 'host_native', host_location: { time_type: 'TLType_Samples', location: '9007199254740992' }, value: -0.25 },
      { sample_position: '9007199254740993', position_basis: 'host_converted', host_location: { time_type: 'TLType_Ticks', location: '960' }, value: 0.5 },
    ],
    warnings: [{ code: 'PTSL_WARNING_UNSUPPORTED_COMMAND', message: 'Private host details omitted.' }],
    limitations: [{ code: 'HOST_VALUE_SCALE_UNSPECIFIED', message: 'Host scale remains unspecified.' }],
  };
}

function recorderDocument(): Row {
  return {
    schema_version: 1,
    source: 'plugin_gain_recorder',
    exact: false,
    session: null,
    track: null,
    control: { kind: 'plugin_parameter', id: 'gain', name: 'Gain' },
    timebase: { unit: 'samples', origin: 'standalone_stream', sample_rate_hz: 48000, resolution: 'audio_callback_block_start' },
    value_unit: 'linear_amplitude_ratio',
    points: [
      { sample_position: '-10', segment: 0, block_size_samples: 4, value: 0.5 },
      { sample_position: '-6', segment: 0, block_size_samples: 4, value: 1 },
      { sample_position: '100', segment: 1, block_size_samples: 2, value: 2 },
    ],
    warnings: [],
    limitations: [{ code: 'RECORDER_BLOCK_VALUES', message: 'Values are observed at block starts.' }],
    capture: {
      id: '123e4567-e89b-42d3-a456-426614174000',
      dropped_queue_blocks: 0,
      missing_position_blocks: 0,
      invalid_value_blocks: 0,
      point_limit_reached: false,
    },
  };
}

async function makeDirectory(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'curve-inspector-'));
}

async function saveJson(file: string, document: unknown): Promise<void> {
  await writeFile(file, JSON.stringify(document), 'utf8');
}

test('offline inspection summarizes exact PTSL points with stable sample precision', async () => {
  const directory = await makeDirectory();
  const file = path.join(directory, 'curve.json');
  const link = path.join(directory, 'linked-curve.json');
  try {
    await saveJson(file, ptslDocument());
    await symlink(file, link);
    const result = row(await inspectAutomationCurveFile(file));
    assert.equal(result.ok, true);
    const linkResult = row(await inspectAutomationCurveFile(link));
    assert.equal(linkResult.ok, false);
    assert.equal(linkResult.error, 'not_regular_file');
    assert.deepEqual(result.validation && row(result.validation).valid, true);
    assert.equal(result.source, 'ptsl');
    assert.equal(result.exact, true);
    assert.equal(result.point_count, 2);
    assert.equal(result.segment_count, null);
    assert.deepEqual(result.sample_range, {
      first_sample: '9007199254740992',
      last_sample: '9007199254740993',
      min_sample: '9007199254740992',
      max_sample: '9007199254740993',
      span_samples: '1',
      end_semantics: 'point_positions',
      includes_segment_gaps: false,
    });
    assert.deepEqual(result.value_range, { min_value: -0.25, max_value: 0.5 });
    assert.deepEqual(result.position_basis_counts, { host_native: 1, host_converted: 1 });
    assert.deepEqual(result.warnings, ['PTSL_WARNING_UNSUPPORTED_COMMAND']);
    assert.deepEqual(result.limitations, ['HOST_VALUE_SCALE_UNSPECIFIED']);
    assert.deepEqual(result.session, { path_sha256: 'a'.repeat(64), name: 'Offline Session' });
    assert.deepEqual(result.track, { id: 'track-17', name: 'Dialogue' });
    assert.equal(JSON.stringify(result).includes(directory), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('offline inspection keeps Recorder segments separate and reports block coverage', async () => {
  const directory = await makeDirectory();
  const file = path.join(directory, 'recording.json');
  try {
    await saveJson(file, recorderDocument());
    const result = row(await inspectAutomationCurveFile(file));
    assert.equal(result.ok, true);
    assert.equal(result.source, 'plugin_gain_recorder');
    assert.equal(result.exact, false);
    assert.equal(result.point_count, 3);
    assert.equal(result.segment_count, 2);
    assert.equal(result.segments_included_count, 2);
    assert.equal(result.segments_omitted_count, 0);
    assert.deepEqual(result.sample_range, {
      first_sample: '-10',
      last_sample: '100',
      min_sample: '-10',
      max_sample: '102',
      span_samples: '112',
      end_semantics: 'block_end_exclusive',
      includes_segment_gaps: true,
    });
    assert.deepEqual(result.value_range, { min_value: 0.5, max_value: 2 });
    assert.deepEqual(result.segments, [
      {
        segment: 0,
        point_count: 2,
        sample_range: {
          first_sample: '-10', last_sample: '-6', min_sample: '-10', max_sample: '-2', span_samples: '8',
          end_semantics: 'block_end_exclusive', includes_segment_gaps: false,
        },
        value_range: { min_value: 0.5, max_value: 1 },
      },
      {
        segment: 1,
        point_count: 1,
        sample_range: {
          first_sample: '100', last_sample: '100', min_sample: '100', max_sample: '102', span_samples: '2',
          end_semantics: 'block_end_exclusive', includes_segment_gaps: false,
        },
        value_range: { min_value: 2, max_value: 2 },
      },
    ]);
    assert.deepEqual(result.timebase, recorderDocument().timebase);
    assert.deepEqual(result.capture, recorderDocument().capture);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('offline inspection caps per-segment detail and reports the omitted count', async () => {
  const directory = await makeDirectory();
  const file = path.join(directory, 'many-segments.json');
  try {
    const document = recorderDocument();
    document.points = Array.from({ length: 105 }, (_, segment) => ({
      sample_position: String(segment * 2),
      segment,
      block_size_samples: 1,
      value: 0.5,
    }));
    await saveJson(file, document);
    const result = row(await inspectAutomationCurveFile(file));
    assert.equal(result.ok, true);
    assert.equal(result.segment_count, 105);
    assert.equal(result.segments_included_count, 100);
    assert.equal(result.segments_omitted_count, 5);
    assert.equal(Array.isArray(result.segments), true);
    assert.equal((result.segments as unknown[]).length, 100);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('offline inspection rejects repeated JSON keys without echoing file contents', async () => {
  const directory = await makeDirectory();
  const file = path.join(directory, 'duplicate.json');
  const contents = '{"schema_version":1,"schema\\u005fversion":1}';
  try {
    await writeFile(file, contents, 'utf8');
    const result = row(await inspectAutomationCurveFile(file));
    assert.equal(result.ok, false);
    assert.equal(row(result.validation).valid, false);
    assert.equal(result.error, 'duplicate_json_key');
    assert.equal(JSON.stringify(result).includes(contents), false);
    assert.equal(JSON.stringify(result).includes(file), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('offline inspection enforces bounded UTF-8, JSON depth, and file size', async () => {
  const directory = await makeDirectory();
  const file = path.join(directory, 'bounded.json');
  try {
    await writeFile(file, Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0xff, 0x7d]));
    assert.equal(row(await inspectAutomationCurveFile(file)).error, 'invalid_utf8');

    await writeFile(file, `${'['.repeat(17)}0${']'.repeat(17)}`, 'utf8');
    assert.equal(row(await inspectAutomationCurveFile(file)).error, 'json_limit_exceeded');

    await writeFile(file, '');
    await truncate(file, MAX_CURVE_BYTES + 1);
    const result = row(await inspectAutomationCurveFile(file));
    assert.equal(result.ok, false);
    assert.equal(row(result.validation).valid, false);
    assert.equal(result.error, 'file_too_large');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('offline inspection distinguishes schema, int64, and Recorder segment failures', async () => {
  const directory = await makeDirectory();
  const file = path.join(directory, 'invalid.json');
  try {
    await saveJson(file, {});
    assert.equal(row(await inspectAutomationCurveFile(file)).error, 'schema_invalid');

    const outOfRange = ptslDocument();
    outOfRange.points = [
      { sample_position: '9223372036854775808', position_basis: 'host_native', host_location: { time_type: 1, location: '1' }, value: 0 },
    ];
    await saveJson(file, outOfRange);
    assert.equal(row(await inspectAutomationCurveFile(file)).error, 'invalid_sample_position');

    const brokenRecorder = recorderDocument();
    brokenRecorder.points = [
      { sample_position: '0', segment: 0, block_size_samples: 4, value: 0.5 },
      { sample_position: '5', segment: 0, block_size_samples: 4, value: 1 },
    ];
    await saveJson(file, brokenRecorder);
    const result = row(await inspectAutomationCurveFile(file));
    assert.equal(result.ok, false);
    assert.equal(row(result.validation).valid, false);
    assert.equal(result.error, 'invalid_curve_semantics');
    assert.equal(JSON.stringify(result).includes(file), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
