import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

type Row = Record<string, unknown>;
const RATES = { '23.976': [24, 24000, 1001], '24': [24, 24, 1], '25': [25, 25, 1], '29.97': [30, 30000, 1001], '30': [30, 30, 1],
  '48': [48, 48, 1], '50': [50, 50, 1], '59.94': [60, 60000, 1001], '60': [60, 60, 1] } as const;
export type EdlRate = keyof typeof RATES;
export interface EdlEvent {
  line: number; event: string; reel: string; track: string; transition: string; transition_frames: number | null;
  source_in: string; source_out: string; record_in: string; record_out: string;
  source_in_frames: number; source_out_frames: number; record_in_frames: number; record_out_frames: number;
  clip_name: string | null; source_file: string | null; comments: string[];
  /** Present when an M2 motion-effect line follows the event; such events cannot be conformed by offset. */
  speed_fps: number | null;
}
export interface Edl { title: string | null; drop_frame: boolean; frame_rate: EdlRate; events: EdlEvent[]; warnings: string[] }

const TC = String.raw`(\d{2}[:;]\d{2}[:;]\d{2}[:;]\d{2})`;
const EVENT = new RegExp(String.raw`^(\d{1,6})\s+(\S+)\s+(\S+)\s+([A-Za-z]\S*)(?:\s+(\d{1,4}))?(?:\s+\S+)?\s+${TC}\s+${TC}\s+${TC}\s+${TC}\s*$`);

/** Frame count of a timecode label. Drop-frame is defined only for 29.97 and 59.94. */
export function timecodeToFrames(timecode: string, rate: EdlRate, dropFrame: boolean): number {
  const m = /^(\d{2})[:;](\d{2})[:;](\d{2})[:;](\d{2})$/.exec(timecode);
  const nominal = RATES[rate][0];
  if (!m || Number(m[2]) > 59 || Number(m[3]) > 59 || Number(m[4]) >= nominal) throw new Error(`Invalid timecode ${JSON.stringify(timecode)} at ${rate} fps`);
  const [hours, minutes, seconds, frames] = m.slice(1).map(Number) as [number, number, number, number];
  const total = (hours * 3600 + minutes * 60 + seconds) * nominal + frames;
  if (!dropFrame) return total;
  if (rate !== '29.97' && rate !== '59.94') throw new Error(`Drop-frame timecode is not defined at ${rate} fps`);
  const dropped = nominal / 15, totalMinutes = hours * 60 + minutes;
  if (seconds === 0 && frames < dropped && minutes % 10 !== 0) throw new Error(`Timecode ${timecode} does not exist in drop-frame counting`);
  return total - dropped * (totalMinutes - Math.floor(totalMinutes / 10));
}
export function framesToTimecode(frames: number, rate: EdlRate, dropFrame: boolean): string {
  const nominal = RATES[rate][0];
  let count = frames;
  if (dropFrame) {
    const dropped = nominal / 15, perTen = nominal * 600 - dropped * 9, perMinute = nominal * 60 - dropped;
    const tens = Math.floor(count / perTen), rest = count % perTen;
    count += dropped * 9 * tens + (rest >= nominal * 60 ? dropped * (1 + Math.floor((rest - nominal * 60) / perMinute)) : 0);
  }
  const part = (value: number): string => String(value).padStart(2, '0');
  return `${part(Math.floor(count / (nominal * 3600)))}:${part(Math.floor(count / (nominal * 60)) % 60)}:${part(Math.floor(count / nominal) % 60)}${dropFrame ? ';' : ':'}${part(count % nominal)}`;
}
/** Exact sample position of a frame boundary, rounded to the nearest sample. */
export function framesToSamples(frames: number, rate: EdlRate, sampleRate: number): string {
  const [, numerator, denominator] = RATES[rate];
  // BigInt division truncates toward zero, so round the magnitude and restore the sign (offsets can be negative).
  const magnitude = BigInt(Math.abs(frames)) * BigInt(sampleRate) * BigInt(denominator), bottom = BigInt(numerator);
  const rounded = (magnitude + bottom / 2n) / bottom;
  return (frames < 0 ? -rounded : rounded).toString();
}

