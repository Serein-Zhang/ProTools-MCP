import { constants } from 'node:fs';
import { link, lstat, mkdtemp, open, realpath, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';

interface ExportDestination {
  directory: string;
  outputPath: string;
  device: bigint;
  inode: bigint;
}

export async function prepareCurveDestination(directory: unknown, fileName: unknown): Promise<ExportDestination> {
  if (typeof fileName !== 'string' || Buffer.byteLength(fileName) > 255 ||
      fileName.startsWith('.') || !fileName.endsWith('.json') || /[\\/:\u0000-\u001f\u007f]/u.test(fileName)) {
    throw new Error('file_name must be a single, non-hidden .json file name without path separators or control characters');
  }
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || /[\\\u0000-\u001f\u007f]/u.test(directory) ||
      directory.split('/').some(part => part === '.' || part === '..')) {
    throw new Error('output_directory must be an absolute existing directory without traversal components');
  }
  const canonical = await realpath(directory);
  const info = await lstat(canonical, { bigint: true });
  const requested = await lstat(path.normalize(directory).replace(/\/$/u, '') || '/', { bigint: true });
  if (!info.isDirectory() || !requested.isDirectory() || requested.dev !== info.dev || requested.ino !== info.ino) {
    throw new Error('output_directory must identify a real directory, not a symbolic link');
  }
  const outputPath = path.join(canonical, fileName);
  await lstat(outputPath).then(() => { throw new Error('Curve output already exists; choose a new file_name'); }, (error: unknown) => {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
  });
  return { directory: canonical, outputPath, device: info.dev, inode: info.ino };
}

async function assertCurrentDirectory(destination: ExportDestination): Promise<void> {
  const info = await lstat(destination.directory, { bigint: true });
  if (!info.isDirectory() || info.dev !== destination.device || info.ino !== destination.inode ||
      await realpath(destination.directory) !== destination.directory) {
    throw new Error('output_directory changed during the export; choose a stable local directory');
  }
}

// This is purposefully narrower than a general export helper. The caller chooses a trusted
// local directory; publishing with link() is atomic and refuses to clobber even a racing symlink.
export async function publishCurveFile(destination: ExportDestination, bytes: Buffer,
  verifySession: () => Promise<void>): Promise<{ cleanupWarning?: string }> {
  await assertCurrentDirectory(destination);
  const staging = await mkdtemp(path.join(destination.directory, '.pt-curve-'));
  const draft = path.join(staging, 'curve.json');
  let created = false;
  let failure: unknown;
  let published = false;
  try {
    const file = await open(draft, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    created = true;
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await assertCurrentDirectory(destination);
    await verifySession();
    try {
      await link(draft, destination.outputPath);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        throw new Error('Curve output already exists; choose a new file_name', { cause: error });
      }
      throw new Error('Atomic curve export failed; select a writable local volume supporting hard links', { cause: error });
    }
    published = true;
  } catch (error) {
    failure = error;
  }
  try {
    if (created) await unlink(draft);
    await rmdir(staging);
  } catch (cleanupError) {
    const cleanupWarning = `Could not remove temporary curve staging directory ${path.basename(staging)}`;
    if (published) return { cleanupWarning };
    throw new Error(cleanupWarning, { cause: new AggregateError([failure, cleanupError]) });
  }
  if (!published) throw failure;
  return {};
}
