# 界面与限制

PTSL、固定界面命令和当前工具封装各自覆盖不同能力。本文件区分：已有工具可做的事、目前需要在界面里处理的步骤、尚未交付而需后续验证或界面桥实现的能力。不要把历史限制写成永久不可能，也不要把待验证能力当作已可用。

## 目录

- [走界面之前](#走界面之前)
- [ui_get_state、ui_invoke 的用法](#ui_get_stateui_invoke-的用法)
- [界面命令清单](#界面命令清单)
- [ui_adjust](#ui_adjust)
- [编组](#编组)
- [当前需界面处理或后续验证的能力](#当前需界面处理或后续验证的能力)
- [用别的桌面控制工具点 Pro Tools 时](#用别的桌面控制工具点-pro-tools-时)
- [虚拟 HUI](#虚拟-hui)
- [当前未交付的能力](#当前未交付的能力)

## 走界面之前

1. **拿锁。** Pro Tools 的界面同一时间只能一个会话操作。

   ```sh
   mkdir /tmp/cw-pt-ui.lock
   ```

   建不出来说明别的会话正在用，等它做完，或者先做不需要界面的事。你做完后：

   ```sh
   rmdir /tmp/cw-pt-ui.lock
   ```

   中途失败退出也要释放。只读的 `ui_get_state` 不需要锁。锁目录只用来占位：不要把快照、截图、日志写进去，目录不空 `rmdir` 就会失败，锁一直挂着，别的会话就都用不了界面。临时文件放到自己的临时目录。

2. **前台影响。** `ui_invoke` 可能把 Pro Tools 切到前台，会打断用户正在做的事。用户已经交代的界面动作直接做，并在汇报里说明切过前台；没有交代的界面动作不擅自做。
3. **确认组件可用。** `ui_get_state` 返回 `accessibility_permission: true` 才能发命令。
   - 报 `The UI helper is not available`：原生组件没编译。告诉用户在仓库目录运行 `zsh native/build.sh`，再重启 AI 客户端。
   - `accessibility_permission: false`：调 `ui_request_permission` 让系统弹提示，请用户在 系统设置 → 隐私与安全性 → 辅助功能（macOS 27 上叫 System & App Protection Override）里允许 “Pro Tools MCP UI Bridge”。`full_disk_access` 是界面桥有没有完全磁盘访问，`false` 时同一个工具会打开那一页。只有坐在电脑前的人能点。
4. **做完用 PTSL 读回。** 界面上看着对不算数，用 `get_track_list`、`get_track_outputs`、`get_timeline_clips` 核对。

## ui_get_state、ui_invoke 的用法

`ui_get_state` 只读、不抢焦点，随时可以调。看这些字段：

| 字段 | 含义 |
| --- | --- |
| `running`、`session_open` | Pro Tools 在不在、有没有工程 |
| `frontmost`、`window_kind` | Pro Tools 是不是在前台，前面是编辑窗口、混音窗口还是别的 |
| `dialog_open`、`dialog_titles` | 有没有弹窗，标题是什么 |
| `text_field_focused` | 是不是有文本框在等输入（比如正在改轨道名）|
| `selected_track_name` | 当前选中的那一条轨（只在恰好选中一条时有）|
| `available_commands` | 此刻可用的命令，带开关状态 `state` |
| `unavailable_command_reasons` | 不可用的原因统计 |
| `mix_groups`、`active_mix_groups` | 编组列表和启用中的编组 |

`ui_invoke` 的流程：

1. `ui_get_state`（可带 `command` 只查一条，或 `category` 按类查）确认命令在 `available_commands` 里。
2. `ui_invoke command:"<id>"`。
3. 看返回：

| 返回 | 含义 | 下一步 |
| --- | --- | --- |
| `ok:true, verified:true` | 桥看到了预期的变化（菜单勾选、窗口开关）| 继续 |
| `ok:true, verified:false, delivered:true` | 系统收下了动作，结果没法由桥确认 | 自己读状态核对 |
| `ok:false, delivered:false` | 没发出去 | 看 `helper_state` 找原因 |
| `delivered:null` | 不知道发没发出去 | **先查 Pro Tools 的状态，不要重发** |

会被拒绝的情况：有弹窗（`dialog_open`）、文本框有焦点、前台文档变了、命令此刻不可用。拒绝时没有发出任何动作。

很多命令是**开关**（窗口显示/隐藏、编组挂起、片段静音）。同一条命令发两次等于没发。不确定第一次有没有生效时，读状态，不要补发。

打开 AudioSuite 类窗口时，第一次调用可能因为 Pro Tools 刚被切到前台而被拒（`audio_suite_context_changed` 或文本焦点未知）。这时没有发出动作，再读一次 `ui_get_state`，状态干净就原样重试一次。这是唯一允许原样重试的情况。

## 界面命令清单

命令 id 是固定的。某条命令此刻能不能用，以 `ui_get_state` 为准。权限按类别走。

**edit（权限 `editing`）**

- 工具：`tool_zoom`、`tool_trim`、`tool_selector`、`tool_grabber`、`tool_smart`
- 模式：`mode_slip`、`mode_grid`、`mode_spot`、`mode_shuffle`
- 编辑：`cut`、`copy`、`paste`、`separate`、`duplicate`、`consolidate`、`trim_selection`、`trim_start`、`trim_end`、`fade_start`、`fade_end`、`fades_dialog`、`selection_all`、`clip_mute`、`undo`、`redo`
- 片段增益显示：`clip_gain_line`、`clip_gain_info`、`clip_gain_bypass`
- 缩放：`zoom_in`、`zoom_out`、`zoom_fit`、`zoom_session`、`zoom_preset`
- 其他：`tab_transients`

**tracks（权限 `tracks`）**：`new_tracks`、`rename_track`、`track_duplicate`、`track_group`、`track_suspend_groups`、`track_make_inactive`、`track_hide_selected`、`scroll_track`

**mix（权限 `mix`）**：`selected_mute`、`selected_solo`

**automation（权限 `mix`）**

- 模式：`automation_read`、`automation_touch`、`automation_latch`、`automation_touch_latch`、`automation_trim`、`automation_off`
- 写入开关：`automation_enable_volume`、`automation_enable_pan`、`automation_enable_mute`、`automation_enable_plugin`、`automation_enable_send_volume`、`automation_enable_send_pan`、`automation_enable_send_mute`
- 其他：`automation_preview_on`、`automation_preview_off`、`automation_follows_edit`、`automation_copy`、`automation_trim_lane`、`automation_composite_lane`、`track_volume_view`

**transport（权限 `transport`）**：`play`、`stop`、`toggle_play`、`loop_toggle`、`return_zero`、`marker_prev`、`marker_next`

**window（权限 `navigation`）**：`window_edit`、`window_mix`、`window_transport`、`window_memory`、`window_automation`、`window_clip_list`、`window_color`、`window_undo_history`、`window_system_usage`、`window_task_manager`、`window_video`

**session（权限 `session`）**：`save`、`save_as`、`save_copy`、`new_session`、`open_session`、`import_audio`、`import_session`、`import_video`、`bounce_mix`、`export_clips`、`export_session_text`、`export_aaf`、`export_tracks`、`io_setup`、`playback_engine`、`preferences`、`session_setup`、`rename_clip`

**repair（权限 `editing`）**

- AudioSuite 通用：`audiosuite_preview`、`audiosuite_analyze`、`audiosuite_render`、`audiosuite_close`、`clip_effects`
- 插件窗口（显示/关闭；按本机装的插件，没装的不可用）：`rx_connect`、`rx_voice`、`rx_spectral`、`rx_dehum`、`rx_mouth`、`rx_declick`、`rx_declip`、`rx_plosive`、`rx_ambience`、`rx_dialogue`、`rx_rustle`、`rx_dereverb`、`rx_breath`、`deroom_pro2`、`chameleon_surround`、`spectral_balance2`、`dxsplit`、`dxrevive_pro`、`hush_mix`、`hush_split`、`fabfilter_proq`、`fabfilter_prods`、`fabfilter_prog`

**markers（权限 `advanced`）**：`marker_new`（建标记请用 `create_marker`）

用的时候记住：

- **有专用工具的事用专用工具。** 剪切、粘贴、淡变用 `edit_timeline`（它核对选区）；保存用 `session_command`；播放用 `play`/`stop`；建标记用 `create_marker`。界面版本不核对目标。
- **名字以 `…`、`_dialog` 结尾的，或描述里写“Open … dialog”的命令只是打开一个对话框**（`new_tracks`、`rename_track`、`save_as`、`bounce_mix`、`io_setup`、`import_session`、`fades_dialog` 等）。对话框一开，后续所有 `ui_invoke` 都会被拒，而对话框里的内容这套工具填不了。除非用户要接手这个对话框，否则不要打开。
- 真正用得上界面命令的是 PTSL 没有的那些：`separate`（切一刀）、`clip_mute`、`trim_start`/`trim_end`、`fade_start`/`fade_end`、自动化模式和开关、窗口显示、AudioSuite 和 RX 系列、`track_suspend_groups`。
- 自动化模式命令作用在**当前选中的轨道**上，先 `select_tracks`。命令表里没有 Write 模式。

## AudioSuite 处理

`audiosuite_render` 写新音频文件并替换选中的音频；`audiosuite_analyze` 把选区发给插件（RX Connect 是发到 RX）。`confirm_audio_processing` 省略时默认同意，明确传 `false` 则拒绝；结果不验证。Pro Tools 的撤销能撤回时间线上的替换，渲染出来的文件留在磁盘上。

## ui_adjust

相对微调，`ticks` 为 -10..10 的非零整数。

| `control` | 前提 | 权限 |
| --- | --- | --- |
| `selected_fader` | 恰好选中一条轨 | `mix` |
| `selected_pan` | 恰好选中一条轨 | `mix` |
| `clip_gain` | 恰好选中一条轨，编辑选区盖住片段，走带停止 | `editing` |
| `horizontal_zoom`、`waveform_zoom` | 编辑窗口 | `navigation` |

- 带上 `expected_track_name`：选中的不是这条轨就拒绝。
- 推子和声像：轨道处于 Touch/Latch 且在播放时，这个动作会被写成自动化。
- `clip_gain` 读不到片段的实际电平。返回的 `estimated_change_db` 按默认每步 0.5 dB 估算（偏好设置里的 Clip Gain Nudge），用户改过就不准。
- `clip_gain` 中途报 `clip_gain_selection_changed`：工具会核对 PTSL 选区，没变就把剩下的步数补发一次（返回里有 `continued_after_selection_check`）；真变了就停，返回 `remaining_ticks`。

## 编组

PTSL 看不到编组，也挂不起编组。编组启用时，对一条轨的静音或独奏会作用到整组，包括“全部”编组（界面上是 `<ALL>` 或 `<全部>`）。出过的事故：给一条测试轨静音，结果全工程 76 条轨一起静音，取消静音又把原本静音的 9 条一起打开了，而且没法逐轨恢复。

动单轨静音、独奏之前：

1. `ui_get_state` 看 `mix_groups`：它是列表、而且 `active_mix_groups` 为空，才表示没有生效的编组，可以继续。`active` 的意思是“启用且没被挂起”：挂起全部编组（⌘⇧G）之后每个组都读作未启用，和停用的组分不出来（**实测**〔验证：2026-12-06 · 编组预检与写前快照〕）。
2. `mix_groups` 是 `null`（界面桥没装、没授权、编辑窗口没开或它的编组列表没显示，或某一行认不出组名；只开着混音窗口时读不到）就按“不知道”处理：把风险告诉用户，请用户看编辑窗口左下角的编组列表确认。读到的 `name` 是 `Track selection partially contains group` 这类描述句，说明界面桥是 2026-12-01 之前的旧版（它会把启用中的组读成未启用），同样按“不知道”处理，并提醒用户重跑 `native/build.sh`。
3. 有启用的编组：停下来问。两条路：
   - 用户自己在 Pro Tools 里按 ⌘⇧G 挂起全部编组。
   - 用户交代挂起时，用 `ui_invoke command:"track_suspend_groups"`。它发的就是 ⌘⇧G，需要编辑窗口或混音窗口在前台；是开关，本身不返回状态。发完再读一次 `ui_get_state`：原先启用的组从 `active_mix_groups` 里消失就是挂起了（**实测**〔验证：2026-12-06 · 编组预检与写前快照〕）；原本就没有启用的组时读不出区别，请用户看编组名有没有变灰。
4. 做完再发一次恢复编组，并告诉用户。

服务端也有一道同样的检查：`set_track_state` 的 `mute`/`solo` 和 `hui_strip_switch` 的 mute/solo 在发送前读编组列表，有生效的就拒绝、什么都不发；挂起或停用编组后原样再调就会放行，不用加参数。`groups_suspended:true` 是跳过这道检查的担保，只在列表仍显示启用、而用户确认这次改动不会被编组带走时才用。编组列表只告诉你哪些组启用，不告诉你组里有哪些轨、共不共享静音，所以这道检查是从严的。扩散真的发生时，报错里列出每条被带动的轨原来的状态，挂起编组后逐条设回。（**实测**〔验证：2026-12-06 · 编组预检与写前快照〕）

连带已经发生时（`Collateral changes detected`）：停。把报错里列出的被波及轨道告诉用户。发相反的状态同样会连带，不会回到原来各轨各自的状态。

`select_tracks` 报 `readback mismatch` 也可能是编组在带着别的轨一起被选中。

## 当前需界面处理或后续验证的能力

以下界面流程主要来自 2026-11 在 Pro Tools 26.11 的历史操作（外部 Dolby Atmos Renderer，经 Dolby Audio Bridge 连接）。它们说明当时可用的手工步骤，不代表当前 MCP 已交付端到端支持；新工具封装的实机状态另行核实。

### 把已有轨道放进文件夹

`ui_track_structure_experimental` 的 `move_to_new_folder` 已在 26.11.2 中文界面实机跑通：它会把 Pro Tools 切到前台、打开“移到新文件夹”对话框、用键盘输入名称并按“创建”，期间不要动鼠标键盘；失败时它会自己取消对话框。移动到新文件夹的历史手工流程是：

1. `select_tracks` 选中这些轨道。
2. 界面：轨道菜单 → “移动至新文件夹...”（Track → Move to New Folder…）。
3. 在对话框里选择路由/基础文件夹类型和格式，勾选“将轨道分配至新文件夹”，填名字并确认。
4. 这个对话框不接收后台输入，Pro Tools 必须在前台；切到前台时在汇报里说明。
5. 做完读回 `get_track_list` 的 `parent_folder_name`，并用 `get_track_outputs` 核对成员输出 ID。界面改路由后头几秒可能读到旧值，再读一次。`move_to_new_folder` 选路由文件夹并分配时会自己做这一步：Pro Tools 会新建一条与文件夹同名的内部总线，成员轨全部改输出到它，读回在 `readback.folder_routing`。

移动进**已有**文件夹用 `move_to_folder`，移出到顶级用 `move_to_top_level`，都走轨道右键菜单的“移动...”子菜单，已实机跑通，可一次移多条。注意：

- 移进已有的路由文件夹**不会**改轨道输出（26.11.2 实测输出保持原值）；要让它走文件夹总线，另用 `set_track_outputs`。
- 移出到顶级的轨道落在它离开的那个文件夹整块之后。
- 轨道在折叠的文件夹里时界面上看不到，工具会以 `track_in_closed_folder` 拒绝并给出要展开的文件夹 ID，先 `set_track_state` `open` `enabled:true` 再重试。

同级重排（`reorder`）做不到，发送前以 `reorder_unavailable` 拒绝：Pro Tools 不理会发给进程的拖拽事件，只认移动真实光标的拖拽；而真实光标拖到展开的文件夹下方一行时，会落进那个文件夹的末尾（实测放错过一次）。请用户在轨道列表里手动拖。

新建轨道则可用 `create_tracks` 的显式插入参数，不等于移动已有轨道。2026-11 历史原生验证只覆盖 `After`：锚定已有文件夹成员会进入非空文件夹，锚定文件夹自身会并排。新高层封装和其他位置尚未实机验证，见 [配方](recipes.md#通用入口的例子)。

### 建总线、建发送

`CreateSignalPath` 在 Pro Tools 26.11 建总线返回“尚未实现”。建总线和发送用 `ui_send_experimental` 的 `new_aux`：它在发送菜单里选“新轨道...”，一次建立辅助轨、同名总线和这个发送的分配，26.11.2 实机已跑通（立体声、单声道）。分配到已有总线、读写发送电平也已跑通，见 [工具参考](tools.md#ui_send_experimental)。前提是编辑窗口显示发送栏（“查看 ▸ 编辑窗口视图 ▸ 发送 A-E”）。不要改用通用 `execute_command` 绕过。

### 杜比全景声 Object（外部渲染器）

`ui_atmos_object_experimental` 是未实机验证的外部 Renderer Object 工作流；下面保留 26.11 的历史界面流程，不代表当前控件一定可辨识，也不证明 Renderer 端音频通断。

1. **渲染器连接**在 设置 → I/O 的“渲染器”页，不在“周边设备”里。
2. **建对象：** 先在 I/O 的“输出”页建单声道输出（勾“添加默认声道分配”，不勾“自动创建相关总线路径”）。再到“渲染器”页建对象：渲染器 ID 必须等于桥接器上的通道号，勾“映射到输出”（会按通道号自动选中对应的输出），设好组（Dialog / Effects / Backgrounds 等）。
3. **把轨道接成对象：** 输出菜单里没有这个选项。在编辑窗口的“对象”列里：输出框旁边的“对象输出路径选择”下拉（默认显示“无对象”）里选好对象，再点下面的“总线/对象切换”按钮，变成橙色才算切过去。
4. **LFE：** 普通 Object 没有专用的 LFE 目的地。LFE 轨留在 Bed 的 LFE 上，其余的再设成 Object。
5. **渲染器那一端：** 外部渲染器自己的输入配置（哪些输入是 Object、哪些属于 Bed）要在 Dolby Atmos Renderer 里另外设，并和 Pro Tools 这边的 ID 对上。

### I/O 设置窗口的坑

- **在 I/O 设置窗口里按 Esc 等于点“取消”**，整个窗口里没保存的改动全部丢掉。界面卡住时也不要按 Esc。
- “新路径”对话框里，下拉没展开时按回车会直接触发“创建”。
- 下拉菜单用鼠标点选项经常点不中。先点开下拉，再用方向键加回车选。
- 用辅助功能去点开渲染器页的对象编号下拉之后，Pro Tools 停止响应过，PTSL 跟着超时（`deadline exceeded`），最后只能强制退出。这一步用方向键选，点开之后不要在下拉上反复读写。
### Pro Tools 26.11.1（PTSL 2026.11）宿主行为

以下记录仅适用于该次实机观察，不推断其他版本或会话的行为。

| 命令 | 实机观察 | 怎么办 |
| --- | --- | --- |
| `GetDynamicProperties` | 返回 `CEType_PT_UnsupportedCommand` | 视为该主机不支持；不要用 `execute_command` 重试，也不要推断其他版本的支持情况 |
| `GetBatchJobStatus` | 随便给一个 ID 会返回 `CEType_PT_InvalidParameter`（ID 格式无效或任务不存在；回包不区分） | 只查询本流程自己创建并记录的批处理任务 ID |
| `ClearSpecial` | 选中完整片段并处于 Slip 模式时仍返回 `CEType_PT_Forbidden`，命令在当前状态禁用 | 对选中的时间线内容用 `Clear`；此结果不推广到其他状态 |
| `RefreshTargetAudioFiles` | 对未修改文件返回 `success_count 0 / failure_count 1`，没有单项错误码 | 不据此猜测失败原因，不盲目重试；确认文件确有外部修改后再刷新 |
| `CreateSignalPath`（`SPType_Bus`） | 返回 `CEType_PT_UnsupportedCommand` | 通过 Pro Tools 的发送或输出选择器“新轨道…”建总线；不要用 `execute_command` 重试 |
| `DeleteSignalPaths` | 不存在的路径名返回 `CEType_PT_CannotBeDone`，并附 `CEType_PT_InvalidParameter` 警告 | 重读 `get_signal_paths`，核对当前存在的准确名称 |
| `ClearUndoQueue`、`Undo` | 空撤销队列时分别返回 `CEType_PT_CannotBeDone: Nothing to clear`、`Nothing to undo` | 空队列无需重试；`ClearUndoQueue` 非空时会清空整段历史，使用前告知用户 |
| `CreateAudioClips` | 创建的片段不进入撤销历史，紧接着 `Undo` 返回 `Nothing to undo`；PTSL 没有按 ID 删除片段的命令 | 创建前告诉用户片段会留在片段列表，只能在 Pro Tools 界面清理 |
| `UndoAll`、`RedoAll` | 成对使用可恢复；`UndoAll` 会撤掉整个撤销队列 | 用 `UndoAll` 前告知用户整个队列都会撤销；没有中间编辑时再用 `RedoAll` 恢复 |
| `EnableCueProVideoPlugIn`、`UpdateVideo`、`RefreshAllModifiedAudioFiles` | 主机接受，但效果无法通过 PTSL 读回 | 只报告主机接受；效果需要确认时在 Pro Tools 界面或其他可读状态中核对 |
| `SubscribeToEvents`、`PollEvents` | 订阅被接受；对已订阅轨道的改名、删除操作，轮询和流式通道都未收到事件；26.11.1 上未观察到事件投递 | 不依赖事件通知；需要当前状态时直接调用相应只读工具 |
| `ShowRendererWindow` | Pro Tools 26.11.1（PTSL 2026.11）上，外部 Dolby Atmos Renderer 未连接时不会打开 Renderer 窗口，而会打开模态“I/O 设置”的 Renderer 页；该页可查看“渲染器主机”“连接状态”和“监听路径”。`sample` 已确认主线程进入 `runModalForWindow`，直到窗口关闭前 PTSL 请求持续超时，超时结果未知。`GetRendererOutSignalPath` 只返回信号路径信息，不提供 Renderer 连接状态，不能作为发送前检查 | 若已超时，不重发且停止发送 PTSL 请求；在“I/O 设置”窗口按“取消”（不要按 Esc），保持 Pro Tools 运行；如服务仍保留未决写入保护，按错误提示以 `task_id` 或重启 MCP 服务解除 |

详细错误处理见[报错对照](errors.md)。

### 多声道文件导入

没写声道布局的多声道 WAV（比如 10 声道的 7.1.2），导入后每个声道变成一条单声道轨，名字是 `文件名.A1` 到 `文件名.A10`。保持这样，按用户给的声道顺序改名。用户确实要多声道轨时才按 [配方](recipes.md#把单声道拼成多声道轨) 去拼。素材旁边有拆好的单声道文件或交接说明的话，先读。

## 用别的桌面控制工具点 Pro Tools 时

当你另有截图、点击类的桌面控制工具，并且要用它完成上面那些界面操作：

- 先拿锁。在汇报里说清楚点了什么、会不会抢鼠标。
- 能用本 MCP 的工具做的部分（选轨道、读回）不要用点击来做。
- 后台合成输入不可靠：很多 Pro Tools 对话框不响应，试验期间 Pro Tools 崩溃过。后台不行就停下来说明，不要换着花样反复试。
- 每一步之前截图确认当前窗口和弹窗，每一步之后用 PTSL 读回。
- 不认识的弹窗不要点。把标题和内容读给用户。
- Pro Tools 不响应了：停。不要强制退出，告诉用户，由用户决定。工程里可能有没保存的工作。
- 永远不要点“不保存”“删除”“替换”这类按钮，除非用户明确说了。
- 插件窗口、发送窗口、推子能点得到，不代表可以改。用户调好的参数先读出原值；只改用户交代的参数，改了在汇报里写“原值 → 新值”。
- 同一个控件点两次不成（窗口跳回编辑窗、焦点丢失、数值没变）就停，改成给用户一张待办清单。不要请用户挪窗口、暂停操作来配合你继续点。
- 做完把你打开的插件窗口、发送窗口关掉，把轨道选择还原成开始时的样子。

## 虚拟 HUI

`hui_*` 五个工具通过一个虚拟的 HUI 控台动推子、静音、独奏，并能在走带时实时写入音量自动化；它不是可靠的、按时间读取自动化曲线的接口。

**默认不要用，也不要建议用户去配。** 原因：

- 用户得在 Pro Tools 的 设置 → 周边设备 → MIDI 控制器 里加一个 HUI 控制器。
- 虚拟端口只在 AI 客户端的 MCP 进程活着时存在。客户端一退出，Pro Tools 探测不到控台，可能弹“无法与 HUI 通讯”的对话框，打断用户正在做的正式工作。
- 这组工具还没有完整的实机验证。

只有用户明确说“HUI 我配好了，用它”时才用。用法：

1. `hui_get_state`：`host_connected` 为 `true` 才行。它返回当前这一页的 8 条轨（`strips`），名字被截成 4 个字符，推子位置是 0–16383 的原始值，**不是 dB**。
2. 每个写操作都要带 `channel`（0–7，这一页里的位置）和 `expected_strip_name`（那一条显示的 4 字符名）。对不上就拒绝，防止翻页后写错轨。
3. `hui_bank` 翻页（`direction` 左右，`by` 按 8 条或 1 条），返回翻页前后的名字。
4. `hui_set_fader` 设一个位置；`hui_strip_switch` 按 select/mute/solo（都是开关，同样会被编组连带）。
5. `hui_write_fader_ramp` 在播放中实时写入音量自动化：轨道先切到 Touch 或 Latch，开始播放，再调用；`points` 是 `{ms, value}` 序列。调用会持续曲线那么长（最长 10 分钟），返回不验证写入结果。它不是按点写自动化曲线的 setter，也不能据此推断 `set_track_automation_curve` 已可用；HUI 不能可靠读回已有曲线时间点。
6. 同一时间只能一个 AI 客户端占用虚拟 HUI。

4 个字符的名字很容易撞（`DX_01` 和 `DX_02` 都显示成 `DX_0`）。名字分不清就不要写。

## 当前未交付的能力

本表同时保留已经注册但尚未实机验证的实验入口；“未交付”不表示这些入口不存在，是否可用取决于宿主和可辨识结构。

| 能力 | 当前边界与证据 | 现有做法 / 后续方向 |
| --- | --- | --- |
| 写轨道自动化断点 | PTSL 的 `SetTrackControlBreakpoints` 要 Avid Private API，普通 Pro Tools 不开放，已不提供 | 用 `hui_write_fader_ramp` 在 Touch / Latch 下边播边写音量 |
| 读播放列表元素 | PTSL 的 `GetPlaylistElements` 要 Avid Private API，26.11.1 与 26.11.2 都拒绝，已不提供 | 用 `get_timeline_clips` 读当前目标播放列表在时间线上的摆放 |
| 读片段增益绝对值 | 26.11.2 的辅助功能树里没有时间线片段，`ui_clip_gain_experimental` 定位不到 | 报 `unsupported_ui_structure`；`ui_adjust` 仍只是相对步进 |
| 读推子电平、声像、发送电平 | 发送电平用 `ui_send_experimental` 的 `read_level`（dB，0.1 dB 一格）；HUI 原始推子值不是 dB | 发送栏要显示 |
| 插件参数读写 | `ui_plugin_experimental` 已实机跑通，但值是滑块原始步进值，不是物理单位 | 先读原值；换算成 dB/Hz 做不到 |
| 建总线、建输出、发送与输入设置 | 26.11 原生 Bus 不实现；总线用 `ui_send_experimental` 的 `new_aux` 建（已实机跑通） | 建输出、改轨道输入不由这些工具提供 |
| 移动/排序已有轨道 | `move_to_new_folder`、`move_to_folder`、`move_to_top_level` 已实机跑通 | 同级重排做不到，`reorder` 发送前拒绝，请用户手动拖 |
| 完整 Dolby Atmos Object / Bed 工作流 | `ui_atmos_object_experimental` 仅覆盖指定的外部 Renderer Object 路线 | 不涵盖外部 Renderer 设置、Bed 完整路由或音频验收 |
| 读取自动化曲线 | PTSL 的断点读取要 Avid Private API，已不提供；HUI 没有按时间的读回 | 目前读不到；已保存工程文件里的自动化块也还没解码 |
| 工程变化的实时通知 | Pro Tools 接受事件订阅，但 26.11.1 上实测不投递事件 | `get_session_changes` 比较两次读取；改了又改回去的看不到 |
| 播放中的位置 | PTSL 只给走带状态和静态的起播位置；编辑窗口的主计数器可经辅助功能读到，但控件标识还没实机确认 | 目前没有工具；需要时让用户报当前位置，或停带后读选区 |
| 没保存的改动落在哪 | 工程文件只在保存时落盘，自动备份按间隔写完整副本 | `inspect_session_file` 等只读到上次落盘的内容；现状用 `get_*` 工具 |
| PTSL 读取编组 | 当前 PTSL 不提供组状态 | `ui_get_state` 读取；`track_suspend_groups` 可挂起 |
| 改工程采样率 | 当前接口未交付 | 新建工程再导入 |
| MIDI 编辑、速度图 | 不在当前范围 | 无 |
| 视频轨编辑 | 当前只支持导入 | `media_command import_video` |
| 听声音 | 工具不提供听感 | `qc_audio_files` 给读数；让用户听 |
| 退出 Pro Tools、激活 API | 被策略明确禁止 | 不执行，也不寻找其他途径 |

遇到当前未交付的能力，说明具体边界、已知历史证据以及下一步（用户界面、后续实验或界面桥）；不得把暂时未交付说成永久不可能，也不得暗示待验证功能已经可用。被策略禁止的动作（例如退出 Pro Tools）始终不做。
