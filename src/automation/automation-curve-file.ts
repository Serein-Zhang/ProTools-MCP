import { constants } from 'node:fs';
import { link, lstat, mkdtemp, open, realpath, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { MAX_AUTOMATION_BREAKPOINTS } from './automation-breakpoints.js';
import { isValidCurveDocument, MAX_CURVE_BYTES } from './automation-curve-schema.js';
import { parseAutomationSamplePosition } from './automation-curve-document.js';

interface ExportDestination {
  directory: string;
  outputPath: string;
  device: bigint;
  inode: bigint;
}

export async function prepareCurveDestination(directory: unknown, fileName: unknown): Promise<ExportDestination> {
  if (typeof fileName !== 'string' || Buffer.byteLength(fileName) > 255 ||
      fileName.startsWith('.') || !fileName.endsWith('.json') || /[\\/:\u0000-\u001f\u007f]/u.test(fileName)) {
    throw new Error('file_name must be a single, non-hidden .json file name without path separators or control characters');
  }
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || /[\\\u0000-\u001f\u007f]/u.test(directory) ||
      directory.split('/').some(part => part === '.' || part === '..')) {
    throw new Error('output_directory must be an absolute existing directory without traversal components');
  }
  const canonical = await realpath(directory);
  const info = await lstat(canonical, { bigint: true });
  const requested = await lstat(path.normalize(directory).replace(/\/$/u, '') || '/', { bigint: true });
  if (!info.isDirectory() || !requested.isDirectory() || requested.dev !== info.dev || requested.ino !== info.ino) {
    throw new Error('output_directory must identify a real directory, not a symbolic link');
  }
  const outputPath = path.join(canonical, fileName);
  await lstat(outputPath).then(() => { throw new Error('Curve output already exists; choose a new file_name'); }, (error: unknown) => {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
  });
  return { directory: canonical, outputPath, device: info.dev, inode: info.ino };
}

async function assertCurrentDirectory(destination: ExportDestination): Promise<void> {
  const info = await lstat(destination.directory, { bigint: true });
  if (!info.isDirectory() || info.dev !== destination.device || info.ino !== destination.inode ||
      await realpath(destination.directory) !== destination.directory) {
    throw new Error('output_directory changed during the export; choose a stable local directory');
  }
}

// This is purposefully narrower than a general export helper. The caller chooses a trusted
// local directory; publishing with link() is atomic and refuses to clobber even a racing symlink.
export async function publishCurveFile(destination: ExportDestination, bytes: Buffer,
  verifySession: () => Promise<void>): Promise<{ cleanupWarning?: string }> {
  await assertCurrentDirectory(destination);
  const staging = await mkdtemp(path.join(destination.directory, '.pt-curve-'));
  const draft = path.join(staging, 'curve.json');
  let created = false;
  let failure: unknown;
  let published = false;
  try {
    const file = await open(draft, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    created = true;
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await assertCurrentDirectory(destination);
    await verifySession();
    try {
      await link(draft, destination.outputPath);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        throw new Error('Curve output already exists; choose a new file_name', { cause: error });
      }
      throw new Error('Atomic curve export failed; select a writable local volume supporting hard links', { cause: error });
    }
    published = true;
  } catch (error) {
    failure = error;
  }
  try {
    if (created) await unlink(draft);
    await rmdir(staging);
  } catch (cleanupError) {
    const cleanupWarning = `Could not remove temporary curve staging directory ${path.basename(staging)}`;
    if (published) return { cleanupWarning };
    throw new Error(cleanupWarning, { cause: new AggregateError([failure, cleanupError]) });
  }
  if (!published) throw failure;
  return {};
}

type InspectionFailureCode =
  | 'invalid_file_path'
  | 'file_unavailable'
  | 'not_regular_file'
  | 'file_too_large'
  | 'invalid_utf8'
  | 'duplicate_json_key'
  | 'json_limit_exceeded'
  | 'invalid_json'
  | 'schema_invalid'
  | 'invalid_sample_position'
  | 'invalid_curve_semantics';

class InspectionFailure extends Error {
  constructor(readonly code: InspectionFailureCode) {
    super(code);
    this.name = 'InspectionFailure';
  }
}

const inspectionLimits = {
  jsonDepth: 16,
  objectFields: 64,
  parserEvents: 1_700_000,
  arrayItems: MAX_AUTOMATION_BREAKPOINTS,
  readChunkBytes: 64 * 1024,
  summarySegments: 100,
};