/** Parse a CMX3600 edit decision list. Unrecognized non-comment lines are reported, never silently dropped. */
export function parseEdl(text: string, rate: EdlRate): Edl {
  if (!Object.hasOwn(RATES, rate)) throw new Error(`frame_rate must be one of ${Object.keys(RATES).join(', ')}`);
  const edl: Edl = { title: null, drop_frame: false, frame_rate: rate, events: [], warnings: [] };
  let current: EdlEvent | undefined;
  for (const [index, raw] of text.replace(/^﻿/, '').split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line) continue;
    const title = /^TITLE:\s*(.*)$/i.exec(line);
    if (title) { edl.title = title[1]!.trim(); continue; }
    const fcm = /^FCM:\s*(.*)$/i.exec(line);
    if (fcm) { edl.drop_frame = /^DROP/i.test(fcm[1]!.trim()); continue; }
    if (line.startsWith('*')) {
      const comment = line.slice(1).trim();
      if (!current) continue;
      current.comments.push(comment);
      const clip = /^(?:FROM )?CLIP NAME:\s*(.*)$/i.exec(comment), source = /^SOURCE FILE:\s*(.*)$/i.exec(comment);
      if (clip && current.clip_name === null) current.clip_name = clip[1]!.trim();
      if (source) current.source_file = source[1]!.trim();
      continue;
    }
    const motion = /^M2\s+(\S+)\s+(-?[\d.]+)/i.exec(line);
    if (motion) { if (current) current.speed_fps = Number(motion[2]); continue; }
    const m = EVENT.exec(line);
    if (!m) { edl.warnings.push(`Line ${index + 1} was not recognized and was skipped: ${line.slice(0, 80)}`); continue; }
    const drop = edl.drop_frame || m.slice(6, 10).some(tc => tc!.includes(';'));
    const frames = m.slice(6, 10).map(tc => timecodeToFrames(tc!, rate, drop)) as [number, number, number, number];
    if (frames[1] < frames[0] || frames[3] < frames[2]) throw new Error(`EDL line ${index + 1}: out point precedes in point`);
    current = { line: index + 1, event: m[1]!, reel: m[2]!, track: m[3]!.toUpperCase(), transition: m[4]!.toUpperCase(), transition_frames: m[5] === undefined ? null : Number(m[5]),
      source_in: m[6]!, source_out: m[7]!, record_in: m[8]!, record_out: m[9]!,
      source_in_frames: frames[0], source_out_frames: frames[1], record_in_frames: frames[2], record_out_frames: frames[3],
      clip_name: null, source_file: null, comments: [], speed_fps: null };
    edl.drop_frame = drop;
    edl.events.push(current);
  }
  if (!edl.events.length) throw new Error('No CMX3600 events were found; check that the file is an EDL and not an XML or AAF export');
  return edl;
}

interface Segment { source: string; source_in: number; source_out: number; old_in: number; old_out: number; new_in: number; new_out: number; offset: number; ambiguous: boolean }
const sourceKey = (event: EdlEvent): string => event.clip_name ?? event.reel;
/** Record ranges of [from, to) not covered by the given sorted ranges. */
function gaps(from: number, to: number, covered: Array<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let cursor = from;
  for (const [start, end] of [...covered].sort((a, b) => a[0] - b[0])) {
    if (start > cursor) out.push([cursor, Math.min(start, to)]);
    cursor = Math.max(cursor, end);
    if (cursor >= to) break;
  }
  if (cursor < to) out.push([cursor, to]);
  return out.filter(([start, end]) => end > start);
}

/**
 * Compare two cuts of the same programme. Every stretch of source material present in both
 * is reported with its old and new record position; the remainder is listed as removed
 * (old only) or new (new only). The result is a change list, not an edit that has been applied.
 */
