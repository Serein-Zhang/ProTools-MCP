import test from 'node:test';
import assert from 'node:assert/strict';
import { frameRate, parseTimecode, sampleRate, timecodeToSamples } from '../src/lib/timecode.js';

test('frame labels use the live nominal rate and reject invalid frames', () => {
  assert.equal(parseTimecode('01:02:03:23', frameRate('STCRate_Fps24')).text, '01:02:03:23.00');
  assert.throws(() => parseTimecode('01:02:03:24', frameRate('STCRate_Fps24')), /Invalid timecode/);
  assert.equal(parseTimecode('01:02:03:24', frameRate('STCRate_Fps25')).text, '01:02:03:24.00');
  assert.throws(() => parseTimecode('24:00:00:00', frameRate('STCRate_Fps24')), /Invalid timecode/);
  assert.throws(() => parseTimecode('00:60:00:00', frameRate('STCRate_Fps24')), /Invalid timecode/);
});

test('fractional NDF rates and session origin use exact rational arithmetic', () => {
  assert.equal(timecodeToSamples('01:06:00:18', '01:00:00:00.00', frameRate('STCRate_Fps24'), 48000n), '17316000');
  assert.equal(timecodeToSamples('01:00:00:01', '01:00:00:00', frameRate('STCRate_Fps23976'), 48000n), '2002');
  assert.equal(timecodeToSamples('01:00:00:01', '01:00:00:00', frameRate('STCRate_Fps2997'), 48000n), '1602');
  assert.equal(timecodeToSamples('01:00:00:00.50', '01:00:00:00', frameRate('STCRate_Fps24'), 48000n), '1000');
  assert.throws(() => timecodeToSamples('00:59:59:23', '01:00:00:00', frameRate('STCRate_Fps24'), 48000n), /precedes session/);
  assert.equal(sampleRate('SRate_48000'), 48000n);
  assert.throws(() => sampleRate('SRate_Unknown'), /Unsupported/);
});

test('unsupported rates and DF never silently become 30 fps', () => {
  for (const name of ['STCRate_Fps2997Drop', 'STCRate_Fps5994Drop']) assert.throws(() => frameRate(name), /Drop-frame/);
  assert.throws(() => frameRate('STCRate_Fps120'), /Unsupported/);
  assert.throws(() => frameRate(undefined), /Missing/);
});

test('samples convert to timecode labels with subframes, and impossible labels are null', async () => {
  const { samplesToTimecode } = await import('../src/lib/timecode.js');
  const fps24 = frameRate('STCRate_Fps24'), film = frameRate('STCRate_Fps23976');
  assert.equal(samplesToTimecode(0n, '01:00:00:00', fps24, 48000n), '01:00:00:00');
  assert.equal(samplesToTimecode(48000n, '01:00:00:00', fps24, 48000n), '01:00:01:00');
  assert.equal(samplesToTimecode(1000n, '01:00:00:00', fps24, 48000n), '01:00:00:00.50');
  assert.equal(samplesToTimecode(48048n, '00:00:00:00', film, 48000n), '00:00:01:00');
  assert.equal(samplesToTimecode(-1n, '01:00:00:00', fps24, 48000n), null);
  assert.equal(samplesToTimecode(48000n * 3600n * 23n, '01:00:00:00', fps24, 48000n), null);
  // A label resolves a hundredth of a frame (20 samples here), so it locates a position but samples stay the exact unit.
  const back = BigInt(timecodeToSamples(samplesToTimecode(20151127n, '01:00:00:00', fps24, 48000n)!, '01:00:00:00', fps24, 48000n));
  assert.ok(back - 20151127n <= 10n && 20151127n - back <= 10n, String(back));
});
