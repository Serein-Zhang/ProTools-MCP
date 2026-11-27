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
  sample_frames: string;
  duration_seconds: number;
  chunks: string[];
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
    const size = BigInt((await file.stat({ bigint: true })).size);
    const read = async (position: bigint, length: number): Promise<Buffer> => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, position);
      if (bytesRead !== length) throw new Error('Unexpected end of file inside a WAVE chunk');
      return buffer;
    };
    const head = await read(0n, 12);
    const container = head.toString('latin1', 0, 4);
    if (!['RIFF', 'RF64', 'BW64'].includes(container) || head.toString('latin1', 8, 12) !== 'WAVE') throw new Error('Not a RIFF/RF64 WAVE file');
    const chunks: string[] = [];
    let fmt: Buffer | undefined, bext: Buffer | undefined, ixml: Buffer | undefined;
    let dataBytes: bigint | undefined, ds64Data: bigint | undefined;
    for (let position = 12n; position + 8n <= size;) {
      if (chunks.length >= MAX_CHUNKS) throw new Error('WAVE file has an implausible number of chunks');
      const header = await read(position, 8);
      const id = header.toString('latin1', 0, 4);
      let length = BigInt(header.readUInt32LE(4));
      chunks.push(id);
      const body = position + 8n;
      if (id === 'ds64') ds64Data = (await read(body, 16)).readBigUInt64LE(8);
      else if (id === 'fmt ') fmt = await read(body, Number(length));
      else if (id === 'bext' && length >= 602n) bext = await read(body, 602 + (length >= 604n ? 2 : 0));
      else if (id === 'iXML' && length <= BigInt(MAX_TEXT_CHUNK)) ixml = await read(body, Number(length));
      else if (id === 'data') {
        // 0xFFFFFFFF means "see ds64"; a data chunk that runs to the end of file is also accepted.
        if (length === 0xFFFFFFFFn) { if (ds64Data === undefined) throw new Error('RF64 data chunk has no ds64 size'); length = ds64Data; }
        if (body + length > size) length = size - body;
        dataBytes = length;
      }
      position = body + length + (length & 1n);
    }
    if (!fmt || fmt.length < 16) throw new Error('WAVE file has no usable fmt chunk');
    if (dataBytes === undefined) throw new Error('WAVE file has no data chunk');
    let formatTag = fmt.readUInt16LE(0);
    const channels = fmt.readUInt16LE(2), sampleRate = fmt.readUInt32LE(4), blockAlign = fmt.readUInt16LE(12), bitDepth = fmt.readUInt16LE(14);
    let channelMask: number | null = null;
    if (formatTag === 0xFFFE && fmt.length >= 40) { channelMask = fmt.readUInt32LE(20); formatTag = fmt.readUInt16LE(24); }
    if (!channels || !sampleRate || !blockAlign) throw new Error('WAVE fmt chunk declares zero channels, sample rate or block size');
    const frames = dataBytes / BigInt(blockAlign);
    const xml = ixml?.toString('utf8') ?? '';
    return {
      container: container as WavInfo['container'], format: formatTag === 1 ? 'pcm' : formatTag === 3 ? 'float' : 'other', format_tag: formatTag,
      channels, sample_rate: sampleRate, bit_depth: bitDepth, block_align: blockAlign, channel_mask: channelMask,
      data_bytes: dataBytes.toString(), sample_frames: frames.toString(), duration_seconds: Number(frames) / sampleRate, chunks,
      bext: bext ? { description: text(bext.subarray(0, 256)), originator: text(bext.subarray(256, 288)), originator_reference: text(bext.subarray(288, 320)),
        origination_date: text(bext.subarray(320, 330)), origination_time: text(bext.subarray(330, 338)),
        time_reference_samples: bext.readBigUInt64LE(338).toString(), version: bext.readUInt16LE(346) } : null,
      ixml: ixml ? { bytes: ixml.length, project: tag(xml, 'PROJECT'), scene: tag(xml, 'SCENE'), take: tag(xml, 'TAKE'), tape: tag(xml, 'TAPE'),
        track_names: [...xml.matchAll(/<TRACK>[\s\S]*?<NAME>([^<]*)<\/NAME>[\s\S]*?<\/TRACK>/g)].map(m => m[1]!.trim()) } : null,
    };
  } finally { await file.close(); }
}
