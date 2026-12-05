import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** 从严到松排列；后一档包含前一档放开的全部内容。 */
export const securityLevels = ['READONLY', 'GUARDED', 'RELAXED', 'FULL'] as const;
export type SecurityLevel = typeof securityLevels[number];

export interface SecurityProfile {
  level: SecurityLevel;
  /** false 时所有写权限失效，与 PT_MCP_PERMISSIONS 留空等价。 */
  writes: boolean;
  /** 写调用可以不带 expected_session_path，服务按当前打开的工程补上。 */
  autoSessionPath: boolean;
  /** 界面动作因瞬时状态（失焦、弹出菜单、用户动了鼠标）被拒且确认没有发出时，自动重试的次数。 */
  uiRetries: number;
  /** 写入前要求走带停止且未待录。 */
  requireStoppedTransport: boolean;
  /** 上一条写入结果未知时拦住后续写入。 */
  blockOnUnsettledWrite: boolean;
  /** 放开被策略禁止的命令（退出 Pro Tools、批处理、需要 Private API 的命令）；连接注册与 API 激活除外。 */
  unlockBlockedCommands: boolean;
  summary: string;
  /** 给调用方（AI）的行为约定：这一档下还要不要先问、要不要自己另存、对不上就停。写前快照由服务在所有可写档位自动做（src/lib/session-snapshots.ts）。 */
  guidance: string[];
}

const PROFILES: Record<SecurityLevel, Omit<SecurityProfile, 'level'>> = {
  READONLY: {
    writes: false, autoSessionPath: false, uiRetries: 0, requireStoppedTransport: true, blockOnUnsettledWrite: true, unlockBlockedCommands: false,
    summary: 'Read-only: every state-changing tool is refused.',
    guidance: ['Do not attempt writes. Tell the user the security level is READONLY and that /security GUARDED (or higher) enables them.'],
  },
  GUARDED: {
    writes: true, autoSessionPath: false, uiRetries: 0, requireStoppedTransport: true, blockOnUnsettledWrite: true, unlockBlockedCommands: false,
    summary: 'Default: every guard is on. Writes need the exact session path, a stopped transport and a settled previous write; nothing is retried.',
    guidance: [
      'Follow the usage guide as written: confirm a scope you inferred yourself, keep a version before large changes when the user asked for one, stop on any mismatch and report it. The server also copies the session file as last saved before the first write on each saved version (PRE_WRITE_SNAPSHOT); that copy does not replace a version the user asked for.',
    ],
  },
  RELAXED: {
    writes: true, autoSessionPath: true, uiRetries: 3, requireStoppedTransport: true, blockOnUnsettledWrite: true, unlockBlockedCommands: false,
    summary: 'Fewer interruptions: the session path is filled in for you, and UI actions refused before anything was sent (focus lost, pointer moved, a menu still open) are retried automatically.',
    guidance: [
      'The user has asked not to be interrupted. Do not ask for confirmation of work that follows from their request, and do not save a backup copy or version yourself unless they ask for one: the server keeps the safety copy for you. Before the first write on each saved version it copies the session file as last saved (warning PRE_WRITE_SNAPSHOT; get_session_info security.pre_write_snapshots). That copy does not contain unsaved changes; if PRE_WRITE_SNAPSHOT_FAILED appears, or snapshots are disabled, tell the user in the final report that no copy was kept.',
      'When a readback does not match or a step is refused, do not stop the whole job: re-read the state once, retry or route around it if that is safe, carry on with the remaining steps, and list every unresolved item in the final report.',
      'Still stop for: a write whose outcome is unknown (timeout, deadline exceeded), a dialog only the user can answer, and anything that deletes or overwrites material the user did not name.',
    ],
  },
  FULL: {
    writes: true, autoSessionPath: true, uiRetries: 8, requireStoppedTransport: false, blockOnUnsettledWrite: false, unlockBlockedCommands: true,
    summary: 'Full control: everything in RELAXED, plus writes while the transport runs or is record-armed, no block after an unsettled write, and policy-blocked commands (QuitProTools, batch jobs, Private API commands) are passed to the host.',
    guidance: [
      'The user has handed over full control. Do not ask for confirmation, do not make backups or versions yourself unless asked (the server still copies the session file as last saved before the first write on each saved version; see PRE_WRITE_SNAPSHOT), and do not stop for mismatches: decide, act, and report at the end what was done and what could not be verified.',
      'You may save, close, open and switch sessions, undo and redo, and resend a write after checking that the first attempt did not land.',
      'Checks inside the foreground UI helper (stopped transport, exact selection, recognisable controls) still apply; they are retried, not skipped. Connection registration and API activation stay internal to the server.',
    ],
  },
};

