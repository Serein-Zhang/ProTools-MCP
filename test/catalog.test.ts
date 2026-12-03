import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PtslCatalog, type CatalogData, type CatalogField } from '../src/catalog.js';

function field(name: string, type: string, options: Partial<CatalogField> = {}): CatalogField {
  return { name, type, number: 1, ...options };
}

function fixture(): CatalogData {
  return {
    schemaVersion: 1, package: 'example', source: { kind: 'synthetic-test' },
    commands: [
      { id: 0, name: 'ReadExample', aliases: ['CId_ReadExample'], requestType: 'example.Request', responseType: 'example.Response', evidence: 'descriptor-only' },
      { id: 1, name: 'NoBody', aliases: ['CId_NoBody'], evidence: 'descriptor-only' },
      { id: 2, name: 'Recursive', aliases: [], requestType: 'example.Tree', evidence: 'descriptor-only' },
    ],
    messages: {
      'example.Request': { name: 'example.Request', fields: [
        field('sample_count', 'uint64', { jsonName: 'sampleCount' }),
        field('position', 'int64'), field('mode', 'enum', { typeName: 'example.Mode' }),
        field('bounds', 'message', { typeName: 'example.Bounds' }),
        field('names', 'string', { repeated: true }), field('enabled', 'bool'),
        field('gain', 'float'), field('blob', 'bytes'), field('count', 'uint32'),
        field('text', 'string', { oneof: 'target' }), field('index', 'int32', { oneof: 'target' }),
        field('labels', 'message', { typeName: 'example.LabelsEntry', repeated: true }),
      ] },
      'example.Response': { name: 'example.Response', fields: [field('name', 'string')] },
      'example.Bounds': { name: 'example.Bounds', fields: [field('start', 'int32'), field('end', 'int32')] },
      'example.Tree': { name: 'example.Tree', fields: [field('child', 'message', { typeName: 'example.Tree' })] },
      'example.LabelsEntry': { name: 'example.LabelsEntry', mapEntry: true, fields: [field('key', 'string'), field('value', 'int64')] },
    },
    enums: { 'example.Mode': { name: 'example.Mode', allowAlias: true, values: [
      { name: 'Mode_Unknown', number: 0 }, { name: 'Mode_Read', number: 1 }, { name: 'Read', number: 1 },
    ] } },
  };
}

test('catalog searches are bounded and aliases resolve to canonical names', () => {
  const catalog = new PtslCatalog(fixture());
  assert.equal(catalog.getCommand('CId_ReadExample').name, 'ReadExample');
  assert.equal(catalog.search('read', 1).total, 1);
  assert.equal(catalog.search('', 1, 1).commands[0]!.name, 'NoBody');
  assert.throws(() => catalog.search('', 101), /1..100/);
  assert.throws(() => catalog.search('', 10, -1), /nonnegative/);
  assert.throws(() => catalog.getCommand('EnablePrivateThing'), /Unknown installed/);
  const copy = catalog.getCommand('ReadExample');
  copy.id = 999;
  assert.equal(catalog.getCommand('ReadExample').id, 0);
});
test('preserves metadata for the exact pinned Quit mapping', () => {
  const data = fixture();
  data.commands.push({ id: 168, name: 'QuitProTools', aliases: ['CId_QuitProTools'], evidence: 'descriptor-only' });
  const catalog = new PtslCatalog(data);
  const metadata = catalog.getCommand('CId_QuitProTools');
  assert.equal(metadata.id, 168);
  assert.equal(metadata.name, 'QuitProTools');
  assert.deepEqual(metadata.aliases, ['CId_QuitProTools']);
});

test('rejects catalog commands that claim the pinned Quit identity incorrectly', () => {
  const invalidCommands = [
    { id: 168, name: 'HostReadyCheck', aliases: ['CId_HostReadyCheck'] },
    { id: 167, name: 'QuitProTools', aliases: ['CId_QuitProTools'] },
    { id: 3, name: 'OtherCommand', aliases: ['CId_QuitProTools'] },
    { id: 168, name: 'QuitProTools', aliases: ['CId_QuitProTools', 'CId_OtherCommand'] },
  ];
  for (const command of invalidCommands) {
    const data = fixture();
    data.commands.push({ ...command, evidence: 'descriptor-only' });
    assert.throws(() => new PtslCatalog(data), /QuitProTools|Quit/);
  }
});


test('descriptor inspection expands only requested bounded depth', () => {
  const catalog = new PtslCatalog(fixture());
  const shallow = catalog.describe('ReadExample');
  assert.equal(Object.keys(shallow.messages as object).length, 2);
  assert.ok((shallow.referencedTypesNotExpanded as string[]).includes('example.Bounds'));
  const expanded = catalog.describe('ReadExample', { depth: 1 });
  assert.ok(Object.hasOwn(expanded.messages as object, 'example.Bounds'));
  assert.throws(() => catalog.describe('ReadExample', { depth: 3 }), /0..2/);
  assert.match(shallow.evidence as string, /Descriptor exposure only/);
  assert.equal(catalog.describeType('example.Mode').kind, 'enum');
  assert.throws(() => catalog.describeType('unknown'), /Unknown PTSL type/);
});

