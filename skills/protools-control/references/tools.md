# 工具说明

77 个工具，按用途分组。客户端里的全名带服务前缀，例如 `mcp__protools_mcp_control__get_session_info`；这里只写短名。

同一个客户端里如果出现两套前缀（`protools_mcp_control` 和 `protools-mcp-control` 各一套），说明这个服务被登记了两次，起了两个互不相通的进程：整个任务只用其中一套，并把这件事告诉用户。

## 目录

- [通用约定](#通用约定)
- [开工与服务状态](#开工与服务状态)
- [`get_track_playlists`](#get_track_playlists)
- [只读：轨道、片段、时间线、报告](#只读轨道片段时间线报告)
- [轨道：建、删、改名、属性、状态](#轨道建删改名属性状态)
- [路由](#路由)
- [选择与选区](#选择与选区)
- [剪辑](#剪辑)
- [标记](#标记)
- [走带](#走带)
- [设置](#设置)
- [工程文件、导入导出、撤销](#工程文件导入导出撤销)
- [通用命令入口](#通用命令入口)
- [界面命令 ui_*](#界面命令-ui_)
- [虚拟 HUI hui_*](#虚拟-hui-hui_)
- [离线文件工具](#离线文件工具)
- [已保存的工程文件与缓存](#已保存的工程文件与缓存)
- [实验写入与界面工作流](#实验写入与界面工作流)

## 实验写入与界面工作流

六个工具始终注册。26.11.2 中文界面实机状态：原生建总线被主机拒绝（未实现）；`ui_send_experimental`、`ui_plugin_experimental`、`ui_track_structure_experimental`（除 `reorder`）已跑通并读回；`ui_clip_gain_experimental` 定位不到片段；`ui_atmos_object_experimental` 未测。界面工具会把 Pro Tools 切到前台，切换后它要重绘几秒才应答，工具会等。调用前按 `get_session_info` 原样传入 `expected_session_path`，确保 stopped 且未 armed。写入范围以用户交代的为准，直接执行并在汇报里列出写了什么；界面工具会切到前台，要在汇报里说明。`delivered`、`host_accepted` 与 `verified` 是不同证据；`outcome_unknown` 或部分送达时先观察，绝不重放。

主机报错原样透出，不改写。

### `create_signal_path_experimental`

- 需 `routing`。`acknowledge_host_limitations` 可省略，传入时须为 `true`。`params:{name,type,format}` 使用目录定义的非 Unknown 原生枚举；Pro Tools 26.11.1 的 `SPType_Bus` 返回 `CEType_PT_UnsupportedCommand`，Renderer 类型要求内置 Renderer。它不建立外部 Atmos 映射；宿主回包或名称出现都不单独证明创建了新 ID。Bus 可通过 Pro Tools 的发送或输出选择器“新轨道…”创建；不要用通用 `execute_command` 重试。

### `ui_clip_gain_experimental`

需 `editing` 和 `expected_clip:{track_id,name,start_sample,end_sample}`；`acknowledge_foreground_control` 可省略，传入时须为 `true`。`action` 可为 `read`、`set_absolute`（`gain_db`）、`set_display`（`view`、`visible`）、`set_bypass`（`bypassed`）、`clear_envelope` 或 `set_envelope_points`（最多 16 个升序 `{sample,gain_db}`）。样本为非负 int64 十进制文本；点须在片段内。插入或更新要求精确样本控件、带 dB 单位的增益、可见标尺锚点和命中检测；不能从轨道推子估计。实机状态：26.11.2 的辅助功能树里没有时间线片段，所有动作都会在定位片段时报 `unsupported_ui_structure`。

### `ui_send_experimental`

需 `routing`、前台确认以及唯一当前选中 `track_id`；`slot` 为 A–J。`assign` 指定 `{kind:"bus"|"output",name}` 或 `{kind:"new_aux",name,format:"mono"|"stereo"}`；`read_level` 读取静态电平；`set_level` 给出有限 `value` 与 `value_unit:"db"|"ax_value"`。电平只能来自绑定到同一轨/槽的发送窗口，主推子不是替代品。

实机状态（26.11.2 中文界面，全部读回通过）：

- 前提：编辑窗口要显示发送栏（“查看 ▸ 编辑窗口视图 ▸ 发送 A-E”，没有工具能开，请用户开）。轨道太矮时靠后的槽（如 E）不在界面上，报 `send_slot_not_visible`，先用 `set_track_properties` 把 `height` 调到 `THeight_Large` 之类再重试。
- `assign` 到总线、输出，以及给已分配的槽换目标：`name` 写不带格式后缀的名字（菜单里是 `FX_VERB (立体声)`，传 `FX_VERB`）；同名多项时写完整的菜单项文字。
- `new_aux`：Pro Tools 新建辅助轨放在源轨旁边并一并选中。`readback.slot_assignment`（槽上显示新轨名）与 `new_aux_track`（轨道列表里出现唯一同名、同格式的新辅助轨）都 matched 才 `verified`。
- `read_level` / `set_level`：发送窗口没开时工具会按槽位按钮打开它。`db` 下的读数是滑块原始值 ÷ 10（0.1 dB 一格，范围 −144 到 +12，−144 即负无穷）。写入用增减动作逐步逼近：−40 到 −13 dB 段步长 0.5 dB，低电平段约 5 dB；不在格上的值落到最近一格并报 `readback_mismatch`（如 −12.3 → −12.5），这时读 `level_after` 看实际值，不要重发同一个值。从 −144 到 −20 dB 约 3 秒。
- 每次分配 Pro Tools 都会打开（或换成）这个发送的浮动窗口，这是它自己的行为。

### `ui_plugin_experimental`

需 `mix`、前台确认、唯一当前选中 `track_id`、`slot` A–J 和 `plugin_name`。动作是 `insert`、`remove`、`open`、`read_parameter` 或 `set_parameter`；参数操作需精确 `parameter_label`，设置再提供与原值同类型的 `value`。非空槽不能直接替换，先 `remove`。

实机状态（26.11.2 中文界面，全部读回通过）：

- `plugin_name` 写插件名（如 `EQ3 7-Band`），工具在“插件 ▸ 各类别”里逐个找；同一插件有多种格式（`(单声道)`、`(单声道/立体声)`）时要写完整的菜单项文字，否则报 `target_ambiguous`。找不到报 `target_not_found`，菜单会被收起。
- 插入后 Pro Tools 会打开插件窗口；`open` 也能自己打开。窗口按里面的轨道、槽位、插件三项认，不靠标题。
- `parameter_label` 是插件窗口里控件的英文名（如 `Low Band Gain`）。参数值是滑块的原始步进值（EQ3 的增益 36 表示居中），不是 dB/Hz；写入同样逐步逼近，先 `read_parameter` 看原值和范围再写。
- 轨道太矮、槽位不在界面上时报 `insert_slot_not_visible`，调高轨道再试。

### `ui_track_structure_experimental`

需 `tracks` 与 `navigation`、前台确认、1–16 个不重复 `track_ids`。`move_to_new_folder` 给 `folder_name` 和 `folder_type`；routing 文件夹另给 `folder_format`、`assign_tracks_to_folder`，选择分配时还需 `routing`。`move_to_folder` 给 `folder_id`；`move_to_top_level` 不需要其他字段，要求每条轨都在文件夹里；`reorder` 参数保留（同父级的 `anchor_track_id` 与 `position`），但发送前一律以 `reorder_unavailable` 拒绝。实机状态（26.11.2 中文界面）：`move_to_new_folder` 已跑通，单轨、多轨、基本与路由文件夹（立体声、5.1）、中文名、不分配都读回一致；它会切前台、开对话框、用键盘输入名称，期间不要动鼠标键盘，失败时自己取消对话框。`move_to_folder` 走轨道右键菜单的“移动...”子菜单，单轨、多轨进已有基本文件夹、进路由文件夹、进嵌套文件夹、把文件夹移进文件夹都已跑通，`move_to_top_level` 已跑通，轨道落在它离开的文件夹整块之后。路由文件夹勾分配时，`readback.folder_routing` 会核对成员轨是否都改输出到同一条新路径（就是 Pro Tools 新建的同名内部总线），核对上才算 `verified`；移进已有路由文件夹不改输出。轨道在折叠的文件夹里时报 `track_in_closed_folder`，先展开。`reorder` 做不到，见 [界面与限制](ui-and-limits.md)。

### `ui_atmos_object_experimental`

需 `routing`、`navigation`、前台确认。

`assign_object` 给 `track_id`、`object_name`、`acknowledge_track_is_not_lfe:true`：在轨道头 Object 列的“对象输出路径选择”里选这个对象，再按“总线/对象切换”切到对象模式，读回路径与模式（对象模式下按钮值为 `object selected`）。前提：对象已在 I/O ▸ 渲染器页建好并映射到输出，编辑窗口显示 Object 列（查看 ▸ 编辑窗口视图 ▸ 对象）。2026-12-05 在 26.11.2 中文界面、外部渲染器已连接时实测：重复分配、改分配到另一个对象、总线模式轨新分配，均 `verified`。菜单项带格式后缀（如“OBJ_FX_4 (单声道)”），`object_name` 写不带后缀的名字即可。没有“取消对象”的动作。

`create_map_and_assign` 给 `track_id`、`output_name`、`object_name`、1–128 的 `renderer_id`、可选 `object_group` 和 `acknowledge_track_is_not_lfe:true`。仅针对可辨识的单声道轨和外部 Renderer；不会更改 Renderer 自身输入表，不证明声道通断或响度。

## 通用约定

**写操作的共同参数**

- `expected_session_path`：`get_session_info` 返回的 `session.path`，一个字符都不能差（绝对路径，以 `.ptx` 结尾）。路径不对时报错里会带 `current_session`，照那个改。
- 安全档位是 `RELAXED` 或 `FULL` 时可以不带，服务按当前打开的工程补上；明确带了就照样核对。`GUARDED` 下缺省会报 `Invalid expected_session_path: it is required`。
- 只有 `session_command` 的 `create`/`open` 和 `execute_command` 的 `CreateSession`/`OpenSession` 可以传 `null`，意思是“我确认现在没有打开的工程”。

**权限**

服务端用环境变量 `PT_MCP_PERMISSIONS` 启用 11 类权限：`navigation`、`markers`、`transport`、`editing`、`tracks`、`mix`、`routing`、`session`、`export`、`recording`、`advanced`。当前启用了哪些，看 `get_session_info` 或 `get_server_status` 的 `permissions`。缺权限时报 `Permission denied: <类别>`，告诉用户，不要自己改配置。

**走带**

绝大多数写操作要求走带停止且未录音待命（例外只有 `play`/`stop`、标记工具、时间码形式的选区和少数 `ui_*` 命令）。动手前看 `get_session_info` 里的 `context.transport`。

**列表工具的分页**

`get_track_list`、`get_clip_list`、`get_markers`、`get_timeline_clips`、`get_session_report` 都接受：

| 参数 | 说明 |
| --- | --- |
| `fields` | 只返回这些字段，1–32 个。支持点路径（`"track_attributes.is_muted"`）。**整行很大，总是传** |
| `query` | 按名字做不区分大小写的子串过滤 |
| `limit` | 每页行数，默认 50，最大 500 |
| `offset` | 起始行 |

返回里看 `next_offset`（没有下一页时是 `null`）、`has_more`、`total`（当前页不足以确定总数时是 `null`）。传了不存在的字段名会列在 `unknown_fields` 里。

**返回里每次都要看的字段**

| 字段 | 含义 |
| --- | --- |
| `verified: true` | 工具做了自己定义的读回，结果一致。范围写在 `verification_scope` |
| `verified: false` | 主机说完成了，没有做语义读回。你要自己用 get 工具核对 |
| `changed: false` | 目标已经是要的状态，没有发送任何写命令 |
| `warnings` | 主机或工具的提醒，每次都看 |

**时间单位**

名字里带 `sample` 的都是从工程起点算起的十进制字符串（`"480000"`，不是数字）。时间码是 `"HH:MM:SS:FF"` 或 `"HH:MM:SS:FF.ss"`。

## 开工与服务状态

### `get_session_info`

只读。每个任务第一步。

- 参数：`context`（可选，默认带上下文；`false` 只要身份）。
- 返回：`session{name,path}`、`timecode_rate`（如 `STCRate_Fps24`）、`start_time`、`sample_rate`（如 `SRate_48000`）、`length`、`ptsl`（主机 PTSL 版本）、`host.is_host_ready`、`permissions`。
- `context` 里：`transport{state,record_armed}`、`timeline_selection{in_sample,out_sample,in_timecode,out_timecode,play_start_sample}`、`selected_tracks`（最多 25 条，另有 `selected_track_count`）、`track_count`、`marker_count`。
- 没有工程时返回 `session: null`，不是报错。
- 上一次 `session_command open` 没等到加载完时，这里的 `pending_open` 报告结果（`opened` / `not_open` / `blocked` / `other_session_open`），并解除对写操作的阻挡。
- 新增动作：`get_ids`、`get_delay_info`。

### `get_server_status`

只读，不连 Pro Tools。返回服务版本、启用的权限、安全档位（`security`）、是否配置了命令目录、已知限制。用来回答“服务装好没有、开了什么权限”。它成功不代表 Pro Tools 在线。

### `set_security_level`

读取或切换安全档位。**只在用户要求时调用**（例如用户输入 `/security FULL`）。

- `level`（可选）：`READONLY`、`GUARDED`、`RELAXED`、`FULL`，不分大小写。不带就只返回当前档位。
- 返回：`level`、`maximum`（配置允许的上限）、`summary`、`effects`、`guidance`；切换时另有 `previous_level` 和 `persisted`（是否已写入 `~/.protools-mcp-control/security.json`）。
- 各档位的服务端效果：

| | `READONLY` | `GUARDED` | `RELAXED` | `FULL` |
| --- | --- | --- | --- | --- |
| 写操作 | 拒绝 | 允许 | 允许 | 允许 |
| `expected_session_path` | — | 必填 | 可省 | 可省 |
| 界面动作发出前被拒时自动重试 | — | 0 次 | 3 次 | 8 次 |
| 走带必须停止且未待录 | — | 是 | 是 | 否 |
| 上一条写入结果未知时拦住后续写入 | — | 是 | 是 | 否（返回里给 `UNSETTLED_WRITE_IGNORED` 警告） |
| 被策略禁止的命令（`QuitProTools`、批处理、Private API 命令） | 拦截 | 拦截 | 拦截 | 交给主机 |

- 自动重试只发生在确认动作没有发出时（`delivered:false` 加上失焦、选区变化、界面被占用这类瞬时原因）；成功的返回里 `auto_retries` 写明重试了几次。已发出或结果未知的动作在任何档位都不会重放。
- 超过 `PT_MCP_SECURITY_MAX` 的档位会被拒。连接注册、授权和 API 激活在任何档位都不放行。
- `FULL` 放行的命令是否可用由主机决定：要 Private API 的命令在普通 Pro Tools 上仍会被主机拒绝。
- `FULL` 档位的各项放开只做了离线测试，没有在实机上跑过。
- 写前快照（各可写档位都有）：第一次写入每个已存盘版本前，服务把磁盘上的 `.ptx` 复制到 `~/.protools-mcp-control/snapshots/<工程名>-<哈希>/`，每个工程留最近 20 份，同一存盘版本只留一份（服务重启、换客户端也不会重复）；`PT_MCP_SNAPSHOTS=off` 关闭，`PT_MCP_STATE_DIR` 改目录。返回 `warnings` 里 `PRE_WRITE_SNAPSHOT` 带 `snapshot.path`、`source_saved_at`；失败是 `PRE_WRITE_SNAPSHOT_FAILED`，写入照常进行。快照不含没保存的改动，只用 `inspect_session_file` / `compare_session_files` 读，不要拿它覆盖工程文件。**实测**〔验证：2026-12-06 · 编组预检与写前快照〕。

### `get_capabilities`

只读，可离线。按 27 个功能组说明哪些原生命令能读、哪些能写、哪些被主机拒绝。`query` 过滤，如 `"clip"`、`"import"`。想知道“这件事有没有原生命令”时用它，再用 `describe_command` 看参数。

新增动作：`get_dynamic_properties`。

### `get_task_status`

只读。参数 `task_id`。只在某个写操作报“pending / waiting for user input”并给了 `task_id` 时用：查到 `completed` 或失败终态才会解除写阻挡。查不到任务不等于完成。

## 只读：轨道、片段、时间线、报告

### `get_track_list`

行字段：`id`、`name`、`type`、`format`、`timebase`、`index`、`color`、`height`、`parent_folder_id`、`parent_folder_name`、`track_attributes`。

- `fields` 里可以直接写属性名：`is_muted`、`is_soloed`、`is_hidden`、`is_inactive`、`is_selected`、`is_open`、`contains_clips`、`has_edit_selection`。
- `is_hidden`、`is_inactive`、`is_selected`、`has_edit_selection` 是枚举不是布尔：`TAState_None` 为否，其余为是。
- 常用：`{"fields":["id","name","type","format","parent_folder_name"],"limit":500}`。

### `get_track_playlists`

只读。读取一条轨道的播放列表元数据，每次只请求一页；不改变选择或工程。

参数：`track_id` / `track_name` 二选一；`offset`（默认 0，非负 int32）、`limit`（默认 50，1–500）。

- `track_name` 必须在完整轨道快照中唯一精确匹配；重复名称报 `ambiguous_track`。优先传刚读到的 `track_id`，宿主 `GetTrackPlaylists` 只收到解析后的 `track_id`。
- 返回实际选择器 `track_id`、`track_name`，原样 `playlists`、原样 `pagination_response`，以及 `offset`、`limit`、`has_more`、`next_offset`。服务在请求前后核对会话身份，并补 `session`、`warnings`。
- 按返回的行数推进 `offset`；满页不能仅因 `total` 等于本页行数就判断结束。遇到无效分页或宿主回包会报错，不把部分回包当成功。
- `GetTrackPlaylists` 在 Pro Tools 26.11.1 曾实机读取成功；新工具封装和分页行为尚未在本机实测。

### `get_clip_list`

片段列表（素材库），含未使用的片段。行字段：`clip_id`、`clip_full_name`、`clip_root_name`、`clip_type`、`is_online`、`file_id`、`start_point`、`end_point`、`sync_point`、`original_timestamp_point`、`user_timestamp_point`、`src_start_point`、`src_end_point`。

通过 `CreateAudioClips` 新建片段时，Pro Tools 26.11.1 不会把创建操作放进撤销历史；紧接着 `Undo` 会返回 `Nothing to undo`。PTSL 没有按片段 ID 删除片段的命令。**创建前先告知用户：片段会留在片段列表，只能在 Pro Tools 界面清理。**

立体声和多声道素材在这里可能按声道分成多行（名字带 `.L`、`.R` 或 `.A1`、`.A2`），数数量时留意。

### `get_timeline_clips`

时间线上实际摆放的音频片段和淡变，来自一次新的工程文本导出（只读，不写文件）。

| 参数 | 说明 |
| --- | --- |
| `track_id` / `track_ids` / `track_name` | 限定轨道，三选一 |
| `range_start_sample` / `range_end_sample` | 只要和这段时间有重叠的 |
| `include_fades` | 默认 `true`；只看片段传 `false` |
| `include_sources` | `true` 时每行带 `source{file,channel,online,location}` |

行字段：`track_name`、`track_id`、`channel`、`event`、`name`、`start_sample`、`end_sample`、`duration_samples`、`start_timecode`、`end_timecode`、`kind`（`clip` / `fade`）、`fade_type`（`fade_in` / `fade_out` / `crossfade`）、`muted`、`state`（主机本地化原文，别用它判断）、`timestamp_sample`。

- 只有音频轨。MIDI、片段增益、音频内容都不在里面。
- 多声道轨每个声道一行，数行数时注意。
- 大工程一次导出要几秒，别在循环里反复调；用 `track_ids` 加范围一次取够。

### `get_session_report`

主机没有公开查询的工程事实，同样来自文本导出。`section`：

| section | 内容 |
| --- | --- |
| `summary`（默认）| 轨道数、片段数、文件数、离线文件和离线片段、带插入的轨道数。`fields` 可取点路径如 `"host_counts.audio_tracks"` |
| `tracks` | 每条音频轨：`name`、`track_id`、`comments`、`state_flags`、`plugins`（插入的插件名）、`clip_count`、`fade_count` |
| `plugins` | 插件清单和实例数 |
| `files` | 每个媒体文件的位置和在线状态 |
| `clip_sources` | 片段对应哪个源文件、哪个声道 |

### `get_timeline_selection` / `get_edit_selection` / `get_transport_state`

- `get_timeline_selection`：`selection`（时间码，含播放起点和预卷/后卷）和 `samples{in_sample,out_sample,play_start_sample,…}`。
- `get_edit_selection`：`in_sample`、`out_sample`、`track_ids`（编辑选区里的轨）、`selected_track_ids`（被选中的轨）、`in_timecode`、`out_timecode`。剪辑前必读。
- `get_transport_state`：`state`（如 `TState_TransportStopped`、`TState_TransportPlaying`）、`record_armed`。`get_session_info` 已经带了这一项，通常不必单独调。

### `get_session_changes`

只读。报告打开的工程从上一次调用到现在变了什么。Pro Tools 接受事件订阅但实测不推送事件，所以这是比较两次读取的结果。用途：看用户手动改了什么；写操作之后确认只改了该改的。

| 参数 | 说明 |
| --- | --- |
| `sections` | 可选。`transport`、`selection`、`tracks`、`markers`、`clips`、`timeline` 里选若干。默认前五个；`timeline` 会跑一次工程文本导出，只含音频轨 |
| `reset` | 可选。`true` 时现在重记基线，不比较 |
| `keep_baseline` | 可选。`true` 时比较但不推进基线，下次仍和同一时刻比 |
| `limit` | 可选。每个列表最多返回几行，默认 50；`total` 始终是准确数 |

- 第一次调用、换了工程之后的第一次调用、`reset:true`：只记基线，返回 `baseline`（`first_call` / `session_changed` / `reset`）和各列表行数，`change_count` 为 `null`。
- 之后的调用返回 `change_count`、`changes`（只含有变化的部分）、`unchanged_sections`、`compared_since`（各部分基线的时间）。
- `tracks`：按轨道 ID 配对。`added` / `removed` / `changed`（每行带 `changes`，字段写成 `name`、`track_attributes.is_muted` 这样的路径，各有 `old` / `new`）/ `reordered`。新增或删除轨道不会被算成重排。选中、静音、独奏、录音、隐藏的变化都在 `track_attributes.*` 里。
- `markers` 按编号配对，`clips` 按片段 ID 配对。`clips` 是片段列表，时间线上挪动、修剪、删除片段不会体现在这里，要看就加 `timeline`。
- `timeline`：`added` / `removed` / `moved`（同轨同名同长度的片段换了位置，给 `old_start_sample`、`new_start_sample`、`offset_samples`）/ `mute_changed`。修剪或切开的片段长度变了，会显示成一删一增。
- 基线存在服务进程里，重启客户端后要重新记。两次调用之间改了又改回去的东西看不到。

### `get_markers`

行字段：`number`、`name`、`start_time`、`end_time`（samples）、`start_timecode`、`end_timecode`、`comments`、`location`、`track_name`、`time_properties`、`reference`、`color_index`。常用 `{"fields":["number","name","start_timecode","comments"]}`。

新增动作：`get_manage_mode`。

### `convert_time`

参数 `location`、`from_type`、`to_type`，类型取 `samples`、`timecode`、`seconds`、`min_secs`、`frames`、`feet_frames`、`bars_beats`、`ticks`。让 Pro Tools 按当前工程的帧率和起始时间换算，不移动任何东西。结果在 `converted_location.location`。

新增动作：`subtract_locations`、`add_length_to_location`、`subtract_positions`、`add_length_to_position`。

## 轨道：建、删、改名、属性、状态

### `rename_track`

权限 `tracks`。参数 `track_id`、`new_name`（≤128 字符）。

- 新名字和别的轨重名（不分大小写）会拒绝。
- 目标轨自己的名字不唯一也会拒绝。
- 改文件夹的名字时，成员的 `parent_folder_name` 跟着变，记在 `warnings`（`FOLDER_MEMBERS_UPDATED`），不算错。
- 批量改名：先一次读全表，检查新名字互相之间、和现有名字之间都不撞，再逐条改。要交换两个名字得借一个临时名。

### `create_tracks`

权限 `tracks`。参数：`count`（1–32）、`name`、`type`（`TType_Audio`、`TType_Aux`、`TType_Master`、`TType_Vca`、`TType_BasicFolder`、`TType_RoutingFolder`、`TType_Midi`、`TType_Instrument`）、`format`（`TFormat_Mono`、`TFormat_Stereo`、`TFormat_5_1`、`TFormat_7_1_2` …）、`timebase`（音频类用 `TTimebase_Samples`）；可选 `insertion_point_position`（`TIPoint_Before` / `TIPoint_After` / `TIPoint_First` / `TIPoint_Last`）和 `insertion_point_track_name`。

- 省略 `insertion_point_position` 时保持原有末尾（`TIPoint_Last`）行为和返回。`Before` / `After` 必须提供唯一锚点 `insertion_point_track_name`；`First` / `Last` 禁止该锚点。
- `count` 大于 1 时 Pro Tools 自己加序号后缀，实际名字看 `created_tracks`。
- 插入前会检查会话路径、走带已停止且未录音待命，并核对完整轨道快照；前置条件不符时不发送写请求。单次发送，不自动重试。
- 显式定位后，服务按完整轨道列表核对新轨的父文件夹、精确同级位置、原有轨道顺序及父文件夹未变；返回原字段加 `insertion: {insertion_point_position, insertion_point_track_id?, insertion_point_track_name?}`，并在 `verification_scope` 说明读回范围。核对不符报 `insertion_unverified`；先只读查清现状，绝不重发。
- 2026-11 的历史原生验证只覆盖 `After`：锚定现有文件夹成员时新轨进入已有非空文件夹；锚定文件夹本身时新轨与文件夹并排。2026-12-05 在 26.11.2 上实机建过 `First`、`Before`、`After`、`Last`（根层级），位置读回一致。
- 基础文件夹没有声道格式和时基，读回是 `TFormat_None` / `TTimebase_None`；`format`、`timebase` 仍要按参数表填一个合法值，工具不拿它们和读回比较。
- 新轨的输出仍由 Pro Tools 挑选，可能落到别的路由文件夹总线上。看 `default_outputs` 和 `routing_warnings`，再用 `set_track_outputs` 明确设好。
- 不会移动或重排已有轨道，也不会建出“已接好总线”的新轨。

### `delete_tracks`

权限 `tracks`。破坏性：连同轨上的内容一起删。参数：`track_ids`、`expected_track_names`（和 ID 一一对应、顺序一致）、`keep_alternate_playlists`（布尔，必填）、`coalesce_automation`（布尔，必填）。

- 删文件夹时成员保留（`keep_folder_members` 只能是 `true`）。
- 没有自动撤销。删之前把要删的轨和上面有没有片段（`contains_clips`）列给用户。

### `set_track_properties`

一次只改一项：`height`（`THeight_Micro`/`Mini`/`Small`/`Medium`/`Large`/`Jumbo`/`Extreme`/`FitToWindow`，权限 `navigation`）、`timebase`（权限 `tracks`）、`color_index`（从 1 开始的调色板序号，权限 `tracks`）。

读回的 `color` 是十六进制色值，不是序号。想让两条轨同色：没有“读出序号”的办法，只能给两条都设同一个 `color_index`。

### `set_track_state`

参数 `track_id`、`state`、`enabled`（布尔），`groups_suspended`（可选，只对 `mute`/`solo` 有意义）。

| 权限 | `state` |
| --- | --- |
| `mix` | `mute`、`solo`、`solo_safe` |
| `navigation` | `hidden`、`open`（文件夹展开/收起）|
| `tracks` | `inactive`、`frozen`、`online`、`smart_dsp`、`dsp_safe` |
| `recording` | `record_enabled`、`record_safe`、`input_monitor` |

- **`mute`/`solo` 在编组启用时会连带整组。** 服务在发送前通过界面桥读编辑窗口的编组列表：有生效的编组（启用且未挂起）就报 `Refused before sending anything`，什么都不发。挂起（⌘⇧G）或停用编组后列表不再显示启用，原样再调即可，不用加参数（**实测**〔验证：2026-12-06 · 编组预检与写前快照〕）。`groups_suspended:true` 跳过这道检查（返回 `warnings` 里有 `MIX_GROUPS_ASSERTED_SUSPENDED`），只在列表仍显示启用、而用户确认改动不会被编组带走时才用。读不到编组列表（没装界面桥、编辑窗口没开）时照常写，`warnings` 里给 `MIX_GROUPS_UNKNOWN`。见 [界面与限制](ui-and-limits.md#编组)。
- 连带发生后工具报 `Collateral changes detected`，改动已经在了；报错里的 `Pre-write states …` 列出被带动的每条轨原来的 `mute`/`solo`。编组还开着时不要发相反的指令；挂起后按那张表逐条设回。
- 编组预检与恢复表：**实测**〔验证：2026-12-06 · 编组预检与写前快照〕。没测到的：虚拟 HUI 的放行路径，只含部分轨或不共享静音的编组（检查从严，同样会拒绝）。
- `open` 开关文件夹时成员的选中状态会变，记在 `warnings`（`FOLDER_SELECTION_CHANGED`），正常。
- `frozen` 会渲染文件；`record_enabled` 会让轨道待录（Pro Tools 同时把输入监听置为隐式开启，属于正常现象）。没被明确要求不要用。

## 路由

### `get_track_outputs`

只读。`track_id`（单条）或 `track_ids`（1–256 条）。批量返回 `tracks[{track_id,track_name,signalpath_ids}]` 和 `skipped[{track_id,reason}]`：基础文件夹和视频轨没有输出（`no_output_section`）。

- `signalpath_ids` 为空 = 没有主输出 = 这条轨不出声。
- 在界面里改过路由后头几秒可能读到旧值，隔一会儿再读。
- 不要用 `execute_command GetTrackMainOutputAssignments` 批量查：主机回的是不分轨的平铺列表。

### `get_signal_paths`

只读，无参数。返回：

- `names{bus[],output[],physical_out[],renderer[]}`：信号路径的**名字**。
- `in_use[{signalpath_id,track_count,tracks[],likely_folder_input}]`：**ID** 和使用它的轨道。

名字和 ID 之间没有对应表。要知道“DX 总线的 ID 是多少”，找一条你确定输出到 DX 的轨，看它用的 ID。每条轨读一次主机，大工程会慢几秒。

新增动作：`get_monitor_output`、`get_renderer_output`。

### `set_track_outputs` / `clear_track_outputs`

权限 `routing`。`set` 的参数：`track_id`、`signalpath_ids`（1–32 个已存在的 ID）。`clear` 只要 `track_id`。

- ID 从 `get_track_outputs` 或 `get_signal_paths` 抄，不要编。
- **未激活的轨改不了输出**，会在发送前被拒。加 `activate_temporarily:true`（另需 `tracks` 权限）：激活 → 改 → 恢复未激活，每步读回。中途失败不回滚，报错会说轨道停在了激活状态。
- 读回不一致时工具自己会再读几次（约 3 秒）。
- 不创建、不删除总线。把轨道设成杜比全景声 Object 不是输出分配，这里做不了。

## 选择与选区

### `select_tracks`

权限 `navigation`。参数 `track_ids`（1–128）、`mode`（`replace` / `add` / `subtract`）。

新增动作：`select_all_clips`、`extend_selection`。

- 底层按名字选，所以目标轨的名字必须唯一。
- 读回的是“被选中的轨”。选中的轨在收起的文件夹里时返回 `collapsed_folder_warning`：能选中，但对它的编辑不会生效。
- 报 `readback mismatch` 时多半是编组或链接选项在带着别的轨一起选。

### `set_timeline_selection`

权限 `navigation`。两种写法二选一：

- `start_sample` + `end_sample`（省略 `end_sample` 就是一个插入点）：精确，保留播放起点和预卷/后卷，要求走带停止。**默认用这个。**
- `start_time` + `end_time`（时间码）：会把播放起点一起设到起点。丢帧工程不支持。

链接选项开着时，时间线选区变了编辑选区也跟着变。设完读 `get_edit_selection` 确认。

### `set_timeline_range`

权限 `navigation`。和 `set_timeline_selection` 的 samples 形式是同一个写入，多一个可选的 `play_start_sample`（单独指定播放起点）。返回 `roll_positions_set_by_host: true` 表示预卷位置被主机自己调整了，不是失败。

## 剪辑

### `edit_timeline`

权限 `editing`。破坏性（指改变时间线，不是改源文件）。

```json
{
  "expected_session_path": "<get_session_info 的 path>",
  "action": "clear",
  "expected_selection": { "in_sample": "480000", "out_sample": "960000", "track_ids": ["<轨道 ID>"] }
}
```

- `action`：`cut`、`copy`、`paste`、`clear`、`trim`、`duplicate`、`repeat`、`consolidate`、`group`、`ungroup`、`ungroup_all`、`regroup`、`fades`。
- `clear_special` 在 Pro Tools 26.11.1 上，即使选中完整片段并处于 Slip 模式也会因命令当前禁用而被拒；该情况下用 `clear` 替代。
- `expected_selection` 要和此刻的编辑选区**完全相同**（起止 sample 和轨道 ID 集合）。不同就拒绝，什么都不发。所以调用顺序固定为：`select_tracks` → `set_timeline_selection` → `get_edit_selection` → 把读到的三个值原样填进来。
- `repeat` 另需 `repeats`（1–1000）。
- `fades` 另需 `fade_preset_name` 和 `auto_adjust_bounds`（布尔）。预设名是 `~/Documents/Pro Tools/Fade Presets/Batch Fade/` 里的文件名去掉 `.fdpreset`，出厂自带 `Only New Fades`、`Only Fade Ins`、`Only Fade Outs`、`Only Crossfades`。它在选区内**每个**片段边界上建淡变，淡变长度等于选区长度，所以头尾各选一小段分别做。
- `paste` 可带 `clear_first:true`：先清空目标范围再贴，避免分层编辑下露出旧片段。不传而分层编辑开着时，返回里有 `layered_editing_note`。
- 目标轨的上级文件夹收起时，发送前拒绝，报错给出文件夹 ID。
- 返回永远是 `verified:false`：主机接受了编辑，仅此而已。用 `get_timeline_clips`（带 `track_ids` 和范围）看结果。`selection_after` 是编辑后的选区，`repeat` 之后它会移到新内容的末尾。
- 返回 `tracks_dropped_from_selection` 或报“edit selection lost all its tracks”：编辑很可能没生效，查时间线。

### `spot_clips`

权限 `editing`。参数 `clip_ids`（片段列表里的 ID）、`track_id`（音频轨）、`start_sample`。

- 一次调用里的所有 `clip_ids` 都放在同一个 `start_sample`。实际用过的两种写法：单个片段放到一条轨上；一组声道片段（每声道一个 ID）放到对应格式的多声道轨上。要把几个片段首尾相接地放，就一个一个调，每次自己算 `start_sample`。
- `verified:false`。放完用 `get_timeline_clips` 核对。
- 在 Pro Tools 26.11.1 上有过主机内部断言失败（报错里有 `URegionListSelection`）的记录，也有成功的记录。失败就停下来报告，不要重试。

### `rename_clip`

权限 `editing`。参数 `clip_id`、`expected_name`（当前的 `clip_full_name`）、`new_name`。名字在片段列表里不唯一、或者是多声道片段的声道名时会拒绝。不改源文件名。

## 标记

权限 `markers`。只处理主标尺上的点标记。

- `create_marker`：`number`（1–99999，必须没被占用）、`name`、`start_time`（时间码字符串）、`comments`（可选）。想用下一个空号：先 `get_markers` 取最大的 `number` 加一。
- `edit_marker`：`number` 加上要改的 `name` / `start_time` / `comments`，其余保持不变。
- `edit_marker` 新增动作：`recall`、`set_manage_mode`。
- `delete_marker`：`number`。
- `delete_marker` 新增动作：`clear_all`，删除全部标记，不可逆，先问用户。
- 三个工具都会把时间线选区恢复成调用前的样子。
- 位置是时间码，所以丢帧工程和开了音频 pull 的工程里建不了、挪不了标记。

## 走带

权限 `transport`。`play` 和 `stop` 只带 `expected_session_path`。

- `play`：只在停止且未待录时启动播放，从时间线选区的播放起点开始。发出后最多等 2.5 秒读到播放状态。选区极短（零点几秒）且不循环时，播放可能在读回之前就结束，这时报“已发送、未确认”，不要重发。
- `stop`：从任何状态停下走带。正在录音时也会停下并保留已录内容，这是本服务结束录音的唯一办法。
- 播放是给用户听的。播放期间别发别的写操作。

## 设置

三对 get/set，用法一样：getter 不传 `setting` 读全组，返回每项的 `current` 和 `possible_values`；setter 一次改一项，`value` 用 getter 给出的原生枚举字符串。

| 工具 | 权限 | `setting` |
| --- | --- | --- |
| `get_editor_settings` / `set_editor_settings` | `navigation` | `edit_mode`、`edit_tool`、`main_counter`、`sub_counter`、`edit_mode_options` |
| `get_session_settings` / `set_session_settings` | `session` | `audio_format`、`bit_depth`、`interleaved`、`timecode_rate`、`feetframes_rate`、`audio_pull`、`video_pull`、`start_time`、`length`、`tempo_mode`（除 `tempo_mode` 外的写入都已实机读回；`tempo_mode` 只能读，写入在发送前就被拒，因为本机描述文件里没有它的请求体） |
| `get_transport_modes` / `set_transport_modes` | `transport` / `recording` | `playback_mode`、`record_mode` |

新增动作：`set_editor_settings` 的 `recall_zoom_preset`、`show_renderer_window`；`get_editor_settings` 的 `get_color_palette`。

- `edit_mode_options` 的 `value` 是只含一个布尔项的对象：`{"layered_editing": false}`。八个选项：`tab_to_transients`、`link_timeline_and_edit_selection`、`link_track_and_edit_selection`、`insertion_follows_playback`、`automation_follows_edit`、`markers_follow_edit`、`mirrored_midi_editing`、`layered_editing`。
- `start_time` 的 `value`：`{"timecode":"01:00:00:00","maintain_relative_position":true}`。它会改变工程里所有内容对应的时间码，只在任务明确要求改起始时间码时使用。
- 没有改采样率的接口。`bit_depth`、`audio_format` 只影响之后新录、新建的文件。
- 这些设置是用户的工作习惯。临时改了（比如切到 Slip），做完改回去，并在汇报里说明。

## 工程文件、导入导出、撤销

三个工具都是“动作名 + 原生参数”。参数的现成写法见 [配方](recipes.md)；这里只列动作和要点。

### `session_command`

权限 `session`。`action`：`save`、`save_as`、`open`、`close`、`create`。

- `save`：`params` 传 `{}`。
- `save_as`：`params{session_name,session_location}`。之后当前工程路径变了，重新 `get_session_info`。
- `close`：`params{save_on_close: true|false}`。返回 `disk_check` 说明文件有没有被写。
- `open`：`params{session_path}`。已有工程打开时，默认**不保存**就关掉它；要先保存传 `save_current:true`。最长等 `wait_seconds`（默认 600）。没有工程打开时 `expected_session_path` 传 `null`。
- `create`：`params` 见配方。先把当前工程 `close` 掉，再以 `expected_session_path: null` 新建。
- `open` 没等到时报错会说明是 PACE 授权窗口还是 Pro Tools 对话框（标题在报错里）。**不要重发 open。** 等用户处理完，调 `get_session_info` 看 `pending_open`。

### `media_command`

权限 `export`。`action`：

| action | 原生命令 | 用途 |
| --- | --- | --- |
| `import_audio` | `ImportAudioToClipList` | 把音频导进片段列表，不上时间线 |
| `import_data` | `Import` | `IType_Audio`：导音频并直接建新轨；`IType_Session`：从另一个工程导轨道数据 |
| `import_video` | `ImportVideo` | 导视频 |
| `export_mix` | `ExportMix` | 按总线/输出导出混音（并轨到磁盘）|
| `bounce_track` | `BounceTrack` | 单条轨并轨 |
| `export_clips` | `ExportClipsAsFiles` | 把**当前选中的**片段导出成文件。时间线上的范围选区不算选中片段，先用 `select_tracks` 的 `select_all_clips`；没有写出任何文件时 `output_check.files` 为空并带 `CLIP_EXPORT_WROTE_NOTHING` 警告 |
| `export_aaf_omf` | `ExportSelectedTracksAsAAFOMF` | 把选中的轨导成 AAF/OMF |
| `export_session_text` | `ExportSessionInfoAsText` | 工程信息导成文本文件 |
| `export_transcription` | `WriteSelectedTranscriptionToJSONFile` | 导出所选的转写 |

- `wait_seconds`（10–14400）：`export_mix`、`bounce_track` 默认等 3600 秒；别的动作默认 10 秒。导入很多文件或大文件（要复制、转换）时传大一点，比如 300。
- `export_mix` / `bounce_track` 返回 `output_check`：目标目录里新写出或变化的文件，WAV 附声道数、采样率、位深、时长。以它为准，不以“主机说完成”为准。
- 等待超时不代表失败，Pro Tools 可能还在导。**不要重发。**
- 导入多声道 WAV 时留意返回里的 `import_notes`。
- 26.11.1 实测：对未修改文件执行 `refresh_target_audio_files` 返回 `success_count 0`、`failure_count 1`，宿主不提供单项错误码。不要推断具体失败原因，也不要盲目重试未修改文件；只有确认文件确有外部修改时才刷新，并报告原始计数。
- `enable_cue_pro_video_plugin`、`update_video`、`refresh_all_modified_audio_files` 在 26.11.1 上被主机接受，但其效果无法通过 PTSL 读回；只报告主机接受，不报告效果已验证。

### `history_command`

权限 `editing`。`action`：`undo` / `redo`，`levels` 1–100（默认 1）。返回被撤销的操作名。26.11.1 上无可撤销内容时 `Undo` 返回 `Nothing to undo`。

新增动作：`undo_all`、`redo_all`、`clear_undo_queue`。26.11.1 实测 `UndoAll` / `RedoAll` 成对可恢复；`UndoAll` 会撤掉整个撤销队列，使用前先告诉用户影响范围，且只有中间没有其他编辑时才用 `RedoAll` 恢复。队列为空时 `ClearUndoQueue` 返回 `CEType_PT_CannotBeDone: Nothing to clear`；清空非空队列不可逆，执行前先问用户。

撤销历史是你和用户共用的，撤的可能是用户手动做的那一步。只在两种情况下用：用户明确让你撤销；你刚做的一步错了、而且确认中间没有别的操作。先看返回的 `operations` 是不是你以为的那一步。

## 通用命令入口

专用工具覆盖不到时才用。顺序是：`get_capabilities` 找功能组和命令名 → `list_commands` 搜命令 → `describe_command` 看参数 → `execute_command` 执行 → 自己读回。

### `list_commands`

只读，可离线。参数 `query`、`limit`、`offset`、`detail`。默认每条只给 `name`、`permission`、`read_only`；要 ID、类型和策略原因传 `detail:"full"`（每页最多 20 条）。用 `next_offset` 翻页。

### `describe_command`

只读，可离线。参数 `command`，可选 `depth`（只能是 0–2，默认 1）和 `type_name`（单独看一个没展开的消息或枚举，如 `"ptsl.SpotLocationData"`）。返回请求结构、枚举取值、需要的权限。命令名用原生名（`ExportMix`），不是工具里的动作名（`export_mix`）。

### `execute_command`

参数 `command`、`params`、`expected_session_path`。只读命令不用带路径；写命令按它的权限类别放行。

- 参数必须严格符合结构：多一个字段、枚举拼错、类型不对都在发送前被拒。枚举用带前缀的全名（`TLType_Samples`）。
- 64 位整数：安全整数范围内用 JSON 数字（时间运算类命令主机只收数字），超过才用字符串。
- 结果永远 `verified:false`，自己读回。
- 被禁止的：`QuitProTools`、API 激活与授权类、批处理作业。有工程打开时的 `OpenSession`（用 `session_command open`）。未分类的命令按 `advanced` 处理，发送前要求 Pro Tools 停带、未录音待命，返回 policy 注明未分类。
- 需要 Avid Private API 的命令一律拦截，不发送：`GetPlaylistElements`、`GetTrackControlInfo`、`GetTrackControlBreakpoints`、`SetTrackControlBreakpoints`、`BeginScrub`、`ContinueScrub`、`EndScrub`、`InstallMenuHandler`、`UninstallMenuHandler`。26.11.1 与 26.11.2 实机都返回 `Private API has not been enabled in this session`，普通 Pro Tools 用不了。`CreateSignalPath` 必须使用专用实验入口，通用入口拒绝它及其别名。
- 目录里有某个命令，只说明结构存在，不说明这台主机允许。

## 界面命令 ui_*

通过 macOS 辅助功能发**固定命令表**里的菜单和按钮。完整用法、命令清单、前提条件见 [界面与限制](ui-and-limits.md)。

- `ui_get_state`：只读，不会把 Pro Tools 切到前台。返回辅助功能是否授权、前台窗口类型、有没有弹窗（`dialog_open`、`dialog_titles`）、有没有文本框焦点、当前可用的命令和它们的开关状态、编组列表（`mix_groups`、`active_mix_groups`）。`command` 查一条，`category` 按类过滤。
- `ui_request_permission`：手动调用时随时可以申请界面桥缺少的权限。默认在首次进入界面桥时（HUI 与纯离线工具不触发）自动申请一次；设环境变量 `PT_MCP_REQUEST_PERMISSIONS=0` 或 `false` 可关闭自动申请。辅助功能在 macOS 27 的系统设置中名为 System & App Protection Override，缺少时弹出系统提示，是否授权由 macOS 决定；完全磁盘访问没有弹窗，缺少时打开对应设置页并在访达里选中界面桥，这一自动打开最多一次，之后仍可手动重开。返回字段保持为 `trusted`、`full_disk_access`、`full_disk_access_settings_opened`；只有坐在电脑前的人能点。
- `ui_invoke`：`command`（命令 id）。有弹窗或文本框有焦点时拒绝。可能把 Pro Tools 切到前台。`audiosuite_render`、`audiosuite_analyze` 的 `confirm_audio_processing` 省略时默认同意，明确传 `false` 则拒绝。
- `ui_adjust`：`control`（`selected_fader`、`selected_pan`、`clip_gain`、`horizontal_zoom`、`waveform_zoom`）、`ticks`（-10..10，不能为 0）、`expected_track_name`（可选，选中的不是这条就拒绝）。

报 `The UI helper is not available`：原生组件没编译，告诉用户要在仓库里跑 `zsh native/build.sh` 并重启客户端。

## 虚拟 HUI hui_*

`hui_get_state`、`hui_set_fader`、`hui_write_fader_ramp`、`hui_strip_switch`、`hui_bank`。

**默认不要用。** 它需要用户在 Pro Tools 的 Peripherals 里添加一个 HUI 控制器，而这个虚拟控制器会随 AI 客户端退出而消失，届时 Pro Tools 可能弹“无法与 HUI 通讯”打断用户干活。只有用户明确说已经配置好并要你用时才用。细节见 [界面与限制](ui-and-limits.md#虚拟-hui)。

2026-12-05 在 26.11.2 上用客户端常驻服务实测通过：
- 连接：周边设备 ▸ MIDI 控制器加一行 HUI。接收列表里没有 `Pro Tools MCP HUI (to Pro Tools)` 时，先在“设置 ▸ MIDI ▸ MIDI 输入设备”里勾上它。配了多个 HUI 时，按控制器顺序每个管接下来的 8 条可见轨，隐藏轨跳过。轨名只显示前 4 个字符，非 ASCII 名显示为空串。
- `hui_bank`：左右各移一条，读回名字正确。
- `hui_set_fader`：Pro Tools 回显的位置都是 32 的整数倍（512 级），与请求值相差 0–48，容差取 64。
- `hui_strip_switch`：mute、solo、select 都是开关；select 会替换当前选中，可用 `get_session_info` 交叉核对是哪条轨。mute、solo 和 `set_track_state` 一样先查编组列表，有生效的编组就拒绝；挂起编组后原样再调。
- `hui_write_fader_ramp`：Touch 模式下播放时写出的音量自动化，切回 Read 后在曲线中段读到的推子回显随之降低。工具本身仍报 `verified:false`。
- 用每次调用都新起进程的方式测不了 HUI：端口会跟着进程反复出现、消失。

## 离线文件工具

不连 Pro Tools，不需要权限，不需要工程打开。路径都要绝对路径。源文件只读。

### `qc_audio_files`

测交付文件：整体响度（LUFS）、true peak、响度范围、采样峰值、直流偏移、头尾和中间的静音、格式、广播 WAV 时间戳。

| 参数 | 说明 |
| --- | --- |
| `paths` | 文件或文件夹，1–100 个 |
| `recursive` | 是否进子文件夹 |
| `analysis` | `full`（默认，要 ffmpeg）或 `metadata`（只读文件头，秒回）|
| `spec.preset` | `ebu_r128`（-23 LUFS ±0.5，TP ≤ -1）、`atsc_a85`（-24 ±2，TP ≤ -2）、`netflix`（-27 ±2，TP ≤ -2，48 kHz / 24 bit）|
| `spec.*` | 也可以自己给 `integrated_lufs_target`、`integrated_lufs_tolerance`、`true_peak_max_dbtp`、`sample_rate`、`bit_depth`、`channels`、`expect_same_length`、`frame_rate` |
| `report_path` | 写一份 `.md` 报告，旁边同名 `.json`。不覆盖已有文件 |

每个文件给 `verdict`（`pass` / `warn` / `fail`）和 `findings`。限制要转告用户：

- 响度是整段节目门限（programme-gated）。Netflix 这类按对白门限的规格，这里的读数只是参考，正式结论要用对白感知的表。
- 每个文件单独测。一套单声道分轨不会被合起来算节目响度。

### `parse_edl` / `compare_edl`

CMX3600 EDL。`frame_rate` 必填（EDL 文件里不写帧率）：`23.976`、`24`、`25`、`29.97`、`30` 等。

- `parse_edl`：`path`、`frame_rate`，可分页。返回事件列表（卷名、轨、转场、源和记录时间码、片段名）。
- `compare_edl`：`old_path`、`new_path`、`frame_rate`，可选 `track`（默认画面事件）、`sample_rate`（给了就同时返回 samples）。返回 `summary` 和 `regions[{action: keep|move, old, new, offset}]`，以及删除的区间和新增的区间。

它只出清单，不改工程。带变速的事件会被跳过并计数，标 `ambiguous` 的段要人工复核。

### `delivery_manifest`

`folder`，可选 `recursive`、`name_pattern`（文件名正则）、`expected_names`、`checksum`（`sha256` / `md5` / `none`）、`manifest_path`（写 JSON 清单，不覆盖已有文件）。返回每个文件的大小、校验和、WAV 格式，以及缺失、多余、重名。

## 已保存的工程文件与缓存

这五个工具读工程文件夹里的文件，不连 Pro Tools，不需要权限，Pro Tools 没开也能用。**它们读到的是文件上次落盘时的内容**：工程开着、有没保存的改动时，现状以 `get_*` 工具为准，不要拿文件里的数据去核对刚做的写操作。所有文件只读；永远不要往 `.ptx`、备份、`WaveCache.wfm`、`AnalysisData.ptadb` 里写东西，Pro Tools 不会重新载入被外部替换的工程文件，之后保存还会报冲突。

位置和长度都是 samples。`inspect_session_file` 和 `compare_session_files` 里是从工程起点算起（和 `get_timeline_clips` 一致）；`read_transcripts` 和 `read_waveform_cache` 里是从**素材文件开头**算起。

### `inspect_session_file`

读一个已保存的 `.ptx`（包括 `Session File Backups` 里的备份）。

| 参数 | 说明 |
| --- | --- |
| `file_path` | 必填。`.ptx` 的绝对路径 |
| `section` | 可选，默认 `summary`。一次一个：`summary`、`tracks`、`placements`、`clips`、`media`、`markers`、`io` |
| `query` | 可选。名字里含这段文字的行（`placements` 按片段名）；不分大小写 |
| `track` | 仅 `placements`。精确轨道名 |
| `start_sample` / `end_sample` | 仅 `placements`。只留和这段范围有重叠的 |
| `include_fades` | 仅 `placements`。`true` 时把淡变也列出来；淡变在文件里是单独的条目，只有位置，没有形状 |
| `offset` / `limit` | 翻页；`limit` 默认 100，最大 1000 |

- 每次都返回 `file`（路径、大小、修改时间、`sha256`）、`source:"saved_file"`、`format_version`、`sample_rate`、`bit_depth`。
- `summary`：`counts`（轨道数及各类型数量、片段数、素材数、摆放数、淡变数、标记数、最早摆放位置、最晚结束位置）、`folders`（每个文件夹直属成员数）。
- `tracks`：`index`（保存时的顺序，从 1 起）、`name`、`type`（和 `get_track_list` 同一套 `TType_*`）、`id`、`channels`、`parent_name`。**`id` 就是 `get_track_list` 返回的轨道 ID**，可以直接对上。
- `placements`：`track_name`、`clip_name`、`position`、`duration`、`end`、`source_offset`（片段在素材里的起点）、`is_fade`。按轨道顺序再按位置排。文件里存着一条轨的所有播放列表，备选播放列表里的片段也会出现，这里分不出哪条是当前的；`track_name` 为 `null` 表示这条播放列表没能对上唯一的轨道（看 `playlist_name`）。要当前时间线的准确内容，开着工程用 `get_timeline_clips`。
- `clips`：片段列表，含没用上的片段；`audio_file` 是它引用的素材名。
- `media`：素材名、格式、采样率、长度。只有名字，不说明文件在不在线、在哪个盘。
- `markers`：记忆位置的编号、名字、起止位置。`flags` 原样给出，不是每条都是点标记。
- `io`：只有名字，工程认识哪些路径、通道、插件；不说明哪条轨怎么走、哪条轨挂了什么。
- **不解码的内容**：自动化、插件参数、发送、片段增益、速度和拍号、淡变形状。`format_version` 不是 12 时所有值都按未验证对待（返回里有提示）。

```sh
npm run call -- inspect_session_file '{"file_path":"/Volumes/Work/Show/Show.ptx","section":"placements","track":"DX_Boom","limit":50}'
```

### `list_session_backups`

列出一个工程的存档：主文件和 `Session File Backups` 里的每一份备份。

| 参数 | 说明 |
| --- | --- |
| `session_path` | 必填。工程 `.ptx` 的绝对路径 |
| `summarize` | 可选。`true` 时把每个文件都解码，附上 `counts`，并标出 `same_bytes_as_older`、`counts_changed_from_older`、`older_file` |
| `limit` | 可选。最多列几份备份，默认 30 |

- 备份按修改时间从新到旧排。文件名里的编号是轮换槽位，不代表新旧。
- 每份备份都是完整的工程文件，不是差量。
- `backups_newer_than_session` 大于 0，说明最后一次手动保存之后又有自动备份：那些备份里可能有主文件没有的内容。
- `same_session_name:false` 的备份来自同一文件夹里另一个名字的工程（例如另存为之前的名字）。
- `summarize` 时解不开的文件带 `unreadable`，不影响其他行。

### `compare_session_files`

比较两个已保存的 `.ptx`，典型用法是一份备份对当前文件。

| 参数 | 说明 |
| --- | --- |
| `old_path` / `new_path` | 必填。两个 `.ptx` 的绝对路径 |
| `sections` | 可选，默认全部：`tracks`、`placements`、`clips`、`media`、`markers`、`io` |
| `limit` | 可选。每个列表最多几行，默认 100；`total` 始终是准确数 |

- 返回 `files_identical`、`change_count`、`unchanged_sections`，以及有差异的部分。没变的部分和空列表不出现。
- `tracks`：按轨道 ID 配对，所以改名显示为 `changed`（带 `changes.name.old/new`），不是一删一增；还报 `type`、`channels`、`parent_name`（进出文件夹）的变化和 `reordered`。
- `placements`：按“轨道 + 片段名 + 素材起点 + 长度”认片段。位置变了算 `moved`（给 `old_position`、`new_position`、`offset`）；修剪、切开、改名的片段显示为 `removed` 加 `added`。`changes_by_track` 给每条轨的变化数。淡变只计数。
- `markers` 按编号配对；`clips`、`media`、`io` 报增删。
- `settings` 只在采样率、位深或格式版本不同时出现。
- 两个文件字节不同而 `change_count` 为 0：差异落在这个工具不解码的部分（窗口布局、自动化、插件参数、片段增益、速度），其中一些 Pro Tools 每次保存都会改写。**这不等于“没人改过东西”。**
- 结果说明两个文件哪里不一样，不说明是哪次操作造成的、先后顺序如何。

```sh
npm run call -- compare_session_files '{"old_path":"/Volumes/Work/Show/Session File Backups/Show.bak.012.ptx","new_path":"/Volumes/Work/Show/Show.ptx","sections":["tracks","placements"]}'
```

### `read_transcripts`

读工程文件夹里的 `AnalysisData.ptadb`：Pro Tools 语音转写（Transcription）留下的缓存。

| 参数 | 说明 |
| --- | --- |
| `file_path` | 必填。`AnalysisData.ptadb` 的绝对路径 |
| `query` | 可选。要找的词或短语。不分大小写、全半角，能跨词匹配（中文词与词之间没有空格） |
| `media` | 可选。只看文件名含这段文字的素材 |
| `include_words` | 可选。`true` 时附上逐词列表；数据量大，配合 `media` 或小的 `limit` 用 |
| `context_words` | 可选。每处命中前后带几个词，默认 6 |
| `offset` / `limit` | 翻页，按素材计；`limit` 默认 20 |

- 不带 `query`：每个素材一行，`text` 是整段文字（一个短语一行），另有 `languages`、`labels`、`word_count`、`phrase_count`。
- 带 `query`：只返回有命中的素材，每处命中在 `matches` 里，含 `text`、`start_sample`、`last_word_start_sample`、`last_word_duration_ms`、`context`、`language`、`label`、`min_score`。
- **`start_sample` 是从素材文件开头算起的采样位置**，按素材自己的采样率。要落到时间线上：找到用了这个素材的片段（`inspect_session_file` 的 `placements` 或 `get_timeline_clips` 加 `include_sources`），位置 = 片段的时间线位置 + `start_sample` − 片段在素材里的起点。片段只用了素材的一部分时，范围外的词不在这个片段里。
- `duration_ms` 是毫秒；`score` 是识别器给的 0–1 分数，不是校准过的概率；`label` 是识别器分的说话人编号，不是认出来的人。
- 这些单位是在 48 kHz 素材上核实的（159 个文件、6,464 个词，没有一个词落在文件结尾之后）。其他采样率没有验证过，用之前抽一两处让用户听一下。
- 识别结果里繁体和简体混着出现（同一个工程里既有“来”也有“來”），检索不做繁简转换。搜不到就换另一种写法，或者只搜其中不受影响的几个字。
- 缓存只在 Pro Tools 做过转写之后才有内容，也不会随每次保存更新。没转写过的素材 `word_count` 为 0。

```sh
npm run call -- read_transcripts '{"file_path":"/Volumes/Work/Show/AnalysisData.ptadb","query":"开始"}'
```

### `read_waveform_cache`

读工程文件夹里的 `WaveCache.wfm`：Pro Tools 画波形用的峰值缓存。

| 参数 | 说明 |
| --- | --- |
| `file_path` | 必填。`WaveCache.wfm` 的绝对路径 |
| `index` / `media_id` / `filename` | 选一个素材，三者只能给一个。都不给就是列清单 |
| `query` / `offset` / `limit` | 仅列清单时。按文件名过滤、翻页；`limit` 默认 50 |
| `channels` | 可选。声道号，从 1 起；默认全部 |
| `start_sample` / `end_sample` | 可选。只看这段范围 |
| `max_bins` | 可选。每个声道最多返回几个值，默认 400，最大 4000 |
| `active_above_dbfs` | 可选。−90 到 0 的电平；同时返回峰值达到这个电平的区间 |
| `min_gap_samples` | 可选。相隔不超过这么多 samples 的有声区间并成一段 |

- 列清单：每个素材的 `index`、`filename`、`media_id`、大小和时间。同名素材可能有多条，这时 `filename` 会报错并列出候选，改用 `index` 或 `media_id`，不要猜。
- 峰值：每个声道的 `max`、`min` 两个数组（16 位刻度，−32768 到 32767）和 `peak_dbfs`。`window.samples_per_value` 是每个值覆盖多少 samples。缓存只有两档分辨率（256 和 16,384 samples 一格），再粗就是合并出来的。
- `active_ranges`：按最细的 256-sample 格判断，不受 `max_bins` 影响。可以用来找有声段、判断素材头尾有多少空白。最多返回 500 段，超出时带 `active_ranges_truncated`。
- **这是峰值，不是响度**。一格里的最大最小值说明这一格里出现过这个峰，不说明在格里的哪个位置。交付用的响度和 true peak 用 `qc_audio_files`。
- 位置是素材文件内的 samples，换算到时间线的方法同 `read_transcripts`。

```sh
npm run call -- read_waveform_cache '{"file_path":"/Volumes/Work/Show/WaveCache.wfm","filename":"Boom_01.wav","active_above_dbfs":-50,"min_gap_samples":24000}'
```

## 新增的五个工具

这五个工具已注册，调用前看下面的用途和注意事项；参数以 MCP schema 为准，这里不重复。连接内部命令与 `QuitProTools` 不对外暴露。

- 媒体：`get_media_info`（action `get_file_location`、`get_media_file_info`），只读。
- 信号路径：`delete_signal_paths`（action `delete`），破坏性，批量删除需 `confirm:true`，带 `expected_session_path`。
- 26.11.1 实测：删除不存在的路径名返回 `CEType_PT_CannotBeDone`，并带 `CEType_PT_InvalidParameter` 警告。重读 `get_signal_paths` 确认准确名称后再决定是否删除。
- 走带：`transport_command`（`play_half_speed`、`toggle_record_enable`、`record_half_speed`）。录音相关动作需 `confirm:true`；实机走通的录音顺序是：`set_track_state record_enabled` → `toggle_record_enable`（读回 `record_armed:true`）→ `record_half_speed` → `stop`（结束录音并保留已录内容）。走带待录之后不能再改选区，范围要在待录之前设好。没有 scrub：PTSL 的 scrub 命令需要 Avid Private API，已不提供。
- 事件：`event_command`（`subscribe`、`poll`、`unsubscribe`）。`subscribe` / `unsubscribe` 的 `events` 必须是非空数组，每项包含 `event_id`，可选 `event_data_json`。实测接受的 11 种 ID 为 `EId_SessionOpened`、`EId_SessionCreated`、`EId_SessionClosed`、`EId_MenuItemSelected`，以及七个轨道事件（`EId_TrackRecordEnabledStateChanged`、`EId_TrackInputMonitorStateChanged`、`EId_TrackSoloStateChanged`、`EId_TrackMuteStateChanged`、`EId_TrackNameChanged`、`EId_TrackMainOutChanged`、`EId_TrackDeleted`）。`EId_BatchJobStatusChanged` 保留在参数枚举中，但尚未验证；`EId_Unknown` 不支持。
- 轨道事件必须带 `track_id` 过滤，可直接传 `{ "event_id": "EId_TrackNameChanged", "track_id": "<轨道 ID>" }`，工具会编码为 `event_data_json:"{\"track_id\":\"<轨道 ID>\"}"`；也可直接传该编码 JSON 字符串。二者不能同时给。
- 在线实测：有效轨道过滤下 `subscribe` / `unsubscribe` 均成功。26.11.1 上订阅被接受，但对已订阅轨道的改名、删除操作，`PollEvents` 和流式通道都没有收到事件；事件投递尚未观察到，不要依赖事件通知，改用相应只读工具核对当前状态。
- 没有菜单回调：`InstallMenuHandler` / `UninstallMenuHandler` 需要 Avid Private API，已不提供。
- 批处理：`get_batch_job_status`（action `get_status`），只读。批处理的 create / complete / cancel 仍然硬拦截。
