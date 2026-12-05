# 功能能力表

这张表说明“查询什么、哪些独立命令能修改相关状态、哪些操作没有直接对应接口”。它不授予权限，也不把命令出现在 SDK 中等同于当前主机允许执行。

`src/ptsl/capabilities.ts` 显式收录本次审查的 2026.4 命令集合，以及 2026.11 描述符新增的 3 个命令：**168 个命令、27 个功能组、51 个只读查询**。新增的 `GetSessionTempoMode` / `SetSessionTempoMode` 归入 `session-timing`，`QuitProTools` 归入 `host-status` 并禁止调用。命令名称已与本机目录逐项比对；发布的模块仅包含名称、用途和关系，不包含 SDK descriptor、协议字段、原始会话数据或本机路径。新增 SDK 命令必须重新分类；未知名称返回 `undefined`，不会因为以 `Get` 开头就获得只读身份。

## 如何理解标记

| 字段/标记 | 含义 |
| --- | --- |
| `read_only` / `permission` | 保留 `policy.ts` 的权限判断。存在写入对应命令，不会使 getter 变成写操作。 |
| `read-only-by-nature` | 查询主机、版本、任务状态，或计算时间数值；该操作本来就不需要写入版本。 |
| `writable-counterpart` | 有单独命令可修改相关状态或使用查询结果执行操作；仍须单独授权、校验目标和回读。它不表示可以修改返回对象的每个字段。 |
| `no-public-counterpart` | 本次审查没有确立直接对应的公开写接口。相关的间接操作不等于该字段或对象拥有 setter。 |
| `known-host-private-gate` | 本次观察的 2026.4 主机明确因私有 API 未启用而拒绝该命令。不是针对所有版本、账户或主机的永久结论。 |
| `notverified` | 本能力表不提供该命令在当前主机上的可用性或语义正确性保证；已有独立实测仍见 [验证记录](validation.md)。 |
| `mutation` / `internal-control` | 分别为有副作用的命令和被策略阻止的内部/复合控制。功能组本身不对应一个统一的权限开关。 |

`availability` 和权限是两个维度。例如 `GetTrackControlInfo` 仍是 `read_only:true`、`permission:'read'`，同时标记为 `known-host-private-gate`。`EnableAPI` 则无论能否找到 schema 都保持 `permission:'blocked'`。
未分类的原生 PTSL 命令由 `execute_command` 使用 `advanced` 权限，policy 会标记为未分类，并要求 transport 已停止且未录音待命。退出 Pro Tools、注册/授权/激活和批执行/批控制命令仍硬阻止；`GetBatchJobStatus` 保持只读。已知私有查询发送给主机后若被授权拒绝，不得绕过；命令 `146`/`150` 的写入只通过专用实验写工具。

## 功能覆盖

每条命令只归属于一个功能组。下表为用途索引；完整命令名单在 `CAPABILITY_FAMILIES` 的 `reads` / `writes` / `deletes` 中，逐项对应关系由 `getCapabilityForCommand()` 返回。删除列只表示具体删除或清理命令，不表示能够删除任意被查询对象。

