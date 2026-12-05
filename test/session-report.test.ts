import test from 'node:test';
import assert from 'node:assert/strict';
import { indexSources, matchExportedTracks, sessionReportSummary, sessionTextRequest, sourceForClip } from '../src/tools/session-report.js';
import { parseTimelineExport, type TimelineClip } from '../src/lib/timeline.js';

test('the export request is string-only and never names an output path', () => {
  for (const withLists of [true, false]) {
    const request = sessionTextRequest(withLists);
    assert.equal(request.output_type, 'ESIOType_String');
    assert.equal(Object.hasOwn(request, 'output_path'), false);
    assert.equal(request.location_type, 'TLType_Samples');
    assert.equal(request.include_file_list, withLists);
  }
});

test('exported track labels resolve only when exact and format-suffix interpretations identify one track', () => {
  const tracks = [
    { id: 'a', name: 'DX', format: 'TFormat_Mono' }, { id: 'b', name: 'AMB', format: 'TFormat_7_1_2' },
    { id: 'c', name: 'BGM', format: 'TFormat_Stereo' }, { id: 'd', name: 'BGM (立体声)', format: 'TFormat_Mono' },
    { id: 'e', name: 'Mono', format: 1 }, { id: 'f', name: 'Twin', format: 'TFormat_Stereo' }, { id: 'g', name: 'Twin', format: 'TFormat_Stereo' },
  ];
  const result = matchExportedTracks(['DX', 'AMB (7.1.2)', 'BGM (立体声)', 'Mono (单声道)', 'Twin', 'Missing', 'AMB (7.1.2) extra'], tracks);
  assert.equal(result.get('DX')?.id, 'a');
  assert.equal(result.get('AMB (7.1.2)')?.id, 'b');
  assert.equal(result.get('BGM (立体声)'), null);
  assert.equal(result.get('Mono (单声道)'), null);
  assert.equal(result.get('Twin'), null);
  assert.equal(result.get('Missing'), null);
  assert.equal(result.get('AMB (7.1.2) extra'), null);
  assert.deepEqual([...matchExportedTracks(['AMB', 'AMB (7.1.2)', 'DX', 'DX'], tracks)], [
    ['AMB', null], ['AMB (7.1.2)', null], ['DX', null],
  ]);
});

const clip = (name: string, kind: TimelineClip['kind'] = 'clip'): TimelineClip =>
  ({ track_name: 'T', channel: '1', event: '1', name, start_sample: '0', end_sample: '1', duration_samples: '1', state: '', kind, muted: null });

test('source joins report ambiguity and absence instead of choosing an entry', () => {
  const index = indexSources({
    clip_sources: [{ name: 'one', source_file: 'a.wav', source_channel: 2, online: true }, { name: 'dup', source_file: 'a.wav', source_channel: null, online: true },
      { name: 'dup', source_file: 'b.wav', source_channel: null, online: true }, { name: 'twofiles', source_file: 'b.wav', source_channel: null, online: false },
      { name: 'nofile', source_file: 'c.wav', source_channel: null, online: true }],
    files: [{ name: 'a.wav', location: 'Disk:A:', online: true }, { name: 'b.wav', location: 'Disk:A:', online: true }, { name: 'b.wav', location: 'Disk:B:', online: false }],
  });
  assert.deepEqual(sourceForClip(clip('one'), index), { source: { file: 'a.wav', channel: 2, online: true, location: 'Disk:A:' }, source_match: 'unique' });
  assert.deepEqual(sourceForClip(clip('dup'), index), { source: null, source_match: 'ambiguous_clip_name' });
  assert.deepEqual(sourceForClip(clip('absent'), index), { source: null, source_match: 'not_in_clip_list' });
  assert.deepEqual(sourceForClip(clip('twofiles'), index), { source: { file: 'b.wav', channel: null, online: false, location: null }, source_match: 'ambiguous_file_name' });
  assert.equal(sourceForClip(clip('nofile'), index).source_match, 'file_not_listed');
  assert.deepEqual(sourceForClip(clip('(fade in)', 'fade'), index), {});
});

