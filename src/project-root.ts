import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Walk upward from the directory of `fromUrl` until `package.json` is found.
 * Works identically from `src/`, its subdirectories, `dist/src/`, `test/`, and `dist/test/`.
 */
export function projectRoot(fromUrl: string | URL = import.meta.url): string {
  const startPath = fileURLToPath(fromUrl);
  let directory = dirname(startPath);
  for (;;) {
    if (existsSync(resolve(directory, 'package.json'))) return directory;
    const parent = dirname(directory);
    if (parent === directory) {
      throw new Error(`Could not locate package.json above ${startPath}`);
    }
    directory = parent;
  }
}
