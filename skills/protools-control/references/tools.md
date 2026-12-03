# 工具说明

60 个工具，按用途分组。客户端里的全名带服务前缀，例如 `mcp__protools_mcp_control__get_session_info`；这里只写短名。

同一个客户端里如果出现两套前缀（`protools_mcp_control` 和 `protools-mcp-control` 各一套），说明这个服务被登记了两次，起了两个互不相通的进程：整个任务只用其中一套，并把这件事告诉用户。

## 目录

- [通用约定](#通用约定)
- [开工与服务状态](#开工与服务状态)
- [get_track_automation_curve](#get_track_automation_curve)
- [export_track_automation_curve](#export_track_automation_curve)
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

## 通用约定

**写操作的共同参数**

- `expected_session_path`：`get_session_info` 返回的 `session.path`，一个字符都不能差（绝对路径，以 `.ptx` 结尾）。路径不对时报错里会带 `current_session`，照那个改。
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

### `get_server_status`

只读，不连 Pro Tools。返回服务版本、启用的权限、是否配置了命令目录、已知限制。用来回答“服务装好没有、开了什么权限”。它成功不代表 Pro Tools 在线。

### `get_capabilities`

只读，可离线。按 27 个功能组说明哪些原生命令能读、哪些能写、哪些被主机拒绝。`query` 过滤，如 `"clip"`、`"import"`。想知道“这件事有没有原生命令”时用它，再用 `describe_command` 看参数。

### `get_task_status`

只读。参数 `task_id`。只在某个写操作报“pending / waiting for user input”并给了 `task_id` 时用：查到 `completed` 或失败终态才会解除写阻挡。查不到任务不等于完成。

## 只读：轨道、片段、时间线、报告

### `get_track_list`

行字段：`id`、`name`、`type`、`format`、`timebase`、`index`、`color`、`height`、`parent_folder_id`、`parent_folder_name`、`track_attributes`。

- `fields` 里可以直接写属性名：`is_muted`、`is_soloed`、`is_hidden`、`is_inactive`、`is_selected`、`is_open`、`contains_clips`、`has_edit_selection`。
- `is_hidden`、`is_inactive`、`is_selected`、`has_edit_selection` 是枚举不是布尔：`TAState_None` 为否，其余为是。
- 常用：`{"fields":["id","name","type","format","parent_folder_name"],"limit":500}`。

### `get_clip_list`

片段列表（素材库），含未使用的片段。行字段：`clip_id`、`clip_full_name`、`clip_root_name`、`clip_type`、`is_online`、`file_id`、`start_point`、`end_point`、`sync_point`、`original_timestamp_point`、`user_timestamp_point`、`src_start_point`、`src_end_point`。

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

### `get_track_automation_curve`

只读，始终注册。读取一条轨道的自动化断点；不需要 `expected_session_path` 或写权限。需要版本匹配的完整命令目录和 Avid 私有接口授权。工具唯一解析轨道后调用 `GetTrackControlInfo` 和 `GetTrackControlBreakpoints`，并核对会话有没有改变。

参数：

| 参数 | 说明 |
| --- | --- |
| `track_id` / `track_name` | 必须且只能提供一个。轨道名必须唯一；优先使用刚读取的轨道 ID |
| `control_type` | 可选；目前可指定 `"volume"`。不传 `control_type` 和 `control_id` 时默认主输出音量 |
| `control_id` | 可选；必须是当前命令描述符验证通过的原生控件对象，与 `control_type` 互斥。对象至少包含描述符定义的 `section`、`control_type`；`pan`、`plugin` 等字段仅在该版本目录明确支持时照抄，不要自行拼造 |

```json
{ "track_id": "<TRACK_ID>" }
```

上例读取主输出音量；也可明确选择音量控件：

```json
{ "track_name": "DX_01", "control_type": "volume" }
```

选择其他控件时，先从匹配的完整命令目录查看 `GetTrackControlInfo` / `GetTrackControlBreakpoints` 的描述符（`list_commands` 的完整详情或 `describe_command`），再把经描述符验证的对象传给 `control_id`。没有匹配目录或无法唯一解析命令时不要发送请求。

返回 `track_id`、`track_name`、`control_id`、原始 `control_info`、`breakpoints`、`source:"ptsl"`、`exact:true`、`value_unit:"host_unspecified"`、`ptsl`、`session`、`warnings`。`ptsl` 是宿主的 PTSL 版本，不是 Pro Tools 应用版本。断点升序排列；需要统一时间单位时，宿主换算出的样本位置只用于排序，同一排序位置仍按宿主顺序保留全部断点。原始 `TimelineLocation` 和数值不变，没有断点时返回 `[]`。宿主没有声明数值单位，不要按 dB 解释。

失败时查看 MCP `isError:true` 与可用的 `structuredContent.error_code`；错误和授权处理见[轨道自动化曲线工具报错](errors.md#轨道自动化曲线工具报错)。不要改用 HUI 读取。

### `export_track_automation_curve`

把指定轨道主输出 Volume 的自动化断点导出为一个新的 JSON 文件。它不改 Pro Tools 工程、不覆盖目标文件，也不提供 PTSL 曲线写入。

权限为 `export`。必须在 Pro Tools 中打开与 `expected_session_path` 完全匹配的已保存工程；路径照抄刚读到的 `get_session_info.session.path`。参数：

| 参数 | 说明 |
| --- | --- |
| `expected_session_path` | 当前打开工程的绝对 `.ptx` 路径，必须完全匹配 |
| `track_id` / `track_name` | 必须且只能提供一个。名称必须唯一；优先用新鲜的轨道 ID |
| `output_directory` | 已存在的绝对目录 |
| `file_name` | 单层文件名，必须以 `.json` 结尾；不得是路径或覆盖已有文件 |

```json
{
  "expected_session_path": "/absolute/path/to/session.ptx",
  "track_id": "<fresh-track-id>",
  "output_directory": "/absolute/path/to/curves",
  "file_name": "DX_01-volume.json"
}
```

```sh
npm run call -- export_track_automation_curve '{"expected_session_path":"/absolute/path/to/session.ptx","track_id":"<fresh-track-id>","output_directory":"/absolute/path/to/curves","file_name":"DX_01-volume.json"}'
```

版本 1 只导出主输出 Volume。文件遵循仓库中的 `contract/automation-curve.v1.schema.json`，包含工程名与 NFC 路径 SHA-256（不是宿主 GUID 或匿名化），不包含工程绝对路径。点位以十进制样本字符串表示；原始宿主位置和数值保留，`value_unit:"host_unspecified"`，不能按 dB 解释。非样点位置由 Pro Tools 换算，只用于排序/样点坐标，不替代原始 `host_location`。`exact:true` 表示断点集合和值来自 PTSL，不意味着主机声明了值单位。

工具使用 Avid Private API；没有授权时返回 `private_api_not_enabled`，按[曲线工具报错](errors.md#轨道自动化曲线工具报错)处理。不尝试启用或绕过，也不以 HUI 代替读取/导出。授权后的在线读取和文件导出尚未实机验证。更新仓库后，在客户端重装/更新 Skill 并重启客户端。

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

### `get_markers`

行字段：`number`、`name`、`start_time`、`end_time`（samples）、`start_timecode`、`end_timecode`、`comments`、`location`、`track_name`、`time_properties`、`reference`、`color_index`。常用 `{"fields":["number","name","start_timecode","comments"]}`。

### `convert_time`

参数 `location`、`from_type`、`to_type`，类型取 `samples`、`timecode`、`seconds`、`min_secs`、`frames`、`feet_frames`、`bars_beats`、`ticks`。让 Pro Tools 按当前工程的帧率和起始时间换算，不移动任何东西。结果在 `converted_location.location`。

## 轨道：建、删、改名、属性、状态

### `rename_track`

权限 `tracks`。参数 `track_id`、`new_name`（≤128 字符）。

- 新名字和别的轨重名（不分大小写）会拒绝。
- 目标轨自己的名字不唯一也会拒绝。
- 改文件夹的名字时，成员的 `parent_folder_name` 跟着变，记在 `warnings`（`FOLDER_MEMBERS_UPDATED`），不算错。
- 批量改名：先一次读全表，检查新名字互相之间、和现有名字之间都不撞，再逐条改。要交换两个名字得借一个临时名。

### `create_tracks`

权限 `tracks`。参数：`count`（1–32）、`name`、`type`（`TType_Audio`、`TType_Aux`、`TType_Master`、`TType_Vca`、`TType_BasicFolder`、`TType_RoutingFolder`、`TType_Midi`、`TType_Instrument`）、`format`（`TFormat_Mono`、`TFormat_Stereo`、`TFormat_5_1`、`TFormat_7_1_2` …）、`timebase`（音频类用 `TTimebase_Samples`）。

- 建在工程末尾。`count` 大于 1 时 Pro Tools 自己加序号后缀，实际名字看 `created_tracks`。
- **新轨的输出是 Pro Tools 挑的**，可能落到别的路由文件夹的总线上。看 `default_outputs` 和 `routing_warnings`，然后用 `set_track_outputs` 明确设好。
- 建不出“在文件夹里并接好总线”的轨。

### `delete_tracks`

权限 `tracks`。破坏性：连同轨上的内容一起删。参数：`track_ids`、`expected_track_names`（和 ID 一一对应、顺序一致）、`keep_alternate_playlists`（布尔，必填）、`coalesce_automation`（布尔，必填）。

- 删文件夹时成员保留（`keep_folder_members` 只能是 `true`）。
- 没有自动撤销。删之前把要删的轨和上面有没有片段（`contains_clips`）列给用户。

### `set_track_properties`

一次只改一项：`height`（`THeight_Micro`/`Mini`/`Small`/`Medium`/`Large`/`Jumbo`/`Extreme`/`FitToWindow`，权限 `navigation`）、`timebase`（权限 `tracks`）、`color_index`（从 1 开始的调色板序号，权限 `tracks`）。

读回的 `color` 是十六进制色值，不是序号。想让两条轨同色：没有“读出序号”的办法，只能给两条都设同一个 `color_index`。

### `set_track_state`

参数 `track_id`、`state`、`enabled`（布尔）。

| 权限 | `state` |
| --- | --- |
| `mix` | `mute`、`solo`、`solo_safe` |
| `navigation` | `hidden`、`open`（文件夹展开/收起）|
| `tracks` | `inactive`、`frozen`、`online`、`smart_dsp`、`dsp_safe` |
| `recording` | `record_enabled`、`record_safe`、`input_monitor` |

- **`mute`/`solo` 在编组启用时会连带整组。** 调用前先确认没有启用的编组，见 [界面与限制](ui-and-limits.md#编组)。连带发生后工具报 `Collateral changes detected`，改动已经在了，不要再发相反的指令去“恢复”。
- `open` 开关文件夹时成员的选中状态会变，记在 `warnings`（`FOLDER_SELECTION_CHANGED`），正常。
- `frozen` 会渲染文件；`record_enabled` 会让轨道待录。没被明确要求不要用。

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

### `set_track_outputs` / `clear_track_outputs`

权限 `routing`。`set` 的参数：`track_id`、`signalpath_ids`（1–32 个已存在的 ID）。`clear` 只要 `track_id`。

- ID 从 `get_track_outputs` 或 `get_signal_paths` 抄，不要编。
- **未激活的轨改不了输出**，会在发送前被拒。加 `activate_temporarily:true`（另需 `tracks` 权限）：激活 → 改 → 恢复未激活，每步读回。中途失败不回滚，报错会说轨道停在了激活状态。
- 读回不一致时工具自己会再读几次（约 3 秒）。
- 不创建、不删除总线。把轨道设成杜比全景声 Object 不是输出分配，这里做不了。

## 选择与选区

### `select_tracks`

权限 `navigation`。参数 `track_ids`（1–128）、`mode`（`replace` / `add` / `subtract`）。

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
- `delete_marker`：`number`。
- 三个工具都会把时间线选区恢复成调用前的样子。
- 位置是时间码，所以丢帧工程和开了音频 pull 的工程里建不了、挪不了标记。

## 走带

权限 `transport`。`play` 和 `stop` 只带 `expected_session_path`。

- `play`：只在停止且未待录时启动播放，从时间线选区的播放起点开始。
- `stop`：停止播放。正在录音时拒绝，不干预录音。
- 播放是给用户听的。播放期间别发别的写操作。

## 设置

三对 get/set，用法一样：getter 不传 `setting` 读全组，返回每项的 `current` 和 `possible_values`；setter 一次改一项，`value` 用 getter 给出的原生枚举字符串。

| 工具 | 权限 | `setting` |
| --- | --- | --- |
| `get_editor_settings` / `set_editor_settings` | `navigation` | `edit_mode`、`edit_tool`、`main_counter`、`sub_counter`、`edit_mode_options` |
| `get_session_settings` / `set_session_settings` | `session` | `audio_format`、`bit_depth`、`interleaved`、`timecode_rate`、`feetframes_rate`、`audio_pull`、`video_pull`、`start_time`、`length`、`tempo_mode` |
| `get_transport_modes` / `set_transport_modes` | `transport` / `recording` | `playback_mode`、`record_mode` |

- `edit_mode_options` 的 `value` 是只含一个布尔项的对象：`{"layered_editing": false}`。八个选项：`tab_to_transients`、`link_timeline_and_edit_selection`、`link_track_and_edit_selection`、`insertion_follows_playback`、`automation_follows_edit`、`markers_follow_edit`、`mirrored_midi_editing`、`layered_editing`。
- `start_time` 的 `value`：`{"timecode":"01:00:00:00","maintain_relative_position":true}`。它会改变工程里所有内容对应的时间码，是工程级的大改动，必须先问用户。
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
| `export_clips` | `ExportClipsAsFiles` | 把**当前选中的**片段导出成文件 |
| `export_aaf_omf` | `ExportSelectedTracksAsAAFOMF` | 把选中的轨导成 AAF/OMF |
| `export_session_text` | `ExportSessionInfoAsText` | 工程信息导成文本文件 |
| `export_transcription` | `WriteSelectedTranscriptionToJSONFile` | 导出所选的转写 |

- `wait_seconds`（10–14400）：`export_mix`、`bounce_track` 默认等 3600 秒；别的动作默认 10 秒。导入很多文件或大文件（要复制、转换）时传大一点，比如 300。
- `export_mix` / `bounce_track` 返回 `output_check`：目标目录里新写出或变化的文件，WAV 附声道数、采样率、位深、时长。以它为准，不以“主机说完成”为准。
- 等待超时不代表失败，Pro Tools 可能还在导。**不要重发。**
- 导入多声道 WAV 时留意返回里的 `import_notes`。

### `history_command`

权限 `editing`。`action`：`undo` / `redo`，`levels` 1–100（默认 1）。返回被撤销的操作名。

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
- 被禁止的：`QuitProTools`、API 激活与授权类、批处理作业。有工程打开时的 `OpenSession`（用 `session_command open`）。
- 主机拒绝或受限的：`GetPlaylistElements` 是私有接口，曾被宿主拒绝；`GetDynamicProperties` 曾返回命令不支持。读轨道曲线优先用 `get_track_automation_curve`，不要在明确拒绝后改走通用入口。`CreateSignalPath` 建不了总线，建对象要内置渲染器。
- 目录里有某个命令，只说明结构存在，不说明这台主机允许。

## 界面命令 ui_*

通过 macOS 辅助功能发**固定命令表**里的菜单和按钮。完整用法、命令清单、前提条件见 [界面与限制](ui-and-limits.md)。

- `ui_get_state`：只读，不会把 Pro Tools 切到前台。返回辅助功能是否授权、前台窗口类型、有没有弹窗（`dialog_open`、`dialog_titles`）、有没有文本框焦点、当前可用的命令和它们的开关状态、编组列表（`mix_groups`、`active_mix_groups`）。`command` 查一条，`category` 按类过滤。
- `ui_request_permission`：只有显式调用时才申请界面桥缺少的权限。辅助功能在 macOS 27 的系统设置中名为 System & App Protection Override，缺少时弹出系统提示；完全磁盘访问没有弹窗，缺少时打开对应设置页并在访达里选中界面桥。返回字段保持为 `trusted`、`full_disk_access`、`full_disk_access_settings_opened`；只有坐在电脑前的人能点。服务启动时不会申请权限。
- `ui_invoke`：`command`（命令 id）。有弹窗或文本框有焦点时拒绝。可能把 Pro Tools 切到前台。`audiosuite_render`、`audiosuite_analyze` 要带 `confirm_audio_processing:true`。
- `ui_adjust`：`control`（`selected_fader`、`selected_pan`、`clip_gain`、`horizontal_zoom`、`waveform_zoom`）、`ticks`（-10..10，不能为 0）、`expected_track_name`（可选，选中的不是这条就拒绝）。

报 `The UI helper is not available`：原生组件没编译，告诉用户要在仓库里跑 `zsh native/build.sh` 并重启客户端。

## 虚拟 HUI hui_*

`hui_get_state`、`hui_set_fader`、`hui_write_fader_ramp`、`hui_strip_switch`、`hui_bank`。

**默认不要用。** 它需要用户在 Pro Tools 的 Peripherals 里添加一个 HUI 控制器，而这个虚拟控制器会随 AI 客户端退出而消失，届时 Pro Tools 可能弹“无法与 HUI 通讯”打断用户干活。只有用户明确说已经配置好并要你用时才用。细节见 [界面与限制](ui-and-limits.md#虚拟-hui)。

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
