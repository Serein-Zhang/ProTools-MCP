import type { TimelineClip } from '../lib/timeline.js';

type Row = Record<string, unknown>;

/** What a comparison can cover. `timeline` costs a session text export and is therefore opt-in. */
export const changeSections = ['transport', 'selection', 'tracks', 'markers', 'clips', 'timeline'] as const;
export type ChangeSection = typeof changeSections[number];
const DEFAULT_SECTIONS: readonly ChangeSection[] = ['transport', 'selection', 'tracks', 'markers', 'clips'];

export interface ChangeContext {
  transport(): Promise<Row>;
  /** Timeline selection in samples. */
  selection(): Promise<Row>;
  /** Complete list or an error; a partial list must never become a baseline. */
  list(kind: 'tracks' | 'markers' | 'clips'): Promise<Row[]>;
  /** Clip and fade placements of the audio tracks from a fresh text export. */
  timeline(): Promise<TimelineClip[]>;
  now(): Date;
}

interface Snapshot { sessionPath: string; taken: Partial<Record<ChangeSection, { at: Date; value: unknown }>> }

/** Flatten a row to `path -> JSON` so nested attributes compare field by field. */
function flatten(value: unknown, prefix = '', out = new Map<string, string>()): Map<string, string> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, inner] of Object.entries(value as Row)) flatten(inner, prefix ? `${prefix}.${key}` : key, out);
  } else out.set(prefix, JSON.stringify(value) ?? 'null');
  return out;
}

function fieldChanges(before: unknown, after: unknown, ignore: readonly string[] = []): Row | undefined {
  const old = flatten(before), now = flatten(after), changes: Row = {};
  for (const key of new Set([...old.keys(), ...now.keys()])) {
    if (ignore.includes(key) || old.get(key) === now.get(key)) continue;
    changes[key] = { old: old.has(key) ? JSON.parse(old.get(key)!) : undefined, new: now.has(key) ? JSON.parse(now.get(key)!) : undefined };
  }
  return Object.keys(changes).length ? changes : undefined;
}

const capped = (rows: unknown[], limit: number): Row => ({ total: rows.length, items: rows.slice(0, limit), ...(rows.length > limit ? { truncated: true } : {}) });

/** Rows matched by a stable key: added, removed and, for rows present in both reads, the fields that differ. */
function keyedChanges(before: Row[], after: Row[], key: (row: Row) => string | undefined, brief: (row: Row) => Row, limit: number, ignore: readonly string[]): { body: Row; count: number } {
  const index = (rows: Row[]): Map<string, Row> => {
    const map = new Map<string, Row>();
    for (const row of rows) {
      const id = key(row);
      if (id === undefined) throw new Error('A row has no usable identifier; changes cannot be tracked reliably');
      map.set(id, row);
    }
    return map;
  };
  const old = index(before), now = index(after);
  const added = after.filter(row => !old.has(key(row)!)).map(brief), removed = before.filter(row => !now.has(key(row)!)).map(brief);
  const changed: Row[] = [];
  for (const [id, row] of now) {
    const was = old.get(id);
    const fields = was ? fieldChanges(was, row, ignore) : undefined;
    if (fields) changed.push({ ...brief(row), changes: fields });
  }
  const body: Row = {};
  if (added.length) body.added = capped(added, limit);
  if (removed.length) body.removed = capped(removed, limit);
  if (changed.length) body.changed = capped(changed, limit);
  return { body, count: added.length + removed.length + changed.length };
}

const idOf = (...keys: string[]) => (row: Row): string | undefined => {
  for (const key of keys) if (typeof row[key] === 'string' || typeof row[key] === 'number') return String(row[key]);
  return undefined;
};

function timelineChanges(before: TimelineClip[], after: TimelineClip[], limit: number): { body: Row; count: number } {
  // A placement has no identifier in the export, so it is recognised by where and what it is.
  const identity = (clip: TimelineClip): string => [clip.track_name, clip.channel, clip.kind, clip.name, clip.duration_samples].join('\0');
  const exact = (clip: TimelineClip): string => `${identity(clip)}\0${clip.start_sample}`;
  const pool = new Map<string, TimelineClip[]>();
  for (const clip of before) { const list = pool.get(exact(clip)); if (list) list.push(clip); else pool.set(exact(clip), [clip]); }
  const appeared: TimelineClip[] = [], muteChanges: Row[] = [];
  for (const clip of after) {
    const was = pool.get(exact(clip))?.shift();
    if (!was) appeared.push(clip);
    else if (was.muted !== clip.muted) muteChanges.push({ track_name: clip.track_name, name: clip.name, start_sample: clip.start_sample, muted: { old: was.muted, new: clip.muted } });
  }
  const gone = new Map<string, TimelineClip[]>();
  for (const clip of [...pool.values()].flat()) { const list = gone.get(identity(clip)); if (list) list.push(clip); else gone.set(identity(clip), [clip]); }
  const brief = (clip: TimelineClip): Row => ({ track_name: clip.track_name, ...(clip.channel === null ? {} : { channel: clip.channel }), kind: clip.kind, name: clip.name,
    start_sample: clip.start_sample, end_sample: clip.end_sample });
  const moved: Row[] = [], added: Row[] = [];
  for (const clip of appeared) {
    const candidates = gone.get(identity(clip));
    if (!candidates?.length) { added.push(brief(clip)); continue; }
    // Pair with the nearest former position so identical clips in a row are not crossed over.
    let nearest = 0;
    const distance = (candidate: TimelineClip): bigint => { const d = BigInt(candidate.start_sample) - BigInt(clip.start_sample); return d < 0n ? -d : d; };
    candidates.forEach((candidate, index) => { if (distance(candidate) < distance(candidates[nearest]!)) nearest = index; });
    const [from] = candidates.splice(nearest, 1);
    moved.push({ track_name: clip.track_name, kind: clip.kind, name: clip.name, old_start_sample: from!.start_sample, new_start_sample: clip.start_sample,
      offset_samples: (BigInt(clip.start_sample) - BigInt(from!.start_sample)).toString(), duration_samples: clip.duration_samples });
  }
  const removed = [...gone.values()].flat().map(brief);
  const body: Row = {};
  if (added.length) body.added = capped(added, limit);
  if (removed.length) body.removed = capped(removed, limit);
  if (moved.length) body.moved = capped(moved, limit);
  if (muteChanges.length) body.mute_changed = capped(muteChanges, limit);
  return { body, count: added.length + removed.length + moved.length + muteChanges.length };
}

