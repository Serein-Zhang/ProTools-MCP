export interface TimelineClip {
  track_name: string; channel: string | null; event: string; name: string;
  start_sample: string; end_sample: string; duration_samples: string;
  /** Host text exactly as exported; localized. Use `muted` for logic. */
  state: string; kind: 'clip' | 'fade';
  /** null when the host used a state word this parser does not know. */
  muted: boolean | null;
  fade_type?: 'fade_in' | 'fade_out' | 'crossfade';
  /** Original/user timestamp column when the export contains one. */
  timestamp_sample?: string;
}
export interface TimelineTrack {
  /** Exported label; multichannel tracks carry a localized format suffix such as " (7.1.2)". */
  name: string; comments: string; user_delay: string | null;
  /** Normalized known flags only. `state_raw` keeps the complete localized text. */
  state_flags: string[]; state_raw: string;
  /** Insert names in export order; null when the export has no plug-in line for the track. */
  plugins: string[] | null; clip_count: number; fade_count: number;
}
export interface SessionFile { name: string; location: string; online: boolean }
export interface SessionClipSource { name: string; source_file: string; source_channel: number | null; online: boolean }
export interface SessionPlugin { manufacturer: string; name: string; version: string; format: string; stems: string; instances: string }
export interface TimelineExport {
  locale: Locale['id'];
  session_name: string; sample_rate: string; session_start_time: string;
  timecode_format: string; bit_depth: string | null;
  audio_track_count: string | null; audio_clip_count: string | null; audio_file_count: string | null;
  track_count: number; clips: TimelineClip[]; tracks: TimelineTrack[];
  /** Empty unless the export was requested with the file, clip and plug-in lists. */
  files: SessionFile[]; clip_sources: SessionClipSource[]; plugins: SessionPlugin[];
  sections: string[];
}

type Section = 'online_files' | 'offline_files' | 'online_clips' | 'offline_clips' | 'plugins' | 'tracks' | 'markers';
type Column = 'CHANNEL' | 'EVENT' | 'CLIP NAME' | 'START TIME' | 'END TIME' | 'DURATION' | 'TIMESTAMP' | 'STATE';
interface Locale {
  id: 'en' | 'zh-Hans';
  meta: Record<'session_name' | 'sample_rate' | 'bit_depth' | 'session_start_time' | 'timecode_format' | 'audio_tracks' | 'audio_clips' | 'audio_files', string>;
  /** Section titles with all whitespace removed. */
  sections: Record<string, Section>;
  track: Record<'name' | 'comments' | 'delay' | 'state' | 'plugins', string>;
  columns: Record<string, Column>;
  clipState: Record<string, boolean>;
  fades: Record<string, NonNullable<TimelineClip['fade_type']>>;
  trackFlags: Record<string, string>;
}

// Pro Tools writes this report in its interface language. Only layouts observed from a
// real host are listed; any other language fails visibly instead of being guessed.
const LOCALES: readonly Locale[] = [
  { id: 'en',
    meta: { session_name: 'SESSION NAME', sample_rate: 'SAMPLE RATE', bit_depth: 'BIT DEPTH', session_start_time: 'SESSION START TIMECODE',
      timecode_format: 'TIMECODE FORMAT', audio_tracks: '# OF AUDIO TRACKS', audio_clips: '# OF AUDIO CLIPS', audio_files: '# OF AUDIO FILES' },
    sections: { ONLINEFILESINSESSION: 'online_files', OFFLINEFILESINSESSION: 'offline_files', ONLINECLIPSINSESSION: 'online_clips',
      OFFLINECLIPSINSESSION: 'offline_clips', 'PLUG-INSLISTING': 'plugins', PLUGINSLISTING: 'plugins', TRACKLISTING: 'tracks', MARKERSLISTING: 'markers' },
    track: { name: 'TRACK NAME:', comments: 'COMMENTS:', delay: 'USER DELAY:', state: 'STATE:', plugins: 'PLUG-INS:' },
    columns: { CHANNEL: 'CHANNEL', EVENT: 'EVENT', 'CLIP NAME': 'CLIP NAME', 'START TIME': 'START TIME', 'END TIME': 'END TIME',
      DURATION: 'DURATION', TIMESTAMP: 'TIMESTAMP', STATE: 'STATE' },
    clipState: { Muted: true, Unmuted: false },
    fades: { '(fade in)': 'fade_in', '(fade out)': 'fade_out', '(cross fade)': 'crossfade' },
    trackFlags: { Hidden: 'hidden', Muted: 'muted', Inactive: 'inactive', Solo: 'solo', SoloSafe: 'solo_safe' } },
  { id: 'zh-Hans',
    meta: { session_name: '工程名', sample_rate: '采样率', bit_depth: '比特精度', session_start_time: '工程起始时间码',
      timecode_format: '时间码格式', audio_tracks: '音频轨道数', audio_clips: '音频片段数', audio_files: '音频文件数' },
    sections: { 工程中在线的文件: 'online_files', 项目中的离线文件: 'offline_files', 工程中的在线片段: 'online_clips',
      工程中的离线片断: 'offline_clips', 插件列表: 'plugins', 轨道列表: 'tracks', 标记点列表: 'markers' },
    track: { name: '轨道名:', comments: '注释:', delay: '用户延时:', state: '状态:', plugins: '插件:' },
    columns: { 通道: 'CHANNEL', 事件: 'EVENT', 片段名称: 'CLIP NAME', 开始时间: 'START TIME', 结束时间: 'END TIME',
      长度: 'DURATION', 时间标记: 'TIMESTAMP', 状态: 'STATE' },
    clipState: { 静音: true, 未静音: false },
    fades: { '(淡入)': 'fade_in', '(淡出)': 'fade_out', '(交叠淡变)': 'crossfade' },
    trackFlags: { 隐藏: 'hidden', 静音: 'muted', 未激活: 'inactive' } },
];
const REQUIRED: readonly Column[] = ['EVENT', 'CLIP NAME', 'START TIME', 'END TIME', 'DURATION', 'STATE'];
/** Full-width colons are layout, not content; names and values are never rewritten. */
const colon = (text: string): string => text.replace(/：/g, ':');
/** A title is printed one character at a time with spaces between, e.g. "T R A C K  L I S T I N G". */
const spacedTitle = (line: string): boolean => !line.includes('\t') && /^\S(?: {1,2}\S){3,}$/.test(line.trim());

