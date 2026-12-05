#!/usr/bin/env node
// 打包成 Claude 桌面应用的扩展（MCP Bundle，.mcpb）。产物：artifacts/protools-mcp-control-<版本>.mcpb
// 拖进 Claude 设置 → 扩展 即可安装。
//
// 用法：node scripts/pack-mcpb.mjs [--with-catalog] [--skip-build]
//   --with-catalog  把本机发现的 PTSL 命令描述（.local/ptsl-descriptor.json）一起打进去。
//                   它来自本机 Pro Tools，只在自己装时带上，不要随包分发给别人。
//   --skip-build    不重新执行 npm run build（native/build 需要已经编译好）。
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const MCPB_CLI = '@anthropic-ai/mcpb@2.1.2';
const run = (cmd, cmdArgs, cwd = root) => execFileSync(cmd, cmdArgs, { cwd, stdio: 'inherit' });

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (!args.has('--skip-build')) run('npm', ['run', 'build']);

const nativeFiles = ['PTUIBridge.app', 'PTHuiBridge', 'self-responsible', 'ui-catalog.json'];
for (const file of nativeFiles) {
  if (!existsSync(join(root, 'native/build', file))) throw new Error(`缺少 native/build/${file}，先运行 zsh native/build.sh`);
}

const stage = join(root, 'artifacts/mcpb-stage');
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

// 服务运行需要的文件：编译产物、启动脚本、包描述（projectRoot 靠 package.json 定位）、Skill（get_server_status 会给出它的路径）。
cpSync(join(root, 'dist/src'), join(stage, 'dist/src'), { recursive: true });
// 编译产物会按相对路径引用 dist/contract 里的命令清单，缺了它服务起不来。
cpSync(join(root, 'dist/contract'), join(stage, 'dist/contract'), { recursive: true });
mkdirSync(join(stage, 'scripts'));
cpSync(join(root, 'scripts/launch.mjs'), join(stage, 'scripts/launch.mjs'));
cpSync(join(root, 'skills'), join(stage, 'skills'), { recursive: true });
for (const file of ['package.json', 'package-lock.json', 'README.md', 'README.en.md']) cpSync(join(root, file), join(stage, file));
cpSync(join(root, 'mcpb/icon.png'), join(stage, 'icon.png'));

// 原生组件用 ditto 复制，保留 .app 的签名与可执行位。
mkdirSync(join(stage, 'native/build'), { recursive: true });
for (const file of nativeFiles) run('ditto', ['--norsrc', '--noextattr', join(root, 'native/build', file), join(stage, 'native/build', file)]);

if (args.has('--with-catalog')) {
  const catalog = join(root, '.local/ptsl-descriptor.json');
  if (!existsSync(catalog)) throw new Error('没有 .local/ptsl-descriptor.json，去掉 --with-catalog 或先生成它');
  mkdirSync(join(stage, '.local'));
  cpSync(catalog, join(stage, '.local/ptsl-descriptor.json'));
}

// 只装运行依赖。
run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], stage);

// manifest：版本取 package.json，工具清单取接口快照（与 tools/list 一致，测试会拦住两者不一致）。
const manifest = JSON.parse(readFileSync(join(root, 'mcpb/manifest.json'), 'utf8'));
const snapshot = JSON.parse(readFileSync(join(root, 'test/fixtures/mcp-contract.snapshot.json'), 'utf8'));
manifest.version = pkg.version;
manifest.tools = snapshot.tools.map(tool => ({ name: tool.name, description: firstSentence(tool.description ?? '') }));
writeFileSync(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

// 打包前从暂存目录把服务模块整个加载一遍：少拷了文件会在这里报错，而不是装进客户端之后才起不来。
run(process.execPath, ['--input-type=module', '-e',
  `const { toolDefinitions } = await import(${JSON.stringify(new URL(`file://${join(stage, 'dist/src/server.js')}`).href)});
   await import(${JSON.stringify(new URL(`file://${join(stage, 'dist/src/service.js')}`).href)});
   const { offlineToolDefinitions } = await import(${JSON.stringify(new URL(`file://${join(stage, 'dist/src/offline/index.js')}`).href)});
   const count = toolDefinitions.length + offlineToolDefinitions.length + 1;
   if (count !== ${snapshot.tools.length}) { console.error('暂存目录里的服务有 ' + count + ' 个工具，接口快照有 ${snapshot.tools.length} 个；先 npm run build'); process.exit(1); }`]);

const out = join(root, `artifacts/protools-mcp-control-${pkg.version}.mcpb`);
rmSync(out, { force: true });
run('npx', ['-y', MCPB_CLI, 'validate', join(stage, 'manifest.json')]);
run('npx', ['-y', MCPB_CLI, 'pack', stage, out]);
rmSync(stage, { recursive: true, force: true });
console.log(`\n打包完成：${out}（${(statSync(out).size / 1048576).toFixed(1)} MB）`);

function firstSentence(text) {
  const end = text.search(/\.(\s|$)/);
  const sentence = end > 0 ? text.slice(0, end + 1) : text;
  return sentence.length > 300 ? `${sentence.slice(0, 297)}...` : sentence;
}
