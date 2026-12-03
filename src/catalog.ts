import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { projectRoot } from './project-root.js';
import { isQuitProToolsName, QUIT_PRO_TOOLS_ID } from './policy.js';

type Row = Record<string, unknown>;
export interface CatalogCommand {
  id: number;
  name: string;
  aliases: string[];
  requestType?: string;
  responseType?: string;
  evidence: 'descriptor-only';
}
export interface CatalogField {
  name: string;
  jsonName?: string;
  number: number;
  type: string;
  typeName?: string;
  repeated?: boolean;
  required?: boolean;
  oneof?: string;
}
export interface CatalogMessage { name: string; fields: CatalogField[]; mapEntry?: boolean }
export interface CatalogEnum { name: string; values: { name: string; number: number }[]; allowAlias?: boolean }
export interface CatalogData {
  schemaVersion: 1;
  source: Row;
  package: string;
  commands: CatalogCommand[];
  messages: Record<string, CatalogMessage>;
  enums: Record<string, CatalogEnum>;
  services?: unknown[];
}

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_DEPTH = 32;
const MAX_NODES = 100_000;
function object(value: unknown): value is Row { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function fail(path: string, problem: string): never { throw new Error(`PTSL request ${path}: ${problem}`); }

export function defaultCatalogPath(): string {
  return resolve(projectRoot(import.meta.url), '.local/ptsl-descriptor.json');
}

/** Locally discovered schema, not a claim that a command is authorized or tested. */
export class PtslCatalog {
  readonly source: Row;
  private readonly data: CatalogData;
  private readonly names = new Map<string, CatalogCommand>();

  static load(path = defaultCatalogPath()): PtslCatalog {
    let content: string;
    try { content = readFileSync(path, 'utf8'); } catch {
      throw new Error(`PTSL catalog unavailable at ${path}. Run scripts/discover-ptsl.py with a Python environment containing protobuf.`);
    }
    if (Buffer.byteLength(content) > 16 * 1024 * 1024) throw new Error('PTSL catalog exceeds 16 MiB.');
    return new PtslCatalog(JSON.parse(content));
  }

  constructor(input: unknown) {
    if (!object(input) || input.schemaVersion !== 1 || !Array.isArray(input.commands) ||
        !object(input.messages) || !object(input.enums) || !object(input.source) || typeof input.package !== 'string') {
      throw new Error('Invalid PTSL catalog format.');
    }
    this.data = structuredClone(input) as unknown as CatalogData;
    this.source = structuredClone(this.data.source);
    const ids = new Set<number>();
    for (const command of this.data.commands) {
      if (!object(command) || !Number.isInteger(command.id) || command.id < 0 || command.id > 2_147_483_647 ||
          typeof command.name !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(command.name) ||
          !Array.isArray(command.aliases) || command.evidence !== 'descriptor-only' || ids.has(command.id)) {
        throw new Error('Invalid or duplicate PTSL catalog command.');
      }
      ids.add(command.id);
      for (const name of [command.name, ...command.aliases]) {
        if (typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(name) ||
            (this.names.has(name) && this.names.get(name)!.id !== command.id)) throw new Error('Invalid or duplicate PTSL command alias.');
        if (isQuitProToolsName(name) !== (command.id === QUIT_PRO_TOOLS_ID)) throw new Error('Invalid PTSL catalog QuitProTools name and ID mapping.');
        this.names.set(name, command);
      }
      for (const type of [command.requestType, command.responseType]) {
        if (type !== undefined && !Object.hasOwn(this.data.messages, type)) throw new Error(`Missing PTSL message schema: ${type}`);
      }
    }
    for (const [name, message] of Object.entries(this.data.messages)) {
      if (!object(message) || message.name !== name || !Array.isArray(message.fields)) throw new Error(`Invalid PTSL message: ${name}`);
      const fields = new Set<string>();
      for (const field of message.fields) {
        if (!object(field) || typeof field.name !== 'string' || typeof field.type !== 'string' || fields.has(field.name)) {
          throw new Error(`Invalid PTSL field in ${name}`);
        }
        fields.add(field.name);
        if (field.type === 'message' && (!field.typeName || !Object.hasOwn(this.data.messages, field.typeName))) throw new Error(`Missing PTSL message reference: ${field.typeName}`);
        if (field.type === 'enum' && (!field.typeName || !Object.hasOwn(this.data.enums, field.typeName))) throw new Error(`Missing PTSL enum reference: ${field.typeName}`);
      }
    }
    for (const [name, enumeration] of Object.entries(this.data.enums)) {
      if (!object(enumeration) || enumeration.name !== name || !Array.isArray(enumeration.values) ||
          enumeration.values.some(value => typeof value.name !== 'string' || !Number.isInteger(value.number))) {
        throw new Error(`Invalid PTSL enum: ${name}`);
      }
      if (name === `${this.data.package}.CommandId` && enumeration.values.some(value =>
        isQuitProToolsName(value.name) !== (value.number === QUIT_PRO_TOOLS_ID))) {
        throw new Error('Invalid PTSL catalog QuitProTools name and ID mapping.');
      }
    }
  }

  getCommand(name: string): CatalogCommand {
    const command = this.names.get(name);
    if (!command) throw new Error(`Unknown installed PTSL command: ${name}`);
    return structuredClone(command);
  }

  search(query = '', limit = 25, offset = 0): { total: number; offset: number; limit: number; commands: CatalogCommand[] } {
    if (typeof query !== 'string' || query.length > 256) throw new Error('Catalog query must be at most 256 characters.');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0) throw new Error('Catalog limit must be 1..100 and offset nonnegative.');
    const needle = query.toLowerCase();
    const matches = this.data.commands.filter(command => [command.name, ...command.aliases].some(name => name.toLowerCase().includes(needle)));
    return { total: matches.length, offset, limit, commands: structuredClone(matches.slice(offset, offset + limit)) };
  }

  describe(name: string, options: { depth?: number } = {}): Row {
    const depth = options.depth ?? 0;
    if (!Number.isInteger(depth) || depth < 0 || depth > 2) throw new Error('Descriptor depth must be 0..2.');
    const command = this.getCommand(name);
    const messages: Record<string, unknown> = {};
    const enums: Record<string, unknown> = {};
    const omitted = new Set<string>();
    const visit = (type: string, remaining: number) => {
      if (Object.hasOwn(messages, type)) return;
      if (Object.keys(messages).length >= 16) { omitted.add(type); return; }
      const message = this.data.messages[type]!;
      const fields = message.fields.slice(0, 100);
      messages[type] = { ...structuredClone(message), fields: structuredClone(fields), totalFields: message.fields.length };
      for (const field of fields) {
        if (field.type === 'enum' && field.typeName) {
          const enumeration = this.data.enums[field.typeName]!;
          if (Object.keys(enums).length < 32) enums[field.typeName] = {
            ...structuredClone(enumeration), values: structuredClone(enumeration.values.slice(0, 200)), totalValues: enumeration.values.length,
          }; else omitted.add(field.typeName);
        }
        if (field.type === 'message' && field.typeName) {
          if (remaining > 0) visit(field.typeName, remaining - 1); else omitted.add(field.typeName);
        }
      }
    };
    if (command.requestType) visit(command.requestType, depth);
    if (command.responseType) visit(command.responseType, depth);
    for (const included of Object.keys(messages)) omitted.delete(included);
    return { command, messages, enums, referencedTypesNotExpanded: [...omitted],
      requestSchema: command.requestType ? 'name-matched-descriptor' : 'no-matching-message; only an empty object is accepted',
      evidence: 'Descriptor exposure only. Authorization, availability, semantic requirements, and live results are separate.' };
  }

  describeType(name: string): Row {
    if (Object.hasOwn(this.data.messages, name)) {
      const schema = this.data.messages[name]!;
      return { kind: 'message', schema: { ...structuredClone(schema), fields: structuredClone(schema.fields.slice(0, 100)), totalFields: schema.fields.length } };
    }
    if (Object.hasOwn(this.data.enums, name)) {
      const schema = this.data.enums[name]!;
      return { kind: 'enum', schema: { ...structuredClone(schema), values: structuredClone(schema.values.slice(0, 200)), totalValues: schema.values.length } };
    }
    throw new Error(`Unknown PTSL type: ${name}`);
  }

  validateRequest(name: string, input: unknown): Row {
    const command = this.getCommand(name);
    if (!object(input)) fail('$', 'must be an object.');
    let serialized: string;
    try { serialized = JSON.stringify(input); } catch { fail('$', 'must be finite, acyclic JSON.'); }
    if (Buffer.byteLength(serialized) > MAX_BODY_BYTES) fail('$', 'exceeds 1 MiB.');
    if (!command.requestType) {
      if (Object.keys(input).length) fail('$', 'this command has no matching request schema; only {} is accepted.');
      return {};
    }
    const context = { nodes: 0, seen: new WeakSet<object>() };
    return this.validateMessage(command.requestType, input, '$', 0, context);
  }

  private validateMessage(type: string, value: unknown, path: string, depth: number, context: { nodes: number; seen: WeakSet<object> }): Row {
    if (depth > MAX_DEPTH) fail(path, 'exceeds maximum nesting depth 32.');
    if (++context.nodes > MAX_NODES) fail(path, 'exceeds maximum 100000 values.');
    if (!object(value)) fail(path, `must be a ${type} object.`);
    if (context.seen.has(value)) fail(path, 'cyclic data is not JSON.');
    context.seen.add(value);
    const message = this.data.messages[type]!;
    const result: Row = {};
    const occupiedOneofs = new Set<string>();
    const supplied = new Set<string>();
    for (const [name, item] of Object.entries(value)) {
      const field = message.fields.find(candidate => candidate.name === name || candidate.jsonName === name);
      if (!field) fail(`${path}.${name}`, 'unknown field.');
      if (supplied.has(field.name)) fail(`${path}.${name}`, 'field provided through multiple aliases.');
      supplied.add(field.name);
      if (field.oneof) {
        if (occupiedOneofs.has(field.oneof)) fail(path, `multiple fields in oneof ${field.oneof}.`);
        occupiedOneofs.add(field.oneof);
      }
      const fieldPath = `${path}.${name}`;
      const nested = field.type === 'message' && field.typeName ? this.data.messages[field.typeName] : undefined;
      let normalized: unknown;
      if (nested?.mapEntry) {
        if (!object(item)) fail(fieldPath, 'must be a map object.');
        const key = nested.fields.find(entry => entry.name === 'key');
        const entry = nested.fields.find(entry => entry.name === 'value');
        if (!key || !entry) fail(fieldPath, 'invalid map schema.');
        const map: Row = {};
        for (const [mapKey, mapValue] of Object.entries(item)) {
          this.validateMapKey(key, mapKey, fieldPath);
          Object.defineProperty(map, mapKey, { value: this.validateScalar(entry, mapValue, `${fieldPath}[${mapKey}]`, depth + 1, context), enumerable: true, writable: true, configurable: true });
        }
        normalized = map;
      } else if (field.repeated) {
        if (!Array.isArray(item)) fail(fieldPath, 'must be an array.');
        if (item.length > 10_000) fail(fieldPath, 'exceeds 10000 entries.');
        normalized = Array.from(item, (entry, index) => this.validateScalar(field, entry, `${fieldPath}[${index}]`, depth + 1, context));
      } else normalized = this.validateScalar(field, item, fieldPath, depth + 1, context);
      Object.defineProperty(result, field.name, { value: normalized, enumerable: true, writable: true, configurable: true });
    }
    for (const field of message.fields) if (field.required && !supplied.has(field.name)) fail(path, `missing required field ${field.name}.`);
    context.seen.delete(value);
    return result;
  }

  private validateMapKey(field: CatalogField, key: string, path: string): void {
    if (field.type === 'string') return;
    if (field.type === 'bool') { if (!['true', 'false'].includes(key)) fail(path, 'map key must be true or false.'); return; }
    const value = field.type.endsWith('64') ? key : Number(key);
    if (!/^-?(0|[1-9]\d*)$/.test(key)) fail(path, 'map key must be a decimal integer.');
    this.validateScalar(field, value, path, 0, { nodes: 0, seen: new WeakSet() });
  }

  private validateScalar(field: CatalogField, value: unknown, path: string, depth: number, context: { nodes: number; seen: WeakSet<object> }): unknown {
    if (++context.nodes > MAX_NODES) fail(path, 'exceeds maximum 100000 values.');
    if (field.type === 'message') return this.validateMessage(field.typeName!, value, path, depth, context);
    if (field.type === 'enum') {
      const values = this.data.enums[field.typeName!]!.values;
      if ((typeof value === 'string' && values.some(item => item.name === value)) ||
          (typeof value === 'number' && Number.isInteger(value) && values.some(item => item.number === value))) return value;
      fail(path, `must be a declared ${field.typeName} enum name or number.`);
    }
    if (['int64', 'sint64', 'sfixed64', 'uint64', 'fixed64'].includes(field.type)) {
      // Pro Tools command JSON accepts safe numeric int64 values for several
      // time-arithmetic APIs. Keep decimal strings lossless for callers/hosts
      // that support them; do not silently coerce either representation.
      if (typeof value === 'number') {
        if (!Number.isSafeInteger(value)) fail(path, `${field.type} numeric values must be safe integers; use a decimal string for larger values.`);
      } else if (typeof value !== 'string' || !/^-?(0|[1-9]\d*)$/.test(value)) {
        fail(path, `${field.type} requires a safe integer number or decimal string.`);
      }
      const signed = !['uint64', 'fixed64'].includes(field.type);
      const integer = BigInt(value);
      if (integer < (signed ? -(1n << 63n) : 0n) || integer > (signed ? (1n << 63n) - 1n : (1n << 64n) - 1n)) fail(path, `outside ${field.type} range.`);
      return value;
    }
    if (['int32', 'sint32', 'sfixed32', 'uint32', 'fixed32'].includes(field.type)) {
      const signed = !['uint32', 'fixed32'].includes(field.type);
      if (typeof value !== 'number' || !Number.isInteger(value) || value < (signed ? -2_147_483_648 : 0) || value > (signed ? 2_147_483_647 : 4_294_967_295)) fail(path, `must be an in-range ${field.type} number.`);
      return value;
    }
    if (field.type === 'float' || field.type === 'double') {
      if (typeof value !== 'number' || !Number.isFinite(value) || (field.type === 'float' && !Number.isFinite(Math.fround(value)))) fail(path, `must be a finite ${field.type} number.`);
      return value;
    }
    if (field.type === 'bool') { if (typeof value !== 'boolean') fail(path, 'must be boolean.'); return value; }
    if (field.type === 'string') { if (typeof value !== 'string') fail(path, 'must be a string.'); return value; }
    if (field.type === 'bytes') {
      if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) fail(path, 'must be a base64 string.');
      return value;
    }
    fail(path, `unsupported protobuf field type ${field.type}.`);
  }
}
