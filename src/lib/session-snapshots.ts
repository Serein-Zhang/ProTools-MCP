import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** 写前快照：服务在第一次写入一份“已存盘版本”之前，把磁盘上的 .ptx 复制一份。 */
export interface SnapshotRecord {
  /** 快照文件的绝对路径。 */
  path: string;
  /** 被复制的工程文件。 */
  source: string;
  /** 源文件当时的修改时间（即上次保存的时间）。 */
  source_saved_at: string;
  taken_at: string;
}

export type SnapshotOutcome = { taken: true; snapshot: SnapshotRecord } | { taken: false; snapshot: SnapshotRecord } | { taken: false; error: string };

const MAX_BYTES = 512 * 1024 * 1024;

export function defaultSnapshotDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const flag = env.PT_MCP_SNAPSHOTS?.trim().toLowerCase();
  if (flag && ['0', 'off', 'false', 'no', 'none'].includes(flag)) return undefined;
  return path.join(env.PT_MCP_STATE_DIR?.trim() || path.join(homedir(), '.protools-mcp-control'), 'snapshots');
}

/**
 * 只复制磁盘上已保存的工程文件，所以它保住的是“上次保存时的状态”，不含尚未保存的改动。
 * 同一个已保存版本只复制一次：用户（或 save 命令）再次保存后，下一次写入前会再复制一份。
 * 每个工程保留最近 keep 份，更早的删掉。任何失败都只报告，不拦写入。
 */
export class SessionSnapshots {
  private readonly last = new Map<string, { key: string; record: SnapshotRecord }>();

  constructor(readonly dir: string, private readonly keep = 20, private readonly now: () => Date = () => new Date()) {}

  /** 工程对应的快照子目录：工程名加完整路径的短哈希，同名工程不会互相覆盖。 */
  folderFor(source: string): string {
    const base = path.basename(source, path.extname(source)).replace(/[^\p{L}\p{N}._ -]+/gu, '_').slice(0, 80) || 'session';
    return path.join(this.dir, `${base}-${createHash('sha256').update(source).digest('hex').slice(0, 8)}`);
  }

  take(source: string): SnapshotOutcome {
    try {
      const stat = statSync(source);
      if (!stat.isFile()) return { taken: false, error: 'The session path is not a regular file' };
      if (stat.size > MAX_BYTES) return { taken: false, error: `The session file is larger than ${MAX_BYTES} bytes; no snapshot taken` };
      const key = `${stat.mtimeMs}:${stat.size}`;
      const previous = this.last.get(source);
      if (previous?.key === key) return { taken: false, snapshot: previous.record };
      const folder = this.folderFor(source);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const at = this.now();
      const stamp = at.toISOString().replace(/[:.]/g, '-');
      let target = path.join(folder, `${stamp}${path.extname(source) || '.ptx'}`);
      for (let n = 2; existsQuiet(target); n++) target = path.join(folder, `${stamp}-${n}${path.extname(source) || '.ptx'}`);
      copyFileSync(source, target);
      const record = { path: target, source, source_saved_at: new Date(stat.mtimeMs).toISOString(), taken_at: at.toISOString() };
      this.last.set(source, { key, record });
      this.prune(folder);
      return { taken: true, snapshot: record };
    } catch (error) {
      return { taken: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 最近一次（本进程内）的快照。 */
  latest(source: string): SnapshotRecord | undefined { return this.last.get(source)?.record; }

  private prune(folder: string): void {
    const files = readdirSync(folder).filter(name => name.toLowerCase().endsWith('.ptx')).sort();
    for (const name of files.slice(0, Math.max(0, files.length - this.keep))) {
      try { unlinkSync(path.join(folder, name)); } catch { /* 删不掉就留着，不影响写入。 */ }
    }
  }
}

function existsQuiet(file: string): boolean {
  try { statSync(file); return true; } catch { return false; }
}