export function compareEdl(oldEdl: Edl, newEdl: Edl, options: { track?: string; sample_rate?: number } = {}): Row {
  if (oldEdl.frame_rate !== newEdl.frame_rate) throw new Error('Both EDLs must be read at the same frame rate');
  const rate = oldEdl.frame_rate;
  const hasPicture = [oldEdl, newEdl].every(edl => edl.events.some(event => event.track.startsWith('V')));
  const track = options.track?.toUpperCase() ?? (hasPicture ? 'V' : undefined);
  const pick = (edl: Edl): EdlEvent[] => edl.events.filter(event => event.record_out_frames > event.record_in_frames && (track === undefined || event.track === track || (track === 'V' && event.track.startsWith('V'))));
  const oldEvents = pick(oldEdl), newEvents = pick(newEdl);
  if (!oldEvents.length || !newEvents.length) throw new Error(`No events on track ${track ?? '(any)'} in ${oldEvents.length ? 'the new' : 'the old'} EDL`);
  const skipped = [...oldEvents, ...newEvents].filter(event => event.speed_fps !== null).length;
  const bySource = new Map<string, EdlEvent[]>();
  for (const event of oldEvents) if (event.speed_fps === null) bySource.set(sourceKey(event), [...bySource.get(sourceKey(event)) ?? [], event]);

  const segments: Segment[] = [];
  for (const next of newEvents) {
    if (next.speed_fps !== null) continue;
    const candidates = (bySource.get(sourceKey(next)) ?? []).map(previous => {
      const start = Math.max(previous.source_in_frames, next.source_in_frames), end = Math.min(previous.source_out_frames, next.source_out_frames);
      return { previous, start, end };
    }).filter(candidate => candidate.end > candidate.start);
    // Material used more than once in the old cut: keep, for each stretch, the use that moved least.
    const taken: Array<[number, number]> = [];
    for (const { previous, start, end } of candidates.sort((a, b) =>
      Math.abs((next.record_in_frames - next.source_in_frames) - (a.previous.record_in_frames - a.previous.source_in_frames)) -
      Math.abs((next.record_in_frames - next.source_in_frames) - (b.previous.record_in_frames - b.previous.source_in_frames)))) {
      for (const [from, to] of gaps(start, end, taken)) {
        const oldIn = previous.record_in_frames + (from - previous.source_in_frames), newIn = next.record_in_frames + (from - next.source_in_frames);
        segments.push({ source: sourceKey(next), source_in: from, source_out: to, old_in: oldIn, old_out: oldIn + (to - from), new_in: newIn, new_out: newIn + (to - from),
          offset: newIn - oldIn, ambiguous: candidates.length > 1 });
        taken.push([from, to]);
      }
    }
  }
  segments.sort((a, b) => a.new_in - b.new_in || a.old_in - b.old_in);
  // Neighbouring stretches that kept their relative position form one region to move as a block.
  const regions: Array<{ old_in: number; old_out: number; new_in: number; new_out: number; offset: number; segments: number }> = [];
  for (const segment of [...segments].sort((a, b) => a.old_in - b.old_in)) {
    const last = regions.at(-1);
    if (last && last.offset === segment.offset && segment.old_in <= last.old_out) { last.old_out = Math.max(last.old_out, segment.old_out); last.new_out = Math.max(last.new_out, segment.new_out); last.segments++; }
    else regions.push({ old_in: segment.old_in, old_out: segment.old_out, new_in: segment.new_in, new_out: segment.new_out, offset: segment.offset, segments: 1 });
  }
  const removed = oldEvents.flatMap(event => gaps(event.record_in_frames, event.record_out_frames, segments.filter(s => s.old_in < event.record_out_frames && s.old_out > event.record_in_frames).map(s => [s.old_in, s.old_out]))
    .map(([start, end]) => ({ source: sourceKey(event), event: event.event, start, end })));
  const added = newEvents.flatMap(event => gaps(event.record_in_frames, event.record_out_frames, segments.filter(s => s.new_in < event.record_out_frames && s.new_out > event.record_in_frames).map(s => [s.new_in, s.new_out]))
    .map(([start, end]) => ({ source: sourceKey(event), event: event.event, start, end })));
  const drop = oldEdl.drop_frame || newEdl.drop_frame;
  const at = (frames: number): Row => ({ frames, timecode: framesToTimecode(frames, rate, drop), ...(options.sample_rate ? { samples_from_zero_timecode: framesToSamples(frames, rate, options.sample_rate) } : {}) });
  const length = (frames: number): Row => ({ frames, ...(options.sample_rate ? { samples: framesToSamples(frames, rate, options.sample_rate) } : {}) });
  const range = (start: number, end: number): Row => ({ in: at(start), out: at(end), length: length(end - start) });
  const oldEnd = Math.max(...oldEvents.map(event => event.record_out_frames)), newEnd = Math.max(...newEvents.map(event => event.record_out_frames));
  return {
    frame_rate: rate, drop_frame: drop, track: track ?? 'all', old_title: oldEdl.title, new_title: newEdl.title,
    summary: { old_events: oldEvents.length, new_events: newEvents.length, matched_segments: segments.length,
      unchanged_regions: regions.filter(region => region.offset === 0).length, moved_regions: regions.filter(region => region.offset !== 0).length,
      removed_ranges: removed.length, new_ranges: added.length, ambiguous_segments: segments.filter(segment => segment.ambiguous).length,
      speed_change_events_skipped: skipped, old_end: at(oldEnd), new_end: at(newEnd), programme_length_change: length(newEnd - oldEnd) },
    regions: regions.map(region => ({ action: region.offset === 0 ? 'keep' : 'move', old: range(region.old_in, region.old_out), new: range(region.new_in, region.new_out), offset: length(region.offset), source_segments: region.segments })),
    removed: removed.map(item => ({ source: item.source, old_event: item.event, old: range(item.start, item.end) })),
    new_material: added.map(item => ({ source: item.source, new_event: item.event, new: range(item.start, item.end) })),
    warnings: [...oldEdl.warnings.map(warning => `old: ${warning}`), ...newEdl.warnings.map(warning => `new: ${warning}`),
      ...(skipped ? [`${skipped} event(s) with a speed change were left out; conform them by hand.`] : []),
      ...(segments.some(segment => segment.ambiguous) ? ['Some source material is used more than once in the old cut; those matches chose the use that moved least and are marked ambiguous.'] : [])],
    note: 'A change list for review. Nothing was edited. Sources are matched by clip name, or by reel name when the EDL has no clip names.',
  };
}

