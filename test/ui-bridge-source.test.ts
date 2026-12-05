import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { projectRoot } from '../src/project-root.js';
import { loadUiCatalog } from '../src/ui/ui-tools.js';

// The UI bridge is built from this repository alone. The ProTools-Deck Stream Deck plugin
// compiles the same Swift files from here and copies commands.json into its own catalog.

const root = projectRoot(import.meta.url);
const bridge = join(root, 'native/ui-bridge');

test('the UI bridge sources and command list are all in this repository', () => {
  for (const file of ['PTDirectBridge.swift', 'WindowVisibility.swift', 'WorkflowCore.swift', 'WorkflowAX.swift', 'ClipGainWorkflow.swift', 'SendWorkflow.swift', 'PluginWorkflow.swift', 'TrackStructureWorkflow.swift', 'AtmosWorkflow.swift', 'README.md', 'commands.json', 'tests/window-visibility/main.swift', 'tests/workflow/main.swift']) {
    assert.ok(existsSync(join(bridge, file)), `native/ui-bridge/${file} is missing`);
  }
  const build = readFileSync(join(root, 'native/build.sh'), 'utf8').split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n');
  assert.match(build, /BRIDGE_SRC="\$ROOT\/ui-bridge"/);
  assert.doesNotMatch(build, /ControlWorkbench|plugin-src|PT_MCP_PLUGIN_/, 'the native build must not reach into another project');
});

test('commands.json is the command list the server loads: unique ids, known categories, labels and descriptions', () => {
  const raw = JSON.parse(readFileSync(join(bridge, 'commands.json'), 'utf8')) as { schemaVersion: number; commands: unknown[] };
  assert.equal(raw.schemaVersion, 1);
  const commands = loadUiCatalog(join(bridge, 'commands.json'));
  assert.equal(commands.length, raw.commands.length);
  assert.equal(new Set(commands.map(command => command.id)).size, commands.length, 'duplicate command id');
  const categories = new Set(['edit', 'markers', 'tracks', 'session', 'window', 'transport', 'mix', 'repair', 'automation']);
  for (const command of commands) {
    assert.match(command.id, /^[a-z][a-z0-9_]*$/);
    assert.ok(categories.has(command.category), `${command.id}: unknown category ${command.category}`);
    assert.ok(command.label && command.description, `${command.id}: label and description are required`);
  }
});
