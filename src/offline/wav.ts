import { open } from 'node:fs/promises';

export interface WavInfo {
  container: 'RIFF' | 'RF64' | 'BW64';
  format: 'pcm' | 'float' | 'other';
  format_tag: number;
  channels: number;
  sample_rate: number;
  bit_depth: number;
  block_align: number;
  /** WAVE_FORMAT_EXTENSIBLE speaker mask; null when the file does not carry one. */
  channel_mask: number | null;
  data_bytes: string;
  /** Unknown for compressed audio without a decoded sample count. */
  sample_frames: string | null;
  duration_seconds: number | null;
  chunks: string[];
  /** Tolerated header irregularities that do not affect the audio, e.g. a RIFF size one byte too large. */
  structure_notes: string[];
  /** Broadcast Wave extension; null when the file has no bext chunk. */
  bext: null | {
    description: string; originator: string; originator_reference: string;
    origination_date: string; origination_time: string;
    /** Samples since midnight at the file sample rate. */
    time_reference_samples: string; version: number;
  };
  ixml: null | { bytes: number; project: string | null; scene: string | null; take: string | null; tape: string | null; track_names: string[] };
}

const MAX_CHUNKS = 4096;
const MAX_TEXT_CHUNK = 4 * 1024 * 1024;
const EXTENDED_SIZE = 0xFFFFFFFFn;
const WAVE_SUBFORMAT_TAIL = Buffer.from('00001000800000aa00389b71', 'hex');
const text = (buffer: Buffer): string => buffer.toString('latin1').replace(/\0.*$/s, '').trim();
const tag = (xml: string, name: string): string | null => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1]?.trim() || null;

/**
 * Read WAV/RF64/BW64 structure by walking chunk headers. Audio data is never read,
 * so this is constant-time for multi-gigabyte files. Throws for anything that is not
 * a well-formed WAVE file rather than returning partial facts.
 */
