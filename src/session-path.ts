import { constants, type BigIntStats } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';

export type SessionFileIdentity = Pick<BigIntStats, 'dev' | 'ino'>;

/** macOS hands back paths in either Unicode normalization; a Chinese session name must still compare equal. */
export function samePath(a: string, b: string): boolean {
  return a.normalize('NFC') === b.normalize('NFC');
}

export async function regularFileStat(file: string): Promise<BigIntStats | undefined> {
  try {
    const info = await stat(file, { bigint: true });
    return info.isFile() ? info : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

/**
 * Check whether two .ptx paths denote the same session: first by Unicode-normalized text
 * (instant and mock-safe when files are synthetic), then by filesystem (dev, ino) and realpath
 * so symlinks, case-insensitive APFS aliases and /var vs /private/var resolve identically.
 */
export async function sameSessionFile(current: string, target: string, targetInfo?: SessionFileIdentity): Promise<boolean> {
  if (samePath(current, target)) return true;
  const [currentInfo, expectedInfo] = await Promise.all([
    regularFileStat(current).catch(() => undefined),
    targetInfo ? Promise.resolve(targetInfo) : regularFileStat(target).catch(() => undefined),
  ]);
  if (currentInfo?.ino && expectedInfo?.ino) return currentInfo.dev === expectedInfo.dev && currentInfo.ino === expectedInfo.ino;
  const [currentPath, targetPath] = await Promise.all([
    realpath(current).catch(() => undefined),
    realpath(target).catch(() => undefined),
  ]);
  return currentPath !== undefined && targetPath !== undefined && samePath(currentPath, targetPath);
}

export async function readableSessionFile(target: string): Promise<SessionFileIdentity> {
  try {
    if (!(await stat(target)).isFile()) throw new Error('Path is not a regular file');
    const handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await handle.stat({ bigint: true });
      if (!info.isFile()) throw new Error('Path is not a regular file');
      return { dev: info.dev, ino: info.ino };
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw new Error(`params.session_path must identify a readable regular .ptx file: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}