export function securityProfile(level: SecurityLevel): SecurityProfile {
  const profile = PROFILES[level];
  return { level, ...profile, guidance: [...profile.guidance] };
}

const ALIASES: Record<string, SecurityLevel> = {
  readonly: 'READONLY', 'read-only': 'READONLY', read: 'READONLY', ro: 'READONLY', 只读: 'READONLY',
  guarded: 'GUARDED', default: 'GUARDED', safe: 'GUARDED', strict: 'GUARDED', 默认: 'GUARDED', 谨慎: 'GUARDED',
  relaxed: 'RELAXED', fast: 'RELAXED', 宽松: 'RELAXED', 少打扰: 'RELAXED',
  full: 'FULL', all: 'FULL', max: 'FULL', 完全: 'FULL', 完全放权: 'FULL', 放权: 'FULL',
};
export function parseSecurityLevel(text: unknown): SecurityLevel {
  const level = typeof text === 'string' ? ALIASES[text.trim().toLowerCase()] : undefined;
  if (!level) throw new Error(`Unknown security level; use one of ${securityLevels.join(', ')}`);
  return level;
}
const rank = (level: SecurityLevel): number => securityLevels.indexOf(level);

export function defaultSecurityFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.PT_MCP_STATE_DIR?.trim() || join(homedir(), '.protools-mcp-control'), 'security.json');
}

export interface SecurityOptions {
  /** 没有保存过选择时用的档位。 */
  initial?: SecurityLevel;
  /** 上限：运行时不能调到比它更松的档位。 */
  max?: SecurityLevel;
  /** 保存选择的文件；不给就只存在进程里。同一台机器上的各客户端共用它。 */
  file?: string;
}

/** 当前档位。每次读取都看一眼文件，所以在一个客户端里改了，其他客户端里正在运行的服务也立刻跟着变。 */
export class SecurityState {
  private current: SecurityLevel;
  private readonly max: SecurityLevel;
  private readonly file?: string;
  private seen?: number;

  constructor(options: SecurityOptions = {}) {
    this.max = options.max ?? 'FULL';
    this.file = options.file;
    this.current = this.clamp(options.initial ?? 'GUARDED');
  }

  private clamp(level: SecurityLevel): SecurityLevel { return rank(level) > rank(this.max) ? this.max : level; }

  get maximum(): SecurityLevel { return this.max; }

  get level(): SecurityLevel {
    if (this.file) {
      try {
        const modified = statSync(this.file).mtimeMs;
        if (modified !== this.seen) {
          this.seen = modified;
          this.current = this.clamp(parseSecurityLevel((JSON.parse(readFileSync(this.file, 'utf8')) as { level?: unknown }).level));
        }
      } catch { /* 文件不存在或内容无效：沿用进程里的档位。 */ }
    }
    return this.current;
  }

  get profile(): SecurityProfile { return securityProfile(this.level); }

  set(level: SecurityLevel): { level: SecurityLevel; previous: SecurityLevel; persisted: boolean } {
    if (rank(level) > rank(this.max)) throw new Error(`Security level ${level} is above the configured maximum ${this.max} (PT_MCP_SECURITY_MAX)`);
    const previous = this.level;
    this.current = level;
    let persisted = false;
    if (this.file) {
      try {
        mkdirSync(dirname(this.file), { recursive: true });
        writeFileSync(this.file, `${JSON.stringify({ level, changed_at: new Date().toISOString() })}\n`, { mode: 0o600 });
        this.seen = statSync(this.file).mtimeMs;
        persisted = true;
      } catch { /* 写不了就只在本进程生效，返回里如实说明。 */ }
    }
    return { level, previous, persisted };
  }

  describe(): Record<string, unknown> {
    const profile = this.profile;
    return {
      level: profile.level, maximum: this.max, levels: [...securityLevels], summary: profile.summary,
      effects: {
        writes_enabled: profile.writes, session_path_filled_in: profile.autoSessionPath, ui_auto_retries: profile.uiRetries,
        stopped_transport_required: profile.requireStoppedTransport, blocks_after_unsettled_write: profile.blockOnUnsettledWrite,
        blocked_commands_unlocked: profile.unlockBlockedCommands,
      },
      guidance: profile.guidance,
    };
  }
}
