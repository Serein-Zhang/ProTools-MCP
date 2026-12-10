<p align="right"><b>简体中文</b> · <a href="README.en.md">English</a></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/cover-dark.svg">
  <img src="docs/assets/cover-light.svg" alt="动画：输入一句“把 AMB 轨道统一成 AMB_场景_序号”，Pro Tools 编辑窗口里四条 AMB 轨道依次被改名，最后显示读回一致" width="100%">
</picture>

<p align="center"><a href="https://www.bilibili.com/video/BV1od18zLEdA">视频介绍</a></p>

# Pro Tools MCP Control

**你是做声音的，不是给轨道改名的。**

给 Pro Tools 配一个 AI 助理。你用人话交代，它直接在你开着的工程里把杂活干完，干完自己再检查一遍。Claude Code、Codex，或者任何支持 MCP 的智能体都能接。

[快速上手](docs/quickstart.md) · [接口参考](docs/reference.md) · [能力表](docs/capabilities.md) · [验证记录](docs/validation.md) · [更新记录](CHANGELOG.md)

## 一句话装好

不用看文档。对 Codex / Claude / 大肥鱼 / Grok / 豆包……豆包算了，说：

```text
oi！帮我装一下 https://github.com/Serein-Zhang/ProTools-MCP ，然后以最直白、最简单、最不绕弯子的方式告诉我，你能帮我干啥了。
```

它会自己克隆、构建、自检，再把服务登记到你正在用的客户端。装完重启一下客户端，打开 Pro Tools 工程，就可以开始使唤它了。

