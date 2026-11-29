import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { projectRoot } from '../src/project-root.js';

interface ManifestEntry {
  file: string;
  upstreamPath: string;
  sha256: string;
}

interface PluginSrcManifest {
  schemaVersion: 1;
  upstreamRepo: string;
  upstreamRootRelative: string;
  files: ManifestEntry[];
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function resolveUpstreamRoot(
  root: string,
  manifest: PluginSrcManifest,
  env: NodeJS.ProcessEnv,
  home: string,
): string | null {
  const explicit = env.PT_CONTROL_WORKBENCH_ROOT?.trim();
  if (explicit) {
    if (!existsSync(join(explicit, manifest.upstreamRootRelative))) {
      throw new Error(`PT_CONTROL_WORKBENCH_ROOT does not contain ${manifest.upstreamRootRelative}: ${explicit}`);
    }
    return explicit;
  }
  const candidates = [
    resolve(root, '..', manifest.upstreamRepo),
    join(home, 'Developer', manifest.upstreamRepo),
  ];
  return candidates.find(candidate => existsSync(join(candidate, manifest.upstreamRootRelative))) ?? null;
}

export function verifyPluginSrcSync(options: {
  root: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  checkUpstream?: boolean;
}): { localChecked: number; upstreamChecked: boolean; upstreamRoot: string | null } {
  const { root, env = process.env, home = homedir(), checkUpstream = true } = options;
  const manifestPath = join(root, 'contract/plugin-src-manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as PluginSrcManifest;
  assert.equal(manifest.schemaVersion, 1);

  const localDir = join(root, 'native/plugin-src');
  const entries = readdirSync(localDir, { withFileTypes: true });
  for (const entry of entries) {
    assert.ok(entry.isFile(), `Unexpected non-file entry in native/plugin-src: ${entry.name}`);
  }
  const actualFiles = entries.map(entry => entry.name).sort();
  const expectedFiles = manifest.files.map(entry => entry.file).sort();
  assert.deepEqual(
    actualFiles,
    expectedFiles,
    `native/plugin-src file set mismatch (actual=${JSON.stringify(actualFiles)}, expected=${JSON.stringify(expectedFiles)})`,
  );

  for (const entry of manifest.files) {
    const localFile = join(localDir, entry.file);
    const actualHash = sha256File(localFile);
    assert.equal(
      actualHash,
      entry.sha256,
      `Local SHA-256 mismatch for native/plugin-src/${entry.file} (actual=${actualHash}, manifest=${entry.sha256})`,
    );
  }

  if (!checkUpstream) {
    return { localChecked: manifest.files.length, upstreamChecked: false, upstreamRoot: null };
  }

  const upstreamRoot = resolveUpstreamRoot(root, manifest, env, home);
  if (!upstreamRoot) {
    return { localChecked: manifest.files.length, upstreamChecked: false, upstreamRoot: null };
  }

  const upstreamBase = join(upstreamRoot, manifest.upstreamRootRelative);
  for (const entry of manifest.files) {
    const upstreamFile = join(upstreamBase, entry.upstreamPath);
    assert.ok(existsSync(upstreamFile), `Missing upstream file: ${upstreamFile}`);
    const upstreamHash = sha256File(upstreamFile);
    assert.equal(
      upstreamHash,
      entry.sha256,
      `Upstream SHA-256 mismatch for ${entry.upstreamPath} (upstream=${upstreamHash}, manifest=${entry.sha256})`,
    );
  }

  return { localChecked: manifest.files.length, upstreamChecked: true, upstreamRoot };
}

test('native/plugin-src matches contract/plugin-src-manifest.json file set and SHA-256 checksums', () => {
  const result = verifyPluginSrcSync({ root: projectRoot(import.meta.url), checkUpstream: false });
  assert.equal(result.localChecked, 4);
  assert.equal(result.upstreamChecked, false);
});

test('native/plugin-src matches ControlWorkbench upstream when present', t => {
  const result = verifyPluginSrcSync({ root: projectRoot(import.meta.url) });
  if (!result.upstreamChecked) {
    t.skip('ControlWorkbench upstream checkout is not present (single-repo CI mode)');
    return;
  }
  assert.equal(result.localChecked, 4);
  assert.ok(result.upstreamRoot);
});

function writeSyncFixture(opts: { includeUpstream?: boolean; localContent?: string; upstreamContent?: string; extraLocal?: boolean; omitLocal?: boolean } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'protools-plugin-sync-test-'));
  const root = join(base, 'protools-mcp');
  const upstreamRoot = join(base, 'ControlWorkbench');
  const content = 'swift bridge fixture\n';
  const hash = createHash('sha256').update(content).digest('hex');