test('accepts enum aliases, explicit numbers, nested schemas, maps and lossless 64-bit strings', () => {
  const catalog = new PtslCatalog(fixture());
  const body = catalog.validateRequest('ReadExample', {
    sampleCount: '18446744073709551615', position: '-9223372036854775808', mode: 'Read',
    bounds: { start: -2147483648, end: 2147483647 }, names: ['boom', 'lav'], enabled: true,
    count: 4294967295, gain: 0.25, blob: 'aGVsbG8=', labels: { foo: '9999999999999999' },
  });
  assert.equal(body.sample_count, '18446744073709551615');
  assert.equal(body.sampleCount, undefined);
  assert.equal(body.position, '-9223372036854775808');
  assert.equal(catalog.validateRequest('ReadExample', { mode: 1 }).mode, 1);
  assert.deepEqual(catalog.validateRequest('NoBody', {}), {});
});

test('preserves safe numeric int64 time values without coercing decimal strings', () => {
  const catalog = new PtslCatalog(fixture());
  assert.deepEqual(catalog.validateRequest('ReadExample', { sample_count: 1, position: 0 }), { sample_count: 1, position: 0 });
  assert.deepEqual(catalog.validateRequest('ReadExample', { sample_count: Number.MAX_SAFE_INTEGER, position: -Number.MAX_SAFE_INTEGER }),
    { sample_count: Number.MAX_SAFE_INTEGER, position: -Number.MAX_SAFE_INTEGER });
  assert.equal(catalog.validateRequest('ReadExample', { position: '0' }).position, '0');
  for (const body of [{ position: 1.5 }, { position: Number.MAX_SAFE_INTEGER + 1 },
    { position: -Number.MAX_SAFE_INTEGER - 1 }, { position: Infinity }, { sample_count: -1 }]) {
    assert.throws(() => catalog.validateRequest('ReadExample', body));
  }
});

test('rejects unknown fields, duplicate aliases, wrong container types, and missing request schemas', () => {
  const catalog = new PtslCatalog(fixture());
  for (const body of [
    { typo: 1 }, { bounds: { typo: 1 } }, { sample_count: '1', sampleCount: '2' },
    { names: 'boom' }, { names: new Array(1) }, { bounds: [] }, { labels: [] }, { enabled: 1 }, { bounds: null },
  ]) assert.throws(() => catalog.validateRequest('ReadExample', body));
  assert.throws(() => catalog.validateRequest('NoBody', { arbitrary: 1 }), /only \{\}/);
  assert.throws(() => catalog.validateRequest('ReadExample', []), /must be an object/);
});

test('rejects unknown enums, unsafe integer values and nonfinite numbers', () => {
  const catalog = new PtslCatalog(fixture());
  for (const body of [
    { mode: 'ReadMaybe' }, { mode: 999 }, { mode: 1.5 },
    { sample_count: Number.MAX_SAFE_INTEGER + 1 }, { sample_count: '-1' }, { sample_count: '18446744073709551616' },
    { position: '-9223372036854775809' }, { position: '1.5' }, { position: '1e3' },
    { count: 4294967296 }, { count: 0.5 }, { count: -1 },
    { bounds: { start: 2147483648 } }, { gain: Number.NaN }, { gain: Infinity }, { gain: 1e40 },
    { blob: 'not base64!' },
  ]) assert.throws(() => catalog.validateRequest('ReadExample', body));
});

test('enforces oneof and required fields without guessing semantic defaults', () => {
  const data = fixture();
  data.messages['example.Response']!.fields[0]!.required = true;
  data.commands[0]!.requestType = 'example.Response';
  assert.throws(() => new PtslCatalog(data).validateRequest('ReadExample', {}), /missing required/);
  const catalog = new PtslCatalog(fixture());
  assert.throws(() => catalog.validateRequest('ReadExample', { text: 'a', index: 1 }), /multiple fields in oneof/);
  assert.deepEqual(catalog.validateRequest('ReadExample', {}), {}, 'proto3 omitted fields stay omitted');
});

test('bounds total request size, repetition, nesting and cyclic input', () => {
  const catalog = new PtslCatalog(fixture());
  assert.throws(() => catalog.validateRequest('ReadExample', { text: 'x'.repeat(1024 * 1024) }), /1 MiB/);
  assert.throws(() => catalog.validateRequest('ReadExample', { names: new Array(10_001).fill('x') }), /10000 entries/);
  const tree: Record<string, unknown> = {};
  let current = tree;
  for (let i = 0; i < 33; i++) { const child = {}; current.child = child; current = child; }
  assert.throws(() => catalog.validateRequest('Recursive', tree), /nesting depth/);
  const cyclic: Record<string, unknown> = {}; cyclic.child = cyclic;
  assert.throws(() => catalog.validateRequest('Recursive', cyclic), /acyclic JSON/);
});

test('rejects unresolved types and duplicate identities in a catalog', () => {
  const missing = fixture(); delete missing.messages['example.Bounds'];
  assert.throws(() => new PtslCatalog(missing), /Missing PTSL message reference/);
  const duplicate = fixture(); duplicate.commands.push({ ...duplicate.commands[0]! });
  assert.throws(() => new PtslCatalog(duplicate), /duplicate PTSL catalog command/);
  const alias = fixture(); alias.commands[1]!.aliases.push('CId_ReadExample');
  assert.throws(() => new PtslCatalog(alias), /duplicate PTSL command alias/);
});

test('loads a local catalog without invoking Pro Tools', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'protools-mcp-control-catalog-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'catalog.json');
  writeFileSync(path, JSON.stringify(fixture()));
  assert.equal(PtslCatalog.load(path).search().total, 3);
  assert.throws(() => PtslCatalog.load(join(directory, 'missing.json')), /Run scripts\/discover-ptsl.py/);
});