interface JsonContainer {
  kind: 'object' | 'array';
  keys: Set<string>;
  fields: number;
  items: number;
}

function parseBoundedJson(text: string): unknown {
  const containers: JsonContainer[] = [];
  let index = 0;
  let events = 0;
  const countValue = (): void => {
    events += 1;
    if (events > inspectionLimits.parserEvents) throw new InspectionFailure('json_limit_exceeded');
    const parent = containers.at(-1);
    if (parent?.kind === 'array') {
      parent.items += 1;
      if (parent.items > inspectionLimits.arrayItems) throw new InspectionFailure('json_limit_exceeded');
    }
  };

  while (index < text.length) {
    const character = text[index];
    if (character === ' ' || character === '\t' || character === '\n' || character === '\r' ||
        character === ',' || character === ':') {
      index += 1;
      continue;
    }
    if (character === '"') {
      const start = index++;
      let closed = false;
      while (index < text.length) {
        if (text[index] === '\\') {
          index += 2;
        } else if (text[index] === '"') {
          index += 1;
          closed = true;
          break;
        } else {
          index += 1;
        }
      }
      if (!closed) throw new InspectionFailure('invalid_json');
      const token = text.slice(start, index);
      let lookahead = index;
      while (text[lookahead] === ' ' || text[lookahead] === '\t' ||
          text[lookahead] === '\n' || text[lookahead] === '\r') lookahead += 1;
      const parent = containers.at(-1);
      if (parent?.kind === 'object' && text[lookahead] === ':') {
        let decoded: unknown;
        try {
          decoded = JSON.parse(token) as unknown;
        } catch {
          throw new InspectionFailure('invalid_json');
        }
        if (typeof decoded !== 'string') throw new InspectionFailure('invalid_json');
        if (parent.keys.has(decoded)) throw new InspectionFailure('duplicate_json_key');
        parent.keys.add(decoded);
        parent.fields += 1;
        if (parent.fields > inspectionLimits.objectFields) throw new InspectionFailure('json_limit_exceeded');
      } else {
        countValue();
      }
      continue;
    }
    if (character === '{' || character === '[') {
      countValue();
      if (containers.length >= inspectionLimits.jsonDepth) throw new InspectionFailure('json_limit_exceeded');
      containers.push({ kind: character === '{' ? 'object' : 'array', keys: new Set(), fields: 0, items: 0 });
      index += 1;
      continue;
    }
    if (character === '}' || character === ']') {
      containers.pop();
      index += 1;
      continue;
    }
    countValue();
    while (index < text.length) {
      const next = text[index];
      if (next === ',' || next === ':' || next === '[' || next === ']' || next === '{' || next === '}' ||
          next === ' ' || next === '\t' || next === '\n' || next === '\r') break;
      index += 1;
    }
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new InspectionFailure('invalid_json');
  }
}

type PositionBasis = 'host_native' | 'host_converted';

interface PtslPoint {
  sample_position: string;
  position_basis: PositionBasis;
  host_location: { time_type: number | string; location: string };
  value: number;
}

interface RecorderPoint {
  sample_position: string;
  segment: number;
  block_size_samples: number;
  value: number;
}

interface CurveNotice {
  code: string;
  message: string;
}

interface CurveTimebase {
  unit: 'samples';
  origin: string;
  sample_rate_hz: number;
  resolution: string;
}

interface PtslCurveDocument {
  schema_version: 1;
  source: 'ptsl';
  exact: true;
  session: { path_sha256: string; name: string };
  track: { id: string; name: string };
  control: { kind: 'track_volume'; id: 'main_out_volume'; name: 'Volume' };
  timebase: CurveTimebase;
  value_unit: 'host_unspecified';
  points: PtslPoint[];
  warnings: CurveNotice[];
  limitations: CurveNotice[];
}

interface RecorderCurveDocument {
  schema_version: 1;
  source: 'plugin_gain_recorder';
  exact: false;
  session: null;
  track: null;
  control: { kind: 'plugin_parameter'; id: 'gain'; name: 'Gain' };
  timebase: CurveTimebase;
  value_unit: 'linear_amplitude_ratio';
  points: RecorderPoint[];
  warnings: CurveNotice[];
  limitations: CurveNotice[];
  capture: {
    id: string;
    dropped_queue_blocks: number;
    missing_position_blocks: number;
    invalid_value_blocks: number;
    point_limit_reached: boolean;
  };
}

type CurveDocument = PtslCurveDocument | RecorderCurveDocument;

