<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/cover-dark.svg">
  <img src="docs/assets/cover-light.svg" alt="Pro Tools 编辑窗口示意：AMB 1 被改名为 AMB_Street_01，并标注读回一致" width="100%">
</picture>

# Pro Tools MCP Control

**让你的 Pro Tools 回到 21 世纪。**

接上 Claude Code、Codex 这类 AI 智能体，给自己配一个真能动手干活的后期助理。

### 还在为接手的 💩 山工程发狂吗？

`Audio 1.dup3`、`新建轨道 27`、`DX_final_最终版_改2` 挤成一团。离线文件有几个、插件用了哪些，只能一条条翻。

交给助理，先给工程做一次体检：轨道、片段、离线文件、插件，一份报告全列清楚。然后按你定的规则批量改名，改完一条条读回核对。

### 还在跟上世纪的 I/O 逻辑较劲吗？

几十条轨道的主输出，只能在路由菜单里一条条点开看，一条条改。

一句话让它列出所有没挂主输出、挂错输出的轨道。你点头之后它逐条改好，每改一条都读回确认。

### 还在因为便宜控台搓出来的僵硬自动化而绝望吗？

推子一抖就是一个台阶，一条平滑的淡入要推十遍。

把曲线写成时间点交给它。播放时，助理通过虚拟 HUI 按曲线推推子，直接写进音量自动化。<sub>实验功能，尚未实机验证</sub>

### 导演又改版了？

新剪辑一来，哪段挪了、哪段删了、哪段是新加的，只能对着两版 EDL 逐行比。

把新旧两版 EDL 丢给它，直接出 conform 变更清单：保留、移动（附偏移量）、删除、新增，精确到帧，还能换算成样本。

### 交付前一晚还在挨个查响度？

几十个文件，响度、true peak、头尾有没有静音、文件名对不对、有没有漏文件，只能一个个打开看。

离线批量检查，Pro Tools 都不用开。按 EBU R128、ATSC A/85、Netflix 标准，每个文件给出通过、警告或不通过，并写明原因。交付目录按命名规则过一遍，缺的、多的、重名的都会列出来。

---

你只管交代规则，脏活累活交给助理。它先读工程、列出修改清单，等你确认后才动手；每一步都重新读取核对，发现打开的不是你说的那个工程就拒绝执行。

这是一个本机运行的 MCP 服务，适合对白剪辑、声音设计和混录前的工程准备。

[快速上手](docs/quickstart.md) · [接口参考](docs/reference.md) · [能力表](docs/capabilities.md) · [验证记录](docs/validation.md) · [更新记录](CHANGELOG.md)

## 全部能力

| 场景 | 内容 |
| :--- | :--- |
| 接手工程 | 读取工程格式、轨道、Clip List、时间线片段、标记、选区、走带状态；生成工程报告，列出离线文件和用到的插件 |
| 批量整理 | 新建、改名、删除轨道，设置颜色、高度和静音、独奏等 13 种状态；新建、修改、删除标记 |
| 定位与路由 | 按时间码或样本设置选区；查看和修改轨道主输出 |
| 改版对位 | 解析 EDL，比较新旧版本，生成 conform 变更清单 |
| 交付检查 | 响度、true peak、静音段、文件格式 QC，生成交付清单；离线运行，不需要打开 Pro Tools |
| 菜单命令 | 执行 PTSL 没有开放的 129 条菜单、窗口和 AudioSuite 命令，包括 RX Connect 发送与渲染 |
| 推子控制 | 通过虚拟 HUI 控制推子、选择、静音、独奏，播放时实时写入音量自动化 |

## 和直接调用 PTSL 的区别

- **写入前核对工程。** 每个写操作必须带上 `get_session_info` 返回的工程路径。当前打开的不是这个工程，请求直接被拒绝，不会改到别的工程上。
- **写入后读回比对。** 写操作完成后重新读取目标状态，与预期不一致时报错。失败不自动重试。
- **权限分级。** 写权限分 11 类，可以单独开启，也可以完全只读。退出 Pro Tools、启用私有 API、批处理任务等命令始终禁止；Pro Tools 升级后新增、尚未归类的命令默认禁止。
- **覆盖 PTSL 之外的操作。** PTSL 没有的菜单命令走辅助功能界面桥，推子和实时自动化走虚拟 HUI，交付检查是不依赖 Pro Tools 的离线工具。
- **支持中文界面。** 在中文版 Pro Tools 上实测，修复了片段列表只识别英文表头、标记标尺名称不同等本地化问题。

## 示例

```text
你    把 AMB 开头的轨道统一改成 AMB_场景_序号，先列方案，不要直接改。

AI   当前工程 EP03_Mix_v12，共 4 条 AMB 轨道，建议改为：
       AMB 1       →  AMB_Street_01
       AMB 2       →  AMB_Street_02
       AMB room    →  AMB_Room_01
       AMB rain    →  AMB_Rain_01
     确认后逐条修改，完成后重新读取轨道列表核对。

你    确认。

AI   4 条已改名，读回结果与方案一致，其他轨道未变化。
```

