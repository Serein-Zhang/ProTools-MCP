import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { projectRoot } from '../src/project-root.js';
import { getPtslCoverage } from '../src/ptsl/ptsl-coverage.js';

type Command = { id: number; name: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readCommandArray(value: unknown, label: string): Command[] {
  if (!Array.isArray(value)) throw new Error(`${label} 必须是命令数组`);
  return value.map((entry, index) => {
    const id = isObject(entry) ? entry.id : undefined;
    const name = isObject(entry) ? entry.name : undefined;
    if (typeof id !== 'number' || !Number.isInteger(id) || id < 0 ||
      typeof name !== 'string' || name.length === 0) {
      throw new Error(`${label}[${index}] 必须包含非负整数 id 和非空 name`);
    }
    return { id, name };
  });
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

function descriptorPath(args: string[], root: string): string {
  const values = args[0] === '--' ? args.slice(1) : args;
  let explicit: string | undefined;
  if (values[0] === '--catalog') {
    if (values.length !== 2 || !values[1]) throw new Error('用法：npm run ptsl:coverage [-- <描述符路径>] 或 --catalog <描述符路径>');
    explicit = values[1];
  } else if (values.length === 1 && values[0]) {
    explicit = values[0];
  } else if (values.length !== 0) {
    throw new Error('用法：npm run ptsl:coverage [-- <描述符路径>] 或 --catalog <描述符路径>');
  }
  const environmentPath = process.env.PTSL_CATALOG_PATH?.trim();
  const selected = explicit ?? (environmentPath || resolve(root, '.local/ptsl-descriptor.json'));
  return isAbsolute(selected) ? selected : resolve(process.cwd(), selected);
}

function reportDiff(tracked: Command[], local: Command[]): boolean {
  let failed = false;
  const reportDuplicates = (commands: Command[], label: string, field: 'id' | 'name'): void => {
    const seen = new Set<number | string>();
    for (const command of commands) {
      const value = command[field];
      if (seen.has(value)) {
        console.error(`差异：${label}存在重复 ${field}=${value}`);
        failed = true;
      }
      seen.add(value);
    }
  };
  reportDuplicates(tracked, '跟踪清单', 'id');
  reportDuplicates(tracked, '跟踪清单', 'name');
  reportDuplicates(local, '本地描述符', 'id');
  reportDuplicates(local, '本地描述符', 'name');

  const trackedByName = new Map(tracked.map(command => [command.name, command]));
  const localByName = new Map(local.map(command => [command.name, command]));
  for (const command of tracked) {
    const present = localByName.get(command.name);
    if (!present) {
      console.error(`差异：本地描述符缺少 ${command.name} (tracked id=${command.id})`);
      failed = true;
    } else if (present.id !== command.id) {
      console.error(`差异：${command.name} ID 变化 (tracked=${command.id}, local=${present.id})`);
      failed = true;
    }
  }
  for (const command of local) {
    if (!trackedByName.has(command.name)) {
      console.error(`差异：本地描述符新增 ${command.name} (id=${command.id})`);
      failed = true;
    }
  }
  if (!failed) console.log(`描述符与跟踪清单一致：${tracked.length} 条命令`);
  return failed;
}

function reportCoverage(commands: Command[]): boolean {
  let failed = false;
  for (const command of commands) {
    const coverage = getPtslCoverage(command.name, command.id);
    const prefix = `${command.name} (id=${command.id})`;
    if (!coverage) {
      console.log(`${prefix} → 未覆盖`);
      failed = true;
    } else if ('blocked' in coverage) {
      console.log(`${prefix} → HARD BLOCK: ${coverage.blocked}`);
    } else if (coverage.tool === 'execute_command') {
      console.log(`${prefix} → 未覆盖（不接受 execute_command 通用路线）`);
      failed = true;
    } else {
      const action = coverage.action === undefined ? '' : ` / ${coverage.action}`;
      console.log(`${prefix} → ${coverage.tool}${action}`);
    }
  }
  return failed;
}

function main(): void {
  const root = projectRoot(import.meta.url);
  const trackedPath = resolve(root, 'contract/ptsl-commands-26.11.1.json');
  const localPath = descriptorPath(process.argv.slice(2), root);
  const tracked = readCommandArray(readJson(trackedPath), '跟踪清单');
  const descriptor = readJson(localPath);
  if (!isObject(descriptor)) throw new Error(`本地描述符必须是对象：${localPath}`);
  const local = readCommandArray(descriptor.commands, `本地描述符 ${localPath} 的 commands`);

  console.log(`PTSL 覆盖：${localPath}`);
  const hasDiff = reportDiff(tracked, local);
  const hasUnknownCoverage = reportCoverage(local);
  if (hasDiff || hasUnknownCoverage) process.exitCode = 1;
}

try {
  main();
} catch (error) {
  console.error(`PTSL 覆盖检查失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
