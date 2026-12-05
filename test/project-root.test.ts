import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { projectRoot } from '../src/project-root.js';

test('projectRoot resolves the repository root from test/ or dist/test/', () => {
  const root = projectRoot(import.meta.url);
  assert.ok(root.length > 0);
  assert.equal(projectRoot(), root);
});

test('projectRoot resolves src/, dist/src/, and nested subdirectories even under a parent named dist', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'protools-root-test-')));
  try {
    const repo = join(base, 'dist', 'repo');
    await mkdir(join(repo, 'src', 'offline'), { recursive: true });
    await mkdir(join(repo, 'dist', 'src', 'offline'), { recursive: true });
    await writeFile(join(repo, 'package.json'), '{"name":"fixture"}\n');

    for (const rel of ['src/ui/ui-bridge.ts', 'src/offline/index.ts', 'dist/src/ui/ui-bridge.js', 'dist/src/offline/index.js']) {
      const targetUrl = pathToFileURL(join(repo, rel));
      assert.equal(projectRoot(targetUrl), repo, rel);
      assert.equal(projectRoot(targetUrl.href), repo, `${rel} (string URL)`);
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('projectRoot throws a descriptive error when no package.json exists in any ancestor directory', () => {
  const missing = pathToFileURL('/__protools_mcp_missing_package_json__/dist/src/index.js');
  assert.throws(() => projectRoot(missing), /Could not locate package\.json above/);
});
