import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

/** What the server may observe outside PTSL while Pro Tools is busy: processes and files, nothing in its UI. */
export interface HostProbe {
  /** Executable paths of running processes (`ps -o comm`). */
  processes(): Promise<string[]>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export const systemHost: HostProbe = {
  processes: () => new Promise((resolve, reject) => {
    execFile('/bin/ps', ['-axww', '-o', 'comm='], { maxBuffer: 8 * 1024 * 1024, timeout: 5000 }, (error, stdout) => {
      if (error) reject(error); else resolve(stdout.split('\n').map(line => line.trim()).filter(Boolean));
    });
  }),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

// PACE's activation window ("Software Activation") is its own process inside PACEEdenExperience.framework,
// not a Pro Tools window, so the Accessibility helper cannot see it.
const PACE_ACTIVATION = /PACEEdenExperience|\/Software Activation(?:\.app)?(?:\/|$)/;

/** true when the PACE/iLok activation window process is running; null when processes could not be listed. */
export async function paceActivationRunning(host: HostProbe): Promise<boolean | null> {
  try { return (await host.processes()).some(name => PACE_ACTIVATION.test(name)); } catch { return null; }
}

export interface SessionFiles { file: string; mtimeMs: number | null; ptx: Map<string, number> }

/** Folders where closing a session can write: its own folder and, for a backup, the session folder above "Session File Backups". */
function sessionFolders(file: string): string[] {
  const folder = path.dirname(file);
  return path.basename(folder) === 'Session File Backups' ? [folder, path.dirname(folder)] : [folder];
}

/** Modification times of a session file and the .ptx files beside it, read before and after a close or open. */
export async function sessionFiles(file: string): Promise<SessionFiles> {
  const mtime = async (p: string) => (await stat(p).catch(() => null))?.mtimeMs ?? null;
  const ptx = new Map<string, number>();
  for (const folder of sessionFolders(file)) {
    const names = await readdir(folder).catch(() => [] as string[]);
    for (const name of names.filter(n => n.toLowerCase().endsWith('.ptx'))) {
      const full = path.join(folder, name), time = await mtime(full);
      if (time !== null) ptx.set(full, time);
    }
  }
  return { file, mtimeMs: await mtime(file), ptx };
}

/** What changed on disk between two reads: whether the session file was rewritten, and .ptx files created or rewritten beside it. */
export function sessionWrites(before: SessionFiles, after: SessionFiles): { file_modified: boolean | null; ptx_written: string[] } {
  const written = [...after.ptx].filter(([file, time]) => before.ptx.get(file) !== time).map(([file]) => file).sort();
  return { file_modified: before.mtimeMs === null || after.mtimeMs === null ? null : before.mtimeMs !== after.mtimeMs, ptx_written: written };
}
