# 报错对照

看到报错先在这里找。总原则：**写操作报错后不要原样重发。** 先分清“没发出去”和“发出去了但结果未知”。

## 怎么读一条报错

工具报错时返回一个 JSON，常见字段：

| 字段 | 含义 |
| --- | --- |
| `error` | 文字说明。里面常常直接写了下一步怎么做，读完 |
| `current_session` | 此刻打开的工程。路径过期时照它改 |
| `outcome` | `failed`：主机明确拒绝，没生效。`unknown`：不知道生效没有。`pending` / `waiting_for_user_input`：主机还在处理或在等人点对话框 |
| `task_id` | 主机的任务编号，`get_task_status` 用 |
| `errors[].command_error_type` | 主机的错误类别，如 `CEType_PT_InvalidParameter` |
| `helper_state` | 界面工具被拒时桥看到的状态 |
| `error_code` / `cause_code` | 实验工具的稳定错误和导致未知结果的原因；`unsupported_ui_structure` 表示不能证明控件身份，不能靠猜坐标绕过 |
| `delivered` / `verified` | 是否送达与独立读回是否匹配；`delivered:null` 表示未知，`host_accepted:true` 不是验证 |

## 没发出去的（改了就能再调）

| 报错里的关键字 | 原因 | 怎么办 |
| --- | --- | --- |
| `Permission denied: <类别>` | 服务没开这类权限 | 告诉用户缺哪类。不要改配置 |
| `Expected session does not match the currently open session` | `expected_session_path` 不是当前工程 | 用报错里的 `current_session.path`；如果工程真的换了，停下来问用户 |
| `Session path must be an exact absolute .ptx path` | 路径不是绝对路径或不以 `.ptx` 结尾 | 照抄 `get_session_info` 的 `session.path` |
| `Track changes require a stopped, unarmed transport` | 在播放或录音待命 | 任务明确包含停止播放时可 `stop` 再核对，否则报告播放状态并停止。录音或录音待命不要动 |
| `Edit selection does not match expected sample range and track IDs; no edit sent` | `expected_selection` 和实际编辑选区不同 | 重新 `get_edit_selection`。轨道不对就查两个链接选项，不要硬凑 |
| `Edit refused; nothing was sent. … inside closed folder` | 目标轨在收起的文件夹里 | `set_track_state state:"open" enabled:true` 展开报错里给出的文件夹，再重读选区 |
| `Tracks changed during preflight` / `Selection changed before write` / `Clip list changed before rename` | 你读完之后用户（或别的会话）动了工程 | 重新读，重新确认目标。反复出现说明用户正在操作，停下来问 |
| `Track name already exists` / `Target track name is ambiguous` / `Missing or ambiguous track ID or track name` | 重名 | 工程里有同名轨。先把重名的事告诉用户，改名后再做 |
| `Marker number already exists` | 编号被占 | 换一个空号 |
| `Only point markers…` / `Only main-ruler markers are supported` | 不是主标尺上的点标记 | 这类标记改不了，告诉用户 |
| `Drop-frame timecode writes are not supported` / `Unsupported session timecode rate` | 丢帧或不支持的帧率 | 选区改用 samples；标记写入做不了 |
| `Marker position writes require no audio rate pull` | 工程开了音频 pull | 标记位置写不了 |
| `Track "…" is inactive, and Pro Tools only changes outputs on active tracks` | 未激活的轨改不了输出 | 加 `activate_temporarily:true` |
| `Import of session data is incomplete` | `import_data`（工程数据）缺字段或预设不存在 | 报错列出了所有缺的字段和找到的预设，照补。没有预设就请用户存一个 |
| `Audio import is incomplete; nothing was sent` | 缺 `location_data` 或路径不是绝对路径 | 照 [配方](recipes.md#导入音频并直接建轨) 补 |
| `PTSL request <字段路径>: unknown field.` / `must be …` | 原生参数不合结构：多了字段、类型不对、枚举拼错 | 报错给了出问题的字段路径。`describe_command` 看结构，枚举用带前缀的全名 |
| `Command … is blocked` / `Unclassified command` | 策略禁止 | 不要找替代路径 |
| `Full PTSL command catalog is unavailable` | 本机没生成命令目录 | 告诉用户按仓库 `docs/quickstart.md` 生成；基础查询仍可用 |
| `OpenSession over an open session makes Pro Tools save…` | 用通用入口开工程 | 改用 `session_command open` |
| `… is already open; nothing was sent` | 目标工程已经开着 | 不用再开 |
| `expected_session_path:null requires no open session` | 有工程开着却传了 `null` | 传当前工程路径 |
| `Mutations blocked: …` | 之前有一次写操作还没结束 | 见下一节 |
| `A dialog is open in Pro Tools` / `A text field has keyboard focus` | 界面工具被弹窗或输入框挡住 | 用 `ui_get_state` 看 `dialog_titles`，请用户处理 |
| `UI command … is not available now` | 菜单项此刻是灰的或找不到 | 看前提（窗口、选区、插件是否装了）|
| `Exactly one track must be selected for this control` | `ui_adjust` 需要只选一条轨 | `select_tracks mode:"replace"` 选一条 |
| `Strip N shows "…", not the expected "…"` | HUI 翻页了 | 重读 `hui_get_state` |

## 发出去了、结果未知的（先查，不重发）

| 报错里的关键字 | 发生了什么 | 怎么查 |
| --- | --- | --- |
| `deadline exceeded`，后面跟着 `Operation result is unknown` | 主机在限定时间内没回话。操作可能已完成、正在进行、或卡在对话框上 | 用对应的只读工具看现状：建轨看 `get_track_list`，导入看 `get_clip_list`，导出看目标目录。Pro Tools 完全不回话时等一会儿再读 |
| `ShowRendererWindow` 超时 | Pro Tools 26.11.1（PTSL 2026.11）上，外部 Dolby Atmos Renderer 未连接时，此命令不会打开 Renderer 窗口，而会打开模态“I/O 设置”窗口的 Renderer 页；主线程进入 `runModalForWindow`，PTSL 队列会一直阻塞到窗口关闭。该页可查看“渲染器主机”“连接状态”和“监听路径”；超时结果未知 | 不重发，也不要继续发送 PTSL 请求；在“I/O 设置”窗口按“取消”（不要按 Esc）。保持 Pro Tools 运行；服务会保留未决写入保护，按返回的 `task_id` 规则处理；没有 `task_id` 时重启 MCP 服务才能解除该保护。 |
| `Pro Tools may still be exporting / bouncing` | 导出超过了 `wait_seconds` | 看 Pro Tools 的进度窗口和目标目录里的文件。导完再做别的 |
| `… is not open after N s` | 开工程没等到加载完 | 报错说明了是 PACE 授权窗口还是 Pro Tools 对话框。请用户处理，然后 `get_session_info` 看 `pending_open` |
| `Mutations blocked: Pro Tools may still be opening …` | 上一条的后续：所有写操作被挡住 | `get_session_info`。它看到工程打开（或确认打开已经失败）后自动解除 |
| `Mutations blocked: <命令> is still pending or waiting for user input` | 主机报告任务在排队或在等人 | 有 `task_id` 就 `get_task_status`，查到终态才解除。没有 `task_id` 就请用户看 Pro Tools。不要靠重启服务绕过去 |
| `… readback mismatch` / `readback did not match` | 命令发了，读回和预期不一样。**改动可能已经部分生效** | 报错通常写了是哪个字段、现在的值。用只读工具看清实际状态再决定 |
| `Collateral changes detected` | 目标改成功了，同时别的轨也被改了（多半是编组）| 不要发相反的指令。把被波及的轨告诉用户，见 [编组](ui-and-limits.md#编组) |
| `… was accepted, but the edit selection lost all its tracks` | 编辑被接受，但很可能没生效（收起的文件夹、隐藏的轨）| `get_timeline_clips` 看时间线有没有变 |
| `Clear was done, but … Paste was not sent` | `clear_first` 的清除做了，粘贴没做。清除后选区收成起点处的插入点属于正常，不会触发这条；触发说明选区挪到了别处或轨道变了 | 报告目标范围现在是空的。只读核对当前状态；不要自动重发原调用 |
| `Play was sent, but the playing transport state was unconfirmed` | 播放指令发了，2.5 秒内没读到播放状态；选区极短时播放可能已经播完 | 用 `get_transport_state` 看现状，不要重发 |
| `The track was activated for this change and has been left ACTIVE` | `activate_temporarily` 中途失败 | 轨道现在是激活的。查清输出后用 `set_track_state state:"inactive" enabled:true` 恢复 |
| `The native helper did not answer in time; the action may have been performed` | 界面动作发出后桥没回话 | `ui_get_state` 加 PTSL 读回，确认状态后再决定 |
| `Session changed during the operation` | 操作期间工程被换了 | 结果作废。`get_session_info` 看现在是哪个工程，问用户 |

## 主机明确拒绝的

| 主机报错 | 含义 | 怎么办 |
| --- | --- | --- |
| `Private API has not been enabled in this session` | Avid Private API entitlement 未启用 | 停止调用；不尝试启用 entitlement 或绕过拒绝；把相关宿主错误明细告知用户 |
| `CEType_PT_CannotBeDone: Private API has not been enabled in this session.` | Pro Tools 26.11.1（PTSL 2026.11）上的 `InstallMenuHandler` 和 `UninstallMenuHandler` 返回此拒绝 | 本次会话停止调用；不尝试启用 Avid Private API entitlement，不绕过或改走通用入口 |
| `CEType_PT_UnsupportedCommand` | 当前主机不支持该命令；Pro Tools 26.11.1（PTSL 2026.11）上的 `GetDynamicProperties` 返回此错误 | 将命令视为该版本不可用；不要用 `execute_command` 重试，也不外推到其他版本 |
| `CEType_PT_Forbidden: Command could not be executed because it is disabled in Pro Tools` | 这条菜单命令此刻是灰的。粘贴时出现多半是剪贴板空了（跨工程、或中间关过工程）| 重新 `copy`；跨工程改用 `import_data` |
| `CEType_PT_Forbidden: … must be active to make an output assignment` | 未激活的轨 | `activate_temporarily:true` |
| `CEType_PT_InvalidParameter: Missing required parameter: "…"` | 描述符没标必填、主机却要的字段 | 补上它点名的字段 |
| `GetBatchJobStatus` 的 `CEType_PT_InvalidParameter` | 对任意 ID 的观察返回此错误；ID 格式无效或任务不存在，回包未区分 | 只查询本流程自己创建并记录的批处理 ID；不要探测猜测的 ID |
| `CEType_PT_CannotBeDone: No audio clips were created` | `CreateAudioClips` 的声道名或文件对不上 | 看同一返回里的 `warnings`，主机会列出这个格式接受的声道名 |
| `CEType_PT_NoOpenedSession` | 没有打开的工程 | 问用户要开哪个 |
| `Cmn_DocumentTooNewException` | `track_data_preset_path` 不是 Pro Tools 存的预设 | 请用户在 Pro Tools 里存一个 |
| `CEType_OS_NoLocationFound` | 路径不存在 | 查路径；预设、目标目录、源文件都要真实存在 |
| `CEType_PT_UnknownError: 无法 另存为` | 另存失败，常见是目标已存在同名工程或目录不可写 | 换名字或位置 |
| 报错正文里有 `URegionListSelection` | `spot_clips` 触发了主机内部断言 | 没有放上去。停，报告。换用导入到新轨，或请用户手动放 |
| `CreateSignalPath` 的 `SPType_Bus` 返回 `CEType_PT_UnsupportedCommand` | Pro Tools 26.11.1（PTSL 2026.11）不接受此 Bus 创建请求 | 视为该主机不支持；不要用 `execute_command` 重试。通过 Pro Tools 的发送或输出选择器“新轨道…”创建 |
| `BeginScrub` 的 `CEType_PT_CannotBeDone` | Pro Tools 26.11.1（PTSL 2026.11）因 Avid Private API 未启用而拒绝 | 停止调用；不要尝试启用或绕过授权。`ContinueScrub` / `EndScrub` 未能实测，不推断其行为 |
| `ClearSpecial` 的 `CEType_PT_Forbidden` | 26.11.1 上选中完整片段、处于 Slip 模式时，该命令仍因当前状态禁用而被拒 | 对选中时间线内容使用 `Clear`；不要把结果推广到其他状态或版本 |
| `RefreshTargetAudioFiles` 返回 `success_count: 0`、`failure_count: 1` | 对未修改文件刷新时，宿主没有提供单项错误码 | 不据此猜测具体失败原因；不要盲目重试未修改文件。只在确认文件有外部改动时刷新，并如实报告计数 |
| `CreateSignalPath` 的 `SPType_Bus` 返回 `CEType_PT_UnsupportedCommand` | Pro Tools 26.11.1 不接受此 Bus 创建请求 | 视为该主机不支持；不要用 `execute_command` 重试。通过 Pro Tools 的发送或输出选择器“新轨道…”创建 |
| `DeleteSignalPaths` 的 `CEType_PT_CannotBeDone`，并有 `CEType_PT_InvalidParameter` 警告 | 删除请求中的路径名不存在 | 重新读取 `get_signal_paths` 并核对当前准确名称；不要反复发送已确认不存在的名称 |
| `ClearUndoQueue` 的 `CEType_PT_CannotBeDone: Nothing to clear` | 撤销队列为空，未清除任何内容 | 不需要重试；清空非空队列会移除整段撤销历史，执行前告知用户 |
| `Undo` 的 `Nothing to undo` | 当前没有可撤销操作 | 不重试；先查看历史状态，勿把用户的既有操作当作可安全撤销内容 |
| `CreateAudioClips` 后立刻 `Undo` 返回 `Nothing to undo` | 新建片段未进入撤销历史；PTSL 没有按 ID 删除片段的命令 | 创建前告知用户：片段会留在片段列表，只能在 Pro Tools 界面清理；不要用 `Undo` 假装可以回滚 |
| `UndoAll` / `RedoAll` | 26.11.1 实测这对操作可恢复；`UndoAll` 会撤掉整个撤销队列 | 使用 `UndoAll` 前先告诉用户它会撤销整段队列；只有确认中间没有其他编辑时，才用 `RedoAll` 成对恢复 |
| `EnableCueProVideoPlugIn`、`UpdateVideo`、`RefreshAllModifiedAudioFiles` 返回主机接受 | PTSL 无法读回这些命令的效果 | 只报告“主机接受”，不要报告效果已验证；若效果重要，改用可观察的状态检查或请用户在界面确认 |
| 订阅轨道事件后，改名或删除轨道没有事件 | 26.11.1 上轮询与流式通道均未观察到事件投递 | 不依赖通知驱动后续操作；用 `get_track_list` 等直接查询当前状态 |

## 轨道自动化曲线工具报错

`get_track_automation_curve` 失败时返回 MCP `isError:true`；以下已归类的情况可从 `structuredContent.error_code` 读取。保留完整 `structuredContent`，包括可用的 PTSL 详情和 `authorization` 字段。

| `structuredContent.error_code` | 含义 | 怎么办 |
| --- | --- | --- |
| `private_api_not_enabled` | 宿主未授予 Avid Private API entitlement | 停止调用，不尝试激活或绕过。把 `authorization.contact`（`audiosdk@avid.com`）和 `authorization.sdk_url`（`https://developer.avid.com/scripting/`）告知用户，并保留 PTSL 详情 |
| `unsupported_command` | 宿主不支持所需命令，或当前目录中没有这条命令 | 根据错误正文区分宿主与目录，确认版本匹配；不要改走通用 `execute_command` |
| `session_changed` | 解析轨道和发送命令期间工程发生变化 | 丢弃本次结果，重新读 `get_session_info` 和轨道列表，再用当前工程的轨道重新调用 |
| `track_not_found` | 当前工程的完整轨道列表中没有匹配目标 | 刷新 `get_track_list`，核对轨道 ID 或名称，不要沿用过期 ID |
| `ambiguous_track` | 轨道名对应多个目标 | 用唯一 `track_id`；不要任意挑一个同名轨 |
| `invalid_track` | 缺少轨道选择器，同时提供了两种选择器，或选择器不合法 | 只传一个有效的 `track_id` 或 `track_name` |
| `invalid_control` | 控件参数不符合当前版本的描述符 | 核对当前目录中的 `section`、`control_type` 和可选字段；缺省主输出音量时可不传控件参数 |
| `catalog_unavailable` | 没有版本匹配的 PTSL 命令目录，或校验式命令通道不可用 | 确认 `PTSL_CATALOG_PATH` 或 `.local/ptsl-descriptor.json` 所使用的目录和本机 Pro Tools 版本一致；不要猜参数 |
| `invalid_host_response` | 宿主返回无法按预期解析的数据 | 保留完整错误详情并报告；不要解释成成功，也不要用 HUI 静默替代 |

## 导出轨道自动化曲线文件

`export_track_automation_curve` 复用曲线读取的 PTSL 命令和授权边界；底层命令的授权/目录/控件错误参见上表。

| 出错情况 | 原因 | 怎么办 |
| --- | --- | --- |
| `Permission denied: export` | MCP 服务未开放 `export` 权限 | 告诉用户缺少此权限，不自行改配置 |
| `Expected session does not match the currently open session` | 工程身份与 `expected_session_path` 不匹配 | 重新读 `get_session_info`，确认目标工程后再决定；工程已切换时不要沿用旧路径 |
| 输出目录不存在或不是绝对路径；文件名不是单层 `.json` 名称 | 输出路径不符合接口要求 | 先确认已存在的目录，再给单层 `.json` 文件名 |
| 目标文件已存在或不能安全创建 | 导出不覆盖现有文件，或目标目录不可写 | 改用未占用的文件名或可写目录；先确认没有输出文件，不要改用可覆盖写法 |
| `private_api_not_enabled` | Avid Private API 未授权 | 停止调用，按上表联系 Avid；不要尝试启用、绕过或使用 HUI 代替 |

导出只写新文件，不修改 Pro Tools 工程。在线授权后行为尚无实机验证；不要把离线格式校验当作 Pro Tools 实机证据。

## 播放列表读取与显式建轨位置

播放列表读取工具失败时返回 MCP `isError:true`、`verified:false`。保留完整 PTSL 错误明细，不把拒绝或无效回包解释成空列表或成功。只有目标 `GetPlaylistElements` 请求结果为 `Failed` + `CannotBeDone`，且宿主提示精确为 `Private API has not been enabled in this session`，才归类为 `private_api_not_enabled`。`UnsupportedCommand` 单独分类；明确拒绝后不改走原生 `execute_command`。

| `error_code` | 含义 | 怎么办 |
| --- | --- | --- |
| `invalid_track` | 轨道选择器缺失、同时给了两个，或格式无效 | 只给一个有效的 `track_id` 或 `track_name` |
| `track_not_found` | 完整轨道快照没有匹配目标 | 重新读取 `get_track_list`，核对最新 ID 或名称 |
| `ambiguous_track` | 轨道名称在完整快照中不唯一 | 改用唯一 `track_id`，不要任意挑同名轨 |
| `invalid_playlist` | 播放列表选择器缺失、重复提供或无效 | 只给一个有效的 `playlist_id` 或 `playlist_name`；优先用 ID |
| `invalid_range` | 时间端点只给一侧、单位不一致或范围无效 | 同时省略两个端点，或提供同单位的 `start_time` / `end_time` |
| `invalid_time_format` | `time_format` / `time_type` 不是支持的具名 `TLType_*` | 使用工具说明中的八种时间类型，不传 `Unknown` |
| `invalid_pagination` | `offset` 不是非负 int32，或 `limit` 不在 1–500 | 修正分页值；不要把不完整回包当作有效页 |
| `catalog_unavailable` | 没有与当前 Pro Tools 版本匹配的命令目录 | 先确认目录和主机版本匹配，不猜参数 |
| `unsupported_command` | 宿主或当前命令目录不支持目标命令 | 与 `private_api_not_enabled` 区分；不要改发原始命令 |
| `private_api_not_enabled` | 宿主未授予私有接口 entitlement | 停止调用，不尝试激活或绕过，也不改用 `execute_command` |
| `session_changed` | 解析目标或请求期间工程身份变化 | 丢弃结果，重新读 `get_session_info` 和目标轨道 / 播放列表；不要沿用旧 ID |
| `invalid_host_response` | 宿主回包缺字段或结构无效 | 保留完整 PTSL 详情并报告；不把部分数据当成功 |

`create_tracks` 显式位置读回不符时报 `insertion_unverified`。轨道可能已建成或部分成功；先用 `get_track_list` 查现状，绝不重发原写调用。

## 连不上

| 现象 | 原因 | 怎么办 |
| --- | --- | --- |
| `Request refused. Use the RegisterConnection command first.` | Pro Tools 重启过或重开了工程，原来的连接登记失效 | 这一次调用失败后连接会自动重新登记；读操作再调一次即可，写操作先 `get_session_info` 确认状态再决定 |
| `RegisterConnection: deadline exceeded` | Pro Tools 没开、还在启动、正卡在对话框上、或正忙着加载工程 | 问用户 Pro Tools 的状态。不是工具坏了 |
| `ECONNREFUSED` / `UNAVAILABLE` | PTSL 端口没人听：Pro Tools 没运行 | 请用户打开 Pro Tools |
| `get_server_status` 正常，`get_session_info` 失败 | 服务活着，Pro Tools 没连上 | 同上 |
| `session: null` | 连上了，没有打开的工程 | 问用户要开哪个，或者请用户自己打开 |
| 工具列表里根本没有这些工具 | MCP 没装、没启用，或客户端没重启 | 告诉用户；仓库的 `docs/ai-install.md` 是安装步骤 |

同一个只读调用连续失败两次，就不要再轮询了。把报错原文给用户。

## 报错之后怎么跟用户说

三句话：想做什么；主机或工具说了什么（原文里关键的那句）；现在工程处于什么状态（已经核对过的写“已确认”，没法确认的写“不确定”）。然后给出你建议的下一步，等用户定。