/** Parse tab-delimited English or Simplified Chinese session text exports; never guess from spaces. */
export function parseTimelineExport(text: string): TimelineExport {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  function fail(line: number, why: string): never { throw new Error(`Unsupported timeline export at line ${line + 1}: ${why}`); }
  const firstLabel = colon(lines.find(l => l.trim())?.split('\t')[0] ?? '').trim().replace(/:$/, '');
  const locale = LOCALES.find(l => l.meta.session_name === firstLabel);
  if (!locale) {
    throw new Error(`Timeline export does not start with a recognized session-name label (found ${JSON.stringify(firstLabel.slice(0, 40))}). Supported Pro Tools interface languages: English, Simplified Chinese.`);
  }
  const metaKeys = new Map(Object.entries(locale.meta).map(([key, label]) => [label, key]));
  const metadata: Record<string, string> = {};
  const out: Pick<TimelineExport, 'clips' | 'tracks' | 'files' | 'clip_sources' | 'plugins' | 'sections'> =
    { clips: [], tracks: [], files: [], clip_sources: [], plugins: [], sections: [] };
  let section: Section | undefined;
  let headerPending = false;
  let track: TimelineTrack | undefined;
  let columns: Column[] | undefined;
  let trackHadHeader = false;
  let commentsOpen = false;
  let manufacturer = '';
  const closeTrack = (line: number): void => {
    if (track !== undefined && !trackHadHeader) fail(line, 'previous track has no recognized column header');
  };

  for (const [i, raw] of lines.entries()) {
    if (!raw.trim()) continue;
    const compact = raw.replace(/\s/g, '');
    const next = Object.hasOwn(locale.sections, compact) ? locale.sections[compact] : undefined;
    if (next !== undefined && !raw.includes('\t')) {
      if (section === 'tracks') closeTrack(i);
      section = next; out.sections.push(next);
      // The four file/clip/plug-in/marker tables start with one column-title row.
      headerPending = next !== 'tracks'; continue;
    }
    if (section !== 'tracks' && spacedTitle(raw)) fail(i, `unknown section title ${JSON.stringify(raw.trim().slice(0, 60))}`);
    const cells = raw.split('\t').map(v => v.trim());
    if (section === undefined) {
      const m = /^([^\t]+?)[:：]\t(.*)$/.exec(raw);
      const key = m ? metaKeys.get(m[1]!.trim()) : undefined;
      if (key) metadata[key] = m![2]!.trim();
      continue;
    }
    if (headerPending) { headerPending = false; continue; }
    if (section === 'markers') continue;
    if (section === 'online_files' || section === 'offline_files') {
      if (cells.length !== 2 || !cells[0]) fail(i, 'file row is not name<TAB>location');
      out.files.push({ name: cells[0]!, location: cells[1]!, online: section === 'online_files' }); continue;
    }
    if (section === 'online_clips' || section === 'offline_clips') {
      if (cells.length < 2 || cells.length > 3 || !cells[0]) fail(i, 'clip row is not name<TAB>source file[<TAB>[channel]]');
      const channel = cells[2] === undefined ? null : /^\[(\d+)\]$/.exec(cells[2])?.[1];
      if (channel === undefined) fail(i, 'clip source channel is not [n]');
      out.clip_sources.push({ name: cells[0]!, source_file: cells[1]!, source_channel: channel === null ? null : Number(channel), online: section === 'online_clips' }); continue;
    }
    if (section === 'plugins') {
      if (cells.length !== 6 || !cells[1]) fail(i, 'plug-in row does not have six tab-separated fields');
      // A blank manufacturer cell repeats the manufacturer of the row above.
      if (cells[0]) manufacturer = cells[0];
      out.plugins.push({ manufacturer, name: cells[1]!, version: cells[2]!, format: cells[3]!, stems: cells[4]!, instances: cells[5]! }); continue;
    }

    const line = colon(raw);
    if (line.startsWith(locale.track.name + '\t')) {
      closeTrack(i);
      const name = line.slice(locale.track.name.length + 1).trimEnd();
      if (!name) fail(i, 'empty track name');
      track = { name: raw.slice(raw.indexOf('\t') + 1).trimEnd(), comments: '', user_delay: null, state_flags: [], state_raw: '', plugins: null, clip_count: 0, fade_count: 0 };
      out.tracks.push(track); columns = undefined; trackHadHeader = false; commentsOpen = false; continue;
    }
    if (track === undefined) fail(i, 'data appears before a track name');
    if (line.startsWith(locale.track.comments)) { track.comments = line.slice(locale.track.comments.length).trim(); commentsOpen = true; continue; }
    if (line.startsWith(locale.track.delay)) { track.user_delay = line.slice(locale.track.delay.length).trim(); commentsOpen = false; continue; }
    if (line.startsWith(locale.track.state)) {
      track.state_raw = line.slice(locale.track.state.length).trim(); commentsOpen = false;
      track.state_flags = track.state_raw.split(/\s+/).flatMap(word => Object.hasOwn(locale.trackFlags, word) ? [locale.trackFlags[word]!] : []); continue;
    }
    if (line.startsWith(locale.track.plugins)) {
      track.plugins = line.slice(locale.track.plugins.length).split('\t').map(v => v.trim()).filter(Boolean); commentsOpen = false; continue;
    }
    const first = Object.hasOwn(locale.columns, cells[0]!) ? locale.columns[cells[0]!] : undefined;
    if (first === 'CHANNEL' || first === 'EVENT') {
      const mapped = cells.map(cell => Object.hasOwn(locale.columns, cell) ? locale.columns[cell] : undefined);
      if (mapped.some(k => k === undefined) || new Set(mapped).size !== mapped.length || REQUIRED.some(k => !mapped.includes(k))) {
        fail(i, 'unknown or incomplete column header');
      }
      columns = mapped as Column[]; trackHadHeader = true; commentsOpen = false; continue;
    }
    // Track comments may contain line breaks; they continue until the next labelled line.
    if (commentsOpen && !columns) { track.comments += '\n' + raw.trim(); continue; }
    if (!columns) fail(i, 'row has no recognized column header');
    if (cells.length !== columns.length) fail(i, `expected ${columns.length} tab-separated fields, got ${cells.length}`);
    const row = Object.fromEntries(columns.map((c, n) => [c, cells[n]!])) as Record<Column, string | undefined>;
    if (!/^\d+$/.test(row.EVENT!) || (row.CHANNEL !== undefined && !/^\d+$/.test(row.CHANNEL))) fail(i, 'invalid channel or event');
    for (const field of ['START TIME', 'END TIME', 'DURATION'] as const) {
      if (!/^-?\d+$/.test(row[field]!)) fail(i, `${field} is not an integer sample string`);
    }
    if (row.TIMESTAMP !== undefined && !/^-?\d+$/.test(row.TIMESTAMP)) fail(i, 'TIMESTAMP is not an integer sample string');
    if (BigInt(row['END TIME']!) - BigInt(row['START TIME']!) !== BigInt(row.DURATION!)) fail(i, 'sample duration does not equal end minus start');
    if (BigInt(row.DURATION!) < 0n) fail(i, 'negative duration');
    const fade = Object.hasOwn(locale.fades, row['CLIP NAME']!.toLowerCase()) ? locale.fades[row['CLIP NAME']!.toLowerCase()] : undefined;
    if (fade) track.fade_count++; else track.clip_count++;
    out.clips.push({ track_name: track.name, channel: row.CHANNEL ?? null, event: row.EVENT!, name: row['CLIP NAME']!,
      start_sample: row['START TIME']!, end_sample: row['END TIME']!, duration_samples: row.DURATION!,
      state: row.STATE!, kind: fade ? 'fade' : 'clip',
      muted: Object.hasOwn(locale.clipState, row.STATE!) ? locale.clipState[row.STATE!]! : null,
      ...(fade ? { fade_type: fade } : {}), ...(row.TIMESTAMP !== undefined ? { timestamp_sample: row.TIMESTAMP } : {}) });
  }
  if (!out.sections.includes('tracks')) throw new Error('Timeline export does not contain a recognized TRACK LISTING section');
  closeTrack(lines.length - 1);
  for (const key of ['session_name', 'sample_rate', 'session_start_time', 'timecode_format'] as const) {
    if (!metadata[key]) throw new Error(`Timeline export is missing ${locale.meta[key]}`);
  }
  return { locale: locale.id, session_name: metadata.session_name!, sample_rate: metadata.sample_rate!,
    session_start_time: metadata.session_start_time!, timecode_format: metadata.timecode_format!,
    bit_depth: metadata.bit_depth ?? null, audio_track_count: metadata.audio_tracks ?? null,
    audio_clip_count: metadata.audio_clips ?? null, audio_file_count: metadata.audio_files ?? null,
    track_count: out.tracks.length, ...out };
}