| 功能组 | 读取 | 独立修改/使用结果 | 删除或限制 |
| --- | --- | --- | --- |
| `host-status` | 主机、SDK 版本、任务状态 | 无需对应写操作 | 查状态不启动、重试或取消任务 |
| `time-arithmetic` | 时间格式转换、位置与长度运算 | 计算结果供另外的操作使用 | 不移动时间线 |
| `session-files` | 会话名称、路径、IDs | Create/Open/Close/Save/SaveAs | 无 session-ID setter |
| `session-format` | 音频格式、采样率、位深、interleaved | 格式、位深、interleaved setters | 无原地 SetSessionSampleRate |
| `session-timing` | TC、feet/frames、音视频 pull、起始与长度 | 对应的六个 setters | 属于会话级修改 |
| `session-delay` | 计算出的系统延迟 | 无直接 setter | 只读观察 |
| `playback` | 回放模式、transport 状态 | 回放模式、play toggle、半速、scrub | 录音状态须另行检查 |
| `recording` | 录音模式、transport arm | 录音模式、record toggle、半速录音 | 单独 recording 权限 |
| `editor-settings` | Edit mode/tool/options、主/副 counter | 对应 setters、zoom recall | 不是媒体编辑本身 |
| `selections` | Timeline/Edit selection | Timeline setter、轨道及片段选择 | 无独立 SetEditSelection；不能忽略链接模式 |
| `memory-locations` | 标记、管理模式 | Create/Edit/Recall/管理模式 | ClearMemoryLocation、ClearAllMemoryLocations |
| `tracks` | 轨道列表及属性 | 结构、命名、颜色、高度、timebase、显示、处理、混音、录音状态 | DeleteTracks；各操作权限仍分别判断 |
| `playlists` | Playlist 列表与 elements | 未确立公开 playlist-ID/element-ID 编辑接口 | GetPlaylistElements 当前主机有私有 gate |
| `clip-library` | 会话 Clip List | RenameTargetClip、CreateAudioClips；关联音频导入 | 无按 clip-ID 重命名/删除的直接命令 |
| `clip-editing` | 依赖其他组建立目标与选区 | Trim/Fades/Consolidate、剪贴板、Spot、group、repeat、duplicate | Clear/ClearSpecial 操作选中内容；不是 Clip List 按 ID 删除 |
| `source-media` | File location、Media info | Import、ImportVideo、ImportAudioToClipList、Refresh | 元数据查询不代表可原地修改媒体文件属性 |
| `export` | 可导出的 mix sources | ExportMix、BounceTrack、clips/AAF/OMF/text/transcription 导出 | 指定输出路径及 import-back 选项可能产生文件和会话修改 |
| `routing` | Track outputs、monitor/renderer output path | CreateSignalPath、SetTrackMainOutputAssignments、显示 Renderer | ClearTrackMainOutputAssignments、DeleteSignalPaths；无直接 monitor/renderer path setter |
| `control-automation` | 控件描述、automation breakpoints | SetTrackControlBreakpoints 的 schema 存在 | 两个 getter 当前有私有 gate；writer 未由此获得可用性证明 |
| `color-palette` | 可选颜色 | SetTrackColor 使用查询结果 | 不修改 palette 本身 |
| `dynamic-properties` | 动态属性描述 | 无通用 setter | 当前观察为 UnsupportedCommand，不标成私有 gate |
| `edit-history` | 无对应 getter | Undo/Redo/UndoAll/RedoAll | ClearUndoQueue；可能影响其他权限类别产生的修改 |
| `events` | 无纯查询 | Subscribe/Poll | Unsubscribe；Poll 会消费连接队列 |
| `menu-integration` | 无对应 getter | InstallMenuHandler | UninstallMenuHandler；须专门集成 |
| `video-integration` | 无对应 getter | EnableCueProVideoPlugIn、UpdateVideo | 功能及效果未验证 |
| `batch-jobs` | GetBatchJobStatus | Create/Complete/Cancel 均被策略阻止 | 须先支持嵌套命令的完整策略验证 |
| `connection-internals` | 无可公开调用的 getter | RegisterConnection、EnableAPI、ExchangePublicKeys | 工具入口全部阻止 |

## MCP 自动化曲线工具

这些工具是 MCP 层的专用封装，不是新的 PTSL 原生命令：

| 工具 | 行为与边界 |
| --- | --- |
| `get_track_automation_curve` | 通过 `GetTrackControlInfo` / `GetTrackControlBreakpoints` 只读指定轨道的主输出音量或目录验证过的控件；受 Avid Private API entitlement 限制。 |
| `export_track_automation_curve` | 需要 `export` 权限和匹配的已打开工程，将主输出 Volume 的 PTSL 断点写到一个新的 `automation-curve.v1` JSON 文件；要求已有绝对目录和单层 `.json` 文件名，不覆盖目标，也不修改工程。 |
| `inspect_automation_curve_file` | 必填参数只有绝对本地 `.json` 路径 `file_path`；只读取现有文件并离线统计，不连接 Pro Tools 或 PTSL。成功时返回来源、精确标记、session/track/control/timebase、单位、点数、样本/值范围、段数、warnings 和 limitations；文件无效时返回 `ok:false` 与 `validation.valid:false`。 |
| `set_track_automation_curve_experimental` | 在显式确认和写守卫下单次尝试原生断点写入；回包、前后快照及独立验证分开，宿主语义仍未知。 |

