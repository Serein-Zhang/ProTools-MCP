<p align="center"><img src="docs/assets/cover.svg" alt="Pro Tools MCP Control — Read. Plan. Verify." width="100%"></p>

# Pro Tools MCP Control

**让 AI 先读懂你的工程，再完成明确的操作。**

在本机连接 Pro Tools 与支持 MCP 的 AI 客户端：查看轨道、片段、选区和标记，管理轨道与设置，并在操作后读取结果。适合声音后期中的工程检查、重复整理和精确定位。

**[开始使用 →](docs/quickstart.md)** · [精排网页教程](docs/index.html) · [接口参考](docs/reference.md) · [能力表](docs/capabilities.md) · [验证记录](docs/validation.md)

| 58 个 MCP 工具 | 本机 stdio 连接 | 默认全量可读写 |
| :--- | :--- | :--- |
| 43 个 PTSL 工具 + 会话报告 + 4 个离线工具 + 4 个界面工具 + 5 个虚拟 HUI 工具 | 与 Pro Tools 在同一台电脑运行 | 默认开启全部 11 类读写权限（显式设 `PT_MCP_PERMISSIONS=""` 可切回只读） |

## 从这三句话开始

> 读取当前工程的轨道、标记和播放状态，给我一份概览，先不要修改。

> 列出没有分配主输出的音频轨道，告诉我查到了哪些路由信息、哪些还需要人工确认。

> 先列出 AMB 轨道及其当前名称，提出统一命名方案。采用方案后逐条修改，并读回检查。

第一、二句可从只读模式开始；第三句的改名阶段需要 `tracks` 权限。AI 客户端负责把自然语言转换成工具调用。

## 先认识它的范围

| 工作 | 当前支持 |
| :--- | :--- |
| 查看工程 | 工程信息、轨道、Clip List、音频时间线、标记、选区、播放状态 |
| 整理轨道 | 创建、改名、删除、颜色、高度、13 种轨道状态；具体实测范围见验证记录 |
| 设置与定位 | 16 个设置组、样本精度选区、轨道选择、标记操作 |
| 路由检查 | 查询和修改主输出分配；输出 ID 读回不能代替监听与声道测试 |
| 剪辑与媒体 | 已有受保护的工具封装；生产素材编辑、导入导出仍需受控验证 |
| 界面与 RX | `ui_*` 经辅助功能界面桥发固定命令表里的 129 条菜单、窗口、AudioSuite 命令（含 RX Connect 发送/渲染、挂起编组）；任意点击和插件参数不支持 |
| 交付检查（离线） | 响度/true peak/静音/格式 QC、EDL 解析与 conform 变更清单、交付清单，不需要 Pro Tools |
| 自动化 | 自动化曲线内容受私有 API 限制；虚拟 HUI 可实时写音量自动化（未实机验证） |

本机验证环境曾发现 **165 个原生命令的结构定义**（26.11 的描述符为 168 个，新增 3 个均已归类，见验证记录），不等于这些功能都能使用。历史受控实测覆盖 44 种只读 API 响应与 24 种写命令；证据、日期和限制都在[验证记录](docs/validation.md)。本项目是独立实现，不是参考仓库的 fork，也不是 Avid 官方产品。

## 安装 → 自检 → 连接

已验证环境：**macOS · Node.js 24+ · Pro Tools 26.4.1 / PTSL 2026.4**。2026-11-25 在 Pro Tools 26.11.1 / PTSL 2026.11 上完成描述符对比与只读查询，写入工具尚未在 26.11 复测。其他版本需要重新验证。以下命令在项目目录运行：

```sh
npm ci --ignore-scripts
npm run build
npm run doctor -- --offline
```

然后按[快速指南](docs/quickstart.md)生成本机命令目录、连接客户端，并在 Pro Tools 打开已保存的工程后运行：

```sh
npm run doctor
npm run call -- get_session_info
```

`doctor` 只做检查，不修复配置、不修改工程。它区分本机安装、MCP 服务和 Pro Tools 的连接状态；`--offline` 不联系 Pro Tools。输出需要机器读取时，用 `npm run --silent doctor -- --json`。

### 换一种更舒服的阅读方式

下载项目后，在 macOS 中运行：

```sh
open docs/index.html
```

精排教程包含分步安装、可复制命令、任务配方和故障排查，可离线阅读。GitHub 上的 HTML 链接显示源文件；要直接在 GitHub 阅读，请打开[快速指南](docs/quickstart.md)。

## 原生组件

界面工具与虚拟 HUI 需要 `native/build/` 里的原生组件：

```sh
zsh native/build.sh
```

界面桥从 `native/plugin-src/` 编译。那里是 Stream Deck 插件 `protools-direct-plugin` 的原生桥源码与命令表副本（两边共用一份实现）。插件改了原生桥或 `catalog.json` 后，把新文件复制进来再重编；也可用 `PT_MCP_PLUGIN_NATIVE`、`PT_MCP_PLUGIN_CATALOG` 直接指向插件检出。带本地签名证书时（`PT_MCP_SIGN_KEYCHAIN`、`PT_MCP_SIGN_IDENTITY`、`PT_MCP_SIGN_PASSWORD_FILE`），辅助功能授权在重编后保留；否则每次重编都要重新授权。

## 开发与验证

```sh
npm run check
npm run build
npm run doctor -- --offline
```

PTSL 连接参数以 `contract/ptsl-contract.json` 为准，`npm test` 会检查本仓实现与它一致；改连接参数时先改契约，再同步 Stream Deck 插件。

Pro Tools 在线且已打开保存过的工程时，`npm run smoke` 可进行完整只读检查。受控写入测试需另外显式启用；详见[接口参考](docs/reference.md#验证)。工程、音频、`.env.local` 和 `.local/` 报告不进入 Git。

下一步优先级：[改进路线](docs/roadmap.md)。提交问题时可附上自检结果；请先移除自行添加的工程名、路径与素材信息。

---

[Avid 开发者网站](https://developer.avid.com/) · [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) · [功能评估参考](https://github.com/skrul/protools-mcp-server)
