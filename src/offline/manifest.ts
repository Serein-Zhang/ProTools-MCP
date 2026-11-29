import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, stat, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, relative } from 'node:path';
import { readWavInfo } from './wav.js';

type Row = Record<string, unknown>;
const hashFile = (path: string, algorithm: string, signal?: AbortSignal): Promise<string> => new Promise((resolve, reject) => {
  try {
    signal?.throwIfAborted();
  } catch (error) {
    reject(error);
    return;
  }
  const hash = createHash(algorithm);
  createReadStream(path, signal ? { signal } : undefined).on('error', reject).on('data', chunk => hash.update(chunk)).on('end', () => resolve(hash.digest('hex')));
});

/** List a delivery folder with checksums and format facts, and compare it with a naming rule or an expected file list. Read-only apart from the optional manifest. */
export async function deliveryManifest(args: Row, signal?: AbortSignal): Promise<Row> {
  signal?.throwIfAborted();
  const unknown = Object.keys(args).filter(key => !['folder', 'recursive', 'name_pattern', 'expected_names', 'checksum', 'manifest_path', 'max_files'].includes(key));
  if (unknown.length) throw new Error(`Unknown argument: ${unknown.join(', ')}`);
  if (typeof args.folder !== 'string' || !isAbsolute(args.folder) || args.folder.includes('\0')) throw new Error('folder must be an absolute path');
  const checksum = args.checksum ?? 'sha256';
  if (!['sha256', 'md5', 'none'].includes(checksum as string)) throw new Error('checksum must be sha256, md5 or none');
  const maxFiles = args.max_files === undefined ? 500 : args.max_files as number;
  if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 2000) throw new Error('max_files must be an integer from 1 to 2000');
  let pattern: RegExp | undefined;
  if (args.name_pattern !== undefined) {
    if (typeof args.name_pattern !== 'string' || args.name_pattern.length > 300) throw new Error('name_pattern must be a regular expression string of at most 300 characters');
    try { pattern = new RegExp(args.name_pattern, 'u'); } catch (error) { throw new Error(`name_pattern is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`); }
  }
  const expected = args.expected_names;
  if (expected !== undefined && (!Array.isArray(expected) || expected.length > 2000 || expected.some(name => typeof name !== 'string' || !name))) throw new Error('expected_names must be an array of file names');
  const manifestPath = args.manifest_path;
  if (manifestPath !== undefined && (typeof manifestPath !== 'string' || !isAbsolute(manifestPath) || !manifestPath.endsWith('.json'))) throw new Error('manifest_path must be an absolute path ending in .json');
  if (!(await stat(args.folder)).isDirectory()) throw new Error('folder is not a directory');

  const paths: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    signal?.throwIfAborted();
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      signal?.throwIfAborted();
      if (entry.name.startsWith('.')) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { if (args.recursive === true) await walk(path); }
      else if (entry.isFile()) paths.push(path);
      if (paths.length > maxFiles) return;
    }
  };
  await walk(args.folder);
  const truncated = paths.length > maxFiles;
  const files: Row[] = [];
  for (const path of paths.slice(0, maxFiles)) {
    signal?.throwIfAborted();
    const name = path.slice(path.lastIndexOf('/') + 1);
    const file: Row = { name, relative_path: relative(args.folder, path), size_bytes: (await stat(path)).size };
    if (checksum !== 'none') file[checksum as string] = await hashFile(path, checksum as string, signal);
    if (['.wav', '.bwf'].includes(extname(name).toLowerCase())) {
      try {
        const wav = await readWavInfo(path);
        file.audio = { sample_rate: wav.sample_rate, bit_depth: wav.bit_depth, channels: wav.channels, sample_frames: wav.sample_frames,
          duration_seconds: wav.duration_seconds, bext_time_reference_samples: wav.bext?.time_reference_samples ?? null };
      } catch (error) { file.audio_error = error instanceof Error ? error.message : String(error); }
    }
    files.push(file);
  }
  const names = files.map(file => file.name as string);
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  const checks = {
    pattern_violations: pattern ? names.filter(name => !pattern.test(name)) : [],
    missing: expected ? (expected as string[]).filter(name => !counts.has(name)) : [],
    unexpected: expected ? names.filter(name => !(expected as string[]).includes(name)) : [],
    duplicate_names: [...counts].filter(([, count]) => count > 1).map(([name]) => name),
    unreadable_audio: files.filter(file => file.audio_error).map(file => file.name),
  };
  const manifest: Row = { generated_at: new Date().toISOString(), folder: args.folder, recursive: args.recursive === true, checksum,
    file_count: files.length, total_bytes: files.reduce((sum, file) => sum + (file.size_bytes as number), 0), truncated,
    complete: !truncated && Object.values(checks).every(list => list.length === 0), checks, files };
  if (typeof manifestPath === 'string') {
    signal?.throwIfAborted();
    // wx: an existing manifest is never overwritten.
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), { flag: 'wx' });
    manifest.manifest_file = manifestPath;
  }
  return manifest;
}