test('summary counts separate clips from fades and list offline media', () => {
  const text = 'SESSION NAME:\tS\nSAMPLE RATE:\t48000\nSESSION START TIMECODE:\t01:00:00:00\nTIMECODE FORMAT:\t24 Frame\n\n' +
    'O F F L I N E  F I L E S  I N  S E S S I O N\nFilename\tLocation\ngone.wav\tDisk:X:\n\n' +
    'O F F L I N E  C L I P S  I N  S E S S I O N\nCLIP NAME\tSource File\ngone-01\tgone.wav\n\n' +
    'T R A C K  L I S T I N G\nTRACK NAME:\tA\nPLUG-INS: \tEQ\nCHANNEL\tEVENT\tCLIP NAME\tSTART TIME\tEND TIME\tDURATION\tSTATE\n1\t1\t(fade in)\t0\t5\t5\tMuted\n1\t2\tgone-01\t5\t9\t4\tMuted\n';
  const summary = sessionReportSummary(parseTimelineExport(text));
  assert.deepEqual(summary.parsed_counts, { exported_tracks: 1, timeline_clip_rows: 1, timeline_fade_rows: 1, muted_clip_rows: 1,
    files_online: 0, files_offline: 1, clip_list_online: 0, clip_list_offline: 1, plugin_types: 0 });
  assert.deepEqual(summary.offline_files, [{ name: 'gone.wav', location: 'Disk:X:', online: false }]);
  assert.equal(summary.tracks_with_inserts, 1);
});

import { ProToolsService } from '../src/service.js';
import type { PtslGateway, PtslResult } from '../src/ptsl.js';

type Row = Record<string, unknown>;
const exportText = 'SESSION NAME:\tS\nSAMPLE RATE:\t48000\nSESSION START TIMECODE:\t01:00:00:00\nTIMECODE FORMAT:\t24 Frame\n\n' +
  'O N L I N E  F I L E S  I N  S E S S I O N\nFilename\tLocation\na.wav\tDisk:A:\n\n' +
  'O N L I N E  C L I P S  I N  S E S S I O N\nCLIP NAME\tSource File\nline-01\ta.wav\t[1]\n\n' +
  'T R A C K  L I S T I N G\nTRACK NAME:\tDX\nPLUG-INS: \tEQ (Mono)\nCHANNEL\tEVENT\tCLIP NAME\tSTART TIME\tEND TIME\tDURATION\tSTATE\n1\t1\t(fade in)\t90\t100\t10\tUnmuted\n1\t2\tline-01\t100\t200\t100\tMuted\n\n' +
  'TRACK NAME:\tAMB (Stereo)\nCHANNEL\tEVENT\tCLIP NAME\tSTART TIME\tEND TIME\tDURATION\tSTATE\n1\t1\tair\t500\t900\t400\tUnmuted\n';
class ReportGateway implements PtslGateway {
  requests: Row[] = []; sessionName = 'S';
  close(): void {}
  async request(command: Parameters<PtslGateway['request']>[0], params: Row = {}): Promise<PtslResult> {
    let body: Row;
    switch (command) {
      case 'GetSessionName': body = { session_name: 'S' }; break;
      case 'GetSessionPath': body = { session_path: { path: '/Sessions/S.ptx' } }; break;
      case 'GetTrackList': body = { track_list: [{ id: 't-dx', name: 'DX', type: 'TType_Audio', format: 'TFormat_Mono' }, { id: 't-amb', name: 'AMB', type: 'TType_Audio', format: 'TFormat_Stereo' }] }; break;
      case 'GetSessionTimeCodeRate': body = { current_setting: 'STCRate_Fps24' }; break;
      case 'GetSessionStartTime': body = { session_start_time: '01:00:00:00.00' }; break;
      case 'GetSessionSampleRate': body = { sample_rate: 'SRate_48000' }; break;
      case 'GetSessionAudioRatePullSettings': body = { current_setting: 'SRPull_None' }; break;
      case 'ExportSessionInfoAsText': this.requests.push(params); body = { session_info: exportText.replace('SESSION NAME:\tS', `SESSION NAME:\t${this.sessionName}`) }; break;
      default: throw new Error(`Unexpected fixture command: ${command}`);
    }
    return { body, header: { status: 3 }, warnings: [] };
  }
}

