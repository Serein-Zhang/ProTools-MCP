import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { projectRoot } from '../project-root.js';

type Row = Record<string, unknown>;
/** One JSON object per line in each direction; see native/ui-bridge/README.md for the operations. */
export interface UiGateway {
  request(op: string, fields?: Row, timeoutMs?: number): Promise<Row>;
  requestWorkflow?(fields: Row, timeoutMs?: number): { response: Promise<Row>; settled: Promise<void> };
  close(): void;
}
export interface UiBridgeOptions { automaticPermissionRequest?: boolean }

export function shouldRequestUiPermissionAutomatically(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.PT_MCP_REQUEST_PERMISSIONS;
  return value === undefined || !['0', 'false'].includes(value.trim().toLowerCase());
}

export interface UiBridgeLocation { binary: string; launcher: string | null }

const executable = (path: string): boolean => { try { accessSync(path, constants.X_OK); return true; } catch { return false; } };
const mutations = new Set(['invoke', 'adjust', 'requestPermission', 'workflow', 'fader', 'ramp', 'switch', 'bank', 'vpot']);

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

/** Long-lived helper process. A crash or exit rejects every waiting request; nothing is replayed. */
export class UiBridge implements UiGateway {
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<string, { resolve: (value: Row) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; settle?: () => void }>();
  private counter = 0;
  private buffer = '';
  private automaticPermissionRequestStarted = false;
  constructor(private readonly location: UiBridgeLocation, private readonly options: UiBridgeOptions = {}) {}

  private queueAutomaticPermissionRequest(op: string): void {
    if (!this.options.automaticPermissionRequest || this.automaticPermissionRequestStarted) return;
    this.automaticPermissionRequestStarted = true;
    if (op === 'requestPermission') return;
    try {
      void this.request('requestPermission', { automatic: true }, 6000).catch(() => {});
    } catch {}
  }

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
        if (waiting) { clearTimeout(waiting.timer); this.pending.delete(String(id)); waiting.resolve(message as Row); waiting.settle?.(); }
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
      waiting.settle?.();
    }
    this.pending.clear();
  }

  request(op: string, fields: Row = {}, timeoutMs = 5000): Promise<Row> {
    this.queueAutomaticPermissionRequest(op);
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

  /** A timed-out caller gets an unknown outcome, but ownership remains until the reply or helper exit. */
  requestWorkflow(fields: Row, timeoutMs = 9000): { response: Promise<Row>; settled: Promise<void> } {
    const allowed = new Set(['workflowVersion', 'workflow', 'arguments', 'targetEvidence', 'expectedPid',
      'expectedSessionToken', 'acknowledgeForegroundControl', 'transportState', 'recordArmed', 'transportObservedAt', 'deadline']);
    if (Object.keys(fields).some(key => !allowed.has(key))) throw new Error('Invalid workflow envelope field');
    const id = String(++this.counter);
    const line = JSON.stringify({ id, op: 'workflow', ...fields }) + '\n';
    if (Buffer.byteLength(line, 'utf8') > 16384) throw new Error('Workflow request exceeds the 16384-byte JSONL limit');
    this.queueAutomaticPermissionRequest('workflow');
    const response = Promise.withResolvers<Row>();
    const settled = Promise.withResolvers<void>();
    const child = this.start();
    const timer = setTimeout(() => {
      response.reject(new Error('The workflow timed out; its outcome is unknown and it must not be replayed.'));
    }, timeoutMs);
    this.pending.set(id, { resolve: response.resolve, reject: response.reject, timer, settle: settled.resolve });
    child.stdin.write(line, error => {
      if (error) response.reject(new Error('The workflow delivery is uncertain; inspect Pro Tools before any further action.'));
    });
    return { response: response.promise, settled: settled.promise };
  }

  close(): void {
    const child = this.child;
    if (!child) return;
    this.failed(child);
    child.kill();
  }
}
