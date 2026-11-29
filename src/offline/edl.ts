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
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).map(line => line.trim());
  let declaredDropFrame: boolean | undefined;
  let inferredDropFrame = false;
  for (const [index, line] of lines.entries()) {
    const fcm = /^FCM:\s*(.*)$/i.exec(line);
    if (!fcm) {
      if (!inferredDropFrame && line.includes(';') && EVENT.exec(line)?.slice(6, 10).some(tc => tc!.includes(';'))) inferredDropFrame = true;
      continue;
    }
    const mode = /^(NON[- ]DROP|DROP)\s+FRAME$/i.exec(fcm[1]!.trim());
    if (!mode) throw new Error(`EDL line ${index + 1}: unsupported FCM timecode mode`);
    const drop = mode[1]!.toUpperCase() === 'DROP';
    if (declaredDropFrame !== undefined && drop !== declaredDropFrame) {
      throw new Error(`EDL line ${index + 1}: mixed drop-frame and non-drop-frame FCM declarations`);
    }
    declaredDropFrame = drop;
  }
  const drop = declaredDropFrame ?? inferredDropFrame;
  const edl: Edl = { title: null, drop_frame: drop, frame_rate: rate, events: [], warnings: [] };
  let current: EdlEvent | undefined;
  for (const [index, line] of lines.entries()) {
    if (!line) continue;
    const title = /^TITLE:\s*(.*)$/i.exec(line);
    if (title) { edl.title = title[1]!.trim(); continue; }
    if (/^FCM:/i.test(line)) continue;
    if (line.startsWith('*')) {
      const comment = line.slice(1).trim();
      if (!current) continue;
      current.comments.push(comment);
      const clip = /^(?:FROM )?CLIP NAME:\s*(.*)$/i.exec(comment), source = /^SOURCE FILE:\s*(.*)$/i.exec(comment);
      if (clip && current.clip_name === null) current.clip_name = clip[1]!.trim();
      if (source) current.source_file = source[1]!.trim();
      continue;
    }
    const motion = /^M2\s+\S+\s+([+-]?(?:\d+(?:\.\d*)?|\.\d+))(?:\s|$)/i.exec(line);
    if (motion && current) { current.speed_fps = Number(motion[1]); continue; }
    const m = EVENT.exec(line);
    if (!m) { edl.warnings.push(`Line ${index + 1} was not recognized and was skipped: ${line.slice(0, 80)}`); continue; }
    const timecodes = m.slice(6, 10) as [string, string, string, string];
    if (!drop && timecodes.some(tc => tc.includes(';'))) {
      throw new Error(`EDL line ${index + 1}: drop-frame labels conflict with the non-drop-frame FCM declaration`);
    }
    const frames = timecodes.map(tc => timecodeToFrames(tc, rate, drop)) as [number, number, number, number];
    if (frames[1] < frames[0] || frames[3] < frames[2]) throw new Error(`EDL line ${index + 1}: out point precedes in point`);
    current = { line: index + 1, event: m[1]!, reel: m[2]!, track: m[3]!.toUpperCase(), transition: m[4]!.toUpperCase(), transition_frames: m[5] === undefined ? null : Number(m[5]),
      source_in: m[6]!, source_out: m[7]!, record_in: m[8]!, record_out: m[9]!,
      source_in_frames: frames[0], source_out_frames: frames[1], record_in_frames: frames[2], record_out_frames: frames[3],
      clip_name: null, source_file: null, comments: [], speed_fps: null };
    edl.events.push(current);
  }
  if (!edl.events.length) throw new Error('No CMX3600 events were found; check that the file is an EDL and not an XML or AAF export');
  return edl;
}

type Span = [start: number, end: number];
interface SourceIndex { events: EdlEvent[]; latestEnds: number[] }
interface Match { previous: EdlEvent; start: number; end: number; ambiguous: boolean }
interface Segment { track: string; old_in: number; old_out: number; new_in: number; new_out: number; offset: number; ambiguous: boolean }
const sourceKey = (event: EdlEvent): string => event.clip_name ?? event.reel;
const sourceTrackKey = (event: EdlEvent): string => JSON.stringify([event.track, sourceKey(event)]);
const offsetOf = (event: EdlEvent): number => event.record_in_frames - event.source_in_frames;
const sourceEnd = (event: EdlEvent): number => event.speed_fps === null
  ? Math.min(event.source_out_frames, event.record_out_frames - offsetOf(event)) : event.source_out_frames;

