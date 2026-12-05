/** Integer arithmetic only: SMPTE labels are not decimal seconds. */
export interface FrameRate { nominal: number; numerator: bigint; denominator: bigint; name: string }

export function frameRate(value: unknown): FrameRate {
  if (typeof value !== 'string') throw new Error('Missing session timecode rate');
  if (/drop/i.test(value)) throw new Error('Drop-frame timecode writes are not supported in this version');
  const rates: Record<string, [number, number, number]> = {
    STCRate_Fps23976: [24, 24000, 1001], STCRate_Fps24: [24, 24, 1],
    STCRate_Fps25: [25, 25, 1], STCRate_Fps2997: [30, 30000, 1001],
    STCRate_Fps30: [30, 30, 1], STCRate_Fps47952: [48, 48000, 1001],
    STCRate_Fps48: [48, 48, 1], STCRate_Fps50: [50, 50, 1],
    STCRate_Fps5994: [60, 60000, 1001], STCRate_Fps60: [60, 60, 1],
  };
  const name = value.replace(/^STCR_/, 'STCRate_');
  const r = Object.hasOwn(rates, name) ? rates[name] : undefined;
  if (!r) throw new Error(`Unsupported session timecode rate: ${value}`);
  return { nominal: r[0], numerator: BigInt(r[1]), denominator: BigInt(r[2]), name };
}

export function parseTimecode(value: unknown, rate: FrameRate): { text: string; hundredthFrames: bigint } {
  if (typeof value !== 'string') throw new Error('Timecode must be a string');
  const m = /^(\d{2}):([0-5]\d):([0-5]\d):(\d{2})(?:\.(\d{2}))?$/.exec(value);
  if (!m || Number(m[1]) > 23 || Number(m[4]) >= rate.nominal) {
    throw new Error(`Invalid timecode for ${rate.name}; use HH:MM:SS:FF[.ss] within 00–23 hours`);
  }
  const frames = (BigInt(m[1]!) * 3600n + BigInt(m[2]!) * 60n + BigInt(m[3]!)) * BigInt(rate.nominal) + BigInt(m[4]!);
  return { text: `${m[1]}:${m[2]}:${m[3]}:${m[4]}.${m[5] ?? '00'}`, hundredthFrames: frames * 100n + BigInt(m[5] ?? '0') };
}

export function sampleRate(value: unknown): bigint {
  const match = typeof value === 'string' && /^(?:SRate|SR)_(44100|48000|88200|96000|176400|192000)$/.exec(value);
  if (!match) {
    throw new Error(`Unsupported session sample rate: ${String(value)}`);
  }
  return BigInt(match[1]!);
}

export function noAudioPull(value: unknown): boolean {
  return value === 'SRPull_None' || value === 'SRP_None';
}

/**
 * Timecode label of a session-relative sample position, to the nearest hundredth of a frame.
 * Returns null where no valid label exists (negative positions, or past 23:59:59).
 */
export function samplesToTimecode(samples: bigint, origin: string, rate: FrameRate, samplesPerSecond: bigint): string | null {
  if (samples < 0n) return null;
  const denominator = samplesPerSecond * rate.denominator;
  const hundredths = parseTimecode(origin, rate).hundredthFrames + (samples * rate.numerator * 100n + denominator / 2n) / denominator;
  const frames = hundredths / 100n, sub = hundredths % 100n, nominal = BigInt(rate.nominal);
  const hours = frames / (nominal * 3600n);
  if (hours > 23n) return null;
  const part = (value: bigint): string => value.toString().padStart(2, '0');
  return `${part(hours)}:${part(frames / (nominal * 60n) % 60n)}:${part(frames / nominal % 60n)}:${part(frames % nominal)}${sub ? `.${part(sub)}` : ''}`;
}

/** Relative sample position, rounded to the nearest sample, from a session TC origin. */
export function timecodeToSamples(time: string, origin: string, rate: FrameRate, samplesPerSecond: bigint): string {
  const delta = parseTimecode(time, rate).hundredthFrames - parseTimecode(origin, rate).hundredthFrames;
  if (delta < 0n) throw new Error('Timecode precedes session start; midnight wrap is not supported');
  const numerator = delta * samplesPerSecond * rate.denominator;
  const denominator = rate.numerator * 100n;
  return ((numerator + denominator / 2n) / denominator).toString();
}