## 验证情况

| 功能 | 状态 |
| :--- | :--- |
| 读取工程、轨道、片段、标记、工程报告 | 实机验证 |
| 轨道新建、改名、删除、选择；标记增删改；选区设置 | 实机验证 |
| 主输出读写 | 能读回 ID；扬声器顺序和实际听感需人工确认 |
| 剪辑、spot、导入、导出 | 已封装，未在正式素材上验证；`spot_clips` 实机调用失败过一次 |
| 界面命令 | 界面状态读取、RX Connect 开关实机通过；中文界面下有 3 条命令找不到菜单 |
| 虚拟 HUI | 未实机验证 |
| 交付检查 | 离线测试覆盖 |

实测环境为 Pro Tools 26.4.1；26.11.1 上做过只读核对，写入未复测。日期、样本数据和已知问题见[验证记录](docs/validation.md)。

## 使用前须知

- 11 类写权限默认全部开启。只想读取时，在 `.env.local` 写入 `PT_MCP_PERMISSIONS=`（值留空），重连客户端即为只读。
- 工程里启用了编组时，静音、独奏这类状态会随编组一起变化。实测中一个覆盖全部轨道的编组让单轨静音变成了全部轨道静音。修改这类状态前先挂起编组。
- 读回一致只代表被检查的字段一致，不代表音质、物理输出或其他隐藏状态正确。
- 自动化曲线的直接读写依赖 Avid 未开放的私有接口，目前不支持；音量自动化可以通过虚拟 HUI 实时写入。
- 服务本身不联网，但读到的轨道名、标记和路径会由 AI 客户端发送给它使用的模型。
- 本项目是独立实现，不是 Avid 官方产品。

## 安装

需要 macOS、Node.js 24+、Python 3，以及安装在同一台电脑上的 Pro Tools。

```sh
git clone https://github.com/Serein-Zhang/ProTools-MCP.git
cd ProTools-MCP
npm ci --ignore-scripts
npm run build
```

从本机 Pro Tools 安装包中提取命令目录。这一步只读取描述文件，不连接 Pro Tools，也不修改工程：

```sh
python3 -m venv .local/catalog-venv
.local/catalog-venv/bin/python -m pip install protobuf
.local/catalog-venv/bin/python scripts/discover-ptsl.py
```

离线自检：

```sh
npm run doctor -- --offline
```

### 接入 AI 客户端

Claude Code：

```sh
claude mcp add protools-mcp-control -- "$(node -p 'process.execPath')" "$PWD/scripts/launch.mjs"
```

Codex：

```sh
codex mcp add protools-mcp-control -- "$(node -p 'process.execPath')" "$PWD/scripts/launch.mjs"
```

其他支持本机 stdio 的客户端：command 填 Node 的绝对路径，参数填 `scripts/launch.mjs` 的绝对路径。

### 第一次查询

在 Pro Tools 中打开一个已保存的工程，然后运行：

```sh
npm run doctor
npm run call -- get_session_info
```

返回工程名和采样率即表示连接成功。之后可以在 AI 客户端中输入：

> 读取当前工程的轨道、标记和走带状态，给出概览，不做任何修改。

按需开启权限、常见报错的处理方法见[快速上手](docs/quickstart.md)。

## 界面命令与虚拟 HUI

这两组工具需要先编译原生组件：

```sh
zsh native/build.sh
```

界面桥源码位于 `native/plugin-src/`，是 Stream Deck 插件原生桥和命令表的副本，两边共用同一份实现。插件更新后，将新文件复制到这里再重新编译；也可以用 `PT_MCP_PLUGIN_NATIVE`、`PT_MCP_PLUGIN_CATALOG` 直接指向插件目录。配置本地签名证书（`PT_MCP_SIGN_KEYCHAIN`、`PT_MCP_SIGN_IDENTITY`、`PT_MCP_SIGN_PASSWORD_FILE`）后，重新编译不需要重新授权辅助功能。

虚拟 HUI 的 MIDI 端口随 MCP 进程创建和销毁，客户端退出后端口消失。在有常驻方案之前，不建议在 Pro Tools 的 Peripherals 中添加该控制器，否则客户端退出时可能弹出“无法与 HUI 通讯”。

## 开发

```sh
npm run check     # 类型检查 + 离线测试
npm run build     # 客户端运行 dist/，修改 src 后需重新构建并重连客户端
```

PTSL 连接参数以 `contract/ptsl-contract.json` 为准，`npm test` 会检查实现与契约是否一致。Pro Tools 在线并打开已保存的工程时，`npm run smoke` 执行完整的只读检查。

工程文件、音频、`.env.local` 和 `.local/` 下的报告不进入 Git。提交 issue 时可附上 `npm run --silent doctor -- --json` 的输出，提交前请删除其中的工程名、路径和素材信息。

后续计划见[改进路线](docs/roadmap.md)。

---

<sub>[Avid 开发者网站](https://developer.avid.com/) · [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) · 功能评估参考 [skrul/protools-mcp-server](https://github.com/skrul/protools-mcp-server)</sub>
