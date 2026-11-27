# 扩展验证计划：仅操作临时自有轨道

状态：方案与请求结构已离线检查，尚未按本计划执行实机写入。以下 21 种请求示例已通过当前本机目录的结构校验；结构正确不代表宿主可用、参数语义完整或读回通过。

本轮保持当前工程打开，不关闭、不保存、不另存，也不改变原轨道路由。使用唯一前缀 `__MCP_TEST_<nonce>` 创建临时空音频轨道，只向读回确认的自有 ID 发送操作，最后删除这些轨道。

## 原工程状态边界

临时轨道测试会产生工程修改和撤销记录。可以比较原轨道、片段时间线、标记及选区的可查询状态，但不能声称工程 dirty 标志、Undo 历史或全部界面状态从未改变。

当前目录没有提供足以序列化并重建未保存工程和 Undo 栈的接口。通过关闭工程换入 scratch session，无法承诺精确恢复所有未保存/运行时状态。本轮因此不采用此方案。Avid 文档说明 Save As 创建新的 session 文件，并不复制全部媒体；它本身也不能作为完整运行时快照。[Avid Reference Guide](https://cdn.avid.com/ProTools/2020.12/4A5C431A/Pro_Tools_Reference_Guide_2020.12.pdf)

## 基线与执行顺序

1. 读取工程名称、精确路径、时间设置、完整轨道列表、完整标记、采样时间线、`GetTimelineSelection`、`GetEditSelection`、编辑模式选项和播放/录音状态。各列表必须读完分页。播放必须停止且未处于录音待命。
2. 记录原轨道 ID 集合、顺序、名称和属性，特别是显式/隐式选中、隐藏、静音、Solo、失活、录音及 `has_edit_selection`。时间线和编辑选区分别记录，不把它们假设为同一对象。
3. 如本轮涉及控制点，先等待明确只读的 `GetTrackControlInfo` / `GetTrackControlBreakpoints` 探测结果。宿主拒绝则将此类测试标记为 unavailable，不请求内部 API 激活。
4. 创建一条空的末尾音频轨道，重新读取轨道列表。必须恰好增加一个 ID，名字匹配本轮唯一前缀，且原 ID 均存在。响应中的 ID 只有与列表一致后才能作为自有资源。
5. 每项操作后读取目标和所有原轨道属性；确认目标变化符合预期，并检查原轨道是否受分组或 Solo 模式影响。发现原轨道变化立即停止新增测试并进入恢复，不继续扩大修改范围。
6. 先验证重命名、颜色，再分别对自有轨道执行静音、Solo、隐藏、失活的 true→false 循环。失活测试放在控制点测试之后，且在删除前恢复 active。
7. 控制点测试只在 Getter 可用、范围已知时执行。全程不播放、不录音，不使用原媒体。
8. 在 finally 中重新验证工程身份和所有权，再删除自有轨道。恢复原显式轨道选择和完整时间线选区，重新比较基线。保留每个 API 响应和每个读回断言的独立结果。

仅靠名称前缀不足以清理：必须同时满足创建前不存在、创建后新出现、响应/列表 ID 一致、当前 ID 与本轮登记一致。超时后先重新查询，不能重发创建或删除。意外的工程切换阻止继续写入及自动清理。

## 核心请求体

以下都是 `execute_command.params`，每次调用另传当前准确的 `expected_session_path`。`owned-id` 和名字必须用实际读回值替换，不能按示例直接执行。

### 创建与重命名

`CreateNewTracks`，命令 72：

```json
{
  "number_of_tracks": 1,
  "track_name": "__MCP_TEST_nonce",
  "track_format": "TFormat_Mono",
  "track_type": "TType_Audio",
  "track_timebase": "TTimebase_Samples",
  "insertion_point_position": "TIPoint_Last"
}
```

使用 `RenameTargetTrack`，命令 8；目录中没有 `SetTrackName`：

```json
{
  "track_id": "owned-id",
  "current_name": "__MCP_TEST_nonce",
  "new_name": "__MCP_TEST_nonce_renamed"
}
```

重命名后确认 ID 不变、新名字准确、旧名字不再对应此轨道，更新本轮所有权记录。

### 状态、颜色与删除

`SetTrackMuteState`（85）、`SetTrackSoloState`（86）、`SetTrackHiddenState`（92）、`SetTrackInactiveState`（93）共用此形状。每项分别设 true 并读回，然后设 false 并读回：

```json
{"track_ids":["owned-id"],"enabled":true}
```

`SetTrackColor`（153）：

```json
{"track_ids":["owned-id"],"color_index":1}
```

`GetTrackList` 返回颜色字符串，不是同名 `color_index`。因此需要比较读回颜色是否变化并稳定，不把 int32 结构范围当作调色板有效范围。对宿主拒绝的索引记录实际错误。

`DeleteTracks`（157），只删除精确自有 ID：

```json
{
  "track_ids":["owned-id"],
  "delete_track_behavior_options":{
    "keep_folder_members":true,
    "keep_alternate_playlists":false,
    "coalesce_automation":false
  }
}
```

空音频轨道不包含 folder 成员、外部媒体或生产自动化。删除后验证自有 ID 消失、原 ID 集合和顺序保持，不能只相信 `success_count`。

### 轨道选择恢复

`SelectTracksByName`（73）：

```json
{"track_names":["previously-explicit-selected-name"],"selection_mode":"SMode_Replace"}
```

使用原来显式选中的名称；原来没有选中项时，可对当前轨道名称使用 `SMode_Subtract` 清空选择，再读回全部选择属性。隐式选择可能受组状态影响，必须与基线比较。目录没有完整的 Mix/Edit Group 管理接口，不能假定新轨道的状态修改与全局组或 Solo 行为完全无关。

恢复时间线时必须带上原 `play_start_marker_time`、in/out、pre/post 时间和启用状态；专用 `set_timeline_selection` 会把播放起点设为 in，不能用于恢复不同的原播放起点。编辑选区另做读回检查；若无法通过已实现接口恢复，记录为未恢复并停止，不伪造完成状态。

## 条件执行：自有轨道控制点

使用主输出音量控制，不使用插件、panner 或 renderer 的专用字段。`GetTrackControlInfo`（148）：

```json
{"track_ids":["owned-id"],"control_id":{"section":"TSId_MainOut","control_type":"TCType_Volume"}}
```

`GetTrackControlBreakpoints`（149）：

```json
{"track_id":"owned-id","control_id":{"section":"TSId_MainOut","control_type":"TCType_Volume"}}
```

从真实响应取得有限且有序的 min/max，并结合 steps 选择合法值。目录中的 `float value` 没有证明单位是 dB，不把 0 或 1 擅自解释成 0 dB、静音或满幅。先记录原控制点，再写两个小范围控制点并读回。

`SetTrackControlBreakpoints`（150）的结构示例：

```json
{
  "track_id":"owned-id",
  "control_id":{"section":"TSId_MainOut","control_type":"TCType_Volume"},
  "start_time":{"location":"0","time_type":"TLType_Samples"},
  "end_time":{"location":"48000","time_type":"TLType_Samples"},
  "breakpoints":[
    {"time":{"location":"0","time_type":"TLType_Samples"},"value":0.25},
    {"time":{"location":"48000","time_type":"TLType_Samples"},"value":0.75}
  ]
}
```

这里的数值仅通过结构校验，实际写入前必须替换成由 Getter 真实范围推导的值。48,000 samples 仅在 48 kHz 时代表一秒。`track_role` 省略；当前枚举只有 Unknown/Renderer，不给普通音频轨道编造角色。读回检查时间、值及宿主可能采用的归一化；不能因响应 Completed 就宣布自动化验证通过。

## 本轮不执行的媒体和路由操作

不向当前生产工程导入测试音频：删除临时轨道并不能证明清除了导入的 Clip List 项和媒体文件，当前目录没有明确的按 ID 删除 Clip List 素材接口。直接删磁盘文件还可能留下离线引用。这类验证留给已独立打开的 scratch session。

同样，将新 I/O 路径写入留待独立 scratch session。目录里的正确名称是 `SetTrackMainOutputAssignments` / `GetTrackMainOutputAssignments`，没有 `SetTrackOutputAssignments` / `GetSignalPathList`。结构已确认如下，但不据此修改当前生产 I/O 设置：

| 命令 | 请求体 |
| --- | --- |
| `CreateSignalPath`（146） | `{"signalpath_name":"__MCP_TEST_nonce_BUS","signalpath_type":"SPType_Bus","signalpath_format":"SFormat_Mono"}` |
| `SetTrackMainOutputAssignments`（147） | `{"track_ids":["owned-id"],"signalpath_ids":["owned-bus-id"]}` |
| `GetTrackMainOutputAssignments`（165） | `{"track_ids":["owned-id"]}` |
| `ClearTrackMainOutputAssignments`（161） | `{"track_ids":["owned-id"]}` |
| `DeleteSignalPaths`（164） | `{"signalpath_ids":["owned-bus-id"]}` |

`CreateSignalPath` 返回 `signalpath_info.id`；ID 需要实际读回/登记，不由名称推算。将来在 scratch session 验证时，先记录目标原输出分配，创建内部 bus，仅分配给自有轨道，检查输出 ID，然后恢复/清空自有分配、删除自有 bus。目录没有完整路径枚举 Getter，删除成功计数不能证明全局 I/O 状态完全恢复，报告需保留这一限制。

## 后续独立 scratch session 的生命周期参数

只有在无需保留当前生产工程未保存运行状态的独立测试阶段才采用。以下均未在本计划中执行：

```json
{
  "session_name":"MCP_Scratch_nonce",
  "create_from_template":false,
  "create_from_aaf":false,
  "file_type":"FType_WAVE",
  "sample_rate":"SRate_48000",
  "input_output_settings":"IOSettings_None",
  "is_interleaved":true,
  "is_cloud_project":false,
  "session_location":"/absolute/scratch-parent",
  "bit_depth":"BDepth_24"
}
```

这是 `CreateSession`（0）的结构；从无工程状态执行时，外层使用明确的 `expected_session_path: null` 并通过 HostReady/无工程检查。宿主实际文件落点必须通过 `GetSessionPath` 确认，不硬编码拼接结果。

`SaveSessionAs`（19）为 `{"session_name":"MCP_Scratch_copy","session_location":"/absolute/scratch-parent"}`；`CloseSession`（17）为 `{"save_on_close":false}`；`OpenSession`（1）为 `{"session_path":"/absolute/path/to/verified-scratch.ptx"}`。`SaveSession`（18）接受空请求体。这些只在自有 scratch 生命周期中使用，不用于覆盖、关闭或重写当前生产工程。

## 证据格式

每个步骤分开记录 `schema_valid`、`api_accepted`、`target_readback_passed`、`original_state_unchanged`、`cleanup_verified`。宿主不支持某项则标记 unavailable；超时标记 outcome_unknown。结束报告列出成功、跳过、失败及残留自有资源，不能把它们折算成“全部功能已通过”。详细报告包含工程数据，只写入不进 Git 的 `.local/`。
