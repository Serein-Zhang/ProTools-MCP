import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { projectRoot } from './project-root.js';

type Row = Record<string, unknown>;
/** One JSON object per line in each direction; see native/ui-bridge/README.md for the operations. */
export interface UiGateway {
  request(op: string, fields?: Row, timeoutMs?: number): Promise<Row>;
  close(): void;
}
export interface UiBridgeLocation { binary: string; launcher: string | null }

const executable = (path: string): boolean => { try { accessSync(path, constants.X_OK); return true; } catch { return false; } };
const mutations = new Set(['invoke', 'adjust', 'requestPermission', 'fader', 'ramp', 'switch', 'bank', 'vpot']);

/**
 * Find the Accessibility helper. PT_MCP_UI_BRIDGE overrides the default build output.
 * The launcher gives the helper its own privacy identity, so the Accessibility grant
 * belongs to the helper rather than to whichever client started this server.
 */
export function locateUiBridge(env: NodeJS.ProcessEnv = process.env): UiBridgeLocation | null {
  const root = projectRoot(import.meta.url);
  for (const [key, value] of [['PT_MCP_UI_BRIDGE', env.PT_MCP_UI_BRIDGE], ['PT_MCP_UI_LAUNCHER', env.PT_MCP_UI_LAUNCHER]] as const) {
    if (value && !isAbsolute(value)) throw new Error(`${key} must be an absolute path`);
  }
  const binary = env.PT_MCP_UI_BRIDGE || resolve(root, 'native/build/PTUIBridge.app/Contents/MacOS/PTUIBridge');
  if (!executable(binary)) return null;
  const launcher = env.PT_MCP_UI_LAUNCHER || resolve(root, 'native/build/self-responsible');
  return { binary, launcher: executable(launcher) ? launcher : null };
}

/**
 * 服务启动时让界面桥申请一次缺少的权限（辅助功能，macOS 27 上叫「System & App Protection Override」；
 * 以及完全磁盘访问）。界面桥自己判断缺什么，并且每个构建只自动打扰一次。
 * 不等待、不记录输出（结果里有本机路径）；失败不影响服务。PT_MCP_REQUEST_PERMISSIONS=0 关闭。
 */
export function requestUiPermissionsOnStartup(location: UiBridgeLocation, env: NodeJS.ProcessEnv = process.env): void {
  if (env.PT_MCP_REQUEST_PERMISSIONS === '0' || env.PT_MCP_REQUEST_PERMISSIONS === 'false') return;
  const { binary, launcher } = location;
  try {
    const child = spawn(launcher ?? binary, launcher ? [binary, '--request-permissions'] : ['--request-permissions'], { stdio: 'ignore', cwd: dirname(binary), shell: false });
    child.on('error', () => {});
    child.unref();
  } catch { /* 申请权限只是提示，起不来也不影响服务 */ }
}

/** Long-lived helper process. A crash or exit rejects every waiting request; nothing is replayed. */
export class UiBridge implements UiGateway {
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<string, { resolve: (value: Row) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private counter = 0;
  private buffer = '';
  constructor(private readonly location: UiBridgeLocation) {}

  private start(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    const { binary, launcher } = this.location;
    const child = spawn(launcher ?? binary, launcher ? [binary] : [], { stdio: ['pipe', 'pipe', 'pipe'], cwd: dirname(binary), shell: false });
    this.child = child; this.buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (data: string) => {
      if (this.child !== child) return;
      this.buffer += data;
      if (this.buffer.length > 8 * 1024 * 1024) { child.kill(); return; }
      for (let end = this.buffer.indexOf('\n'); end >= 0; end = this.buffer.indexOf('\n')) {
        const line = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1);
        let message: unknown;
        try { message = JSON.parse(line); } catch { continue; }
        if (message === null || typeof message !== 'object' || Array.isArray(message)) continue;
        const id = (message as Row).id;
        const waiting = typeof id === 'string' || typeof id === 'number' ? this.pending.get(String(id)) : undefined;
        if (waiting) { clearTimeout(waiting.timer); this.pending.delete(String(id)); waiting.resolve(message as Row); }
      }
    });
    // Helper diagnostics can contain session and track names; they are not logged.
    child.stderr.on('data', () => {});
    child.on('error', () => this.failed(child));
    child.on('close', () => this.failed(child));
    child.stdin.on('error', () => {});
    return child;
  }

  private failed(child: ChildProcessWithoutNullStreams): void {
    if (this.child !== child) return;
    this.child = null; this.buffer = '';
    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(new Error('The native helper stopped before answering; the outcome of a pending action is unknown'));
    }
    this.pending.clear();
  }

  request(op: string, fields: Row = {}, timeoutMs = 5000): Promise<Row> {
    const child = this.start(), id = String(++this.counter);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(mutations.has(op) ? 'The native helper did not answer in time; the action may have been performed. Inspect Pro Tools before sending anything else.' : 'The native helper did not answer in time'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ id, op, ...fields }) + '\n', error => {
        if (!error) return;
        clearTimeout(timer); this.pending.delete(id); reject(new Error('The native helper is not accepting requests'));
      });
    });
  }

  close(): void {
    const child = this.child;
    if (!child) return;
    this.failed(child);
    child.kill();
  }
}
