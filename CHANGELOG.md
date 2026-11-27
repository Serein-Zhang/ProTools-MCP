# Changelog

## 0.4.0 · 2026-11-27 — 独立成仓

- 从 ControlWorkbench 仓库（`apps/protools/protools-mcp/`）迁出为独立工程，工具与参数不变。迁出前的变更历史见 `INTERFACE_CHANGES.md` 与 `docs/validation.md`。
- 原生界面桥改为从仓内 `native/plugin-src/`（Stream Deck 插件原生桥源码与命令表副本）编译，可用 `PT_MCP_PLUGIN_NATIVE` / `PT_MCP_PLUGIN_CATALOG` 指向插件检出。
- PTSL 连接契约副本放在 `contract/ptsl-contract.json`，检查并入 `npm test`（`test/ptsl-contract.test.ts`）。
- `get_server_status` 版本 `0.4.0`，`limitations` 写明 `ui_*` 与 `hui_*` 的实际边界。
- 验证：离线 250/250、类型检查、离线 doctor 通过（58 个工具）；原生桥从仓内副本带本地证书重编，自测 23/23，命令表与迁出前一致。未在真实 Pro Tools 上验证。
