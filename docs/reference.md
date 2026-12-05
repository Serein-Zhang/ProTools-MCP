# 使用与接口参考

[返回首页](../README.md) · [开始使用](quickstart.md) · [精排教程](index.html)

本机运行的 Pro Tools MCP 服务，提供 **81 个 MCP 工具**：包括七个实验写入/界面工作流，以及工程查询、轨道与选区操作、设置、剪辑及媒体工作流、自动化与播放列表读取、离线曲线统计和通用原生命令入口。能力目录按 **27 个功能组**解释读、写、删除命令之间的关系。

历史验证（0.3.0）：当时发现 **165 个命令的结构定义**，其中 44 个明确只读命令获得实机 API 成功响应；临时标记、空轨道、主输出分配、精确选区及设置的 **24 种写命令**完成受控读回与清理验证。版本 **0.3.0** 通过 154 项离线测试与新进程的 43 工具发现/只读检查。这不表示 165 个命令均已实机验证，也不表示覆盖 Pro Tools 的全部界面功能。插件界面、AudioSuite、RX Connect 和任意 GUI 控制尚未实现。具体历史证据见 [验证记录](validation.md)。

0.3.0 新增 22 个工具，已实机检查专用轨道、路由、选区与六组设置的写入和恢复；片段编辑、导入导出及工程切换包装尚未在生产素材上试写。工具已注册、离线测试通过或返回 `verified: true`，分别代表不同范围的证据；不能据此宣称所有参数、主机版本和下游音频效果均已验证。功能对应关系及限制见 [能力表](capabilities.md)。
实验工具要求逐字匹配的工程路径、相应权限和停止且未录音待命的走带。五个 `ui_*_experimental` 需要用户同意前台操作，可能激活应用或打开对话框；`acknowledge_foreground_control`、`acknowledge_unverified_write_semantics`、`acknowledge_host_limitations` 可省略，传入时必须为 `true`，这些字段本身不代替用户同意。工具持有操作锁、单次发送并读回；辅助功能结构不可信时拒绝，不接受调用方坐标或脚本。宿主接受不等于验证，超时或部分送达不要重放。实验项尚未实机验证，具体参数见 [Skill 工具说明](../skills/protools-control/references/tools.md#实验写入与界面工作流)。


这是独立实现的项目。`skrul/protools-mcp-server` 用作功能评估参考，本项目不是它的 fork。

## 安装与启动

需要 Node.js 24+。实机检查还需要运行中的 Pro Tools；当前验证环境为 macOS、Pro Tools 26.4.1 / PTSL 2026.4。

```sh
未分类的原生命令由 `execute_command` 使用 `advanced` 权限，policy 明确标记未分类，并要求 transport 已停止且未录音待命。退出 Pro Tools、注册/授权/激活及批执行/批控制命令仍硬阻止；`GetBatchJobStatus` 只读。已知私有查询仍会发送给主机，主机授权拒绝不会被绕过；命令 `146`/`150` 的写入仍须由专用实验写工具处理。
npm ci --ignore-scripts
npm run check
npm run build
```

通用命令入口需要本机生成的目录文件。生成脚本需要 Python 的 `protobuf` 包；可使用已有环境，或建立本地环境：

```sh
python3 -m venv .local/catalog-venv
.local/catalog-venv/bin/python -m pip install protobuf
.local/catalog-venv/bin/python scripts/discover-ptsl.py
```

脚本默认只读取已安装 Pro Tools 的 `libPTSL.dylib` 中的描述符，生成 `.local/ptsl-descriptor.json`。它不会加载该库、连接 Pro Tools、激活 API 或执行命令。也可指定自己取得的官方 SDK 文件：

```sh
python3 scripts/discover-ptsl.py --descriptor-set /absolute/path/to/ptsl-descriptor.pb
# 直接使用 .proto 时还需要 protoc：
python3 scripts/discover-ptsl.py --proto /absolute/path/to/PTSL.proto
```

`.local/` 不进入 Git。换机器或升级 Pro Tools 后，需要在目标机器重新生成目录并验证。生成文件不是随项目分发的 SDK；通用入口以及新增的轨道结构、设置、编辑和工作流封装需要本机目录。没有目录时，基础专用查询/操作和静态 `get_capabilities` 仍可使用，依赖目录的工具会明确报错。

```sh
cp .env.example .env.local
node scripts/launch.mjs
```

启动器加载不进 Git 的 `.env.local`，并自动发现本机目录文件。服务使用 stdio，等待 MCP 客户端请求；终端没有交互提示是正常现象。stdout 只输出协议消息，日志使用 stderr。`npm start` 直接启动编译结果，使用进程环境变量，不加载 `.env.local`。

## 工具

| 工具 | 用途 | 权限 |
| --- | --- | --- |
| `get_server_status` | 配置、权限和限制；不证明 Pro Tools 在线 | 只读 |
| `get_capabilities` | 27 个功能组、读写删对应关系和已知主机限制 | 只读、可离线 |
| `get_session_info` | 当前工程身份、采样率、帧率和 PTSL 版本；无工程时 `session: null` | 只读 |
| `get_track_list` | 最新轨道列表、筛选、分页 | 只读 |
| `get_clip_list` | 包含未使用素材的 Clip List，筛选、分页 | 只读 |
| `convert_time` | 通过 Pro Tools 换算采样、时间码、秒、ticks 等位置单位 | 只读 |
| `get_task_status` | 查询已知任务编号，区分进行中、等待用户与终态 | 只读 |
| `set_track_state` | 按轨道 ID 修改 13 种状态并读回；具体类别见下表 | `mix` / `navigation` / `tracks` / `recording` |
| `rename_track` | 按轨道 ID 改名、拒绝重名并读回 | `tracks` |
| `create_tracks` / `delete_tracks` | 创建并确认新轨道 IDs；可选 `insertion_point_position`（`TIPoint_Before` / `After` / `First` / `Last`）指定位置并核对父文件夹与同级顺序；按 IDs 和预期名称删除轨道及其内容 | `tracks` |
| `set_track_properties` | 一次修改高度、timebase 或从 1 开始的颜色索引，并读回 | 高度为 `navigation`；其余为 `tracks` |
| `get_track_outputs` | 查询单个轨道的主输出 signal-path IDs | 只读 |
| `get_track_playlists` | 按 `track_id` 或唯一 `track_name` 列出轨道的播放列表（原样返回，分页） | 只读 |
| `get_playlist_elements` | 按 `playlist_id` 或 `playlist_name` 读取播放列表元素，可选时间范围与时间格式，分页；在未开放 Private API 的主机上返回 `private_api_not_enabled`（26.11.1 实测如此） | 只读 |
| `set_track_outputs` / `clear_track_outputs` | 设置或清除单轨主输出分配并读回；不创建/删除总线 | `routing` |
| `get_editor_settings` / `set_editor_settings` | 查询/修改 5 个编辑器设置组 | 读取只读；修改为 `navigation` |
| `get_session_settings` / `set_session_settings` | 查询/修改 9 个工程格式和时间设置组 | 读取只读；修改为 `session` |
| `get_transport_modes` / `set_transport_modes` | 查询/修改回放模式或录音模式；不启动 transport | 读取只读；修改为 `transport` / `recording` |
| `get_timeline_clips` | 音频时间线事件及采样位置，包含明确标记的淡化事件 | 只读 |
| `get_timeline_selection` | 当前 timeline 选区、播放起点与 roll，按时间码返回 | 只读 |
| `get_edit_selection` | 精确样本 edit 选区、实际编辑轨道 IDs 和明确选中轨道 IDs | 只读 |
| `select_tracks` | 用新鲜轨道 IDs 执行 replace/add/subtract，读回明确选中状态 | `navigation` |
| `set_timeline_range` | 用样本字符串设置精确选区，保留 roll 和未指定的播放起点 | `navigation` |
| `get_markers` | Memory Locations 查询、筛选、分页 | 只读 |
| `get_transport_state` | 播放状态和录音待命状态 | 只读 |
| `set_timeline_selection` | 设置选区并读回检查 | `navigation` |
| `create_marker` / `edit_marker` / `delete_marker` | 单个主标尺点标记操作并读回检查 | `markers` |
| `play` / `stop` | 按当前状态播放或停止；`play` 在录音待命/录音状态下拒绝，`stop` 从任何状态停下走带（包括结束正在进行的录音，已录内容保留） | `transport` |
| `rename_clip` | 从新鲜 Clip List ID 定位唯一预期名称、改名并读回；不重命名源文件 | `editing` |
| `edit_timeline` | 将剪切/复制/粘贴/清除/trim/repeat 等操作绑定到预期样本选区和编辑轨道 IDs | `editing` |
| `spot_clips` | 将已知 Clip List IDs 放置到指定音轨 ID 的样本位置；结果需另查时间线 | `editing` |
| `session_command` | create/open/close/save/save_as，校验原生参数并返回前后身份 | `session` |
| `media_command` | 音频/视频/工程数据导入及 mix/clips/AAF/text/transcription 导出、bounce | `export` |
| `history_command` | undo/redo，1–100 层；可能影响 MCP 之外产生的历史操作 | `editing` |
| `list_commands` | 搜索、分页查看本机命令目录 | 只读、可离线 |
| `describe_command` | 查看请求结构、枚举、权限及嵌套类型 | 只读、可离线 |
| `execute_command` | 校验参数并请求执行一个目录中的原生命令 | 按命令分类 |
| `inspect_automation_curve_file` | 检查本地曲线 JSON 并返回统计；不连接工程或调用 PTSL | 只读、离线 |
| `set_track_automation_curve_experimental` | 原生断点单次写入，保留主机回包并尝试独立读回 | `mix` |
| `create_signal_path_experimental` | 尝试原生创建信号路径，不提供外部 Atmos 映射 | `routing` |
| `ui_clip_gain_experimental` | 精确片段的增益/显示/旁通/包络实验流程 | `editing` |
| `ui_send_experimental` | 当前选中轨的发送分配与静态电平实验流程 | `routing` |
| `ui_plugin_experimental` | 当前选中轨的插入槽与静态参数实验流程 | `mix` |
| `ui_track_structure_experimental` | 已有轨道的文件夹移动和重排实验流程 | `tracks` + `navigation`；特定路由分配另需 `routing` |
| `ui_atmos_object_experimental` | 外部 Renderer Object 的路径、映射与指定轨道实验流程 | `routing` + `navigation` |

## 实验入口的边界

自动化断点、SignalPath、Clip Gain、Send、插件、轨道结构与外部 Renderer Object 已有实验入口，但均未实机验证；它们只在权限、工程、走带及界面身份可证明时尝试，不保证主机接受或可识别全部控件。结果未知时不要重发。`QuitProTools` 继续硬阻止。

原生限制与风险证据照实保留：自动化读写依赖 Avid Private API 授权，未授权时返回 `private_api_not_enabled`，不绕过、不回退 HUI；`SetTrackControlBreakpoints` 的 schema 存在不代表可用；`CreateSignalPath` 的回包本身不能证明输出分配已生效。

## 自动化曲线读取、导出与离线统计

`get_track_automation_curve` 只读当前轨道断点；`export_track_automation_curve` 通过 PTSL 将**主输出 Volume** 的断点写入独立 JSON 文件。导出要求 `export` 权限、已打开且与 `expected_session_path` 完全匹配的工程、唯一的 `track_id` 或 `track_name`、已存在的绝对 `output_directory`，以及单层且以 `.json` 结尾的 `file_name`。它只创建新文件，不改工程或覆盖现有目标；目标文件已存在时需另选名称。

```json
{
  "expected_session_path": "/absolute/path/to/session.ptx",
  "track_id": "<fresh-track-id>",
  "output_directory": "/absolute/path/to/curves",
  "file_name": "DX_01-volume.json"
}
```

`inspect_automation_curve_file` 是只读离线工具，唯一必填参数 `file_path` 为绝对本地 `.json` 路径，不需要打开工程、连接 PTSL 或传入其他参数。它检查已有文件，不生成曲线，也不读取 Pro Tools 工程。

成功结果含 `ok:true`、`validation.valid:true`、`source`、`exact`、`session`、`track`、`control`、`timebase`、`value_unit`、`point_count`、`sample_range`、`value_range`，以及警告与限制的代码。增益录制另给出总段数和有上限的逐段摘要，`segments_omitted_count` 标明未列出的数量；范围和计数仍覆盖整个文件。无效文件返回 `ok:false`、`validation.valid:false` 与 `validation.error_code`。这些结果不代表在 Pro Tools 中重新读取或实机核对。

两种来源都遵循 [`automation-curve.v1` 契约](../contract/automation-curve.v1.schema.json)，样点坐标使用十进制字符串以免损失精度。PTSL 文件保留宿主原始位置和数值；`value_unit` 为 `host_unspecified`，不能按 dB 解读，非样点位置由 Pro Tools 换算。`exact:true` 只指断点集合和值来自 PTSL。增益录制文件记录的是块起点的插件线性 Gain 值，不是轨道推子或块内自动化，始终为 `exact:false`。含会话身份的文件只记录工程名与规范化路径 SHA-256 提示，不写绝对路径；哈希不是宿主 GUID，也不是匿名化。

在线曲线读取和导出依赖 Avid Private API 授权；收到 `private_api_not_enabled` 时不绕过授权，也不回退到 HUI。`inspect_automation_curve_file` 只读取用户指定的本地 JSON 文件，不需要 Pro Tools 会话或 Private API。当前阶段没有授权后实机数据，也没有 AAX 实现或产物。契约随既有 npm 构建复制并由现有 MCPB 打包，不新增分发包形态。

轨道、时间线和标记查询不维护跨工程缓存。名称和备注作为数据处理。常用查询支持 `query`、`offset`、`limit`；时间线还支持精确的 `track_name`。返回值区分筛选总数、已读取数量和结果是否完整。

`set_track_state` 的 13 个 `state` 值分别受以下权限控制，统一要求 transport 已停止且未录音待命。`record_enabled` 会让轨道进入录音待命；`frozen` 可能生成渲染文件，不能把所有状态切换都当作显示设置。

| 权限 | `state` |
| --- | --- |
| `mix` | `mute`、`solo`、`solo_safe` |
| `navigation` | `hidden`、`open` |
| `tracks` | `inactive`、`smart_dsp`、`dsp_safe`、`frozen`、`online` |
| `recording` | `record_enabled`、`record_safe`、`input_monitor` |

16 个设置组通过 `setting` 选择；getter 不传 `setting` 时读取本组全部设置。修改一次只接受一个设置，优先使用 getter 返回的 `current` / `possible_values`，不要猜测原生枚举值。

| 工具组 | `setting` |
| --- | --- |
| editor（5） | `edit_mode`、`edit_tool`、`main_counter`、`sub_counter`、`edit_mode_options` |
| session（9） | `audio_format`、`bit_depth`、`interleaved`、`timecode_rate`、`feetframes_rate`、`audio_pull`、`video_pull`、`start_time`、`length` |
| transport（2） | `playback_mode`、`record_mode` |

`edit_mode_options` 的 `value` 只传一个布尔选项；服务保留并验证其余选项。`start_time` 的 `value` 必须包含 `timecode`，并把 `maintain_relative_position` 明确设为布尔值 `true` 或 `false`；这可能改变工程内容的位置。返回值只核对起始时间设置，不独立证明所有片段或外部同步正确。没有原地修改工程采样率的 setter。设置录音模式不等于启动录音，服务明确保持 transport 未待命。

## 调用示例

下面的命令通过真正的 MCP 客户端连接本地启动器：

```sh
npm run call -- get_session_info
npm run call -- get_track_list '{"query":"Foley","limit":20}'
npm run call -- get_capabilities '{"query":"clip"}'
npm run call -- get_editor_settings '{"setting":"sub_counter"}'
npm run call -- get_edit_selection
npm run call -- list_commands '{"query":"Track","offset":0,"limit":25}'
npm run call -- describe_command '{"command":"GetTrackList","depth":1}'
npm run call -- describe_command '{"command":"GetTrackList","type_name":"ptsl.PaginationRequest"}'
npm run call -- execute_command '{"command":"GetTrackList","params":{"pagination_request":{"offset":0,"limit":10}}}'
```

下面是明确改变状态的参数示例。先从当前 getter 取得实际工程路径和新鲜 ID，替换示例占位值，再仅启用所需的 `navigation` 权限；这些命令不会保存工程。

```sh
npm run call -- set_track_properties '{"expected_session_path":"/absolute/path/to/working.ptx","track_id":"<fresh-track-id>","height":"THeight_Small"}'
npm run call -- set_editor_settings '{"expected_session_path":"/absolute/path/to/working.ptx","setting":"edit_mode_options","value":{"tab_to_transients":false}}'
npm run call -- set_timeline_range '{"expected_session_path":"/absolute/path/to/working.ptx","start_sample":"316511","end_sample":"408009"}'
```

`set_timeline_range` 使用相对工程起点的十进制样本字符串，避免经过时间码显示的子帧舍入。选区链接模式可能使 timeline 修改也影响 edit 选区；需要编辑时，随后读取 `get_edit_selection`，将其 `in_sample`、`out_sample`、`track_ids` 作为 `edit_timeline.expected_selection`，不要用 UI 看起来选中的轨道代替实际编辑轨道。`repeat` 还需 `repeats`；`fades` 还需 `fade_preset_name` 和显式 `auto_adjust_bounds`。

目录返回 `capability_status: "schema_only"`。`get_capabilities` 和目录的能力元数据解释独立读写命令关系，不改变 getter 的只读性质，也不证明主机开放对应写接口。`describe_command` 的展开深度为 0–2；未展开的引用类型可用 `type_name` 单独查看。`list_commands` 支持 `offset`，可浏览超过一页的全部目录。

通用调用会拒绝未知字段、错误类型、无效枚举、越界数值和不符合结构的嵌套数据。64 位整数接受有界十进制字符串或 JavaScript 安全整数；服务保留传入类型，不自动转换。实测时间长度/位置计算接口要求 JSON 数字，字符串会被宿主拒绝；超过安全整数范围必须使用字符串，若宿主不接受则应明确失败，不能先舍入。描述符无法表达全部宿主语义：例如，实际 `EditMemoryLocation` 即使只改备注，也要求提供原起止位置；专用 `edit_marker` 工具已处理这个要求。

通用命令成功响应返回 `capability_status: "executed"`、原始响应与警告，同时明确标记 **`verified: false`**。它只证明 PTSL 报告完成，不能替代对新轨道、文件、路由、音频或保存结果的读回检查。专用工具和通用入口的验证范围不同。

`edit_timeline`、`spot_clips`、`session_command`、`media_command`、`history_command` 同样不宣称完成全部语义验证：检查返回的 `verified` / `verification_note`，再核对实际片段位置、音频、文件或保存结果。会话与媒体工作流的 `params` 使用对应原生命令结构，应先通过 `get_capabilities` 和 `describe_command` 查清参数。`rename_clip` 虽以 ID 为入口，底层重命名命令仍按名称定位，因此拒绝重名或变动目标，并固定不重命名媒体文件。

## 权限与工程身份

发布启动器在未设置 `PT_MCP_PERMISSIONS` 时启用以下 11 类权限。显式设置空值 `PT_MCP_PERMISSIONS=` 可启用只读模式。
系统权限独立于 `PT_MCP_PERMISSIONS`：服务启动时不申请权限，首次实际使用界面桥时才自动请求；虚拟 HUI 和纯离线工具不触发。macOS 决定是否授予，用户必须在系统设置中手动批准。`PT_MCP_REQUEST_PERMISSIONS=0` 或 `false` 可关闭自动请求，但手动调用 `ui_request_permission` 始终可重新打开授权入口；完全磁盘访问设置页的自动打开最多一次。

```dotenv
PT_MCP_PERMISSIONS=navigation,markers,transport,editing,tracks,mix,routing,session,export,recording,advanced
PT_MCP_EXPECTED_SESSION_PATH=
```

这份配置示例启用全部 11 个类别。启用权限只开放调用能力，不会自行执行命令。未分类的原生 PTSL 命令走 `advanced` 权限，policy 会标记为未分类，且仅在 transport 已停止、未录音待命时可执行；由于 `advanced` 默认启用，这些命令不是默认禁用。`QuitProTools`、注册/授权/激活命令及批执行/批控制命令仍硬阻止；`GetBatchJobStatus` 是只读查询。已知私有查询仍发送给主机，主机授权拒绝不绕过。命令 `146`/`150` 的写入仍须通过专用实验写工具。工具调用不能自行修改服务权限。

每次改变已打开工程状态，都必须传入刚读取的、完全一致的绝对 `.ptx` 路径 `expected_session_path`。可在本地配置中另外设置 `PT_MCP_EXPECTED_SESSION_PATH`，把写入限制在一个固定工程；留空只取消固定工程限制，每次调用的路径检查仍然有效。

通用 `OpenSession` / `CreateSession` 及 `session_command` 的 `open` / `create` 支持明确的 `expected_session_path: null`。这只表示“当前没有打开工程”，并非通配符：服务必须取得无工程证据和正面的 HostReady 状态；任何已打开但未保存的工程、身份不明或连接失败都会阻止此分支。设置了固定工程限制时，不允许从无工程状态执行这两项写入。

`session_command open` 先确认目标是可读的普通 .ptx 文件。在已有工程打开时，按 `save_current`（默认 `false`）关闭当前工程，再打开目标：Pro Tools 自己的 OpenSession 会不经询问保存当前工程，从 Session File Backups 打开的备份还会弹“储存工程为”写出 `X.恢复.ptx`，所以通用 `execute_command OpenSession` 在有工程打开时直接拒绝。返回的 `previous_session` 用文件修改时间报告旧工程是否被写盘（`file_modified`）以及旁边新写出的 .ptx（`ptx_written`）。加载期间 PTSL 不回话：OpenSession 15 秒内没回就改为轮询工程路径，最长 `wait_seconds`（默认 600）。等不到时报错说明 PACE “Software Activation” 窗口（经 `ps` 识别，出现即停止等待）和 Pro Tools 对话框，并挡住其他写操作；处理完对话框后调 `get_session_info`，它会在 `pending_open` 里报告结果并解除阻挡。没有工程打开时 `get_session_info` 返回 `session: null`。

`HostReadyCheck`、`GetPTSLVersion` 可在无工程状态下查询；专用 `get_task_status` 无需打开工程；其余通用命令需要已打开且已保存的工程。关闭、打开、创建、另存工程的通用调用返回前后身份，不会自动授予对新工程的后续操作权限。

专用标记工具不会覆盖已有编号；编辑保留未指定的字段；标记创建/编辑后按采样位置恢复时间线选区，避免时间码子帧量化。轨道状态与改名工具要求停止且未处于录音待命，执行前重新核对轨道快照，执行后检查目标及其他轨道；检测到连带变化时报告错误，不自动覆盖可能来自用户的更改。专用定位、标记和播放工具不会自动保存工程。通用入口则可在相应权限下执行保存、编辑、混音、导出或录音等原生命令；它们的实际支持范围以宿主响应为准。

`delete_tracks` 会删除指定轨道及其内容，要求 IDs 与预期名称匹配，并显式指定备用 playlist 和 automation 处理；保留文件夹成员不等于保留被删除轨道的内容。`clear_track_outputs` 只清除轨道分配，不删除 signal path。输出 IDs 的读回不证明物理端口、Atmos 路径或实际声音正确。`set_session_settings`、导入导出、freeze、history 和 save 等操作也有超出界面显示的效果，各自的权限和验证范围不能互相替代。

客户端取消仍在排队或尚未派发首个写操作的请求时，服务停止该请求。首个写操作交给宿主后，服务继续读回并完成必要的收尾。写操作超时或断连时，结果可能未知，服务器不会自动重试。错误会保留可取得的任务编号、状态、进度和宿主正文。遇到 Queued / Pending / InProgress / WaitingForUserInput，当前进程会阻止后续写入，直到 `get_task_status` 查到同一任务的 Completed 或 Failed；无编号、过期任务或坏终态不会被当作完成，也不会自动解锁。查询仍可使用。阻塞仅保存在当前进程中，重启会丢失它，因此重启不能作为宿主任务已结束的证据。先读取当前状态再决定后续动作。所有操作在**单个服务进程**内串行执行；不同 MCP 客户端启动的多个服务进程，以及用户界面操作，不共享该队列。PTSL 没有供本项目使用的跨命令事务，前后身份检查不能消除所有并发竞态。

若只有 deadline/断连错误、没有宿主报告的上述运行中状态，本轮实现不会建立永久写入阻塞；这不代表写入未发生或可以安全重试，仍应先只读检查实际状态。每次 `npm run call` 都启动独立服务进程，不能利用新进程绕过对未结束任务的检查。

## 时间、协议与范围

音频时间线导出强制返回字符串，使用采样位置；不会为了查询写出导出文件。解析按制表符和已知列标题进行，支持带空格、数字后缀和 Unicode 的名称；未知布局会报错，不猜测列位置。采样位置按相对工程起点的十进制字符串返回。

专用定位和标记工具使用工程实际帧率验证 `HH:MM:SS:FF[.ss]`，通过整数/有理数处理时间。当前拒绝 drop-frame 写入、不支持的高帧率和跨午夜换算；标记位置写入还要求没有音频速率 pull。通用入口仅检查原生命令参数结构，不提供这些专用时间码语义保证。

音频时间线查询不能证明 MIDI 位置、Clip Gain、自动化、插件参数或 Atmos 路由完整性。PTSL 目录中的命令是否可用，还可能受到 Pro Tools 版本、产品级别、工程状态和 API 权限影响。实测 `GetPlaylistElements`、`GetTrackControlInfo`、`GetTrackControlBreakpoints` 被私有 API 授权门槛拒绝；`GetDynamicProperties` 被宿主报告为不支持。[Avid 官方说明私有 API 需向 Audio SDK 团队确认资格](https://duc.avid.com/showthread.php?p=2732847)。本项目不尝试激活、猜测密钥或绕过该限制。

`src/protocol.proto` 是最小兼容通信信封，不是完整 Avid SDK。可设置 `PTSL_PROTO_PATH` 使用自行取得的官方 `PTSL.proto`；命令目录路径由 `PTSL_CATALOG_PATH` 指定或自动发现。默认协议版本为 `2026.4.0`。只连接 loopback PTSL 地址，不开放 HTTP 服务或远程端口。

## VS Code 与 MCP 客户端

在 VS Code 打开项目目录，使用 `.vscode/launch.json` 中的单元测试和只读实机检查配置。调试配置使用 `node` 和 `runtimeVersion: "24"`，需要 Node 24 及 VS Code 能识别的版本管理环境（例如 nvm）；其他安装方式可调整对应设置。构建与检查任务已配置。

MCP stdio 启动命令为：

```sh
node /absolute/path/to/protools-mcp-control/scripts/launch.mjs
```

例如，在支持该命令的 Codex CLI 环境中登记本地服务：

```sh
codex mcp add protools-mcp-control -- /absolute/path/to/node /absolute/path/to/protools-mcp-control/scripts/launch.mjs
```

配置存在不等于客户端已经加载；应以客户端的工具发现和实际调用结果确认。更新后的工具清单应在客户端重新连接后再次确认。各客户端的插件清单和打包说明在 `packaging/`（见 `packaging/README.md`）；清单存在不表示已经上传、发布或安装到账号。

## 验证

日常排查先运行 `npm run doctor`；没有打开 Pro Tools 时用 `npm run doctor -- --offline`。机器可读输出使用 `npm run --silent doctor -- --json`，可附加 `--offline`。自检只查询，不修改配置或工程；其摘要不包含工程名称和路径。退出码 0 表示无失败项（仍可能有提示），1 表示需要处理，2 表示参数错误。

```sh
npm run check
npm run build
npm run smoke
npm run probe
```

`check` 使用离线测试，不要求运行 Pro Tools。`smoke` 通过 MCP stdio 连接运行中的 Pro Tools，强制关闭写权限；它查询专用工具、目录、请求结构和通用 `GetTrackList`，并验证写入/非法参数被拒绝。报告写入不进 Git 的 `.local/live-smoke.json`，可能包含工程身份和素材元数据。从 0.3.1 起，每次运行立即记录 `running`，结束写入本次成功或失败状态，避免旧成功报告被误认为当前结果。

`probe` 只执行明确列出的 30 个只读命令，不遍历执行全部目录。它记录 API 是否接受请求及原始响应，始终保留 `semantic_verified: false`，报告写入 `.local/capability-probe.json`。实际响应可能与提取描述符不同，例如当前 `GetClipList` 返回 `clip_list` 而描述符列出 `clips`；通用入口保留原始响应，专用 `get_clip_list` 兼容两种命名，并拒绝冲突数组。列表读取不会因宿主把当前页条数写进 `total` 而提前结束。

`scripts/live/probe-extended.ts` 进一步只读验证媒体、播放列表、输出分配、颜色、时间计算等；`--arithmetic-only` 使用安全整数重测时间算术并查询现有任务编号。私有 API 拒绝、宿主不支持和过期任务都会保留原始错误，不能当作功能通过。

`scripts/live/verify-actions.ts` 是另一个明确启用的实机检查，会创建、编辑、删除自身临时标记，校验原标记、轨道状态和选区。它不属于 `npm run check` 或只读 `smoke`；调用者必须提供确切工程路径和 `--temporary-marker`。`scripts/live/verify-tracks.ts` 通过 `--temporary-track` 明确启用临时空轨验证与清理；`scripts/live/verify-editor.ts` 通过 `--restore-settings` 验证可恢复的编辑器设置。`scripts/live/verify-settings.ts` 通过 `--temporary-settings` 对六组专用设置逐项切换/恢复，并检查全部设置、原轨道、标记与采样选区；播放/录音模式只检查当前值的无写入分支。它们均要求精确工程路径，不属于自动离线测试或只读 smoke。所有脚本都不自动保存工程。

本次已完成的范围、跳过项与未验证项见 [验证记录](validation.md)。

参考：[Avid 开发者网站](https://developer.avid.com/)、[MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)、[功能评估参考仓库](https://github.com/skrul/protools-mcp-server)。