test('timeline placements resolve track IDs, filter by track, range and kind, and join sources on request', async () => {
  const gateway = new ReportGateway(); const service = new ProToolsService(gateway);
  const all = await service.execute('get_timeline_clips', {});
  assert.deepEqual((all.clips as Row[]).map(c => [c.name, c.track_id, c.muted]), [['(fade in)', 't-dx', false], ['line-01', 't-dx', true], ['air', 't-amb', false]]);
  assert.deepEqual(all.unresolved_track_labels, []);
  assert.equal(gateway.requests[0]!.include_clip_list, false);
  assert.equal(Object.hasOwn((all.clips as Row[])[1]!, 'source'), false);

  const byName = await service.execute('get_timeline_clips', { track_name: 'AMB' });
  assert.deepEqual((byName.clips as Row[]).map(c => c.track_name), ['AMB (Stereo)']);
  const byId = await service.execute('get_timeline_clips', { track_id: 't-dx', include_fades: false, include_sources: true });
  assert.deepEqual(byId.clips, [{ track_name: 'DX', channel: '1', event: '2', name: 'line-01', start_sample: '100', end_sample: '200', duration_samples: '100',
    state: 'Muted', kind: 'clip', muted: true, track_id: 't-dx', source: { file: 'a.wav', channel: 1, online: true, location: 'Disk:A:' }, source_match: 'unique',
    start_timecode: '01:00:00:00.05', end_timecode: '01:00:00:00.10' }]);
  assert.equal(gateway.requests.at(-1)!.include_clip_list, true);
  const several = await service.execute('get_timeline_clips', { track_ids: ['t-dx', 't-amb'], include_fades: false });
  assert.deepEqual([...new Set((several.clips as Row[]).map(c => c.track_id))].sort(), ['t-amb', 't-dx']);
  await assert.rejects(service.execute('get_timeline_clips', { track_id: 't-dx', track_ids: ['t-dx'] }), /either track_id or track_ids/);
  // A range selects placements that overlap it; touching the boundary is not an overlap.
  const range = await service.execute('get_timeline_clips', { range_start_sample: '200', range_end_sample: '501' });
  assert.deepEqual((range.clips as Row[]).map(c => c.name), ['air']);
  await assert.rejects(service.execute('get_timeline_clips', { range_start_sample: '5', range_end_sample: '5' }), /greater than/);
  await assert.rejects(service.execute('get_timeline_clips', { range_start_sample: '-1' }), /Invalid range_start_sample/);
});

test('session report sections expose inserts and refuse an export from another session', async () => {
  const gateway = new ReportGateway(); const service = new ProToolsService(gateway);
  const tracks = await service.execute('get_session_report', { section: 'tracks' });
  assert.deepEqual((tracks.tracks as Row[]).map(t => [t.name, t.track_id, t.track_format, t.plugins]), [['DX', 't-dx', 'TFormat_Mono', ['EQ (Mono)']], ['AMB (Stereo)', 't-amb', 'TFormat_Stereo', null]]);
  const sources = await service.execute('get_session_report', { section: 'clip_sources', query: 'A.WAV' });
  assert.equal((sources.clip_sources as Row[]).length, 1);
  assert.equal(((await service.execute('get_session_report', {})).parsed_counts as Row).timeline_clip_rows, 2);
  const picked = await service.execute('get_session_report', { section: 'summary', fields: ['session_name', 'parsed_counts.timeline_clip_rows', 'nope'] });
  assert.deepEqual([picked.session_name !== undefined, picked['parsed_counts.timeline_clip_rows'], picked.parsed_counts, picked.unknown_fields], [true, 2, undefined, ['nope']]);
  await assert.rejects(service.execute('get_session_report', { section: 'markers' }), /Unknown session report section/);
  gateway.sessionName = 'Other';
  await assert.rejects(service.execute('get_timeline_clips', {}), /different session/);
});