/** Record ranges of [from, to) not covered by the given ranges. */
function gaps(from: number, to: number, covered: Span[]): Span[] {
  const out: Span[] = [];
  let cursor = from;
  for (const [start, end] of covered.sort((a, b) => a[0] - b[0])) {
    if (start > cursor) out.push([cursor, start]);
    cursor = Math.max(cursor, end);
  }
  if (cursor < to) out.push([cursor, to]);
  return out;
}

function groupSources(events: EdlEvent[]): Map<string, SourceIndex> {
  const groups = new Map<string, SourceIndex>();
  for (const event of events) {
    const key = sourceTrackKey(event);
    let group = groups.get(key);
    if (!group) { group = { events: [], latestEnds: [] }; groups.set(key, group); }
    group.events.push(event);
  }
  for (const group of groups.values()) {
    group.events.sort((a, b) => a.source_in_frames - b.source_in_frames);
    let latestEnd = 0;
    for (const event of group.events) {
      latestEnd = Math.max(latestEnd, sourceEnd(event));
      group.latestEnds.push(latestEnd);
    }
  }
  return groups;
}

function overlappingSources(group: SourceIndex | undefined, event: EdlEvent): Array<Omit<Match, 'ambiguous'>> {
  if (!group) return [];
  const endOfEvent = sourceEnd(event);
  const overlaps: Array<Omit<Match, 'ambiguous'>> = [];
  let low = 0, high = group.events.length;
  // Prefix maxima allow an early start even when a long event overlaps later events.
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (group.latestEnds[mid]! <= event.source_in_frames) low = mid + 1;
    else high = mid;
  }
  for (let index = low; index < group.events.length; index++) {
    const previous = group.events[index]!;
    if (previous.source_in_frames >= endOfEvent) break;
    const start = Math.max(previous.source_in_frames, event.source_in_frames), end = Math.min(sourceEnd(previous), endOfEvent);
    if (end > start) overlaps.push({ previous, start, end });
  }
  return overlaps;
}

/** Split only where the chosen use or the number of competing uses changes. */
function matchSources(group: SourceIndex | undefined, event: EdlEvent): Match[] {
  const candidates = overlappingSources(group, event);
  if (candidates.length <= 1) return candidates.map(candidate => ({ ...candidate, ambiguous: false }));
  const nextOffset = offsetOf(event);
  candidates.sort((a, b) => Math.abs(nextOffset - offsetOf(a.previous)) - Math.abs(nextOffset - offsetOf(b.previous)) || a.previous.line - b.previous.line);
  const boundaries = candidates.flatMap(({ start, end }, rank) => [{ frame: start, rank, start: true }, { frame: end, rank, start: false }])
    .sort((a, b) => a.frame - b.frame);
  const active = new Set<number>();
  const nearest: number[] = []; // Min-heap of candidate ranks, with ended ranges removed when they reach the top.
  const matches: Match[] = [];
  for (let index = 0; index < boundaries.length;) {
    const frame = boundaries[index]!.frame;
    do {
      const edge = boundaries[index++]!;
      if (edge.start) {
        active.add(edge.rank);
        let slot = nearest.length;
        nearest.push(edge.rank);
        while (slot > 0) {
          const parent = Math.floor((slot - 1) / 2);
          if (nearest[parent]! <= edge.rank) break;
          nearest[slot] = nearest[parent]!;
          slot = parent;
        }
        nearest[slot] = edge.rank;
      } else active.delete(edge.rank);
    } while (boundaries[index]?.frame === frame);
    if (!active.size) continue;
    while (!active.has(nearest[0]!)) {
      const tail = nearest.pop()!;
      let slot = 0;
      while (slot * 2 + 1 < nearest.length) {
        const left = slot * 2 + 1, right = left + 1;
        const child = right < nearest.length && nearest[right]! < nearest[left]! ? right : left;
        if (nearest[child]! >= tail) break;
        nearest[slot] = nearest[child]!;
        slot = child;
      }
      nearest[slot] = tail;
    }
    const { previous } = candidates[nearest[0]!]!;
    const end = boundaries[index]!.frame;
    const ambiguous = active.size > 1, last = matches.at(-1);
    if (last?.previous === previous && last.end === frame && last.ambiguous === ambiguous) last.end = end;
    else matches.push({ previous, start: frame, end, ambiguous });
  }
  return matches;
}