async function load(path: unknown, label: string): Promise<string> {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new Error(`${label} must be an absolute file path`);
  if ((await stat(path)).size > 16 * 1024 * 1024) throw new Error(`${label} is larger than 16 MiB; that is not a plain EDL`);
  return readFile(path, 'utf8');
}
const rateOf = (value: unknown): EdlRate => {
  if (typeof value !== 'string' || !Object.hasOwn(RATES, value)) throw new Error(`frame_rate is required: one of ${Object.keys(RATES).join(', ')}`);
  return value as EdlRate;
};

export async function parseEdlFile(args: Row): Promise<Row> {
  const edl = parseEdl(await load(args.path, 'path'), rateOf(args.frame_rate));
  const offset = args.offset === undefined ? 0 : args.offset as number, limit = args.limit === undefined ? 200 : args.limit as number;
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('offset must be >= 0 and limit 1–1000');
  const tracks: Record<string, number> = {};
  for (const event of edl.events) tracks[event.track] = (tracks[event.track] ?? 0) + 1;
  return { title: edl.title, frame_rate: edl.frame_rate, drop_frame: edl.drop_frame, event_count: edl.events.length, tracks,
    first_record_in: edl.events[0]!.record_in, last_record_out: edl.events.reduce((latest, event) => event.record_out_frames > latest.record_out_frames ? event : latest).record_out,
    events: edl.events.slice(offset, offset + limit), offset, limit, has_more: offset + limit < edl.events.length, warnings: edl.warnings };
}

export async function compareEdlFiles(args: Row): Promise<Row> {
  const rate = rateOf(args.frame_rate);
  if (args.sample_rate !== undefined && (!Number.isInteger(args.sample_rate) || (args.sample_rate as number) < 8000 || (args.sample_rate as number) > 384000)) throw new Error('sample_rate must be an integer from 8000 to 384000');
  if (args.track !== undefined && (typeof args.track !== 'string' || !/^[A-Za-z0-9/]{1,8}$/.test(args.track))) throw new Error('track must be an EDL track label such as V, A or A2');
  return compareEdl(parseEdl(await load(args.old_path, 'old_path'), rate), parseEdl(await load(args.new_path, 'new_path'), rate),
    { track: args.track as string | undefined, sample_rate: args.sample_rate as number | undefined });
}
