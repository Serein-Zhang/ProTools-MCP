import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareEdl, compareEdlFiles, framesToSamples, framesToTimecode, parseEdl, parseEdlFile, timecodeToFrames } from '../src/offline/edl.js';
import { deliveryManifest } from '../src/offline/manifest.js';

type Row = Record<string, unknown>;
const dir = mkdtempSync(join(tmpdir(), 'pt-edl-test-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

test('timecode arithmetic is exact for non-drop and drop-frame counting', () => {
  assert.equal(timecodeToFrames('01:00:00:00', '24', false), 86400);
  assert.equal(framesToTimecode(86400, '24', false), '01:00:00:00');
  // Drop-frame: one hour of 29.97 is 107892 frames, and 00:01:00;00 does not exist.
  assert.equal(timecodeToFrames('01:00:00;00', '29.97', true), 107892);
  assert.equal(timecodeToFrames('00:01:00;02', '29.97', true), 1800);
  assert.equal(timecodeToFrames('00:10:00;00', '29.97', true), 17982);
  for (const frames of [0, 1799, 1800, 1801, 17981, 17982, 17983, 107892, 215783]) {
    assert.equal(timecodeToFrames(framesToTimecode(frames, '29.97', true), '29.97', true), frames, String(frames));
  }
  assert.equal(framesToTimecode(1800, '29.97', true), '00:01:00;02');
  assert.throws(() => timecodeToFrames('00:01:00;00', '29.97', true), /does not exist/);
  assert.throws(() => timecodeToFrames('00:00:00:24', '24', false), /Invalid timecode/);
  assert.throws(() => timecodeToFrames('00:00:00;00', '24', true), /not defined/);
  assert.equal(framesToSamples(24, '24', 48000), '48000');
  assert.equal(framesToSamples(24000, '23.976', 48000), '48048000');
  assert.equal(framesToSamples(-168, '24', 48000), '-336000');
  assert.equal(framesToSamples(-1, '23.976', 48000), '-2002');
});

const oldCut = `TITLE: REEL 1 v1
FCM: NON-DROP FRAME

001  A001     V     C        02:00:00:00 02:00:10:00 01:00:00:00 01:00:10:00
* FROM CLIP NAME: SceneA.mov
* SOURCE FILE: SceneA.mov
002  A002     V     C        03:00:00:00 03:00:05:00 01:00:10:00 01:00:15:00
* FROM CLIP NAME: SceneB.mov
003  A003     V     D    024 04:00:00:00 04:00:08:00 01:00:15:00 01:00:23:00
* FROM CLIP NAME: SceneC.mov
004  A001     A     C        02:00:00:00 02:00:10:00 01:00:00:00 01:00:10:00
* FROM CLIP NAME: SceneA.wav
`;
// v2: 2 s trimmed off the head of A, B removed, C slides earlier, D is new.
const newCut = `TITLE: REEL 1 v2
FCM: NON-DROP FRAME
001  A001     V     C        02:00:02:00 02:00:10:00 01:00:00:00 01:00:08:00
* FROM CLIP NAME: SceneA.mov
002  A003     V     C        04:00:00:00 04:00:08:00 01:00:08:00 01:00:16:00
* FROM CLIP NAME: SceneC.mov
003  A004     V     C        05:00:00:00 05:00:04:00 01:00:16:00 01:00:20:00
* FROM CLIP NAME: SceneD.mov
this line is not an event
`;

test('a CMX3600 list parses events, clip names, transitions and reports unknown lines', () => {
  const edl = parseEdl(oldCut, '24');
  assert.deepEqual([edl.title, edl.drop_frame, edl.events.length, edl.warnings.length], ['REEL 1 v1', false, 4, 0]);
  assert.deepEqual([edl.events[0]!.clip_name, edl.events[0]!.source_file, edl.events[0]!.record_in_frames, edl.events[0]!.record_out_frames], ['SceneA.mov', 'SceneA.mov', 86400, 86640]);
  assert.deepEqual([edl.events[2]!.transition, edl.events[2]!.transition_frames, edl.events[3]!.track], ['D', 24, 'A']);
  assert.match(parseEdl(newCut, '24').warnings[0]!, /Line 9 was not recognized/);
  assert.throws(() => parseEdl('<xmeml version="5"></xmeml>', '24'), /No CMX3600 events/);
  assert.throws(() => parseEdl('001 AX V C 01:00:10:00 01:00:00:00 01:00:00:00 01:00:05:00', '24'), /out point precedes/);
  const motion = parseEdl('001 AX V C 01:00:00:00 01:00:05:00 01:00:00:00 01:00:05:00\nM2 AX 048.0 01:00:00:00\n', '24');
  assert.equal(motion.events[0]!.speed_fps, 48);
});

test('comparing two cuts yields kept, moved, removed and new ranges with exact offsets', () => {
  const result = compareEdl(parseEdl(oldCut, '24'), parseEdl(newCut, '24'), { sample_rate: 48000 });
  const summary = result.summary as Row;
  assert.equal(result.track, 'V');
  assert.deepEqual([summary.old_events, summary.new_events, summary.matched_segments, summary.moved_regions, summary.unchanged_regions, summary.removed_ranges, summary.new_ranges], [3, 3, 2, 2, 0, 2, 1]);
  const regions = result.regions as Array<{ action: string; old: Row; new: Row; offset: Row }>;
  // Scene A minus its first 2 s moves 2 s earlier; Scene C moves 7 s earlier.
  assert.deepEqual(regions.map(r => [r.action, (r.old.in as Row).timecode, (r.old.out as Row).timecode, (r.new.in as Row).timecode, r.offset.frames]),
    [['move', '01:00:02:00', '01:00:10:00', '01:00:00:00', -48], ['move', '01:00:15:00', '01:00:23:00', '01:00:08:00', -168]]);
  assert.equal(regions[1]!.offset.samples, '-336000');
  assert.deepEqual((result.removed as Row[]).map(r => [r.source, ((r.old as Row).in as Row).timecode, ((r.old as Row).length as Row).frames]),
    [['SceneA.mov', '01:00:00:00', 48], ['SceneB.mov', '01:00:10:00', 120]]);
  assert.deepEqual((result.new_material as Row[]).map(r => [r.source, ((r.new as Row).in as Row).timecode]), [['SceneD.mov', '01:00:16:00']]);
  assert.equal(((summary.programme_length_change as Row).frames), -72);
  assert.equal((((summary.new_end as Row).samples_from_zero_timecode)), framesToSamples(86400 + 480, '24', 48000));
  // An identical cut is one kept region per contiguous run and nothing else.
  const same = compareEdl(parseEdl(oldCut, '24'), parseEdl(oldCut, '24'));
  assert.deepEqual([(same.summary as Row).moved_regions, (same.summary as Row).removed_ranges, (same.summary as Row).new_ranges], [0, 0, 0]);
  assert.ok((same.regions as Row[]).every(r => r.action === 'keep'));
  assert.equal((compareEdl(parseEdl(oldCut, '24'), parseEdl(oldCut, '24'), { track: 'a' }).summary as Row).old_events, 1);
  assert.throws(() => compareEdl(parseEdl(oldCut, '24'), parseEdl(newCut, '25')), /same frame rate/);
  assert.throws(() => compareEdl(parseEdl(oldCut, '24'), parseEdl(newCut, '24'), { track: 'A' }), /No events on track A in the new EDL/);
});

test('reused source material is matched to the nearest earlier use and flagged, and speed changes are left out', () => {
  const before = '001 AX V C 01:00:00:00 01:00:04:00 01:00:00:00 01:00:04:00\n* FROM CLIP NAME: Loop\n002 AX V C 01:00:00:00 01:00:04:00 01:00:20:00 01:00:24:00\n* FROM CLIP NAME: Loop\n' +
    '003 AX V C 02:00:00:00 02:00:02:00 01:00:30:00 01:00:32:00\n* FROM CLIP NAME: Slow\nM2 AX 012.0 02:00:00:00\n';
  const after = '001 AX V C 01:00:00:00 01:00:04:00 01:00:21:00 01:00:25:00\n* FROM CLIP NAME: Loop\n';
  const result = compareEdl(parseEdl(before, '24'), parseEdl(after, '24'));
  const regions = result.regions as Array<{ old: Row; offset: Row }>;
  assert.deepEqual(regions.map(r => [(r.old.in as Row).timecode, r.offset.frames]), [['01:00:20:00', 24]]);
  assert.deepEqual([(result.summary as Row).ambiguous_segments, (result.summary as Row).speed_change_events_skipped], [1, 1]);
  assert.match((result.warnings as string[]).join(' '), /speed change/);
});

test('parallel tracks and overlapping events retain their own matched, added and removed ranges', () => {
  const before = `001 SHARED A C 00:00:00:00 00:00:04:00 01:00:00:00 01:00:04:00
002 SHARED A2 C 00:00:00:00 00:00:04:00 01:00:00:00 01:00:04:00
003 OLD A C 00:00:00:00 00:00:04:00 01:00:00:00 01:00:04:00
004 LOST A3 C 00:00:00:00 00:00:04:00 01:00:00:00 01:00:04:00`;
  const after = `001 SHARED A C 00:00:00:00 00:00:04:00 01:00:00:00 01:00:04:00
002 SHARED A2 C 00:00:00:00 00:00:04:00 01:00:00:00 01:00:04:00
003 NEW A2 C 00:00:00:00 00:00:04:00 01:00:00:00 01:00:04:00
004 LOST A4 C 00:00:00:00 00:00:04:00 01:00:00:00 01:00:04:00`;
  const result = compareEdl(parseEdl(before, '24'), parseEdl(after, '24'));
  assert.equal(result.track, 'all');
  assert.deepEqual((result.regions as Row[]).map(region => [region.track, region.action, region.ambiguous]), [['A', 'keep', false], ['A2', 'keep', false]]);
  assert.deepEqual((result.removed as Row[]).map(item => [item.track, item.old_event, item.source]), [['A', '003', 'OLD'], ['A3', '004', 'LOST']]);
  assert.deepEqual((result.new_material as Row[]).map(item => [item.track, item.new_event, item.source]), [['A2', '003', 'NEW'], ['A4', '004', 'LOST']]);
});

test('neighboring source ranges are unambiguous and only truly competing stretches are flagged', () => {
  const before = `001 LOOP V C 00:00:00:00 00:00:04:00 01:00:00:00 01:00:04:00
002 LOOP V C 00:00:04:00 00:00:08:00 01:00:04:00 01:00:08:00`;
  const after = '001 LOOP V C 00:00:00:00 00:00:08:00 01:00:00:00 01:00:08:00';
  const compare = (old: string): Row => compareEdl(parseEdl(old, '24'), parseEdl(after, '24'));
  const adjacent = compare(before);
  assert.deepEqual([(adjacent.summary as Row).matched_segments, (adjacent.summary as Row).ambiguous_segments], [2, 0]);
  assert.equal((adjacent.regions as Row[]).length, 1);
  assert.equal((adjacent.regions as Row[])[0]!.ambiguous, false);

  const overlapping = compare(before.replace('00:00:04:00 00:00:08:00 01:00:04:00', '00:00:02:00 00:00:06:00 01:00:04:00'));
  assert.deepEqual([(overlapping.summary as Row).matched_segments, (overlapping.summary as Row).ambiguous_segments], [3, 1]);
  assert.deepEqual((overlapping.regions as Row[]).map(region => [region.ambiguous, (region.offset as Row).frames]), [[true, 0], [false, -48]]);
  assert.deepEqual((overlapping.removed as Row[]).map(item => [(item.old as Row).in, (item.old as Row).out]),
    [[{ frames: 86496, timecode: '01:00:04:00' }, { frames: 86544, timecode: '01:00:06:00' }]]);
});

test('speed-change comparisons withhold the retimed event and only the opposite source overlap', () => {
  const retimed = parseEdl('001 LOOP A C 00:00:02:00 00:00:06:00 01:00:20:00 01:00:22:00\nM2 LOOP +48.0 00:00:02:00', '24');
  const normal = parseEdl('001 LOOP A C 00:00:00:00 00:00:08:00 01:00:00:00 01:00:08:00', '24');
  for (const [before, after, rangesKey, side] of [[retimed, normal, 'new_material', 'new'], [normal, retimed, 'removed', 'old']] as const) {
    const result = compareEdl(before, after);
    assert.deepEqual([(result.summary as Row).matched_segments, (result.summary as Row).speed_change_events_skipped], [0, 1]);
    assert.deepEqual((result[rangesKey] as Row[]).map(item => [((item[side] as Row).in as Row).timecode, ((item[side] as Row).out as Row).timecode]),
      [['01:00:00:00', '01:00:02:00'], ['01:00:06:00', '01:00:08:00']]);
    assert.deepEqual(result[side === 'new' ? 'removed' : 'new_material'], []);
    assert.match((result.warnings as string[]).join(' '), /overlapping a speed-changed event/);
  }
});

test('mixed DF and NDF cuts share zero for frame math and retain their own labels', () => {
  const ndf = 'FCM: NON-DROP FRAME\n001 AX V C 00:59:56:12 01:00:06:12 00:59:56:12 01:00:06:12';
  const df = 'FCM: DROP FRAME\n001 AX V C 01:00:00:00 01:00:10:00 01:00:00:00 01:00:10:00';
  const result = compareEdl(parseEdl(ndf, '29.97'), parseEdl(df, '29.97'), { sample_rate: 48000 });
  assert.deepEqual([result.drop_frame, result.old_drop_frame, result.new_drop_frame], [true, false, true]);
  const summary = result.summary as Row;
  assert.deepEqual([summary.unchanged_regions, (summary.old_end as Row).timecode, (summary.new_end as Row).timecode, (summary.programme_length_change as Row).frames],
    [1, '01:00:06:12', '01:00:10;00', 0]);
  const region = (result.regions as Row[])[0]!;
  assert.deepEqual([(region.offset as Row).frames, ((region.old as Row).in as Row).timecode, ((region.new as Row).in as Row).timecode], [0, '00:59:56:12', '01:00:00;00']);
  assert.match((result.warnings as string[]).join(' '), /shared zero timecode/);

  const inferred = parseEdl(df.split('\n')[1] + '\n002 AX V C 01:00:10;00 01:00:20;00 01:00:10;00 01:00:20;00', '29.97');
  assert.deepEqual([inferred.drop_frame, inferred.events[0]!.record_in_frames], [true, 107892]);
  assert.throws(() => parseEdl(ndf + '\nFCM: DROP FRAME', '29.97'), /mixed drop-frame and non-drop-frame FCM/);
  assert.throws(() => parseEdl(ndf.replace('00:59:56:12', '00:59:56;12'), '29.97'), /conflict with the non-drop-frame FCM/);
});

test('a long same-source comparison covers each event independently', () => {
  const count = 4000;
  const rows = Array.from({ length: count }, (_, index) => [
    String(index + 1).padStart(3, '0'), 'SAME V C',
    ...[index, index + 1, index + 24, index + 25].map(frame => framesToTimecode(frame, '24', false)),
  ].join(' ')).join('\n');
  const old = parseEdl(rows, '24');
  const result = compareEdl(old, old);
  const summary = result.summary as Row;
  assert.deepEqual([summary.matched_segments, summary.unchanged_regions, summary.removed_ranges, summary.new_ranges, summary.ambiguous_segments], [count, 1, 0, 0, 0]);
});

test('file tools validate paths and frame rate, and paginate events', async () => {
  const oldPath = join(dir, 'v1.edl'), newPath = join(dir, 'v2.edl');
  writeFileSync(oldPath, oldCut); writeFileSync(newPath, newCut);
  const parsed = await parseEdlFile({ path: oldPath, frame_rate: '24', limit: 2 });
  assert.deepEqual([parsed.event_count, (parsed.events as Row[]).length, parsed.has_more, parsed.tracks, parsed.last_record_out], [4, 2, true, { V: 3, A: 1 }, '01:00:23:00']);
  assert.equal(((await compareEdlFiles({ old_path: oldPath, new_path: newPath, frame_rate: '24' })).summary as Row).moved_regions, 2);
  await assert.rejects(parseEdlFile({ path: 'v1.edl', frame_rate: '24' }), /absolute/);
  await assert.rejects(parseEdlFile({ path: oldPath }), /frame_rate is required/);
  await assert.rejects(compareEdlFiles({ old_path: oldPath, new_path: newPath, frame_rate: '24', track: 'V1; rm' }), /track must be/);
  await assert.rejects(compareEdlFiles({ old_path: oldPath, new_path: join(dir, 'missing.edl'), frame_rate: '24' }), /ENOENT/);
});

test('a delivery manifest lists checksums and reports naming, missing, unexpected and duplicate files', async () => {
  const folder = join(dir, 'delivery'), nested = join(folder, 'alt');
  for (const d of [folder, nested]) (await import('node:fs')).mkdirSync(d);
  writeFileSync(join(folder, 'FILM_R1_DX.wav'), 'not really audio');
  writeFileSync(join(folder, 'film r1 mx.wav'), 'abc');
  writeFileSync(join(nested, 'FILM_R1_DX.wav'), 'x');
  writeFileSync(join(folder, '.DS_Store'), 'hidden');
  const flat = await deliveryManifest({ folder, name_pattern: '^FILM_R\\d_(DX|MX|FX)\\.wav$', expected_names: ['FILM_R1_DX.wav', 'FILM_R1_FX.wav'] });
  assert.equal(flat.file_count, 2);
  assert.deepEqual(flat.checks, { pattern_violations: ['film r1 mx.wav'], missing: ['FILM_R1_FX.wav'], unexpected: ['film r1 mx.wav'], duplicate_names: [], unreadable_audio: ['film r1 mx.wav', 'FILM_R1_DX.wav'] });
  assert.equal(flat.complete, false);
  assert.equal((flat.files as Row[]).find(f => f.name === 'film r1 mx.wav')!.sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const manifestPath = join(dir, 'manifest.json');
  const deep = await deliveryManifest({ folder, recursive: true, checksum: 'none', manifest_path: manifestPath });
  assert.deepEqual([(deep.files as Row[]).length, (deep.checks as Row).duplicate_names, Object.hasOwn((deep.files as Row[])[0]!, 'sha256')], [3, ['FILM_R1_DX.wav'], false]);
  await assert.rejects(deliveryManifest({ folder, manifest_path: manifestPath }), /EEXIST/);
  await assert.rejects(deliveryManifest({ folder, name_pattern: '(' }), /not a valid regular expression/);
  await assert.rejects(deliveryManifest({ folder: join(folder, 'FILM_R1_DX.wav') }), /not a directory/);
  await assert.rejects(deliveryManifest({ folder, delete_extra: true }), /Unknown argument/);
});
