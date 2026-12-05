<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/cover-dark.svg">
  <img src="assets/cover-light.svg" alt="Pro Tools 编辑窗口示意：AMB 1 被改名为 AMB_Street_01，并标注读回一致" width="100%">
</picture>

# 从第一条查询开始

**先连接成功，再让它参与你的工作。** 以 macOS 为例，读出第一个工程，并完成一次有明确范围的操作。

[项目首页](../README.md) · [精排网页教程](index.html) · [接口参考](reference.md)

## 1. 准备好环境

| 你需要 | 用来做什么 |
| :--- | :--- |
| Node.js 24+ | 运行本机服务；用 `node -v` 查看版本 |
| Pro Tools | 与服务在同一台电脑；当前实测为 26.4.1 / PTSL 2026.4 |
| 支持本机 MCP stdio 的 AI 客户端 | 本教程给出 Codex CLI 配置；其他客户端填写相同启动命令与参数 |
| Python 3 与 `protobuf` | 从本机安装或自有 SDK 生成命令目录 |
| GitHub 仓库访问权限 | 获取本项目；访问范围以仓库设置为准 |

需要时安装 [Node.js](https://nodejs.org/en/download)。确认终端与 AI 客户端使用同一份 Node。其他操作系统、Pro Tools 版本和产品级别尚未得到完整兼容性验证。

## 2. 安装与本机自检

### 获取代码

```sh
git clone https://github.com/Serein-Zhang/ProTools-MCP.git
cd ProTools-MCP
npm ci --ignore-scripts
npm run build
```

已经有本地项目时，直接进入自己的项目目录。后续命令都在该目录执行。

### 生成本机命令目录

```sh
python3 -m venv .local/catalog-venv
.local/catalog-venv/bin/python -m pip install protobuf
.local/catalog-venv/bin/python scripts/discover-ptsl.py
```

成功后生成 `.local/ptsl-descriptor.json`。脚本只读取本机 Pro Tools 库内的描述符，不加载库、不操作工程。安装位置不同时用 `--library` 指定 `libPTSL.dylib`；也支持自己取得的 SDK 描述符或 `.proto`，见[接口参考](reference.md#安装与启动)。升级 Pro Tools 后重新生成目录。

目录缺失时基础查询仍可能可用，但依赖目录的工具会失败；找到命令结构也不代表主机允许执行。

### 建立只读配置

首次使用，且 `.env.local` 尚不存在时：

```sh
cp .env.example .env.local
npm run doctor -- --offline
```

已有配置时保留它并检查内容，避免覆盖。第一轮保持：

```dotenv
PT_MCP_PERMISSIONS=
PT_MCP_EXPECTED_SESSION_PATH=
PTSL_SERVER_ADDRESS=127.0.0.1:31416
```

**成功标志：** 本机依赖、构建、MCP 握手检查通过；Pro Tools 在线检查在离线模式下跳过。目录缺失等提示会指出下一步。doctor 只报告，不安装软件或改写配置。

## 3. 连接 AI 客户端

在项目目录执行，命令会取得当前 Node 和启动器的绝对路径：

```sh
codex mcp add protools-mcp-control -- "$(node -p 'process.execPath')" "$PWD/scripts/launch.mjs"
codex mcp list
```

终端没有 `codex` 命令时，可在支持本机 stdio 的客户端设置中手动添加：

| 字段 | 填写内容 |
| :--- | :--- |
| 名称 | `protools-mcp-control` |
| 连接方式 | `stdio`，本机进程 |
| command | `node -p 'process.execPath'` 输出的绝对路径 |
| args | 项目内 `scripts/launch.mjs` 的绝对路径，作为一个参数 |
| cwd（若客户端提供） | 项目目录的绝对路径 |

保存后重连服务；现有会话可能保留旧进程。服务身份应为 `protools-mcp-control`，当前列出 **81 个工具**，其中七项为未实机验证的实验入口。登记成功只证明配置存在，下一步还要实际查询。

配置方法已对照本机 CLI 帮助与 [OpenAI Docs 的 MCP 文档](https://developers.openai.com/codex/mcp)核对。本项目使用本机 stdio；`127.0.0.1:31416` 是 Pro Tools 的 PTSL 端口，不能填成远端 MCP 网页地址。

## 4. 完成第一条查询

在 Pro Tools 打开一个已保存的工程，等待加载完成，再运行：

```sh
npm run doctor
npm run call -- get_session_info
```

**成功标志：** 工程查询返回当前工程身份、采样率等信息，不只是服务显示 ready。自检报告省略工程名称与路径；`get_session_info` 会返回后续操作所需的真实路径，请不要将其直接贴到公共问题中。

向 AI 客户端说：

> 读取当前 Pro Tools 工程的轨道、标记和播放状态，给我一份简洁概览。这一步只查询。

也可以直接运行：

```sh
npm run call -- get_track_list '{"query":"AMB","limit":20}'
npm run call -- get_markers '{"limit":20}'
npm run call -- get_capabilities '{"query":"track"}'
```

完整只读检查使用 `npm run smoke`。它强制关闭写权限，报告保存在不进入 Git 的 `.local/`，可能包含真实工程和素材元数据。

## 5. 开启需要的操作

先备份工程，然后在 `.env.local` 中选择本次所需权限。比如只整理轨道名称：

```dotenv
PT_MCP_PERMISSIONS=tracks
```

保存配置、重连服务，再说明目标：

> 找到名称为 AMB_Test 的轨道，先读取它的新鲜 ID、当前工程路径和播放状态。确认目标唯一、播放停止且未录音待命后，把它改为 AMB_Room，并读回核对。没有这条轨道就停止，不要新建，也不要自动保存工程。

请将示例轨道名换成自己的目标。每次写入必须带有 `get_session_info` 刚返回的精确 `expected_session_path`；开启权限不能替代目标核对。不要从文档复制一个假的工程路径用于写入。

| 你要做的事 | 所需权限 |
| :--- | :--- |
| 改名、创建轨道、轨道颜色 | `tracks` |
| 定位、轨道选择、轨道高度 | `navigation` |
| 创建、修改、删除标记 | `markers` |
| 播放与停止 | `transport` |
| 静音、Solo | `mix` |
| 修改主输出分配 | `routing` |

多个类别用逗号分隔。恢复只读时清空 `PT_MCP_PERMISSIONS` 并重连。`editing`、`session`、`export`、`recording`、`advanced` 的效果更广，按[完整权限说明](reference.md#权限与工程身份)配置。客户端或终端显式传入的环境变量优先于 `.env.local`；文件改了却没生效时，也检查客户端的环境设置。

```text
读取当前工程与目标 → 核对操作范围 → 执行一次 → 重新读取结果
```

超时、断连或等待用户输入时，先检查 Pro Tools 和任务状态。不要自动重复写操作，也不要把重启服务当成操作已完成。`verified` 表示工具完成了它定义的读回检查，不能证明音质、物理输出或所有隐藏状态正确。

## macOS 系统权限与前台操作

系统权限和 `PT_MCP_PERMISSIONS` 中的工程写权限是两回事。服务启动时不会申请系统权限；首次实际进入界面桥时才自动请求缺少的权限。虚拟 HUI 和纯离线工具不会触发自动请求。是否授权由 macOS 决定，用户必须在系统设置中手动授予。

如果不想自动请求，可在客户端环境或 `.env.local` 中设置 `PT_MCP_REQUEST_PERMISSIONS=0` 或 `false`。手动调用 `ui_request_permission` 始终可以重新打开授权入口；完全磁盘访问设置页的自动打开最多一次。

界面实验流程可能把 Pro Tools 切到前台或打开对话框，执行前先取得用户同意。`acknowledge_foreground_control`、`acknowledge_unverified_write_semantics`、`acknowledge_host_limitations` 可以省略，传入时必须是 `true`；这些字段不代替用户同意。`confirm_audio_processing` 省略时默认同意，明确传 `false` 会拒绝；`acknowledge_track_is_not_lfe` 保留用于核实轨道是否为 LFE 的事实性输入。

## 可以直接借用的任务配方

| 场景 | 可以这样说 |
| :--- | :--- |
| 接手工程 | “只读检查工程格式、轨道、标记与播放状态，列出需要我确认的地方。” |
| 检查输出 | “列出音频轨道的主输出分配，标出未分配输出；不要调整映射。” |
| 统一命名 | “先列出以 AMB 开头的轨道和建议名称，采用方案后逐条改名并读回。” |
| 查看片段 | “查询 DX 轨道的音频片段位置，用工程时间基准说明；不要移动片段。” |
| 精确定位 | “先读取时间基准和片段位置，再用样本选区定位到指定范围。” |
| 判断可行性 | “先查 get_capabilities 和命令结构，说明这个版本能否做，不要试写生产素材。” |
| 离线曲线统计 | “读取 `/absolute/path/to/curve.json`，用 `inspect_automation_curve_file` 汇总点数、段数、样本和值范围，并列出警告与限制；不连接 Pro Tools。” |

## 遇到问题，从这里看

| 现象 | 下一步 |
| :--- | :--- |
| `node` / `npm` 找不到 | 安装 Node.js 24+；客户端使用 Node 绝对路径 |
| 缺少依赖或编译文件 | 在项目目录运行 `npm ci --ignore-scripts`、`npm run build` |
| `ECONNREFUSED` / PTSL 端口未连接 | 确认 Pro Tools 已完成加载，检查阻塞对话框，再运行 doctor |
| 服务 ready，但读不到工程 | ready 仅表示 MCP 启动；打开已保存工程后查询 `get_session_info` |
| `catalog unavailable` / 缺目录 | 重新生成描述符，检查 `PTSL_CATALOG_PATH` 是否为绝对路径 |
| 工具存在但写入被拒绝 | 检查权限、工程路径、播放/录音状态与参数，不要直接开启全部权限 |
| private API / unsupported | 主机或授权未开放功能；目录有命令不等于有执行资格 |
| 更新后还是旧名称、旧工具 | 重新构建、重连客户端，并核对实际启动路径 |
| 启动命令一直等待 | stdio 在等待客户端请求，属于正常行为；用 doctor 或 call 验证 |

机器可读诊断使用 `npm run --silent doctor -- --json`。离线自检不能证明 Pro Tools 在线，端口可达也不能证明工程或所有 API 可用。

## 现在不要期待它做什么

自动化断点写入、SignalPath 创建、Clip Gain、Send、插件挂载与静态参数、已有轨移动或排序及外部 Atmos Object 映射已有实验入口，但均未实机验证。界面工作流可能切前台，仍核对工程、走带、控件和写后状态；调用失败或结果未知时不要重试。在线自动化曲线读取和导出依赖 Avid 私有接口授权；`inspect_automation_curve_file` 只检查绝对本地 JSON，不读取工程。AudioSuite、RX Connect 的完整自动化仍不能当作已支持。主输出 ID 查询无法单独判断 Atmos 实际扬声器顺序或听感。详见[能力表](capabilities.md)和[验证记录](validation.md)。

---

[接口与参数](reference.md) · [改进路线](roadmap.md) · [返回首页](../README.md)