interface MutableSegmentSummary {
  segment: number;
  point_count: number;
  first_sample: bigint;
  last_sample: bigint;
  min_sample: bigint;
  max_sample: bigint;
  min_value: number;
  max_value: number;
}
function createSegmentSummary(segment: number, position: bigint, value: number): MutableSegmentSummary {
  return {
    segment,
    point_count: 0,
    first_sample: position,
    last_sample: position,
    min_sample: position,
    max_sample: position,
    min_value: value,
    max_value: value,
  };
}

const INT64_MAX = (1n << 63n) - 1n;

function parseSamplePosition(position: string): bigint {
  try {
    return parseAutomationSamplePosition(position);
  } catch {
    throw new InspectionFailure('invalid_sample_position');
  }
}

function sampleRangeSummary(first: bigint, last: bigint, min: bigint, max: bigint,
  endSemantics: 'point_positions' | 'block_end_exclusive', includesSegmentGaps: boolean): Record<string, unknown> {
  return {
    first_sample: first.toString(),
    last_sample: last.toString(),
    min_sample: min.toString(),
    max_sample: max.toString(),
    span_samples: (max - min).toString(),
    end_semantics: endSemantics,
    includes_segment_gaps: includesSegmentGaps,
  };
}

export async function inspectAutomationCurveFile(filePath: string): Promise<Record<string, unknown>> {
  try {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || filePath.includes('\0') ||
        filePath.endsWith(path.sep) || path.extname(filePath) !== '.json' ||
        filePath.split(path.sep).some(component =>
          component === '.' || component === '..' || /[\\:\u0000]/u.test(component))) {
      throw new InspectionFailure('invalid_file_path');
    }
    const fileName = path.basename(filePath);
    if (fileName.startsWith('.') || Buffer.byteLength(fileName) > 255 ||
        /[\\:\u0000-\u001f\u007f]/u.test(fileName)) {
      throw new InspectionFailure('invalid_file_path');
    }

    const requestedInfo = await lstat(filePath, { bigint: true });
    if (requestedInfo.isSymbolicLink() || !requestedInfo.isFile()) {
      throw new InspectionFailure('not_regular_file');
    }
    if (requestedInfo.size > BigInt(MAX_CURVE_BYTES)) throw new InspectionFailure('file_too_large');
    const input = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes: Buffer;
    try {
      const openedInfo = await input.stat({ bigint: true });
      if (!openedInfo.isFile() || openedInfo.dev !== requestedInfo.dev || openedInfo.ino !== requestedInfo.ino) {
        throw new InspectionFailure('not_regular_file');
      }
      if (openedInfo.size > BigInt(MAX_CURVE_BYTES)) throw new InspectionFailure('file_too_large');

      const chunks: Buffer[] = [];
      let byteCount = 0;
      const chunk = Buffer.allocUnsafe(inspectionLimits.readChunkBytes);
      for (;;) {
        const { bytesRead } = await input.read(chunk, 0, chunk.byteLength, null);
        if (bytesRead === 0) break;
        if (bytesRead > MAX_CURVE_BYTES - byteCount) throw new InspectionFailure('file_too_large');
        chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
        byteCount += bytesRead;
      }
      bytes = Buffer.concat(chunks, byteCount);
    } finally {
      await input.close();
    }

    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new InspectionFailure('invalid_utf8');
    }
    const parsed = parseBoundedJson(text);
    if (!isValidCurveDocument(parsed)) throw new InspectionFailure('schema_invalid');
    const document = parsed as CurveDocument;

    const basisCounts: Record<PositionBasis, number> = { host_native: 0, host_converted: 0 };
    const segments: MutableSegmentSummary[] = [];
    let segmentCount = 0;
    let firstSample: bigint | null = null;
    let lastSample: bigint | null = null;
    let minSample: bigint | null = null;
    let maxSample: bigint | null = null;
    let minValue: number | null = null;
    let maxValue: number | null = null;
    let previousPosition: bigint | null = null;
    let previousBlockSize = 0n;
    let previousSegment: number | null = null;
    let currentSegment: MutableSegmentSummary | null = null;

    const addToRange = (position: bigint, end: bigint, value: number): void => {
      if (firstSample === null) firstSample = position;
      lastSample = position;
      minSample = minSample === null || position < minSample ? position : minSample;
      maxSample = maxSample === null || end > maxSample ? end : maxSample;
      minValue = minValue === null || value < minValue ? value : minValue;
      maxValue = maxValue === null || value > maxValue ? value : maxValue;
    };

    if (document.source === 'ptsl') {
      for (const sourcePoint of document.points) {
        const position = parseSamplePosition(sourcePoint.sample_position);
        if (previousPosition !== null && position < previousPosition) {
          throw new InspectionFailure('invalid_curve_semantics');
        }
        basisCounts[sourcePoint.position_basis] += 1;
        addToRange(position, position, sourcePoint.value);
        previousPosition = position;
      }
    } else {
      for (const sourcePoint of document.points) {
        const position = parseSamplePosition(sourcePoint.sample_position);
        const segment = sourcePoint.segment;
        const blockSize = BigInt(sourcePoint.block_size_samples);
        if (previousSegment === null) {
          if (segment !== 0) throw new InspectionFailure('invalid_curve_semantics');
          currentSegment = createSegmentSummary(segment, position, sourcePoint.value);
          segmentCount += 1;
          if (segments.length < inspectionLimits.summarySegments) segments.push(currentSegment);
        } else {
          if (segment < previousSegment || segment > previousSegment + 1) {
            throw new InspectionFailure('invalid_curve_semantics');
          }
          if (segment === previousSegment) {
            if (previousPosition === null || previousPosition + previousBlockSize > INT64_MAX ||
                position !== previousPosition + previousBlockSize) {
              throw new InspectionFailure('invalid_curve_semantics');
            }
          } else {
            currentSegment = createSegmentSummary(segment, position, sourcePoint.value);
            segmentCount += 1;
            if (segments.length < inspectionLimits.summarySegments) segments.push(currentSegment);
          }
        }

        const blockEnd = position + blockSize;
        const sampleEnd = blockEnd > INT64_MAX ? INT64_MAX : blockEnd;
        if (currentSegment === null) throw new InspectionFailure('invalid_curve_semantics');
        currentSegment.point_count += 1;
        currentSegment.last_sample = position;
        if (position < currentSegment.min_sample) currentSegment.min_sample = position;
        if (sampleEnd > currentSegment.max_sample) currentSegment.max_sample = sampleEnd;
        if (sourcePoint.value < currentSegment.min_value) currentSegment.min_value = sourcePoint.value;
        if (sourcePoint.value > currentSegment.max_value) currentSegment.max_value = sourcePoint.value;
        addToRange(position, sampleEnd, sourcePoint.value);
        previousPosition = position;
        previousSegment = segment;
        previousBlockSize = blockSize;
      }
    }
    const sampleRange = firstSample === null || lastSample === null || minSample === null || maxSample === null
      ? null
      : sampleRangeSummary(firstSample, lastSample, minSample, maxSample,
        document.source === 'plugin_gain_recorder' ? 'block_end_exclusive' : 'point_positions',
        document.source === 'plugin_gain_recorder' && segmentCount > 1);
    const valueRange = minValue === null || maxValue === null
      ? null
      : { min_value: minValue, max_value: maxValue };

    return {
      ok: true,
      validation: { valid: true, schema_version: document.schema_version, size_bytes: bytes.byteLength },
      source: document.source,
      exact: document.exact,
      session: document.session,
      track: document.track,
      control: document.control,
      timebase: document.timebase,
      value_unit: document.value_unit,
      point_count: document.points.length,
      sample_range: sampleRange,
      value_range: valueRange,
      segment_count: document.source === 'plugin_gain_recorder' ? segmentCount : null,
      segments_included_count: segments.length,
      segments_omitted_count: document.source === 'plugin_gain_recorder' ? segmentCount - segments.length : 0,
      segments: segments.map(segment => ({
        segment: segment.segment,
        point_count: segment.point_count,
        sample_range: sampleRangeSummary(
          segment.first_sample,
          segment.last_sample,
          segment.min_sample,
          segment.max_sample,
          'block_end_exclusive',
          false,
        ),
        value_range: { min_value: segment.min_value, max_value: segment.max_value },
      })),
      position_basis_counts: document.source === 'ptsl' ? basisCounts : null,
      capture: document.source === 'plugin_gain_recorder' ? document.capture : null,
      warnings: document.warnings.map(notice => notice.code),
      limitations: document.limitations.map(notice => notice.code),
    };
  } catch (error) {
    const code = error instanceof InspectionFailure ? error.code : 'file_unavailable';
    return {
      ok: false,
      validation: { valid: false, error_code: code },
      error: code,
    };
  }
}
