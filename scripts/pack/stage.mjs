// 各打包目标共用的部分：把“服务能独立运行所需的全部文件”摆进一个暂存目录。
// 每个目标（scripts/pack/<目标>.mjs）先调 stageRuntime()，再往暂存目录里放自己那份清单并封包。
// 清单与图标的正本在 packaging/，Skill 的正本在 skills/，这里只拷贝，不另存副本。
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const packagingDir = join(root, 'packaging');
export const outputDir = join(root, 'artifacts');
export const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
export const snapshot = JSON.parse(readFileSync(join(root, 'test/fixtures/mcp-contract.snapshot.json'), 'utf8'));
export const run = (cmd, cmdArgs, cwd = root) => execFileSync(cmd, cmdArgs, { cwd, stdio: 'inherit' });

const NATIVE_FILES = ['PTUIBridge.app', 'PTHuiBridge', 'self-responsible', 'ui-catalog.json'];

/**
 * 在 artifacts/stage-<target>/ 里摆好运行时并返回该目录。
 *   withCatalog  把本机发现的 PTSL 命令描述（.local/ptsl-descriptor.json）一起放进去。
 *                它来自本机 Pro Tools，只在自己装时带上，不要随包分发给别人。
 *   skipBuild    不重新执行 npm run build（native/build 需要已经编译好）。
 */
export function stageRuntime(target, { withCatalog = false, skipBuild = false } = {}) {
  if (!skipBuild) run('npm', ['run', 'build']);
  for (const file of NATIVE_FILES) {
    if (!existsSync(join(root, 'native/build', file))) throw new Error(`缺少 native/build/${file}，先运行 zsh native/build.sh`);
  }

  const stage = join(outputDir, `stage-${target}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });

  // 服务运行需要的文件：编译产物、启动脚本、包描述（projectRoot 靠 package.json 定位）、Skill（get_server_status 会给出它的路径）。
  cpSync(join(root, 'dist/src'), join(stage, 'dist/src'), { recursive: true });
  // 编译产物会按相对路径引用 dist/contract 里的命令清单，缺了它服务起不来。
  cpSync(join(root, 'dist/contract'), join(stage, 'dist/contract'), { recursive: true });
  mkdirSync(join(stage, 'scripts'));
  cpSync(join(root, 'scripts/launch.mjs'), join(stage, 'scripts/launch.mjs'));
  cpSync(join(root, 'skills'), join(stage, 'skills'), { recursive: true });
  cpSync(join(root, 'commands'), join(stage, 'commands'), { recursive: true });
  for (const file of ['package.json', 'package-lock.json', 'README.md', 'README.en.md']) cpSync(join(root, file), join(stage, file));

  // 原生组件用 ditto 复制，保留 .app 的签名与可执行位。
  mkdirSync(join(stage, 'native/build'), { recursive: true });
  for (const file of NATIVE_FILES) run('ditto', ['--norsrc', '--noextattr', join(root, 'native/build', file), join(stage, 'native/build', file)]);

  if (withCatalog) {
    const catalog = join(root, '.local/ptsl-descriptor.json');
    if (!existsSync(catalog)) throw new Error('没有 .local/ptsl-descriptor.json，去掉 --with-catalog 或先生成它');
    mkdirSync(join(stage, '.local'));
    cpSync(catalog, join(stage, '.local/ptsl-descriptor.json'));
  }

  // 只装运行依赖。
  run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], stage);
  verifyStage(stage);
  return stage;
}

/** 从暂存目录把服务模块整个加载一遍：少拷了文件会在这里报错，而不是装进客户端之后才起不来。 */
function verifyStage(stage) {
  const href = file => JSON.stringify(pathToFileURL(join(stage, file)).href);
  run(process.execPath, ['--input-type=module', '-e',
    `const { toolDefinitions } = await import(${href('dist/src/server.js')});
     await import(${href('dist/src/service.js')});
     const { offlineToolDefinitions } = await import(${href('dist/src/offline/index.js')});
     const count = toolDefinitions.length + offlineToolDefinitions.length + 1;
     if (count !== ${snapshot.tools.length}) { console.error('暂存目录里的服务有 ' + count + ' 个工具，接口快照有 ${snapshot.tools.length} 个；先 npm run build'); process.exit(1); }`]);
}

/** 命令行开关：--with-catalog、--skip-build。 */
export function stageOptions(argv = process.argv.slice(2)) {
  const args = new Set(argv);
  return { withCatalog: args.has('--with-catalog'), skipBuild: args.has('--skip-build') };
}
