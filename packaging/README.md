# 打包与分发

本工程按插件来做：一个插件包 = 能独立运行的服务 + Skill + 原生组件 + 某个客户端要的清单。MCP 服务是核心接口，各客户端的清单只是外层包装；只认 MCP 的客户端仍然直接指向 `scripts/launch.mjs`，这条路不受打包影响。

## 正本在哪

| 内容 | 正本 | 说明 |
|---|---|---|
| 版本号 | `package.json` | 打包时写进各清单；`test/server.test.ts` 核对它与 `src/version.ts`、`packaging/agent-plugins/plugin.json` 一致 |
| 工具清单 | `test/fixtures/mcp-contract.snapshot.json` | 与 `tools/list` 一致，需要列工具的清单从这里取 |
| Skill | `skills/protools-control/` | 各目标都从这里拷，不在 `packaging/` 里另存副本 |
| 图标 | `packaging/icon.svg`、`packaging/icon.png` | 各目标共用 |
| 各客户端的清单 | `packaging/<目标>/` | 只放该客户端特有的东西 |
| 打包脚本 | `scripts/pack/<目标>.mjs` | 共用步骤在 `scripts/pack/stage.mjs` |
| 产物 | `artifacts/` | 不进 Git |

## 目标

| 目标 | 给谁用 | 清单 | 状态 |
|---|---|---|---|
| `mcpb` | Claude 桌面应用 | `packaging/mcpb/manifest.json` | 可用：`npm run pack-mcpb`。包里带着 Skill，但桌面应用不会把它当 Skill 加载 |
| `claude-plugin` | Claude Code、Codex、OMP | 未建 | 计划第一个做，见下 |
| `agent-plugins` | 未确认 | `packaging/agent-plugins/plugin.json`、`mcp.json` | 早期写的描述文件，原先放在仓库根目录，从未装进任何客户端验证过 |
| Codex 原生（`.codex-plugin/`） | Codex | 未建 | 未做；先看 `claude-plugin` 在 Codex 里够不够用 |
| Antigravity | Antigravity | 未建 | 还没查它有没有插件机制；目前走 MCP 配置加 `npm run install-skill` |

### 关于 `claude-plugin`（2026-12-05 在本机查到的）

- 结构：插件根目录下 `.claude-plugin/plugin.json`，加 `skills/`、`commands/`、`agents/`，MCP 服务写在 `.mcp.json` 里，用 `${CLAUDE_PLUGIN_ROOT}` 指向插件根目录。
- 本机三家装着的插件都是这个结构：Claude Code（`~/.claude/plugins/`）、Codex（`~/.codex/plugins/cache/`，其中 `serein-local`、`trailofbits` 里都是 `.claude-plugin/`）、OMP（`~/.omp/plugins/cache/`）。
- 安装靠市场：市场是一个带 `.claude-plugin/marketplace.json` 的目录或 Git 仓库。本机已有本地市场 `~/.claude/local-marketplace`，Claude Code 和 Codex 都登记了它。
- 没验证的：Codex 和 OMP 会不会按插件里的 `.mcp.json` 把服务拉起来。如果不会，那两家的服务仍留在各自的 MCP 配置里，插件只带 Skill。

## 加一个新目标

1. 建 `packaging/<目标>/`，放该客户端的清单。版本号、工具清单这类会变的字段留给打包脚本填，不要手写两份。
2. 写 `scripts/pack/<目标>.mjs`：先 `stageRuntime('<目标>', stageOptions())` 拿到摆好运行时的暂存目录，再放清单、封包，产物写进 `artifacts/`。
3. 在 `package.json` 加 `pack-<目标>`，在上面的表里加一行。
4. 清单里有和别处重复的值（版本、环境变量名、工具数）就加测试拦住不一致。
5. 实机装一次再写“可用”。要核对的至少有：服务能起来、Skill 被加载、界面桥的辅助功能授权。

## 已知要留意的

- 原生组件的签名和辅助功能授权与安装位置有关。插件被客户端拷进它自己的目录后，很可能要重新授权一次，每个目标都要实机确认。
- 包里的 `node_modules` 只装运行依赖（`npm ci --omit=dev`），打包需要联网。
- `--with-catalog` 会带上本机 Pro Tools 的命令描述，只在给自己装时用，不要分发。
