# AGENTS.md — Pro Tools MCP Control

适用于 Claude Code、Codex、Antigravity、OMP。`CLAUDE.md` 只是指向本文件的薄壳。

## 这是什么

本机 Pro Tools 的 MCP 服务：经 PTSL（gRPC，`127.0.0.1:31416`）读写工程，经辅助功能界面桥发固定界面命令，经虚拟 HUI 控推子。2026-11-27 从 ControlWorkbench 仓库迁出成独立工程；Stream Deck 插件 2026-12-05 起也是独立仓库 ProTools-Deck（`~/Developer/protools-deck`，Deck for Pro Tools，UUID `com.serein.protoolsdeck`）。

## 入口

| 要做的事 | 看哪里 |
|---|---|
| **用这些工具在 Pro Tools 里干活**（不是改本仓代码） | `skills/protools-control/SKILL.md`，动手前先读：Pro Tools 的操作逻辑、调用顺序、现成参数、报错对照。装进客户端：`npm run install-skill -- --client <codex\|claude\|antigravity\|omp\|agents>` |
| 源码怎么分 | `src/` 顶层是入口与公共基础（`index`、`server`、`service`、`config`、`policy`、`ptsl`、`catalog`、`commands`）；`src/ptsl/` 放 PTSL 动作表、覆盖与能力归类，`src/tools/` 放各类工具的参数与实现，`src/automation/` 放自动化曲线，`src/ui/` 放界面桥与虚拟 HUI，`src/offline/` 放离线读文件，`src/lib/` 放时间码、时间线等通用函数。`test/` 保持平铺 |
| 工具清单与参数 | `src/server.ts`；调用方关心的变化记在 `INTERFACE_CHANGES.md` |
| 命令归类与权限 | `src/ptsl/capabilities.ts`、`src/policy.ts` |
| PTSL 连接 | `src/ptsl.ts`、`src/config.ts`，参数以 `contract/ptsl-contract.json` 为准 |
| 离线读工程文件与缓存（`.ptx`、备份、`WaveCache.wfm`、`AnalysisData.ptadb`） | `src/offline/ptx.ts`（解码）、`session-file.ts`（三个工具）、`avid-cache.ts`、`transcripts.ts`、`waveform-cache.ts`；测试用的合成文件在 `test/fixtures/session-fixtures.ts`，仓库里不放真实工程。格式依据在研究仓库 `PIP_CODEX_TEST/docs/session-files/` |
| 会话变化跟踪 | `src/tools/change-tools.ts`（`get_session_changes`，基线存在服务进程内） |
| 界面桥 / 虚拟 HUI | `src/ui/`；原生源码 `native/ui-bridge/`、`native/hui-bridge/`，用 `native/build.sh` 编译 |
| 脚本 | `scripts/` 顶层是启动、构建、安装和只读的 `smoke`/`call`；打包在 `scripts/pack/`；要连着 Pro Tools 跑的能力探测与带临时写入的实机验证在 `scripts/live/`，用法见 `docs/reference.md` |
| 打包与分发（插件） | `packaging/README.md`，动手前先读：正本在哪、有哪些目标、怎么加新目标。清单在 `packaging/<目标>/`，脚本在 `scripts/pack/`（共用步骤 `stage.mjs`），产物在 `artifacts/` |
| 验证记录、能力表 | `docs/validation.md`、`docs/capabilities.md` |
| 没有工具能做、要走 Pro Tools 界面的事（轨道移进文件夹、杜比全景声 Object、多声道导入） | `docs/ui-workflows.md`，动手前先读；I/O 窗口里别按 Esc |
| 用户让你安装本项目 | `docs/ai-install.md`，照着做，装完用大白话告诉用户能干什么 |
| README | 中文 `README.md`、英文 `README.en.md`，改一版要同步另一版 |
| README 里的插图 | `scripts/make-readme-art.mjs` 生成，中文到 `docs/assets/`、英文到 `docs/assets/en/`；文案用 `L(中文, 英文)` 并排写，图里写死的数字变了两种语言一起改 |

## 规则

- 写操作必须带 `get_session_info` 返回的工程路径；失败不自动重试。
- 对已打开的正式工程做写操作前先征得用户同意；验证剪辑、导入导出、渲染时用可丢弃的测试工程。
- 分层陈述验收：离线测试、在线只读、在测试工程上实机写入、真实音频验收分开说，不互相替代。
- 改了对外可见的工具（新增、删除、改名、改参数、改权限归类、更好的流程），在同一次提交里往 `INTERFACE_CHANGES.md` 加一条；实质变更记进 `CHANGELOG.md`。commit message 用中文，**不加 `Co-Authored-By` 之类的 AI 署名**（本仓库的提交只署用户本人）。
- 工具、动作、界面命令有增删改，或者实机发现了新的坑、新的可用参数，在同一次提交里更新 `skills/protools-control/`（`test/skill.test.ts` 会拦住工具清单和 Skill 对不上的情况），并提醒用户重跑 `npm run install-skill` 更新各客户端里的副本。Skill 里不写真实的工程名、路径和素材名。
- 改连接参数先改 `contract/ptsl-contract.json`，再改代码，并告知用户 Stream Deck 插件那边要同步。
- 界面桥（`native/ui-bridge/`：两个 Swift 文件、协议说明 `README.md`、命令清单 `commands.json`）的正本在本仓库，直接在这里改。ProTools-Deck 仓（`~/Developer/protools-deck`）的 Stream Deck 插件从本仓库编译同一份 Swift，并用它的 `scripts/sync-bridge-commands.cjs` 把 `commands.json` 同步进插件的 `catalog.json`。改了这里，默认直接去那边同步，不用再问：带开发证书签名重编 `native/build.sh`（`PT_MCP_SIGN_KEYCHAIN`、`PT_MCP_SIGN_IDENTITY`，否则丢辅助功能授权）、跑 `node scripts/sync-bridge-commands.cjs`、跑那边的测试，并按那边的规则记 `CHANGELOG.md` 和提交。那边仍要先问的只有会打断用户的动作：重启实时插件或 Stream Deck、覆盖 `ProfilesV3`。在本仓干活时遇到那边的相关问题，也一并在那边改掉。
- Pro Tools 界面同一时间只能一个会话操作：用界面工具前 `mkdir /tmp/cw-pt-ui.lock`，做完 `rmdir`；建不出来说明别的会话在用。
- 本工程按插件来做，仓库名和服务名不改。Skill、图标、版本号各只有一份正本，插件包从正本取，不在 `packaging/` 里另存副本；纯 MCP 的接入方式（客户端直接指向 `scripts/launch.mjs`）必须一直可用。某个目标没有实机装过，就不在文档里写它“可用”。
- 不提交：`node_modules/`、`dist/`、`native/build/`、`.local/`、`.env*`（`.env.example` 除外）。

## 改完之后

```sh
npm run check        # 类型检查 + 离线测试
npm run build        # 客户端运行的是 dist/，改了 src 必须重建
```

重建后要重启 MCP 客户端才生效。四个客户端的配置：`~/.claude.json`（`protools_mcp_control`）、`~/.codex/config.toml`、`~/.gemini/config/mcp_config.json`、`~/.omp/agent/mcp.json`，都指向本仓的 `scripts/launch.mjs`；移动本目录后四处都要改。
