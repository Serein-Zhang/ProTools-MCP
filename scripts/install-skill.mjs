#!/usr/bin/env node
// Copies skills/protools-control into an AI client's skills folder, so the client can load it.
// It only writes inside <skills folder>/protools-control and never touches other skills.
// For Claude Code it also installs the /security slash command (commands/security.md) next to the skills folder.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const NAME = 'protools-control';
const source = fileURLToPath(new URL(`../skills/${NAME}`, import.meta.url));
const home = homedir();
/** Where each client reads user-level skills. */
const CLIENTS = {
  codex: join(process.env.CODEX_HOME || join(home, '.codex'), 'skills'),
  claude: join(process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'skills'),
  agents: join(home, '.agents', 'skills'),
  antigravity: join(home, '.gemini', 'config', 'skills'),
  omp: join(home, '.omp', 'agent', 'skills'),
};

const USAGE = `用法：node scripts/install-skill.mjs --client <名字>[,<名字>…] [--check] [--dry-run] [--force]
      node scripts/install-skill.mjs --dest <技能目录的绝对路径>

  --client   ${Object.keys(CLIENTS).join(' | ')} | all
  --dest     直接指定某个客户端的 skills 目录（会在里面建 ${NAME}/）
  --check    只比较已安装的副本和仓库里的是否一致，不写入
  --dry-run  只打印会做什么
  --force    目标目录里已有同名但不是本 Skill 的内容时也覆盖

各客户端的目录：
${Object.entries(CLIENTS).map(([name, dir]) => `  ${name.padEnd(12)} ${dir}`).join('\n')}`;

function parse(argv) {
  const options = { clients: [], dests: [], check: false, dryRun: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') options.check = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--help' || arg === '-h') { console.log(USAGE); process.exit(0); }
    else if (arg === '--client' || arg === '--dest') {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} 后面要跟一个值`);
      if (arg === '--dest') options.dests.push(value);
      else options.clients.push(...value.split(',').map(name => name.trim()).filter(Boolean));
    } else throw new Error(`不认识的参数：${arg}`);
  }
  return options;
}

/** Relative paths of every file under dir, sorted; macOS metadata files are ignored. */
function files(dir) {
  const found = [];
  const walk = current => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.DS_Store') continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) found.push(relative(dir, full));
    }
  };
  walk(dir);
  return found.sort();
}

function differences(target) {
  if (!existsSync(target)) return ['未安装'];
  const ours = files(source), theirs = files(target);
  const problems = [];
  for (const file of ours) {
    if (!theirs.includes(file)) problems.push(`缺少 ${file}`);
    else if (!readFileSync(join(source, file)).equals(readFileSync(join(target, file)))) problems.push(`内容不同 ${file}`);
  }
  for (const file of theirs) if (!ours.includes(file)) problems.push(`多出 ${file}`);
  return problems;
}

/** True when target is absent, empty, or already holds this skill. */
function ours(target) {
  if (!existsSync(target)) return true;
  if (!statSync(target).isDirectory()) return false;
  if (readdirSync(target).filter(name => name !== '.DS_Store').length === 0) return true;
  const manifest = join(target, 'SKILL.md');
  return existsSync(manifest) && new RegExp(`^name:\\s*${NAME}\\s*$`, 'm').test(readFileSync(manifest, 'utf8'));
}

let options;
try { options = parse(process.argv.slice(2)); }
catch (error) { console.error(`${error.message}\n\n${USAGE}`); process.exit(2); }

const targets = [];
for (const name of options.clients.includes('all') ? Object.keys(CLIENTS) : options.clients) {
  if (!Object.hasOwn(CLIENTS, name)) { console.error(`不认识的客户端：${name}\n\n${USAGE}`); process.exit(2); }
  targets.push({ label: name, skills: CLIENTS[name] });
}
for (const dest of options.dests) {
  if (resolve(dest) !== dest) { console.error(`--dest 要用绝对路径：${dest}`); process.exit(2); }
  targets.push({ label: dest, skills: dest });
}
if (!targets.length) { console.log(USAGE); process.exit(2); }
if (!existsSync(join(source, 'SKILL.md'))) { console.error(`找不到 ${join(source, 'SKILL.md')}`); process.exit(1); }

/** Claude Code reads user slash commands from <config>/commands; the file is only replaced when it is ours. */
const COMMAND = { name: 'security.md', source: fileURLToPath(new URL('../commands/security.md', import.meta.url)), marker: 'protools-mcp-control: security command' };
function installCommand(label, skills) {
  if (label !== 'claude' || !existsSync(COMMAND.source)) return true;
  const target = join(dirname(skills), 'commands', COMMAND.name);
  const wanted = readFileSync(COMMAND.source);
  const present = existsSync(target) ? readFileSync(target) : undefined;
  if (options.check) {
    console.log(present?.equals(wanted) ? `${label}: ${target} 与仓库一致` : `${label}: ${target} ${present ? '与仓库不一致' : '未安装'}`);
    return Boolean(present?.equals(wanted));
  }
  if (present && !present.includes(COMMAND.marker) && !options.force) {
    console.error(`${label}: ${target} 已存在，而且不是本项目的 /security 命令。没有改动；确认要覆盖请加 --force。`);
    return false;
  }
  if (options.dryRun) { console.log(`${label}: 会把 ${COMMAND.source} 复制到 ${target}`); return true; }
  mkdirSync(dirname(target), { recursive: true });
  cpSync(COMMAND.source, target);
  console.log(`${label}: 已安装 /security 命令到 ${target}。`);
  return true;
}

let failed = false;
for (const { label, skills } of targets) {
  const target = join(skills, NAME);
  if (options.check) {
    const problems = differences(target);
    console.log(problems.length ? `${label}: ${target} 与仓库不一致\n  - ${problems.join('\n  - ')}` : `${label}: ${target} 与仓库一致`);
    if (problems.length) failed = true;
    if (!installCommand(label, skills)) failed = true;
    continue;
  }
  // "all" skips clients that are not installed on this machine; a named client is created on request.
  if (options.clients.includes('all') && !options.dests.includes(skills) && !existsSync(dirname(skills))) {
    console.log(`${label}: 跳过，没有找到 ${dirname(skills)}`);
    continue;
  }
  if (!ours(target) && !options.force) {
    console.error(`${label}: ${target} 已存在，而且不是 ${NAME}。没有改动；确认要覆盖请加 --force。`);
    failed = true;
    continue;
  }
  if (options.dryRun) { console.log(`${label}: 会把 ${source} 复制到 ${target}`); installCommand(label, skills); continue; }
  mkdirSync(skills, { recursive: true });
  rmSync(target, { recursive: true, force: true });
  cpSync(source, target, { recursive: true, filter: file => !file.endsWith('.DS_Store') });
  const problems = differences(target);
  if (problems.length) { console.error(`${label}: 复制后核对不一致\n  - ${problems.join('\n  - ')}`); failed = true; }
  else console.log(`${label}: 已安装到 ${target}（${files(target).length} 个文件）。重启这个客户端或新开会话后生效。`);
  if (!installCommand(label, skills)) failed = true;
}
process.exit(failed ? 1 : 0);
