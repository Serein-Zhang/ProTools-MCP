# Changelog

## 未发布

- 新增 `docs/ui-workflows.md`：记录 PTSL 做不到、要在 Pro Tools 界面里完成的事（轨道移进文件夹、外部渲染器下的杜比全景声 Object、多声道文件导入），以及 I/O 窗口里的按键坑。`AGENTS.md` 加了入口。起因是 2026-11-28 一次 GPT 会话：这些步骤只能现查，在 I/O 窗口里按了 Esc，Pro Tools 无响应 2 次，崩溃 1 次。
- MCP 握手带上 `instructions`，把上面几点的要点直接发给客户端。
- `media_command import_data`（音频）：导入到新轨缺 `audio_data.location_data` 时，发送前就报错；没有声道布局的多声道 WAV 会在返回值的 `import_notes` 里提醒。
- 内部结构整理与门禁补齐：`src/service.ts` 拆出 `marker-tools.ts`、`workflow-tools.ts`、`inspection-tools.ts`、`track-state-tools.ts`；新增 `src/project-root.ts` 统一根路径解析；新增 58 工具离线 MCP 契约快照测试、`native/plugin-src/` SHA-256 同步校验（`contract/plugin-src-manifest.json`）及离线 CI（`.github/workflows/ci.yml`）。对外工具名、参数与权限行为不变。
- 验证：类型检查和离线测试 260/260 通过，离线 doctor 通过（58 个工具）；音频导入预检和提示已用那次的真实 7.1.2 素材核对过。本次结构整理未在 Pro Tools 上实机验证。

## 0.4.0 · 2026-11-27 — 独立成仓

- 从 ControlWorkbench 仓库（`apps/protools/protools-mcp/`）迁出为独立工程，工具与参数不变。迁出前的变更历史见 `INTERFACE_CHANGES.md` 与 `docs/validation.md`。
- 原生界面桥改为从仓内 `native/plugin-src/`（Stream Deck 插件原生桥源码与命令表副本）编译，可用 `PT_MCP_PLUGIN_NATIVE` / `PT_MCP_PLUGIN_CATALOG` 指向插件检出。
- PTSL 连接契约副本放在 `contract/ptsl-contract.json`，检查并入 `npm test`（`test/ptsl-contract.test.ts`）。
- `get_server_status` 版本 `0.4.0`，`limitations` 写明 `ui_*` 与 `hui_*` 的实际边界。
- 验证：离线 250/250、类型检查、离线 doctor 通过（58 个工具）；原生桥从仓内副本带本地证书重编，自测 23/23，命令表与迁出前一致。未在真实 Pro Tools 上验证。