type Coverage = Map<EdlEvent, Span[]>;
function cover(coverage: Coverage, event: EdlEvent, start: number, end: number): Span {
  const span: Span = [start + offsetOf(event), end + offsetOf(event)];
  let ranges = coverage.get(event);
  if (!ranges) { ranges = []; coverage.set(event, ranges); }
  ranges.push(span);
  return span;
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
  const oldRegular = oldEvents.filter(event => event.speed_fps === null);
  const newRegular = newEvents.filter(event => event.speed_fps === null);
  const oldMotion = oldEvents.filter(event => event.speed_fps !== null);
  const newMotion = newEvents.filter(event => event.speed_fps !== null);
  const skipped = oldMotion.length + newMotion.length;
  const bySource = groupSources(oldRegular);
  const oldCovered: Coverage = new Map(), newCovered: Coverage = new Map();

  const segments: Segment[] = [];
  for (const next of newRegular) {
    for (const { previous, start, end, ambiguous } of matchSources(bySource.get(sourceTrackKey(next)), next)) {
      const [oldIn, oldOut] = cover(oldCovered, previous, start, end);
      const [newIn, newOut] = cover(newCovered, next, start, end);
      segments.push({ track: next.track, old_in: oldIn, old_out: oldOut, new_in: newIn, new_out: newOut, offset: newIn - oldIn, ambiguous });
    }
  }
  // Clip stretches that kept their relative position can form a region on the same track.
  const regions: Array<Segment & { segments: number }> = [];
  const lastRegion = new Map<string, Segment & { segments: number }>();
  for (const segment of segments.sort((a, b) => a.old_in - b.old_in || a.new_in - b.new_in)) {
    const last = lastRegion.get(segment.track);
    if (last && last.offset === segment.offset && segment.old_in <= last.old_out) {
      last.old_out = Math.max(last.old_out, segment.old_out);
      last.new_out = Math.max(last.new_out, segment.new_out);
      last.ambiguous ||= segment.ambiguous;
      last.segments++;
    } else {
      const region = { ...segment, segments: 1 };
      lastRegion.set(segment.track, region);
      regions.push(region);
    }
  }
  let overlappingMotion = false;
  const unmatched = (events: EdlEvent[], covered: Coverage, oppositeMotion: EdlEvent[]) => {
    const motionBySource = groupSources(oppositeMotion);
    return events.flatMap(event => {
      for (const { start, end } of overlappingSources(motionBySource.get(sourceTrackKey(event)), event)) {
        cover(covered, event, start, end);
        overlappingMotion = true;
      }
      return gaps(event.record_in_frames, event.record_out_frames, covered.get(event) ?? []).map(([start, end]) => ({ event, start, end }));
    });
  };
  const removed = unmatched(oldRegular, oldCovered, newMotion), added = unmatched(newRegular, newCovered, oldMotion);
  const at = (frames: number, drop: boolean): Row => ({ frames, timecode: framesToTimecode(frames, rate, drop), ...(options.sample_rate ? { samples_from_zero_timecode: framesToSamples(frames, rate, options.sample_rate) } : {}) });
  const length = (frames: number): Row => ({ frames, ...(options.sample_rate ? { samples: framesToSamples(frames, rate, options.sample_rate) } : {}) });
  const range = (start: number, end: number, drop: boolean): Row => ({ in: at(start, drop), out: at(end, drop), length: length(end - start) });
  const recordEnd = (events: EdlEvent[]): number => events.reduce((end, event) => Math.max(end, event.record_out_frames), 0);
  const oldEnd = recordEnd(oldEvents), newEnd = recordEnd(newEvents);
  return {
    frame_rate: rate, drop_frame: oldEdl.drop_frame || newEdl.drop_frame, old_drop_frame: oldEdl.drop_frame, new_drop_frame: newEdl.drop_frame,
    track: track ?? 'all', old_title: oldEdl.title, new_title: newEdl.title,
    summary: { old_events: oldEvents.length, new_events: newEvents.length, matched_segments: segments.length,
      unchanged_regions: regions.filter(region => region.offset === 0).length, moved_regions: regions.filter(region => region.offset !== 0).length,
      removed_ranges: removed.length, new_ranges: added.length, ambiguous_segments: segments.filter(segment => segment.ambiguous).length,
      speed_change_events_skipped: skipped, old_end: at(oldEnd, oldEdl.drop_frame), new_end: at(newEnd, newEdl.drop_frame), programme_length_change: length(newEnd - oldEnd) },
    regions: regions.map(region => ({ action: region.offset === 0 ? 'keep' : 'move', track: region.track, old: range(region.old_in, region.old_out, oldEdl.drop_frame), new: range(region.new_in, region.new_out, newEdl.drop_frame), offset: length(region.offset), source_segments: region.segments, ambiguous: region.ambiguous })),
    removed: removed.map(item => ({ source: sourceKey(item.event), track: item.event.track, old_event: item.event.event, old: range(item.start, item.end, oldEdl.drop_frame) })),
    new_material: added.map(item => ({ source: sourceKey(item.event), track: item.event.track, new_event: item.event.event, new: range(item.start, item.end, newEdl.drop_frame) })),
    warnings: [...oldEdl.warnings.map(warning => `old: ${warning}`), ...newEdl.warnings.map(warning => `new: ${warning}`),
      ...(oldEdl.drop_frame !== newEdl.drop_frame ? ['The cuts use mixed timecode modes and were aligned by frame count from a shared zero timecode. Verify this reference before applying the changes.'] : []),
      ...(skipped ? [`${skipped} event(s) with a speed change were left out; conform them by hand.`] : []),
      ...(overlappingMotion ? ['Source ranges overlapping a speed-changed event on the opposite cut were withheld from additions and removals.'] : []),
      ...(segments.some(segment => segment.ambiguous) ? ['Some source material is used more than once in the old cut; those matches chose the use that moved least and are marked ambiguous.'] : [])],
    note: 'A change list for review. Nothing was edited. Sources are matched within each track by clip name, or by reel name when the event has no clip name.',
  };
}

