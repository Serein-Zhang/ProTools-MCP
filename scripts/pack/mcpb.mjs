#!/usr/bin/env node
// 打包成 Claude 桌面应用的扩展（MCP Bundle，.mcpb）。产物：artifacts/protools-mcp-control-<版本>.mcpb
// 拖进 Claude 设置 → 扩展 即可安装。清单正本：packaging/mcpb/manifest.json。
//
// 用法：node scripts/pack/mcpb.mjs [--with-catalog] [--skip-build]（开关含义见 scripts/pack/stage.mjs）
import { cpSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { outputDir, packagingDir, pkg, run, snapshot, stageOptions, stageRuntime } from './stage.mjs';

const MCPB_CLI = '@anthropic-ai/mcpb@2.1.2';
const stage = stageRuntime('mcpb', stageOptions());
cpSync(join(packagingDir, 'icon.png'), join(stage, 'icon.png'));

// manifest：版本取 package.json，工具清单取接口快照（与 tools/list 一致，测试会拦住两者不一致）。
const manifest = JSON.parse(readFileSync(join(packagingDir, 'mcpb/manifest.json'), 'utf8'));
manifest.version = pkg.version;
manifest.tools = snapshot.tools.map(tool => ({ name: tool.name, description: firstSentence(tool.description ?? '') }));
writeFileSync(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

const out = join(outputDir, `protools-mcp-control-${pkg.version}.mcpb`);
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