导出的文件遵循 [`contract/automation-curve.v1.schema.json`](../contract/automation-curve.v1.schema.json)，只表示 PTSL 曲线：`source:"ptsl"`、`exact:true`，原始值单位为 `host_unspecified`。样点坐标必要时由宿主换算，但不会改写原值；JSON 不包含工程绝对路径。读与导出依赖 Avid Private API 授权，拒绝时不绕过、不回退 HUI。离线文件检查不访问会话；实验写入口已注册，但 descriptor 不能证明宿主允许写入或写入语义。

## 已保存工程文件、缓存与变化跟踪

这些工具同样是 MCP 层的封装，没有对应的 PTSL 命令。前五个只读磁盘文件，不连接 Pro Tools；最后一个只发 PTSL 读取。

| 工具 | 行为与边界 |
| --- | --- |
| `inspect_session_file` | 解码已保存的 `.ptx`（含备份）：采样率、位深、轨道（类型、文件夹层级、与 `GetTrackList` 相同的 ID）、片段列表、时间线摆放、素材、记忆位置、I/O 与插件名称。不解码自动化、插件参数、发送、片段增益、速度与拍号、淡变形状。只反映上次保存。 |
| `compare_session_files` | 比较两个 `.ptx` 的解码内容。轨道按 ID、标记按编号配对；摆放按轨道、片段名、素材起点和长度识别并区分移动。只说明差异，不归因到具体操作。 |
| `list_session_backups` | 列出工程文件与 `Session File Backups` 中的备份，按修改时间排序；可逐份解码给出数量并标出变化点。 |
| `read_transcripts` | 解码 `AnalysisData.ptadb`（语音转写缓存）：每个素材的文字、语言、短语与逐词位置，支持跨词检索。词位置是素材文件内的采样位置、时长是毫秒，仅在 48 kHz 素材上核实。 |
| `read_waveform_cache` | 解码 `WaveCache.wfm`：素材清单，以及每声道两档分辨率（256 / 16,384 samples）的峰值包络；可按电平阈值给出有声区间。是峰值缓存，不是音频，也不是响度。 |
| `get_session_changes` | 在服务进程内保存上一次读取的走带、选区、轨道、标记、片段列表和（可选）时间线摆放，下一次调用时逐项比较。因宿主不投递事件而采用；两次调用之间往返的变化不可见。 |

## 实验能力与限制

已注册两个原生实验写工具和五个界面实验工作流，分别针对自动化、SignalPath、Clip Gain、Send、插件、已有轨道结构和外部 Renderer Object；不等于这些路径已通过实机验收。包络插入或更新须有可辨识的点控件、样本标尺和命中检测；多轨拖拽不可证明时拒绝。Atmos 不声称外部渲染器通断。`QuitProTools` 继续被硬阻止。

原生限制与风险证据照实保留：Avid Private API 授权未开放时，自动化读写返回 `private_api_not_enabled`，不绕过、不回退 HUI；`SetTrackControlBreakpoints` 的 schema 存在不代表写入可用；`CreateSignalPath` 的回包不能自证输出分配。

## Clip 写操作的封装边界

**0.3 扩展已实现 `rename_clip` 的 ID 入口，但底层不是按 ID 重命名。** `RenameTargetClip` 接受旧名称、新名称和 `rename_file`，没有 `clip_id`。当前封装先完整读取 Clip List，通过传入 ID 唯一定位，并要求当前旧名称在整份列表中唯一；在发送前重新检查 ID/名称，固定 `rename_file:false`，随后按原 ID 核对新名称，并比较其他 clips。重名、列表不完整、目标变化时不发送写入。这些行为已有 mock 测试，尚未在生产素材上实测。API 没有原子 compare-and-set，因此仍不能排除最后一次检查后的人工并发编辑。