async function load(path: unknown, label: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new Error(`${label} must be an absolute file path`);
  if ((await stat(path)).size > 16 * 1024 * 1024) throw new Error(`${label} is larger than 16 MiB; that is not a plain EDL`);
  return readFile(path, { encoding: 'utf8', ...(signal ? { signal } : {}) });
}
const rateOf = (value: unknown): EdlRate => {
  if (typeof value !== 'string' || !Object.hasOwn(RATES, value)) throw new Error(`frame_rate is required: one of ${Object.keys(RATES).join(', ')}`);
  return value as EdlRate;
};

export async function parseEdlFile(args: Row, signal?: AbortSignal): Promise<Row> {
  const edl = parseEdl(await load(args.path, 'path', signal), rateOf(args.frame_rate));
  const offset = args.offset === undefined ? 0 : args.offset as number, limit = args.limit === undefined ? 200 : args.limit as number;
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('offset must be >= 0 and limit 1–1000');
  const tracks: Record<string, number> = {};
  for (const event of edl.events) tracks[event.track] = (tracks[event.track] ?? 0) + 1;
  return { title: edl.title, frame_rate: edl.frame_rate, drop_frame: edl.drop_frame, event_count: edl.events.length, tracks,
    first_record_in: edl.events[0]!.record_in, last_record_out: edl.events.reduce((latest, event) => event.record_out_frames > latest.record_out_frames ? event : latest).record_out,
    events: edl.events.slice(offset, offset + limit), offset, limit, has_more: offset + limit < edl.events.length, warnings: edl.warnings };
}

export async function compareEdlFiles(args: Row, signal?: AbortSignal): Promise<Row> {
  const rate = rateOf(args.frame_rate);
  if (args.sample_rate !== undefined && (!Number.isInteger(args.sample_rate) || (args.sample_rate as number) < 8000 || (args.sample_rate as number) > 384000)) throw new Error('sample_rate must be an integer from 8000 to 384000');
  if (args.track !== undefined && (typeof args.track !== 'string' || !/^[A-Za-z0-9/]{1,8}$/.test(args.track))) throw new Error('track must be an EDL track label such as V, A or A2');
  return compareEdl(parseEdl(await load(args.old_path, 'old_path', signal), rate), parseEdl(await load(args.new_path, 'new_path', signal), rate),
    { track: args.track as string | undefined, sample_rate: args.sample_rate as number | undefined });
}