  mkdirSync(join(root, 'contract'), { recursive: true });
  mkdirSync(join(root, 'native/plugin-src'), { recursive: true });
  writeFileSync(
    join(root, 'contract/plugin-src-manifest.json'),
    JSON.stringify({
      schemaVersion: 1,
      upstreamRepo: 'ControlWorkbench',
      upstreamRootRelative: 'apps/protools/protools-direct-plugin',
      files: [{ file: 'PTDirectBridge.swift', upstreamPath: 'native/PTDirectBridge.swift', sha256: hash }],
    }),
  );
  if (!opts.omitLocal) {
    writeFileSync(join(root, 'native/plugin-src/PTDirectBridge.swift'), opts.localContent ?? content);
  }
  if (opts.extraLocal) {
    writeFileSync(join(root, 'native/plugin-src/Extra.swift'), '// stray\n');
  }
  if (opts.includeUpstream) {
    mkdirSync(join(upstreamRoot, 'apps/protools/protools-direct-plugin/native'), { recursive: true });
    writeFileSync(join(upstreamRoot, 'apps/protools/protools-direct-plugin/native/PTDirectBridge.swift'), opts.upstreamContent ?? content);
  }
  return { base, root, upstreamRoot };
}

test('verifyPluginSrcSync unit cases: matched, drifted, extra/missing local, absent upstream, invalid explicit env', () => {
  // 1. Matched upstream
  const matched = writeSyncFixture({ includeUpstream: true });
  try {
    const res = verifyPluginSrcSync({ root: matched.root, env: {}, home: matched.base });
    assert.deepEqual(res, { localChecked: 1, upstreamChecked: true, upstreamRoot: matched.upstreamRoot });
  } finally { rmSync(matched.base, { recursive: true, force: true }); }

  // 2. Drifted local file
  const localDrift = writeSyncFixture({ includeUpstream: true, localContent: 'edited locally\n' });
  try {
    assert.throws(() => verifyPluginSrcSync({ root: localDrift.root, env: {}, home: localDrift.base }), /Local SHA-256 mismatch/);
  } finally { rmSync(localDrift.base, { recursive: true, force: true }); }

  // 3. Drifted upstream file
  const upstreamDrift = writeSyncFixture({ includeUpstream: true, upstreamContent: 'edited upstream\n' });
  try {
    assert.throws(() => verifyPluginSrcSync({ root: upstreamDrift.root, env: {}, home: upstreamDrift.base }), /Upstream SHA-256 mismatch/);
  } finally { rmSync(upstreamDrift.base, { recursive: true, force: true }); }

  // 4. Extra local file
  const extra = writeSyncFixture({ extraLocal: true });
  try {
    assert.throws(() => verifyPluginSrcSync({ root: extra.root, env: {}, home: extra.base }), /file set mismatch/);
  } finally { rmSync(extra.base, { recursive: true, force: true }); }

  // 5. Missing local file
  const missing = writeSyncFixture({ omitLocal: true });
  try {
    assert.throws(() => verifyPluginSrcSync({ root: missing.root, env: {}, home: missing.base }), /file set mismatch/);
  } finally { rmSync(missing.base, { recursive: true, force: true }); }

  // 6. Absent upstream skips cleanly
  const absent = writeSyncFixture({ includeUpstream: false });
  try {
    const res = verifyPluginSrcSync({ root: absent.root, env: {}, home: absent.base });
    assert.deepEqual(res, { localChecked: 1, upstreamChecked: false, upstreamRoot: null });
  } finally { rmSync(absent.base, { recursive: true, force: true }); }

  // 7. Explicit invalid PT_CONTROL_WORKBENCH_ROOT fails loudly
  const invalidEnv = writeSyncFixture({ includeUpstream: false });
  try {
    assert.throws(
      () => verifyPluginSrcSync({ root: invalidEnv.root, env: { PT_CONTROL_WORKBENCH_ROOT: join(invalidEnv.base, 'does-not-exist') }, home: invalidEnv.base }),
      /PT_CONTROL_WORKBENCH_ROOT/,
    );
  } finally { rmSync(invalidEnv.base, { recursive: true, force: true }); }
});