`RenameSelectedClip` 则依赖选择及 clip-location 模式，不应作为同一个 ID wrapper 的隐式后备方案。允许 `rename_file:true` 会扩展到源文件修改，应留在另外的明确文件操作流程。

**`media_command` 和 `spot_clips` 已提供导入与放置入口。** 前者的 `import_audio` 映射到 `ImportAudioToClipList`，需显式输入文件、音频操作和目标位置；后者通过 `SpotClipsByID` 接受源 clip IDs、目标音轨 ID 和样本位置，并重新核对目标。导入成功列表、失败列表和当前会话仍需分别检查；导入成功并不等于已放置到时间线，Spot 返回完成也不等于实例位置已确认。当前 `GetPlaylistElements` 被私有 gate 拒绝时，只能在明确支持的音频范围内尝试独立会话导出回读；不要宣称具备任意 playlist、MIDI 或 clip-instance 属性验证能力。

**`edit_timeline` 已将编辑绑定到预期的样本选区和实际编辑轨道 IDs。** Trim、Clear、Consolidate、Fades、Copy/Paste、Repeat 等在停机检查后核对选区，再执行一次原生命令并返回前后选区；不会把宿主完成响应当作音频或片段位置验证，也不会自动重试或 Undo。链接模式仍影响选区，不能从 Clip List ID 推断当前 UI 目标。`media_command` 的 `export_clips` 映射到 `ExportClipsAsFiles`；后者没有 clip-ID 选择参数，需要明确选中目标、输出路径及重名处理，并独立验证实际文件结果。CreateAudioClips 只建立 clip 定义，不能当作已经导入文件或完成时间线放置的证明。

上述 `rename_clip`、`edit_timeline`、`spot_clips` 和 `media_command` 封装已实现，并有 mock 测试覆盖其校验和返回边界；生产素材编辑、导入/放置以及实际导出文件内容的独立验证尚未完成。已通过的临时轨道验证不能替代这些验证。没有已建立的公开片段库按 ID 删除命令；不要以 Clear、Undo 或文件删除冒充此能力。

## SDK 可用性和公开接口

Avid 的公开入口将 SDK 与配套文档放在接受协议后的开发者下载流程中；应按用户实际取得的 SDK 和运行主机检查接口。[Pro Tools Scripting SDK](https://developer.avid.com/scripting/)

Avid 在 2025.6 的发布公告中明确介绍 `ImportAudioToClipList` 与 `SpotClipsByID`，说明这条导入/放置工作流属于公布的脚本能力。该公告不能证明任意新命令或参数在每个版本都可用。[Avid 2025.6 SDK 公告](https://duc.avid.com/showthread.php?t=431588)

Avid 产品管理在 2025-11-05 的回复中确认私有 API 访问受限，并明确把 `GetPlaylistElements` 列为私有 API；有需求应通过 Avid 的 SDK 团队讨论资格与集成。这里记录访问边界，不实现或建议绕过激活/密钥机制。另两个 control getters 的 gate 标记来自本次主机返回，不能由该官方回复推导所有控件接口或版本都受同一限制。[Avid 产品管理回复](https://duc.avid.com/showthread.php?p=2732847)

以上三项来源与本地审查于 2026-10-18 核对。网页说明并不替代版本匹配的 SDK 文档、实际授权或受控实测。

## 程序接口与验证

`CAPABILITY_FAMILIES` 是显式的分组数据。`getCapabilityForCommand(name)` 支持 canonical 名称与 `CId_` 别名，返回功能组、操作类别、原始 policy 权限、只读性质、关系、精确对应命令和可用性说明；未知命令返回 `undefined`。返回对象里的数组是独立副本。

读取与修改关系可以跨组，例如 GetColorPalette → SetTrackColor、GetClipList → ImportAudioToClipList。反向 `read_counterparts` 用于从写命令找到可用的前后检查查询，不保证这些查询能验证所有参数或全部副作用。

测试核对 168 个唯一命令、全部 51 个显式 reads、读属性与 policy 一致、对应写/删命令有效、三条私有 gate 的范围、无虚构的 clip-ID API、别名与未知命令行为，以及输出中不携带本机会话路径或 SDK schema。测试不连接 Pro Tools，也不构成实机功能验证。
