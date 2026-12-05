import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { ZodType } from 'zod';
import { toolDefinitions, USAGE_GUIDE } from '../src/server.js';
import { offlineToolDefinitions } from '../src/offline/index.js';
import { projectRoot } from '../src/project-root.js';
import { EDIT_ACTIONS } from '../src/tools/edit-tools.js';
import { HISTORY_ACTIONS, MEDIA_ACTIONS, SESSION_ACTIONS, workflowCommand } from '../src/tools/workflows.js';
import { trackStates } from '../src/tools/track-state-tools.js';
import { editModeOptionNames, editorSettingNames, sessionSettingNames, transportModeNames } from '../src/tools/settings-tools.js';
import { loadUiCatalog, uiAdjustControls } from '../src/ui/ui-tools.js';
import { permissionNames } from '../src/config.js';
import { defaultCatalogPath, PtslCatalog } from '../src/catalog.js';

// The skill is what an agent reads before it calls these tools. These checks keep it from drifting:
// a tool, action or UI command that is added, renamed or removed must show up in the skill too.

const root = projectRoot(import.meta.url);
const skillDir = join(root, 'skills/protools-control');
const read = (file: string): string => readFileSync(join(skillDir, file), 'utf8');
const schemas = new Map<string, ZodType>([
  ...toolDefinitions.map(tool => [tool.name, tool.schema] as [string, ZodType]),
  ...offlineToolDefinitions.map(tool => [tool.name, tool.schema] as [string, ZodType]),
]);
const toolNames = new Set([...schemas.keys(), 'get_server_status', 'set_security_level']);
const backticked = (text: string): Set<string> => new Set([...text.matchAll(/`([^`\n]+)`/g)].map(match => match[1]!));

function markdownFiles(dir: string, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? markdownFiles(join(dir, entry.name), `${prefix}${entry.name}/`)
    : entry.name.endsWith('.md') ? [`${prefix}${entry.name}`] : []);
}

/** GitHub heading anchors: lower case, punctuation dropped, spaces to hyphens. */
function anchors(markdown: string): Set<string> {
  const seen = new Map<string, number>(), result = new Set<string>();
  for (const line of markdown.replace(/```[\s\S]*?```/g, '').split('\n')) {
    const heading = /^#{1,6}\s+(.*)$/.exec(line)?.[1];
    if (heading === undefined) continue;
    const slug = heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    result.add(count ? `${slug}-${count}` : slug);
  }
  return result;
}

test('skill manifest matches what the server advertises', () => {
  const manifest = read('SKILL.md');
  const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(manifest)?.[1] ?? '';
  assert.equal(/^name:\s*(.+)$/m.exec(frontmatter)?.[1]?.trim(), USAGE_GUIDE.skill);
  const description = /^description:\s*"(.*)"$/m.exec(frontmatter)?.[1] ?? '';
  assert.ok(description.length > 80 && description.length <= 1024, `description length ${description.length}`);
  assert.ok(existsSync(join(root, USAGE_GUIDE.file)));
  assert.equal(resolve(root, USAGE_GUIDE.file), join(skillDir, 'SKILL.md'));
  assert.ok(manifest.split('\n').length <= 500, 'SKILL.md stays short; details belong in references/');
  assert.match(read('agents/openai.yaml'), new RegExp(`\\$${USAGE_GUIDE.skill}\\b`));
});

test('every tool has an entry in the skill tool reference, and no entry names a missing tool', () => {
  const reference = read('references/tools.md');
  const mentioned = backticked(reference);
  const undocumented = [...toolNames].filter(name => !mentioned.has(name));
  assert.deepEqual(undocumented, [], 'tools missing from references/tools.md');
  const headed = [...reference.matchAll(/^###\s+(.*)$/gm)].flatMap(match => [...backticked(match[1]!)]);
  assert.deepEqual(headed.filter(name => !toolNames.has(name)), [], 'tool headings without a matching tool');
  assert.match(reference, new RegExp(`^${toolNames.size} 个工具`, 'm'));
  assert.match(read('SKILL.md'), new RegExp(`${toolNames.size} 个工具`));
});

test('actions, states, settings and permissions named by the tools are documented', () => {
  const mentioned = backticked(read('references/tools.md'));
  const required = [
    ...Object.keys(EDIT_ACTIONS), ...Object.keys(SESSION_ACTIONS), ...Object.keys(MEDIA_ACTIONS), ...Object.keys(HISTORY_ACTIONS),
    ...Object.keys(trackStates), ...editorSettingNames, ...sessionSettingNames, ...transportModeNames, ...editModeOptionNames,
    ...uiAdjustControls, ...permissionNames,
  ];
  assert.deepEqual(required.filter(name => !mentioned.has(name)), []);
});

test('recipe calls parse, satisfy the tool schemas and, with a local catalog, the native request schemas', t => {
  const recipes = read('references/recipes.md');
  const calls = [...recipes.matchAll(/<!-- call:([a-z_]+) -->\n```json\n([\s\S]*?)\n```/g)];
  assert.ok(calls.length >= 25, `expected the recipe calls to be found, got ${calls.length}`);
  assert.equal(calls.length, [...recipes.matchAll(/<!-- call:/g)].length, 'every call marker is followed by a json block');
  const catalog = existsSync(defaultCatalogPath()) ? PtslCatalog.load() : undefined;
  if (!catalog) t.diagnostic('No local PTSL catalog: native params were not checked.');
  for (const [, name, body] of calls) {
    const schema = schemas.get(name!);
    assert.ok(schema, `recipe calls unknown tool ${name}`);
    let args: Record<string, unknown>;
    try { args = JSON.parse(body!) as Record<string, unknown>; }
    catch (error) { assert.fail(`${name}: invalid JSON in recipe: ${String(error)}`); }
    const parsed = schema.safeParse(args);
    assert.ok(parsed.success, `${name}: ${parsed.success ? '' : JSON.stringify(parsed.error.issues)}`);
    if (!catalog) continue;
    if (['session_command', 'media_command', 'history_command'].includes(name!)) {
      const command = workflowCommand(name!, args.action);
      assert.doesNotThrow(() => catalog.validateRequest(command, name === 'history_command' ? { levels: args.levels ?? 1 } : args.params ?? {}), `${name} ${String(args.action)}`);
    } else if (name === 'execute_command') {
      assert.doesNotThrow(() => catalog.validateRequest(String(args.command), args.params ?? {}), `execute_command ${String(args.command)}`);
    } else if (name === 'describe_command') {
      assert.doesNotThrow(() => catalog.getCommand(String(args.command)));
    }
  }
});

test('UI command list in the skill matches the command catalog', () => {
  const catalog = loadUiCatalog(join(root, 'native/ui-bridge/commands.json'));
  const ids = new Set(catalog.map(command => command.id)), categories = new Set(catalog.map(command => command.category));
  const section = /\n## 界面命令清单\n([\s\S]*?)\n## /.exec(read('references/ui-and-limits.md'))?.[1];
  assert.ok(section, 'UI command section not found');
  const listed = [...backticked(section)].filter(token => /^[a-z][a-z0-9_]*$/.test(token));
  assert.deepEqual([...ids].filter(id => !listed.includes(id)), [], 'UI commands missing from the skill');
  const known = new Set<string>([...ids, ...categories, ...toolNames, ...permissionNames]);
  assert.deepEqual(listed.filter(token => !known.has(token)), [], 'skill lists UI commands that do not exist');
  for (const category of categories) assert.match(section, new RegExp(`\\*\\*${category}[（*]`), `category ${category}`);
});

test('links between skill files resolve, including heading anchors', () => {
  for (const file of markdownFiles(skillDir)) {
    const text = read(file).replace(/```[\s\S]*?```/g, '');
    for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:\/\//.test(target!)) continue;
      const [path, anchor] = target!.split('#');
      const targetFile = path ? resolve(dirname(join(skillDir, file)), path) : join(skillDir, file);
      assert.ok(existsSync(targetFile), `${file}: link to missing file ${target}`);
      assert.ok(targetFile.startsWith(skillDir), `${file}: link leaves the skill folder (${target}); an installed copy would not have it`);
      if (anchor) assert.ok(anchors(readFileSync(targetFile, 'utf8')).has(decodeURIComponent(anchor)), `${file}: missing anchor ${target}`);
    }
  }
});

test('install-skill copies the skill into a skills folder and verifies it', async () => {
  const run = promisify(execFile), script = join(root, 'scripts/install-skill.mjs');
  const dest = mkdtempSync(join(tmpdir(), 'pt-skill-'));
  try {
    await assert.rejects(run(process.execPath, [script, '--dest', dest, '--check']), 'a missing copy is reported');
    const installed = await run(process.execPath, [script, '--dest', dest]);
    assert.match(installed.stdout, /已安装到/);
    assert.ok(existsSync(join(dest, USAGE_GUIDE.skill, 'references/recipes.md')));
    assert.match((await run(process.execPath, [script, '--dest', dest, '--check'])).stdout, /与仓库一致/);
  } finally { rmSync(dest, { recursive: true, force: true }); }
});

test('every "实测" label in the skill cites a section of docs/validation.md (single source of evidence)', () => {
  const headings = new Set([...readFileSync(join(root, 'docs/validation.md'), 'utf8').matchAll(/^##+ (.+)$/gm)].map(match => match[1]!.trim()));
  const problems: string[] = [];
  for (const file of markdownFiles(skillDir)) {
    const text = read(file);
    for (const match of text.matchAll(/\*\*[^*\n]*实测[^*\n]*\*\*/g)) {
      const rest = text.slice(match.index! + match[0].length);
      if (rest.startsWith('：')) continue; // the label's own definition
      let cursor = rest; const cited: string[] = [];
      for (let next = /^〔验证：([^〕]+)〕/.exec(cursor); next; next = /^〔验证：([^〕]+)〕/.exec(cursor)) { cited.push(next[1]!); cursor = cursor.slice(next[0].length); }
      const line = text.slice(0, match.index).split('\n').length;
      if (!cited.length) problems.push(`${file}:${line} "${match[0]}" has no 〔验证：…〕 citation`);
      for (const section of cited) if (!headings.has(section)) problems.push(`${file}:${line} cites a missing validation.md section: ${section}`);
    }
  }
  assert.deepEqual(problems, []);
});
