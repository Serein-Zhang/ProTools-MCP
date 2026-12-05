import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { getPtslCoverage } from '../src/ptsl/ptsl-coverage.js';
import { commandPolicy } from '../src/policy.js';
import { toolDefinitions } from '../src/server.js';

type Command = { id: number; name: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readTrackedCommands(): Command[] {
  const path = fileURLToPath(new URL('../contract/ptsl-commands-26.11.1.json', import.meta.url));
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  assert.ok(Array.isArray(parsed), 'tracked PTSL commands must be a top-level array');
  return parsed.map((entry: unknown, index: number) => {
    assert.ok(isObject(entry), `command ${index} must be an object`);
    const id = entry.id;
    const name = entry.name;
    assert.ok(typeof id === 'number' && Number.isInteger(id) && id >= 0, `command ${index} needs a non-negative integer id`);
    assert.ok(typeof name === 'string' && name.length > 0, `command ${index} needs a non-empty name`);
    return { id, name };
  });
}

function hasShape(value: unknown): value is { shape: object } {
  if (typeof value !== 'object' || value === null || !('shape' in value)) return false;
  return typeof value.shape === 'object' && value.shape !== null;
}

function hasParser(value: unknown): value is { safeParse(input: unknown): unknown } {
  return typeof value === 'object' && value !== null && 'safeParse' in value && typeof value.safeParse === 'function';
}

function supportsAction(schema: unknown, action: string): boolean {
  if (!hasShape(schema) || !('action' in schema.shape) || !hasParser(schema.shape.action)) return false;
  const parsed = schema.shape.action.safeParse(action);
  return isObject(parsed) && parsed.success === true;
}

test('tracked PTSL 26.11.1 commands have explicit registered coverage and reviewed policy', () => {
  const commands = readTrackedCommands();
  assert.equal(commands.length, 168, 'tracked PTSL 26.11.1 command count changed');
  assert.equal(new Set(commands.map(command => command.name)).size, 168, 'tracked command names must be unique');
  assert.equal(new Set(commands.map(command => command.id)).size, 168, 'tracked command IDs must be unique');

  for (const command of commands) {
    const coverage = getPtslCoverage(command.name, command.id);
    assert.ok(coverage, `${command.name} (id=${command.id}) has no explicit coverage or hard block`);

    const policy = commandPolicy(command.name);
    assert.doesNotMatch(policy.reason, /Unclassified/, `${command.name} has no reviewed policy`);
    if ('blocked' in coverage) {
      assert.equal(policy.permission, 'blocked', `${command.name} is hard-blocked by coverage but not by policy`);
      continue;
    }

    assert.notEqual(policy.permission, 'blocked', `${command.name} has an allowed route despite its blocked policy`);
    assert.notEqual(coverage.tool, 'execute_command', `${command.name} cannot use the generic execute_command route`);
    const definition = toolDefinitions.find(tool => tool.name === coverage.tool);
    assert.ok(definition, `${command.name} maps to unregistered tool ${coverage.tool}`);
    if (coverage.action !== undefined) {
      assert.ok(supportsAction(definition.schema, coverage.action),
        `${command.name} maps to unsupported action ${coverage.tool}/${coverage.action}`);
    }
  }
});
