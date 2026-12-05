import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTimelineExport } from '../src/lib/timeline.js';

const heading = 'SESSION NAME:\tExample\nSAMPLE RATE:\t48000.000000\nSESSION START TIMECODE:\t01:00:00:00\nTIMECODE FORMAT:\t24 Frame\n\nT R A C K  L I S T I N G\n';
const header = 'CHANNEL\tEVENT\tCLIP NAME\tSTART TIME\tEND TIME\tDURATION\tSTATE';

test('tab columns preserve numeric clip suffixes, spaces, Unicode and int64 samples', () => {
  const text = heading + `TRACK NAME:\tFoley 声音\nCOMMENTS:\t\nSTATE: Hidden Muted\n${header}\n1\t2\tFoley 01\t9007199254740993\t9007199254741093\t100\tMuted\n1\t3\t(fade in)\t9007199254741093\t9007199254741094\t1\tUnmuted\n`;
  const parsed = parseTimelineExport(text);
  assert.equal(parsed.clips[0]!.name, 'Foley 01');
  assert.equal(parsed.clips[0]!.event, '2');
  assert.equal(parsed.clips[0]!.start_sample, '9007199254740993');
  assert.equal(parsed.clips[0]!.track_name, 'Foley 声音');
  assert.equal(parsed.clips[1]!.kind, 'fade');
  assert.equal(parsed.track_count, 1);
});

test('legacy EVENT-first header is parsed by labels, without shifting names', () => {
  const text = heading + 'TRACK NAME:\tDialog\nEVENT\tCLIP NAME\tSTART TIME\tEND TIME\tDURATION\tSTATE\n1\tLine 24 01\t0\t100\t100\tUnmuted\n';
  assert.deepEqual(parseTimelineExport(text).clips[0], { track_name: 'Dialog', channel: null, event: '1', name: 'Line 24 01', start_sample: '0', end_sample: '100', duration_samples: '100', state: 'Unmuted', kind: 'clip', muted: false });
});

test('unknown or damaged EDL layouts fail visibly rather than producing a partial result', () => {
  assert.throws(() => parseTimelineExport(heading + `TRACK NAME:\tA\n${header.replace('EVENT', 'INDEX')}\n`), /unknown|incomplete/);
  assert.throws(() => parseTimelineExport(heading + `TRACK NAME:\tA\n${header}\n1\t2\tClip\t00:01:00:00\t100\t100\tUnmuted`), /integer sample/);
  assert.throws(() => parseTimelineExport(heading + `TRACK NAME:\tA\n${header}\n1\t2\tClip\t0\t100\t99\tUnmuted`), /duration/);
  assert.throws(() => parseTimelineExport(heading + `TRACK NAME:\tA\n${header}\n1  2  Foley 01  0  100  100  Unmuted`), /tab-separated/);
  assert.throws(() => parseTimelineExport('SESSION NAME:\tExample'), /TRACK LISTING/);
});

// Synthetic text in the layout a Simplified Chinese Pro Tools 26.11 host exports. Names are invented.
const zh = [
  '工程名：\t示例', '采样率：\t48000.000000', '比特精度：\t32 位浮点', '工程起始时间码：\t01:00:00:00', '时间码格式：\t24 帧',
  '音频轨道数：\t2', '音频片段数：\t4', '音频文件数：\t2', '', '',
  '工 程 中 在 线 的 文 件', '文件名          \t位置', 'take.wav        \tDisk:Audio Files:', '', '',
  '项 目 中 的 离 线 文 件', '文件名          \t位置', 'lost.wav        \tMacintosh HD:Users:x:Downloads:', '', '',
  '工 程 中 的 在 线 片 段', '片段名称        \t源文件', 'take-01         \ttake.wav', 'take-01.L       \ttake.wav\t[1]', 'take-01.L       \ttake.wav\t[2]', '', '',
  '工 程 中 的 离 线 片 断', '片段名称        \t源文件', 'lost-01         \tlost.wav\t[1]', '', '',
  '插 件 列 表', '厂商    \t插件名  \t版本    \t格式    \t干道    \t个例数',
  'Maker   \tEQ      \t4.13    \tAAX Native      \t7.1.2 / 7.1.2   \t1 激活状态', '        \tEQ      \t4.13    \tAAX Native      \t单声道 / 单声道 \t2 未激活', '', '',
  '轨 道 列 表', '轨道名：\t对白 A', '注释：\t第一行', '第二行', '用户延时:\t0 采样', '状态： 隐藏 静音 ', '插件： \tEQ (单声道)\tComp (单声道)',
  '通道      \t事件      \t片段名称          \t开始时间  \t结束时间  \t长度      \t时间标记  \t状态',
  '1         \t1         \t(淡入)            \t      100\t      150\t       50\t        0\t未静音',
  '1         \t2         \ttake-01           \t      150\t      400\t      250\t      900\t未静音',
  '1         \t3         \t(交叠淡变)        \t      400\t      420\t       20\t        0\t静音',
  '', '', '轨道名：\t环境 (7.1.2)', '注释：\t', '用户延时:\t0 采样', '状态： ', '插件： ',
  '通道      \t事件      \t片段名称          \t开始时间  \t结束时间  \t长度      \t时间标记  \t状态',
  '1         \t1         \ttake-01.L         \t        0\t      100\t      100\t        0\t静音',
  '2         \t1         \tlost-01           \t        0\t      100\t      100\t        0\t某种新状态',
  '', '', '标 记 点 列 表', '#       \t位置    \t时间参考        \t单元    \t名字    \t轨道名称        \t轨道类型        \t注释',
  '1       \t100     \t100     \t采样    \t起点    \t标记点  \t标尺    \t', '        \t        \t        \t        \t        \t        \t        \t续行注释', '',
].join('\n');

