import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { paceActivationRunning, type HostProbe } from '../src/lib/host-probe.js';
import { trackDataPresets } from '../src/tools/import-preflight.js';
import { UiTools } from '../src/ui/ui-tools.js';

const host = (processes: () => Promise<string[]>): HostProbe => ({ processes, sleep: async () => {}, now: () => 0 });

test('PACE activation is recognised by its process path; an unreadable process list is unknown', async () => {
  assert.equal(await paceActivationRunning(host(async () => ['/Applications/Pro Tools.app/Contents/MacOS/Pro Tools'])), false);
  assert.equal(await paceActivationRunning(host(async () => ['/Library/Application Support/PACE/Software Activation.app/Contents/MacOS/Software Activation'])), true);
  assert.equal(await paceActivationRunning(host(async () => ['/Library/Frameworks/PACEEdenExperience.framework/Versions/A/Helper'])), true);
  assert.equal(await paceActivationRunning(host(async () => { throw new Error('ps failed'); })), null);
});

test('track data presets are listed only from import or track-data preset folders', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pt-presets-'));
  try {
    await mkdir(join(root, 'Color Palette'), { recursive: true }); await writeFile(join(root, 'Color Palette', 'Dark.ptpreset'), 'x');
    await mkdir(join(root, 'Import Session Data', 'Dialogue'), { recursive: true });
    await writeFile(join(root, 'Import Session Data', 'Dialogue', 'Clips and Gain.ptpreset'), 'x');
    await writeFile(join(root, 'Import Session Data', 'notes.txt'), 'x');
    assert.deepEqual(await trackDataPresets(root), [join(root, 'Import Session Data', 'Dialogue', 'Clips and Gain.ptpreset')]);
    assert.deepEqual(await trackDataPresets(join(root, 'missing')), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('UI dialog read is passive and tolerates helpers without titles or answers', async () => {
  const ui = (answer: () => Promise<Record<string, unknown>>) => new UiTools({ request: answer, close() {} }, []);
  assert.deepEqual(await ui(async () => ({ ok: true, state: { running: true, modal: true, dialogs: [{ title: 'Missing Files' }, 'Save'] } })).dialogs(),
    { modal: true, titles: ['Missing Files', 'Save'], running: true });
  assert.deepEqual(await ui(async () => ({ ok: true, state: { running: true, modal: false } })).dialogs(), { modal: false, titles: null, running: true });
  assert.deepEqual(await ui(async () => { throw new Error('The UI helper did not answer in time'); }).dialogs(), { modal: null, titles: null, running: null });
});