<sub>给 AI 看的安装步骤在 [docs/ai-install.md](docs/ai-install.md)。想自己动手，往下翻到[手动安装](#手动安装)。</sub>

## 眼熟吗

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/pain-dark.svg">
  <img src="docs/assets/pain-light.svg" alt="凌晨 3:17 的手机锁屏，四条微信消息：导演说明早 9 点听终混还想再改片头，助理把轨道叫成了 Audio 1.dup3，交付群里 QC 退回了响度超标的文件，制片说新 EDL 发来了" width="100%">
</picture>

## 以前和现在

```diff
- 接手一个 💩 山工程，翻半天才知道里面有什么
+ “给这个工程做个体检”

- 双击轨道名，改，回车，下一条，再来六十遍
+ “AMB 轨道统一成 AMB_场景_序号，先给我看方案”

- 在上世纪的 I/O 菜单里，一条条点开查主输出
+ “哪些轨道没挂主输出？”

- 导演又双叒叕改版，两版 EDL 逐行对到眼花
+ “对比这两版 EDL，出一张 conform 清单”

- 交付前夜，挨个文件从头听响度
+ “按 Netflix 标准把这个文件夹查一遍”
```

## 交给它的活

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/poster-routing-dark.svg">
  <img src="docs/assets/poster-routing-light.svg" alt="路由检查：六条轨道连到三条总线的连线图，两条轨道被标出未分配主输出" width="100%">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/poster-conform-dark.svg">
  <img src="docs/assets/poster-conform-light.svg" alt="导演又双叒叕改版了：新旧两版 EDL 时间线对比，标出保留、前移、删除和新增的段落" width="100%">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/poster-qc-dark.svg">
  <img src="docs/assets/poster-qc-light.svg" alt="交付前夜，你可以去睡觉：五个文件的响度点图，目标 −23 LUFS，一个文件超标 3.4 LU" width="100%">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/poster-automation-dark.svg">
  <img src="docs/assets/poster-automation-light.svg" alt="自动化（实验中，尚未实机验证）：一条平滑的音量淡入曲线，对比手推出来的台阶状曲线" width="100%">
</picture>

## 它凭什么不会把工程改坏

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/flow-dark.svg">
  <img src="docs/assets/flow-light.svg" alt="工作流程：你对 AI 智能体说话，智能体调用本机 MCP 服务；服务先核对工程，再经 PTSL、界面桥、虚拟 HUI 操作 Pro Tools，或用离线工具处理文件，最后读回核对" width="100%">
</picture>

每次动手前，它先确认你开着的是不是说好的那个工程，不是就拒绝。改完重新读一遍，对不上就报错停下，不会自己重试。写权限分 11 类，可以一类类放开，也可以全关掉只读。

## 练到哪一步了

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/coverage-dark.svg">
  <img src="docs/assets/coverage-light.svg" alt="验证覆盖：读取类功能和轨道、标记、选区、主输出的写入已在真实 Pro Tools 上验证；轨道状态和界面命令部分验证；剪辑、导入导出和虚拟 HUI 尚未实机验证" width="100%">
</picture>

每一格的日期、测试方法和踩过的坑，都记在[验证记录](docs/validation.md)里。实测环境是 Pro Tools 26.4.1 和 26.11.1。

## 动手前先知道

- 11 类工程写权限默认全开。只想让它看、不想让它改，在 `.env.local` 里写一行 `PT_MCP_PERMISSIONS=`（值留空），重连客户端。
- macOS 系统权限与工程写权限分开：首次进入界面桥时才自动请求所需系统权限；虚拟 HUI 和纯离线工具不会触发。是否授权由 macOS 决定，用户必须在系统设置中手动授予。设置 `PT_MCP_REQUEST_PERMISSIONS=0` 或 `false` 可关闭自动请求；手动调用 `ui_request_permission` 仍可重新打开授权入口。完全磁盘访问设置页的自动打开最多一次。
- 工程里开着编组时，静音、独奏会跟着编组走。实测里一个覆盖全部轨道的编组，让“静音一条”变成了“静音全部”。现在写静音、独奏前，服务会先读编辑窗口的编组列表，有生效的编组就拒绝、什么都不发；在 Pro Tools 里挂起编组后再调就放行。万一还是扩散了，报错里会列出每条被带动的轨原来的状态，方便逐条恢复。（已在测试工程上实机验证。）
- “读回一致”只说明查过的字段对上了。声音对不对，还得你自己听。
- 需要 Avid Private API 的 PTSL 命令不提供：读播放列表元素、按断点读写自动化、scrub、菜单回调。Pro Tools 26.11.1 和 26.11.2 实机都返回“Private API has not been enabled in this session”，普通用户的 Pro Tools 用不了，服务在发送前直接拦截。写音量自动化用虚拟 HUI 的 `hui_write_fader_ramp`；按时间读回自动化曲线目前做不到。
- 播放列表读取只读：`get_track_playlists` 用 `track_id` 或在完整轨道快照中唯一精确匹配的 `track_name` 选轨，返回该轨的播放列表元数据。分页默认 `offset=0`、`limit=50`，`limit` 最大 500；按实际返回行数推进，满页不代表结束。宿主 `UnsupportedCommand` 映射为 `unsupported_command`；MCP 错误为 `isError:true`、`verified:false` 并保留原始 PTSL 明细。播放列表里的片段元素读不到，看时间线摆放用 `get_timeline_clips`。
- `create_signal_path_experimental` 尝试原生创建：Pro Tools 26.11 的 Bus 曾返回未实现，Object/Bed 要求内置渲染器，不能代替外部 Atmos 映射。另有五个实验界面工作流，覆盖片段增益、发送、插件、轨道结构与外部 Renderer Object；前台操作须先取得用户同意，辅助功能结构不可辨识时停止。`acknowledge_foreground_control`、`acknowledge_host_limitations` 可省略，传入时必须为 `true`；`confirm_audio_processing` 省略默认为同意，明确传 `false` 会拒绝。流程尚未实机验证。`QuitProTools` 始终硬阻止。
- 读磁盘的五个工具（`inspect_session_file`、`compare_session_files`、`list_session_backups`、`read_transcripts`、`read_waveform_cache`）看到的是文件上次落盘的内容，不含没保存的改动；它们只读，不改任何文件。自动化、插件参数、发送、片段增益、速度不解码。转写里的词位置是素材文件内的 samples，单位只在 48 kHz 素材上核实过。
- `get_session_changes` 比较的是两次读取：Pro Tools 26.11.1 接受事件订阅但实测不推送，所以改了又改回去的变化看不到。
- 新工具和参数的说明不等于新增实机验证；离线检查或历史版本记录不代表本轮已在 Pro Tools 实机验证，状态以[验证记录](docs/validation.md)为准。
- 服务本身不联网，但它读到的轨道名、标记、路径，会经你的智能体发给背后的模型。
- 独立项目，不是 Avid 官方产品。

<details>
<summary>全部能力一览</summary>

| 场景 | 内容 |
| :--- | :--- |
| 接手工程 | 读取工程格式、轨道、播放列表、Clip List、时间线片段、标记、选区、走带状态；生成工程报告，列出离线文件和用到的插件 |
| 批量整理 | 新建、改名、删除轨道，设置颜色、高度和静音、独奏等状态；新轨可指定插入位置；已有轨道移入文件夹或重排有实验界面入口，受控件识别限制 |
| 播放列表 | `get_track_playlists` 读取轨道的原始播放列表元数据，支持分页 |
| 定位与路由 | 按时间码或样本设置选区；查看和修改轨道主输出 |
| 改版对位 | 解析 EDL，比较新旧版本，生成 conform 变更清单 |
| 交付检查 | 响度、true peak、静音段、文件格式 QC，生成交付清单；离线运行，不需要打开 Pro Tools |
| 存档与历史 | `inspect_session_file` 不开 Pro Tools 直接读已保存的 `.ptx`：轨道与文件夹层级、时间线摆放、片段、素材、标记；`list_session_backups` 列出全部备份并标出哪一份开始不一样；`compare_session_files` 比两个版本，轨道按 ID 配对，分得清改名和增删 |
| 台词与波形 | `read_transcripts` 在 Pro Tools 的语音转写缓存里按词或短语检索，给出素材内的位置；`read_waveform_cache` 读波形峰值缓存，找有声段和峰值。都是离线读工程文件夹里的缓存 |
| 变化跟踪 | `get_session_changes` 报告打开的工程从上次查看到现在变了什么：轨道、状态、标记、选区、走带、片段列表，可选时间线摆放 |
| 菜单命令 | 执行 PTSL 没有开放的 129 条菜单、窗口和 AudioSuite 命令，包括 RX Connect 发送与渲染 |
| 推子控制 | 通过虚拟 HUI 控制推子、选择、静音、独奏，播放时实时写入音量自动化（尚未实机验证） |

- 当前注册 77 个工具，其中六个是实验工具；它们尚未在 Pro Tools 实机验证，可能因宿主或界面结构而拒绝。
- 对照 Pro Tools 26.11.1 的 168 条 PTSL 命令，152 条有专用工具或动作，16 条硬拦截（其中 9 条需要 Avid Private API）。运行 `npm run ptsl:coverage`，用本机描述符查看每条命令的入口与版本差异。覆盖不代表宿主授权或实机验证。
</details>

<details>
<summary>给开发者：和直接调用 PTSL 相比多了什么</summary>

- 写入前核对工程：每个写操作必须带上 `get_session_info` 返回的工程路径，当前打开的不是这个工程就拒绝。
- 写入后读回比对：与预期不一致时报错，失败不自动重试。
- `event_command` 的订阅、轮询、退订要使用同一个 MCP 进程。轮询使用限时服务端流，每次最多取一个事件；超时不等于收到事件，原生错误会保留。
- 权限分级：11 类写权限默认全部开启，可单独配置。未分类的原生命令走 `advanced` 权限，并在 policy 中标为未分类；执行前要求走带停止且未录音待命。`QuitProTools`、注册/授权/激活命令以及批执行和批控制命令始终硬阻止；`GetBatchJobStatus` 只读。已知私有查询发送给主机，主机拒绝时不绕过；命令 `146`/`150` 的写入仍只能通过专用实验写工具。
- PTSL 之外：菜单命令走辅助功能界面桥，推子和播放时的实时音量自动化走虚拟 HUI，交付检查是不依赖 Pro Tools 的离线工具。
- 中文界面：在中文版 Pro Tools 上实测，修过片段列表只认英文表头、标记标尺名称不同等本地化问题。

</details>

### 安全档位

除了权限类别，还可以选这套工具管多严。在客户端里输入 `/security FULL`（Claude Code 需先跑一次 `npm run install-skill -- --client claude` 装上这条命令），或直接对 AI 说“安全档位调到 FULL”，它会调用 `set_security_level`。选择保存在 `~/.protools-mcp-control/security.json`，本机各客户端共用，改完立即生效，不用重启。

| 档位 | 效果 |
| --- | --- |
| `READONLY` | 只读，所有写操作都拒绝 |
| `GUARDED`（默认） | 全部检查都开：写操作要带工程路径、走带要停、失败不重试；AI 按 Skill 的规矩先确认、对不上就停 |
| `RELAXED` | 少打扰：工程路径自动补；界面动作在发出前被拒（失焦、你动了鼠标、菜单没收起）自动重试 3 次；AI 不再逐项确认、不再自己另存备份（服务替它留写前快照，见下），遇到对不上的先跳过，最后一并汇报 |
| `FULL` | 完全放权：再加上走带在播或待录时也能写、上一条写入结果未知不再挡后面、被策略禁止的命令（退出 Pro Tools、批处理、Private API 命令）交给主机裁决、界面重试 8 次；AI 全程自己拿主意 |

`PT_MCP_SECURITY` 设启动时的默认档位，`PT_MCP_SECURITY_MAX` 设上限（运行时调不过它）。任何档位都不变：结果未知的写入不会自动重发；界面桥自己的检查只重试、不跳过；连接注册与 API 激活不经工具。`FULL` 的各项放开目前只有离线测试，没有实机跑过。

写前快照：只要档位允许写，服务在写入每个“已存盘版本”之前，先把磁盘上的 `.ptx` 复制到 `~/.protools-mcp-control/snapshots/`（每个工程留最近 20 份；`PT_MCP_SNAPSHOTS=off` 关掉）。它保住的是上次保存时的状态，不含没保存的改动；返回的 `warnings` 里有 `PRE_WRITE_SNAPSHOT`，可以拿 `compare_session_files` 对比。复制失败只给警告，不拦写入。这一层目前只有离线测试。

## 手动安装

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

Claude Code（带上 `--scope user`，否则只在当前目录生效）：

```sh
claude mcp add --scope user protools-mcp-control -- "$(node -p 'process.execPath')" "$PWD/scripts/launch.mjs"
```

Codex：

```sh
codex mcp add protools-mcp-control -- "$(node -p 'process.execPath')" "$PWD/scripts/launch.mjs"
```

Claude 桌面应用：先打成扩展包，再把 `artifacts/` 里的 `.mcpb` 拖进 设置 → 扩展。写权限类别、PTSL 地址等在扩展的「配置」里改。

```sh
npm run pack-mcpb
```

服务启动时不会申请系统权限；首次实际进入界面桥时才自动请求缺少的系统权限，虚拟 HUI 和纯离线工具不会触发。macOS 决定是否授权，用户必须在系统设置中手动授予。设置 `PT_MCP_REQUEST_PERMISSIONS=0` 或 `false` 可关闭自动请求；手动调用 `ui_request_permission` 始终可重新打开授权入口。完全磁盘访问设置页的自动打开最多一次；需要界面桥时可由 AI 明确调用 `ui_request_permission`。macOS 27 的辅助功能名称为 System & App Protection Override。也可由用户在仓库根目录明确运行 `native/build/self-responsible native/build/PTUIBridge.app/Contents/MacOS/PTUIBridge --request-permissions`；这会打开系统提示或设置页，不要在用户未明确要求时运行。`npm run pack-mcpb -- --with-catalog` 会把本机的 PTSL 命令描述一起打进去，只在给自己装时用。

其他支持本机 stdio 的客户端：command 填 Node 的绝对路径，参数填 `scripts/launch.mjs` 的绝对路径。

### 给 AI 装上使用说明

工具接上了，AI 不一定会用。它得知道 Pro Tools 里的选区、文件夹、编组是怎么回事，也得知道这套工具该按什么顺序调。仓库里带了一份写给 AI 的 Skill（[skills/protools-control](skills/protools-control/SKILL.md)），把它装进你用的客户端：

```sh
npm run install-skill -- --client codex      # 或 claude、antigravity、omp、agents，多个用逗号隔开
```

装完重启客户端。里面有 Pro Tools 的操作逻辑、77 个工具的说明、参数、界面限制和报错对照表。更新仓库或新增工具后，在客户端重装/更新 Skill：重跑 `npm run install-skill -- --client <客户端>`，再重启客户端；加 `--check` 可以看已安装的副本是不是最新的。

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

界面桥的全部源码都在本仓库的 `native/ui-bridge/`，不依赖任何别的工程。`zsh native/build.sh --test` 还会顺带跑界面桥的单元测试。配置本地签名证书（`PT_MCP_SIGN_KEYCHAIN`、`PT_MCP_SIGN_IDENTITY`、`PT_MCP_SIGN_PASSWORD_FILE`）后，重新编译不需要重新授权辅助功能。

虚拟 HUI 的 MIDI 端口随 MCP 进程创建和销毁，客户端退出后端口消失。在有常驻方案之前，不建议在 Pro Tools 的 Peripherals 中添加该控制器，否则客户端退出时可能弹出“无法与 HUI 通讯”。

虚拟 HUI 的不足：推子值是 HUI 原始位置（0–16383），不是 dB；没有采样入口，读不回已有的自动化曲线；音量自动化只能在播放时实时写入。这部分尚未实机验证。

## 开发

```sh
npm run check     # 类型检查 + 离线测试
npm run build     # 客户端运行 dist/，修改 src 后需重新构建并重连客户端
```

PTSL 连接参数以 `contract/ptsl-contract.json` 为准，`npm test` 会检查实现与契约是否一致。Pro Tools 在线并打开已保存的工程时，`npm run smoke` 执行完整的只读检查。

工程文件、音频、`.env.local` 和 `.local/` 下的报告不进入 Git。提交 issue 时可附上 `npm run --silent doctor -- --json` 的输出，提交前请删除其中的工程名、路径和素材信息。

后续计划见[改进路线](docs/roadmap.md)。

## 许可证

本项目原创代码与文档按 [MIT 许可证](LICENSE) 授权。PTSL 命令 ID/名称清单 `contract/ptsl-commands-26.11.1.json` 及相关 Avid PTSL 描述符内容不在 MIT 授权范围内；相关权利归 Avid Technology, Inc. 所有。来源与范围见 [NOTICE.md](NOTICE.md)。

---

<sub>[Avid 开发者网站](https://developer.avid.com/) · [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) · 功能评估参考 [skrul/protools-mcp-server](https://github.com/skrul/protools-mcp-server)</sub>