/**
 * Remembers what the open session looked like at the previous call and reports what differs now.
 * Pro Tools accepts event subscriptions but has not been seen to deliver events, so comparing two
 * reads is the dependable way to learn what a user or another tool changed.
 */
export class SessionChangeTracker {
  private snapshot?: Snapshot;

  async run(args: Row, sessionPath: string, context: ChangeContext): Promise<Row> {
    const sections = args.sections === undefined ? [...DEFAULT_SECTIONS] : args.sections as ChangeSection[];
    if (!Array.isArray(sections) || !sections.length || new Set(sections).size !== sections.length || sections.some(section => !changeSections.includes(section))) {
      throw new Error(`sections must list distinct values from ${changeSections.join(', ')}`);
    }
    const limit = args.limit === undefined ? 50 : args.limit as number;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('limit must be an integer from 1 to 500');
    if (args.reset === true && args.keep_baseline === true) throw new Error('reset and keep_baseline cannot be combined');

    const read: Partial<Record<ChangeSection, { at: Date; value: unknown }>> = {};
    for (const section of sections) {
      const value = section === 'transport' ? await context.transport() : section === 'selection' ? await context.selection()
        : section === 'timeline' ? await context.timeline() : await context.list(section);
      read[section] = { at: context.now(), value };
    }
    const counts = Object.fromEntries(sections.filter(section => Array.isArray(read[section]!.value)).map(section => [section, (read[section]!.value as unknown[]).length]));
    const previous = this.snapshot;
    const reason = args.reset === true ? 'reset' : !previous ? 'first_call' : previous.sessionPath !== sessionPath ? 'session_changed' : undefined;
    if (reason) {
      this.snapshot = { sessionPath, taken: read };
      return { baseline: reason, sections, counts, change_count: null,
        ...(reason === 'session_changed' ? { previous_session_path: previous!.sessionPath } : {}),
        note: 'A baseline was recorded and nothing was compared. Call again later to see what changed since this moment.' };
    }

    const changes: Row = {}, unchanged: string[] = [], since: Row = {}, started: string[] = [];
    let total = 0;
    for (const section of sections) {
      const before = previous!.taken[section], after = read[section]!;
      if (!before) { started.push(section); continue; }
      since[section] = before.at.toISOString();
      let body: Row, count: number;
      if (section === 'transport' || section === 'selection') {
        body = fieldChanges(before.value, after.value) ?? {};
        count = Object.keys(body).length;
      } else if (section === 'timeline') {
        ({ body, count } = timelineChanges(before.value as TimelineClip[], after.value as TimelineClip[], limit));
      } else if (section === 'tracks') {
        // index shifts on every later track when one is added, so order is compared separately on the tracks both reads have.
        ({ body, count } = keyedChanges(before.value as Row[], after.value as Row[], idOf('id'), row => ({ id: row.id, name: row.name, type: row.type }), limit, ['index']));
        const common = (rows: Row[], other: Row[]): string => { const ids = new Set(other.map(row => row.id)); return rows.filter(row => ids.has(row.id)).map(row => row.id).join(); };
        if (common(before.value as Row[], after.value as Row[]) !== common(after.value as Row[], before.value as Row[])) { body.reordered = true; count++; }
      } else if (section === 'markers') {
        ({ body, count } = keyedChanges(before.value as Row[], after.value as Row[], idOf('number'), row => ({ number: row.number, name: row.name, start_time: row.start_time }), limit, []));
      } else {
        ({ body, count } = keyedChanges(before.value as Row[], after.value as Row[], idOf('clip_id', 'id'),
          row => ({ clip_id: row.clip_id ?? row.id, name: row.clip_full_name ?? row.clip_root_name ?? row.name }), limit, []));
      }
      total += count;
      if (count) changes[section] = body; else unchanged.push(section);
    }
    if (args.keep_baseline !== true) this.snapshot = { sessionPath, taken: { ...previous!.taken, ...read } };
    return {
      baseline: args.keep_baseline === true ? 'kept' : 'advanced', sections, compared_since: since, counts,
      change_count: total, changes, unchanged_sections: unchanged, ...(started.length ? { baseline_started_for: started } : {}),
      notes: [
        'Two reads were compared. Anything that changed and changed back between the calls is not seen, and the reads of different sections are not taken at the same instant.',
        ...(sections.includes('clips') && !sections.includes('timeline') ? ['clips is the session clip list; moving, trimming or deleting a clip on the timeline does not show there. Add section "timeline" to compare placements (audio tracks only, costs a text export).'] : []),
        ...(sections.includes('tracks') ? ['Track selection, mute, solo, record and visibility changes appear as track_attributes fields.'] : []),
      ],
    };
  }
}