export async function readWavInfo(path: string): Promise<WavInfo> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat({ bigint: true });
    const read = async (position: bigint, length: number): Promise<Buffer> => {
      const buffer = Buffer.alloc(length);
      for (let offset = 0; offset < length;) {
        const { bytesRead } = await file.read(buffer, offset, length - offset, position + BigInt(offset));
        if (bytesRead === 0) throw new Error('Unexpected end of file inside a WAVE chunk');
        offset += bytesRead;
      }
      return buffer;
    };
    const head = await read(0n, 12);
    const container = head.toString('latin1', 0, 4);
    if (!['RIFF', 'RF64', 'BW64'].includes(container) || head.toString('latin1', 8, 12) !== 'WAVE') throw new Error('Not a RIFF/RF64 WAVE file');
    let riffEnd = 8n + BigInt(head.readUInt32LE(4));
    let ds64Data: bigint | undefined, ds64Frames: bigint | undefined;
    const extendedSizes = new Map<string, bigint[]>();
    if (container !== 'RIFF') {
      const ds64Header = await read(12n, 8);
      const length = ds64Header.readUInt32LE(4);
      if (ds64Header.toString('latin1', 0, 4) !== 'ds64' || length < 28) throw new Error(`${container} file has no usable ds64 chunk`);
      const ds64 = await read(20n, 28);
      riffEnd = 8n + ds64.readBigUInt64LE(0);
      ds64Data = ds64.readBigUInt64LE(8);
      ds64Frames = ds64.readBigUInt64LE(16);
      const entries = ds64.readUInt32LE(24);
      if (entries > MAX_CHUNKS || 28 + entries * 12 > length || 20n + BigInt(length) > riffEnd) throw new Error('Invalid ds64 chunk size table');
      const table = await read(48n, entries * 12);
      for (let index = table.length - 12; index >= 0; index -= 12) {
        const id = table.toString('latin1', index, index + 4);
        let sizes = extendedSizes.get(id);
        if (!sizes) { sizes = []; extendedSizes.set(id, sizes); }
        sizes.push(table.readBigUInt64LE(index + 4));
      }
    }
    const structureNotes: string[] = [];
    // Some writers count one byte too many in the RIFF size (observed on delivered music stems whose chunks,
    // pad bytes included, end exactly at the end of the file). Read up to the real end; the chunk walk below
    // still rejects any chunk that does not fit, so a genuinely truncated file fails as before.
    if (container === 'RIFF' && riffEnd === size + 1n) {
      riffEnd = size;
      structureNotes.push('The RIFF header declares one byte more than the file holds; chunks were read up to the end of the file.');
    }
    if (riffEnd < 12n || riffEnd > size) throw new Error('WAVE RIFF size extends beyond the file or omits the WAVE header');

    const chunks: string[] = [];
    let fmt: Buffer | undefined, bext: Buffer | undefined, ixml: Buffer | undefined;
    let dataBytes: bigint | undefined, factFrames: bigint | undefined;
    for (let position = 12n; position < riffEnd;) {
      if (chunks.length >= MAX_CHUNKS) throw new Error('WAVE file has an implausible number of chunks');
      if (position + 8n > riffEnd) throw new Error('Truncated WAVE chunk header');
      const header = await read(position, 8);
      const id = header.toString('latin1', 0, 4);
      let length = BigInt(header.readUInt32LE(4));
      if (length === EXTENDED_SIZE) {
        const extended = id === 'data' && dataBytes === undefined ? ds64Data : extendedSizes.get(id)?.pop();
        if (extended === undefined) throw new Error(`WAVE ${id.trim()} chunk has no ds64 size`);
        length = extended;
      }
      const body = position + 8n;
      const end = body + length + (length & 1n);
      if (end > riffEnd) throw new Error(`Truncated WAVE ${id.trim()} chunk`);
      chunks.push(id);
      if (id === 'fmt ') fmt = await read(body, length > 40n ? 40 : Number(length));
      else if (id === 'bext' && length >= 602n) bext = await read(body, 602);
      else if (id === 'iXML' && length <= BigInt(MAX_TEXT_CHUNK)) ixml = await read(body, Number(length));
      else if (id === 'fact' && length >= 4n) factFrames = BigInt((await read(body, 4)).readUInt32LE(0));
      else if (id === 'data') dataBytes = length;
      position = end;
    }
    if (!fmt || fmt.length < 16) throw new Error('WAVE file has no usable fmt chunk');
    if (dataBytes === undefined) throw new Error('WAVE file has no data chunk');
    let formatTag = fmt.readUInt16LE(0);
    const channels = fmt.readUInt16LE(2), sampleRate = fmt.readUInt32LE(4), blockAlign = fmt.readUInt16LE(12), bitDepth = fmt.readUInt16LE(14);
    let channelMask: number | null = null;
    if (formatTag === 0xFFFE) {
      if (fmt.length < 40 || fmt.readUInt16LE(16) < 22) throw new Error('WAVE extensible fmt chunk is incomplete');
      channelMask = fmt.readUInt32LE(20);
      const subformat = fmt.readUInt32LE(24);
      if (subformat <= 0xFFFF && fmt.subarray(28).equals(WAVE_SUBFORMAT_TAIL)) formatTag = subformat;
    }
    if (!channels || !sampleRate || !blockAlign) throw new Error('WAVE fmt chunk declares zero channels, sample rate or block size');
    const format = formatTag === 1 ? 'pcm' : formatTag === 3 ? 'float' : 'other';
    let frames: bigint | undefined;
    if (format !== 'other') {
      if (!bitDepth || blockAlign !== channels * Math.ceil(bitDepth / 8)) throw new Error('WAVE fmt chunk has an invalid PCM/float block size');
      if (dataBytes % BigInt(blockAlign) !== 0n) throw new Error('WAVE data chunk contains a partial PCM/float sample frame');
      frames = dataBytes / BigInt(blockAlign);
    } else if (ds64Frames !== undefined && ds64Frames > 0n) {
      frames = ds64Frames;
    } else if (factFrames !== undefined && factFrames > 0n && factFrames !== EXTENDED_SIZE) {
      frames = factFrames;
    } else if (dataBytes === 0n) {
      frames = 0n;
    }
    const xml = ixml?.toString('utf8') ?? '';
    return {
      container: container as WavInfo['container'], format, format_tag: formatTag,
      channels, sample_rate: sampleRate, bit_depth: bitDepth, block_align: blockAlign, channel_mask: channelMask,
      data_bytes: dataBytes.toString(), sample_frames: frames?.toString() ?? null, duration_seconds: frames === undefined ? null : Number(frames) / sampleRate, chunks, structure_notes: structureNotes,
      bext: bext ? { description: text(bext.subarray(0, 256)), originator: text(bext.subarray(256, 288)), originator_reference: text(bext.subarray(288, 320)),
        origination_date: text(bext.subarray(320, 330)), origination_time: text(bext.subarray(330, 338)),
        time_reference_samples: bext.readBigUInt64LE(338).toString(), version: bext.readUInt16LE(346) } : null,
      ixml: ixml ? { bytes: ixml.length, project: tag(xml, 'PROJECT'), scene: tag(xml, 'SCENE'), take: tag(xml, 'TAKE'), tape: tag(xml, 'TAPE'),
        track_names: [...xml.matchAll(/<TRACK>[\s\S]*?<NAME>([^<]*)<\/NAME>[\s\S]*?<\/TRACK>/g)].map(m => m[1]!.trim()) } : null,
    };
  } finally { await file.close(); }
}