test('a Simplified Chinese export yields the same structure as English, with every section', () => {
  const parsed = parseTimelineExport(zh);
  assert.equal(parsed.locale, 'zh-Hans');
  assert.deepEqual([parsed.session_name, parsed.sample_rate, parsed.bit_depth, parsed.timecode_format, parsed.audio_clip_count], ['示例', '48000.000000', '32 位浮点', '24 帧', '4']);
  assert.deepEqual(parsed.sections, ['online_files', 'offline_files', 'online_clips', 'offline_clips', 'plugins', 'tracks', 'markers']);
  assert.deepEqual(parsed.files, [{ name: 'take.wav', location: 'Disk:Audio Files:', online: true }, { name: 'lost.wav', location: 'Macintosh HD:Users:x:Downloads:', online: false }]);
  assert.deepEqual(parsed.clip_sources.map(c => [c.name, c.source_channel, c.online]), [['take-01', null, true], ['take-01.L', 1, true], ['take-01.L', 2, true], ['lost-01', 1, false]]);
  assert.deepEqual(parsed.plugins.map(p => [p.manufacturer, p.stems, p.instances]), [['Maker', '7.1.2 / 7.1.2', '1 激活状态'], ['Maker', '单声道 / 单声道', '2 未激活']]);
  assert.deepEqual(parsed.tracks, [
    { name: '对白 A', comments: '第一行\n第二行', user_delay: '0 采样', state_flags: ['hidden', 'muted'], state_raw: '隐藏 静音', plugins: ['EQ (单声道)', 'Comp (单声道)'], clip_count: 1, fade_count: 2 },
    { name: '环境 (7.1.2)', comments: '', user_delay: '0 采样', state_flags: [], state_raw: '', plugins: [], clip_count: 2, fade_count: 0 }]);
  assert.deepEqual(parsed.clips.map(c => [c.kind, c.fade_type ?? null, c.muted, c.timestamp_sample]),
    [['fade', 'fade_in', false, '0'], ['clip', null, false, '900'], ['fade', 'crossfade', true, '0'], ['clip', null, true, '0'], ['clip', null, null, '0']]);
  assert.equal(parsed.clips[4]!.state, '某种新状态');
  assert.equal(parsed.clips[4]!.channel, '2');
});

test('unsupported languages, unknown sections and malformed list rows fail instead of returning partial data', () => {
  assert.throws(() => parseTimelineExport(zh.replace('工程名：', 'NOM DE SESSION:')), /Supported Pro Tools interface languages/);
  assert.throws(() => parseTimelineExport(zh.replace('插 件 列 表', '新 的 列 表 段')), /unknown section title/);
  assert.throws(() => parseTimelineExport(zh.replace('take-01         \ttake.wav\n', 'take-01         \ttake.wav\t1\n')), /channel is not \[n\]/);
  assert.throws(() => parseTimelineExport(zh.replace('take.wav        \tDisk:Audio Files:', 'take.wav  Disk:Audio Files:')), /file row/);
  assert.throws(() => parseTimelineExport(zh.replace('时间标记  \t状态', '时间标记  \t新列')), /unknown|incomplete/);
  assert.throws(() => parseTimelineExport(zh.replace('        0\t未静音\n1         \t2', '        x\t未静音\n1         \t2')), /TIMESTAMP/);
});

test('an English export with file, clip and plug-in lists parses the same sections', () => {
  const text = 'SESSION NAME:\tExample\nSAMPLE RATE:\t48000.000000\nBIT DEPTH:\t24-bit\nSESSION START TIMECODE:\t01:00:00:00\nTIMECODE FORMAT:\t24 Frame\n# OF AUDIO TRACKS:\t1\n\n' +
    'O N L I N E  F I L E S  I N  S E S S I O N\nFilename\tLocation\na.wav\tDisk:Audio Files:\n\n' +
    'O N L I N E  C L I P S  I N  S E S S I O N\nCLIP NAME\tSource File\na-01\ta.wav\n\n' +
    'P L U G - I N S  L I S T I N G\nMANUFACTURER\tPLUG-IN NAME\tVERSION\tFORMAT\tSTEMS\tNUMBER OF INSTANCES\nAvid\tEQ3\t1.0\tAAX Native\tMono / Mono\t1 active\n\n' +
    `T R A C K  L I S T I N G\nTRACK NAME:\tA\nCOMMENTS:\t\nUSER DELAY:\t0 Samples\nSTATE: Solo Inactive\nPLUG-INS: \tEQ3 (Mono)\n${header.replace('DURATION', 'DURATION\tTIMESTAMP')}\n1\t1\t(Cross Fade)\t0\t10\t10\t0\tUnmuted\n\n` +
    'M A R K E R S  L I S T I N G\n#\tLOCATION\tTIME REFERENCE\tUNITS\tNAME\tCOMMENTS\n1\t0\t0\tSamples\tStart\t\n';
  const parsed = parseTimelineExport(text);
  assert.equal(parsed.locale, 'en');
  assert.deepEqual(parsed.tracks[0], { name: 'A', comments: '', user_delay: '0 Samples', state_flags: ['solo', 'inactive'], state_raw: 'Solo Inactive', plugins: ['EQ3 (Mono)'], clip_count: 0, fade_count: 1 });
  assert.equal(parsed.clips[0]!.fade_type, 'crossfade');
  assert.deepEqual([parsed.files.length, parsed.clip_sources.length, parsed.plugins.length], [1, 1, 1]);
});
