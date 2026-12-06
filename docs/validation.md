# 验证记录

本文件是“实测”的唯一证据源：Skill 里标**实测**的配方必须引用这里的某一节（〔验证：日期 · 小节名〕），`test/skill.test.ts` 会检查引用的小节存在。离线测试、CHANGELOG 里的描述和会话里的口头结论都不算，各节仍按离线测试、在线只读、测试工程实机写入、真实音频验收分层陈述。旧记录被后来的结果取代时，在旧记录上注明，不删除。

## 2026-12-06 · 编组预检与写前快照

环境：Pro Tools 26.11.2，中文界面。在临时目录新建的可丢弃工程（1 条辅助轨、4 条单声道音频轨），做完不保存关闭。服务用本分支的构建单独起进程调用，界面桥是本机已签名的那一份。实机在本机时间 2026-12-05 夜间进行。编组的启用/停用是在编组列表里点的（界面桥没有这条命令）。

| 层级 | 结果 |
| --- | --- |
| 离线测试 | `npm run check` 428/428。`test/mix-groups-snapshots.test.ts`：编组列表有启用组时 mute/solo 在发送前被拒、`groups_suspended:true` 放行、读不到列表时给警告照常写、扩散后报错列出原状态、HUI mute/solo 同样检查；快照每个存盘版本只复制一次（换一个实例也不重复）、存盘后再复制、保留份数、失败不抛 |
| 在线只读 | 编组行的辅助功能标题有三种：启用且未挂起是 `Active ! - <全部>`，挂起全部编组（⌘⇧G）后是 `! - <全部>`，停用后也是 `! - <全部>`。所以 `ui_get_state` 的 `active` 只在“启用且未挂起”时为真，挂起和停用读起来一样。只开着混音窗口、编辑窗口没开时（新建工程后就是这样）`mix_groups` 为 `null` |
| 实机写入 ① 拒绝 | `<全部>` 启用时，`set_track_state` 的 `mute`、`solo` 和 `hui_strip_switch` 的 mute 都报 `Refused before sending anything`，前后两次 `get_track_list` 五条轨状态完全一致 |
| 实机写入 ② 挂起后只改目标轨 | `ui_invoke track_suspend_groups` 发送成功（中文界面），随后 `active_mix_groups` 变空、编组名变灰。此时不带参数写一条轨的 mute、solo，只有目标轨变化，无编组相关警告；带 `groups_suspended:true` 同样只改目标轨，返回 `MIX_GROUPS_ASSERTED_SUSPENDED`。再发一次 ⌘⇧G 后 `<全部>` 重新读作启用，紧接着的写入被拒（同一服务进程内连续操作，读数没有滞后） |
| 实机写入 ③ 扩散与恢复 | 先让一条轨单独静音，再在编组启用时带 `groups_suspended:true` 强行写另一条轨：五条轨全部静音，报 `Collateral changes detected on 3 other track(s)`，`Pre-write states` 列出原本未静音的三条（原本就静音的那条不在表里）。挂起编组后按表逐条设回，读回只剩目标轨和原本静音的那条是静音 |
| 实机写入 ④ 写前快照 | 新建工程后第一次写入返回 `PRE_WRITE_SNAPSHOT`，快照目录出现一份；同一进程内后续写入不再复制；`session_command save` 之后的下一次写入又留一份（文件变大）。`compare_session_files` 比较最早和最新两份：`tracks` 新增 5 条，其余无变化 |
| 读不到列表 | 编辑窗口没开时写 mute：返回 `MIX_GROUPS_UNKNOWN`，写入照常并通过读回（当时没有启用的编组） |
| 发现并修复 | （1）原以为挂起状态读不回，实际挂起后编组不再读作启用，所以挂起后原样重调就放行，不需要 `groups_suspended:true`；拒绝信息、工具说明和 Skill 相应改写。（2）每个新的服务进程都会给同一存盘版本再复制一份，十几次调用留下 10 份相同文件；改为快照保留源文件的保存时间、新进程据此认出已留过。改后复验：第一个进程留一份，第二个进程写入不再复制 |
| 未覆盖 | 虚拟 HUI 的放行路径（HUI 未连接，只测了拒绝）；多个编组、只含部分轨的编组、不共享静音的编组（检查从严，一并拒绝）；混音窗口的编组列表；`PRE_WRITE_SNAPSHOT_FAILED`；大工程文件的复制耗时 |
| 真实音频验收 | 不适用 |

顺带观察到的两件事，和本次改动无关：

- 启动 Pro Tools 时弹出“与MIDI控制器"HUI"相关的原MIDI设备不能定位”，点掉之前 PTSL 请求一律超时。原因是 12-05 实测虚拟 HUI 时加进“周边设备 ▸ MIDI 控制器”的 HUI 还在，而虚拟端口只在有客户端调用过 `hui_*` 之后才存在。这是下文“虚拟 HUI：弹窗风险评估”预计的情形，这次在启动时实际见到。
- 启动后第一次 `session_command create` 报 `deadline exceeded`（结果未知），读回确认工程其实已经建成。

## 2026-12-05 · Atmos 轨道接已有对象

环境：Pro Tools 26.11.2，中文界面，外部 Dolby Atmos Renderer 已连接（I/O ▸ 渲染器页“连接状态”为绿，已有 7 个对象映射到输出）。

| 层级 | 结果 |
| --- | --- |
| 离线测试 | `npm run check` 416/416；`native/build.sh --test` 通过 |
| 实机写入 | `assign_object`：测试轨分配到 OBJ_FX_4，重复调用一次，再改为 OBJ_FX_3；另一条总线模式测试轨分配到 OBJ_AMB_2。每次读回路径为对象名、“总线/对象切换”为 `object selected`，均 `verified` |
| 发现并修复 | 对象菜单弹出较慢，只查一次会报找不到；切换后轨道头重建，读回改为按源轨名找回控件 |
| 未覆盖 | `create_map_and_assign`（I/O 里新建对象、映射输出）；渲染器端实际收到信号；真实音频验收 |

## 2026-12-05 · 虚拟 HUI

环境：Pro Tools 26.11.2，中文界面。客户端里常驻的服务进程（新版）提供虚拟 MIDI 端口。

| 层级 | 结果 |
| --- | --- |
| 连接 | 周边设备 ▸ MIDI 控制器 #3 设为 HUI，接收/发送指向两个虚拟端口，8 通道。接收列表起初只有“无”，在“MIDI 输入设备”里勾上端口后才出现。确定后 `hui_get_state` 读到 `host_connected:true`，探测计数持续增长 |
| 分组 | `hui_bank` 右、左各一条，名字随之移动并复原 |
| 推子 | 请求 10000/4000/8000/14000/16383/12256，回显 9952/4000/7968/13952/16352/12224，均为 32 的整数倍，最大差 48 |
| 按键 | mute、solo 各开关一次，灯变化一致；select 后 `get_session_info` 读到对应轨被选中 |
| 实时写自动化 | Touch 模式播放中 3 秒推子曲线；Read 模式下把播放头放到曲线中段，该推子回显 7552，其他推子仍为 12256 |
| 其他 | 用户要求关掉未连接的 X-Touch One（#2 类型设为“无”），之后不再弹“找不到 MIDI 设备”。关掉后虚拟 HUI 改为管第 9–16 条可见轨 |
| 真实音频验收 | **未做** |

仍要注意：客户端退出后端口消失，Pro Tools 可能弹“无法与 HUI 通讯”；本次没有观察这一情形。

## 2026-12-05 · 新建、关闭工程与 AudioSuite

环境：Pro Tools 26.11.2，中文界面，可丢弃工程。

| 层级 | 结果 |
| --- | --- |
| 离线测试 | `npm run check` 416/416 |
| 工程生命周期 | `close`（不保存，读回无工程、原 .ptx 未被写）；`create` 在临时目录建工程（首次因缺 `is_cloud_project` 被主机拒绝，修复后不带该字段也成功），读回工程名、路径、采样率一致，目录结构完整；再 `close`；`open` 原工程 7 秒加载完成 |
| AudioSuite | 选中测试轨上一个片段的范围，`ui_invoke rx_declick` 打开窗口，`audiosuite_render` 后 `get_timeline_clips` 读回该位置变成渲染后的新片段（名称带 RX12Dk），范围不变，Audio Files 里多了对应 wav；`audiosuite_close` 读回窗口关闭 |
| 真实音频验收 | **未做**：没人听过渲染结果 |

未测：
- 导入工程数据：需要一个由 Pro Tools 对话框保存的“要导入的轨道数据”预设（本机 `~/Documents/Pro Tools/Pro Tools Presets/Track Data to Import/` 下没有），手写预设会被拒。
- RX Connect 的 Analyze 送到 RX 再回传：需要在 RX 应用里操作。
- 虚拟 HUI：需要在“设置 ▸ 周边设备 ▸ MIDI 控制器”里加 HUI，会改 Pro Tools 持久设置，且服务进程停止时可能弹“无法与 HUI 通讯”，等用户决定。
- Atmos Object：外部 Dolby Atmos Renderer 没有运行。

## 2026-12-05 · 发送与插件界面工作流实机打通

环境：Pro Tools 26.11.2，中文界面，用户声明可丢弃的工程，直接写入。写入只落在 `__MCP_*` 临时轨与新建的 `__MCP_AUX*` 辅助轨上，没有清理。

| 层级 | 结果 |
| --- | --- |
| 离线测试 | `native/build.sh --test` 通过（插件替身补了 `unassigned` 空槽、带格式后缀同名两条用例）；服务端实验工作流测试 24/24 |
| 实机写入：发送 | 分配到总线（含已分配槽改目标）、新建立体声/单声道辅助轨（`slot_assignment` 与 `new_aux_track` 都 matched）、`read_level`、`set_level` 到 −144 / −20 / −12 / −6 / −3 / 0 dB 均 `verified`；−12.3 dB 落到 −12.5 并如实报 `readback_mismatch`；一次 −144 → −20 dB 约 3 秒 |
| 实机写入：插件 | EQ3 7-Band 插入、移除（连续两轮）、`open`、`read_parameter`、`set_parameter`（Low Band Gain 36 → 40）均 `verified` |
| 真实音频验收 | **未做**：没有人听过发送和插件的效果 |

过程中发现并修复：发送/插入槽的真实控件名；目标与插件菜单项的格式后缀和分层；对子菜单项 AXPress 会收起整个菜单（改用 AXShowMenu）；“新轨道...”会让 Pro Tools 同步进入模态循环、调用挂住约 6 秒；对话框出现前后身份暂时判断不了；切到前台后重绘期间不应答；浮动窗口获得焦点时不报焦点元素；新建轨道后轨道头重建、新轨被一并选中；发送窗口有时没有标题；轨道太矮时靠后的槽不在辅助功能树里。

其他：

- 测试中途 Pro Tools 卡死一次，与本服务的调用无关：主线程在 CoreAudio 设备列表变化后重建音频连接，等磁盘调度器空闲时卡在信号量上（`semaphore_wait_trap`），CPU 约 170%，PTSL 与辅助功能都不应答。强制退出后用 `session_command open` 重开，24 秒 `verified`；未保存的改动随之丢失。客户端里的旧服务进程在重开后的第一次调用正常，这次没复现“先 RegisterConnection”。
- 仍未测：Atmos Object（轨道头有“Object”组：对象输出路径选择 `obna`、总线/对象切换 `obbt`）、AudioSuite/RX、虚拟 HUI、新建与关闭工程、导入工程数据。

## 2026-12-05 · 删除 Private API 工具后的实机复验（进行中，用户中途收回屏幕）

环境：Pro Tools 26.11.2，中文界面，用户声明可丢弃的工程，直接在上面写，不另存副本。写入只落在 `__MCP_*` 临时轨与临时文件夹上，测完没有清理（工程可丢弃）。服务端用当前 `dist` 起新进程调用（`scripts/call.ts`），没有经过客户端里的旧进程。

| 层级 | 结果 |
| --- | --- |
| 离线测试 | `npm run check` 415/415；`native/build.sh --test` 通过 |
| Private API 复探 | 26.11.2 上 `BeginScrub`、`InstallMenuHandler`、`GetPlaylistElements` 仍报 `Private API has not been enabled in this session`；`GetTrackPlaylists` 正常。这些工具已删除 |
| 上一轮修复的复验 | 六个自动化模式：都切换成功并读回；首次从后台调用报过 `automation_focus_changed`，修复后从后台连调两次都一次通过。`move_to_folder` 读回第一次即 `verified`。`set_track_state record_enabled` 开关都 `verified`，无连带改动误报。AAF 与片段导出目录不带斜杠：都成功写出文件 |
| 轨道结构 | 两条轨一起进新立体声路由文件夹并分配：`verified`，`folder_routing` 读回成员轨都改输出到新路径 `0x3000012f`。单声道路由文件夹：Pro Tools 建了同名内部总线 `__MCP_RF`（`get_signal_paths` 的 bus 列表可见），成员轨输出改到它。从基本文件夹移进已有路由文件夹：`verified`，**输出不变**。`move_to_top_level`（新增）：`verified`，轨道落在原文件夹整块之后。折叠文件夹里的轨道：原先报含糊的 `selection_changed`，展开后成功；现改为发送前报 `track_in_closed_folder` |
| 同级重排 | 做不到。① Pro Tools 的辅助功能命中测试在轨道列表上只返回滚动区域，原判定永远不过（已修正判定）；② 按进程发送的拖拽，无论三事件还是分步，顺序都不变；③ 用真实光标手动拖到 `__MCP_RF` 上沿，轨道落进了上方展开的 `__MCP_RF2` 末尾（PTSL 读回确认）。`reorder` 改为发送前拒绝 |
| 片段导出 | 先 `select_all_clips` 再导出：4 个文件，`output_check` 读出声道、采样率、位深、时长。某次只设时间线范围时主机报完成但目录为空，现在会给出 `CLIP_EXPORT_WROTE_NOTHING` 警告 |
| 真实音频验收 | **未做** |

本轮没测到（用户收回屏幕时中断）：

- 发送与插件工作流：轨道头里插入槽的真实名字是 `插入分配 A`（标识 `ena1`，值 `unassigned`）、`插入选项A`（`enu1`），代码找的是“插入 A”；编辑窗口没显示发送栏（“查看”菜单里打开，菜单名是“查看”不是“视图”）。两条工作流都还要按实际结构改。
- 轨道头里有 `ETOB` 组（对象输出路径选择 `obna`、总线/对象切换 `obbt`），可作为 Atmos Object 工作流的定位依据，尚未跑。
- AudioSuite/RX、虚拟 HUI、`session_command` 的新建与关闭、导入工程数据、24 条不上报可用状态的固定界面命令、重开工程后首次调用的重连、`tempo_mode`、`start_time` 新参数、待录时 `set_timeline_selection` 的报错措辞。

## 2026-12-05 · 可丢弃工程上的补测

环境同下（Pro Tools 26.11.2，中文界面）。用户说明当前工程文件可丢弃；实际做法是先 `save_as` 到临时目录得到一份副本，全部写入都在副本上做，原工程文件没有再被写过。测完用 `open`（不保存）切回原工程。

| 层级 | 结果 |
| --- | --- |
| 离线测试 | `npm run check` 437/437；`native/build.sh --test` 通过 |
| 工程文件 | `save_as`（新路径读回）、`save`（文件时间和大小变化）、`open` 不保存切回（读回路径一致）通过 |
| 设置写入 | 编辑器五项（编辑模式、工具、主/副计数器、编辑模式选项）与工程设置八项（位深、交错、音频格式、帧率、英尺帧率、音频/视频拉速、长度、起始时间）全部读回一致 |
| 撤销队列 | `undo_all`、`redo_all`（返回的操作列表相符）、`clear_undo_queue`（之后 `undo` 报“Nothing to undo”）通过 |
| 导入与合并 | `import_data` 建轨导入（片段位置、源文件位置读回）；`consolidate`（生成新文件，时间线上变成一个片段，文件格式跟随刚改的 AIFF 设置）通过 |
| 导出 | `export_mix`（文件时长、声道、位深相符）、`export_aaf_omf`（生成 `.aaf` 与媒体文件）、`export_clips`（生成文件）通过 |
| 录音 | `record_safe` 开关、`input_monitor` 开关、`toggle_record_enable`（读回待录）、`record_half_speed`（读回半速录音状态）、`stop` 结束录音，时间线和磁盘上都有录到的片段 |
| 固定界面命令 | `separate`（一个片段变三个）、`clip_mute` 静音与取消（`get_timeline_clips` 读回）、`mode_grid` / `mode_slip`、`tool_selector` / `tool_smart` 通过 |
| 轨道进文件夹 | `move_to_folder`：目标为路由文件夹、把文件夹移进文件夹、目标为嵌套文件夹，Pro Tools 里都生效（用 `get_track_list` 核对），但工具当时报 `readback_mismatch`，见下；`move_to_new_folder`：中文名 + 5.1 路由文件夹 + 不分配，读回一致 |
| 电平核对（机器测量，不是人耳） | 导入的是一段 -48 dBFS 峰值的 440 Hz 测试音。`qc_audio_files` 测得导出片段峰值 -48.1 dBFS、混音 -47.7 dBFS，尾部 1 秒静音与合并范围相符 |
| 真实音频验收 | **未做**：没有人听过 |

本轮发现并修复（离线测试已覆盖；除标注外没有实机复验，因为服务端改动要重启客户端才生效）：

- 六个自动化模式命令一律被拒：服务端漏传选中轨令牌。
- `set_track_state record_enabled` 误报连带改动：待录会带出隐式的输入监听。
- AAF 和片段导出的目录参数必须以 `/` 结尾，否则 Pro Tools 报内部断言。补斜杠后实机导出成功（实机复验的是手工带斜杠的参数）。
- `stop` 会结束录音，说明原先写反了。
- `move_to_folder` 三次都是动作已生效而读回过早。
- `clip_mute` 菜单名不符（界面桥，实机复验）；中文文件夹名输入后焦点短暂读不到（界面桥，实机复验）；分配勾选框不可写值（界面桥，实机复验）。

仍未解决或未覆盖：

- `set_session_settings tempo_mode`：本机的 PTSL 描述文件里没有 `SetSessionTempoMode` 的请求体，发送前就被拒，写入不可用。
- `set_session_settings start_time`：能用，但 Pro Tools 提示 `session_start_time` / `track_offset_opts` 已弃用、应改用 `location`；没有改，因为新参数没有实机验证过。
- Pro Tools 重启或重开工程后的第一次调用报“Use the RegisterConnection command first”，再调一次才恢复。读操作本可以自动重连重试，没有做。
- `export_clips` 的 `EFormat_Mono` 被主机拒绝（`Unsupported export format`），单声道片段要用 `EFormat_MultipleMono`。
- 走带待录时 `set_timeline_selection` 拒绝，报错写的是“Track changes require…”，措辞不对。
- 命令目录里有 24 条固定界面命令（`selected_mute`、`loop_toggle` 等）界面桥不上报可用状态，没有逐条查。
- 没测：同级重排（仍是拖拽）、发送与插件工作流、AudioSuite 渲染与 RX、`create` 新建工程、`close`、导入工程数据、Atmos Object、虚拟 HUI。
- 第一轮测试期间原工程文件在某个时刻被写过（文件时间在第一轮测试时段内，重新打开后里面有 5 条第一轮的临时轨）。本服务当时没有调用保存，怀疑是 `bounce_track` 或 Pro Tools 自身行为，没有查清。

## 2026-12-05 · 重启客户端后的复验与界面工作流实测

环境同下一条（Pro Tools 26.11.2，中文界面，同一个正式工程，未保存）。写入只落在新建的 `__MCP_RT_*` 临时轨和文件夹上，测完全部删除，轨道数回到测试前，选区和选中轨已恢复。

| 层级 | 结果 |
| --- | --- |
| 离线测试 | `npm run check` 436/436；`native/build.sh --test` 通过 |
| 上一条修复的实机复验 | `create_tracks` 建基础文件夹：`verified:true`；`paste` + `clear_first:true`：范围内未被粘贴覆盖的尾段确实被清掉（`get_timeline_clips` 核对）；`play`：一次返回 `TState_TransportPlaying`；四个实验工具能收到对象和数组参数 |
| 界面工作流，实机写入并读回 | `ui_track_structure_experimental move_to_new_folder`：单轨进基本文件夹、单轨进立体声路由文件夹、两条轨一起进基本文件夹，`get_track_list` 读回父文件夹、名称、类型、格式一致 |
| 界面工作流，改路线后实机写入并读回 | `move_to_folder`：原来的拖拽被拒，诊断显示两条轨道行在轨道列表可见区域之外（行在 y≈1470–1495，表格底边 y=1230），位置检查和命中检测都不过。改走轨道右键菜单“移动...”子菜单后，单轨、两条轨一起进已有基本文件夹都读回父文件夹一致 |
| 界面工作流，安全拒绝 | `ui_clip_gain_experimental read`：定位片段失败；`reorder` 没有重测，仍是拖拽 |
| 没有重跑、只对照界面结构判断 | `ui_send_experimental`、`ui_plugin_experimental`：代码里找的是“发送 A”“插入 A”，实机轨道头里是“插入选项A”“插入分配 A”，且该工程编辑窗口没有显示发送栏 |
| 真实音频验收 | **未做** |

实机看到的界面结构（只读导出）：

- 编辑窗口里每条轨道是一个 `AXGroup`，标题“轨道名 - 音频 轨道 ”，里面只有轨道头控件，**没有片段**；时间线上的片段不在辅助功能树里。所以按片段定位的 `ui_clip_gain_experimental` 在这个版本上做不到，不是标签问题。
- 轨道列表是标识为 `ShHd` 的表格，行里第二个单元格的按钮标题是“所选项轨道名 - 音频 轨道 ”；后缀还有“辅助 轨道”“基本文件夹 轨道”“路由文件夹 轨道”“主控 轨道”“视频 轨道”。在文件夹里被折叠的轨道不在表里。
- “移到新文件夹”对话框：名称框标题“轨道名称”，`AXValue` 不可写；类型弹出按钮标题是当前值；勾选框“将轨道分配至新文件夹”。
- 弹出按钮展开后是一个独立的无标题窗口，子项直接是 `AXMenuItem`，此时应用没有焦点元素，“关闭工程”菜单项读不到；菜单项只有 `AXPress`，没有取消动作。

仍未解决或未覆盖：

- 轨道右键菜单的“移动...”子菜单：项为“新文件夹...”“顶级”和全部文件夹名，嵌套文件夹带“ -”“ --”层级前缀；同名文件夹会被判为目标不唯一而拒绝。
- 同级重排仍靠拖拽，没有走通；即使轨道行可见，三个事件的瞬移式拖拽 Pro Tools 认不认也没验证。
- `move_to_folder` 没测：目标是路由文件夹、嵌套文件夹、同名文件夹，以及移出到顶级。
- 刚切到前台的瞬间出现过一次 `context_not_safe`（焦点还没落定），已把切前台后的等待放宽到这种情况。
- 路由文件夹的“分配到文件夹”只确认了勾选框是勾着的，没有独立读回轨道输出；建路由文件夹时 Pro Tools 是否留下了内部总线没有检查。
- 路由文件夹的格式只测了对话框默认就是立体声的情况，没有真正从格式菜单里选过别的格式。
- 键盘输入名称只测了 ASCII 名称。
- 用户中途动过鼠标，有一次弹出菜单自己收起、一次“取消”没点到，与此有关还是界面瞬态没有区分。

## 2026-12-05 · 未测功能的实机补测与修复

环境：macOS 27，Pro Tools 26.11.2（应用版本 `26.11.2.272`；此前各条记录是在 26.11.1 上做的），中文界面，请求头 2026.4.0。在用户已备份的一个正式工程上做，写入只落在新建的 `__MCP_TEST_*` / `__MCP_UI*` 临时轨上，测完删除；工程没有保存。按层分别陈述：

| 层级 | 结果 |
| --- | --- |
| 离线测试 | `npm run check` 436/436；`native/build.sh --test` 通过 |
| 在线只读 | `get_session_changes` 首次实机通过（准确报出新增轨、选中状态变化、片段列表新增，`timeline` 段也跑通）；`get_track_playlists`、`get_signal_paths`（含 `get_monitor_output`、`get_renderer_output`）、`get_delay_info`、`get_manage_mode`、三组设置读取通过 |
| 临时轨上的实机写入 | `create_tracks` 的 `First` / `Before` / `After` / `Last` 位置读回一致；`set_track_state open`；`spot_clips`；`edit_timeline` 的 `duplicate`、`repeat`、`cut`、`paste`、`copy`、`trim`、`group`、`ungroup`、`regroup`、`ungroup_all`、`fades`（逐步用 `get_timeline_clips` 核对摆放）；`rename_clip`；`history_command` 的 `undo` / `redo`；`set_transport_modes` 的循环开关；`media_command bounce_track`（输出时长与范围一致，文件写在工程外的临时目录） |
| 界面（辅助功能已授权） | `ui_get_state`、`ui_invoke`（窗口开关，读回状态变化）、`ui_adjust` 的 `selected_fader` / `selected_pan`（读回一致）通过 |
| 主机拒绝 | 自动化曲线读、写、导出与 `get_playlist_elements`：Private API 未启用；`create_signal_path_experimental` 建 Bus：未实现；`GetDynamicProperties`：不支持 |
| 真实音频验收 | **未做**：没有人听过并轨文件和剪辑结果 |

本轮发现并修复（离线测试已覆盖；标“实机复验”的另外在主机上看到了修复后的行为）：

- `create_tracks` 建基础文件夹误报 `insertion_unverified`：文件夹读回 `TFormat_None` / `TTimebase_None`，被当成不符。轨道其实已建出。
- `edit_timeline` 的 `paste` + `clear_first:true` 对范围选区不可用：Clear 之后选区收成起点处的插入点，工具要求选区不变，清除做了、粘贴没发。
- `play` 误报读回不符：发完只读一次走带状态，主机还没进入播放。现在和 `stop` 一样等待读回。
- 四个按 `action` 分支的实验工具（片段增益、发送、插件、轨道结构）发布的是空参数表，客户端传不了对象和数组参数。
- 五个实验界面工作流全部被走带检查挡住（实机复验）：编辑窗口里走带区叫 `Transport View Cluster`，录音键标识是 `Rec `、中文名“录音启用”，三个按钮的 `AXValue` 是字符串（播放键停止时 `loop`、播放时 `loop selected`；停止键恒为空串）。修复后 `ui_send_experimental read_level` 通过了走带与前台检查，停在定位发送槽（`unsupported_ui_structure`）。
- 推子读数带本地化文字：负值读成“减0.3”，现在规范成 `-0.3`（没有重新读负值复验）。

仍未解决或未覆盖：

- 实验界面工作流还没有一个走到真正写入；首次把 Pro Tools 切到前台的那次调用报过一次 `session_changed`。
- `ui_adjust clip_gain` 要求 4 步只走了 1 步就报 `clip_gain_selection_changed`，PTSL 选区实际未变，说明里的自动补发没有发生。
- `event_command`：订阅被接受，改名后轮询三次都没有事件，与 2026-12-04 的记录一致。
- 一次窗口开关之后编辑选区和轨道选择变了，原因没有查清（可能是用户当时点了界面）。
- 没测：导入、`export_mix`、AAF、`session_command` 的保存/另存/打开/新建、`consolidate`、Atmos Object、AudioSuite/RX、自动化模式命令、虚拟 HUI。
- 修复后的 `create_tracks`（文件夹）、`paste clear_first`、`play` 需要重启客户端后才能在实机上复验，本轮没有做。

## 2026-12-04 · 工程文件、缓存读取与变化跟踪

新增六个工具（75→81）。按层分别陈述，互不替代：

| 层级 | 结果 |
| --- | --- |
| 离线测试 | `npm run check` 通过（数量见 `CHANGELOG.md` 当日条目）。测试用程序构造的最小文件，不含任何真实工程内容 |
| 真实文件、只读、不连 Pro Tools | 在一个 Pro Tools 26.11.1 工程文件夹上运行：`.ptx` 主文件与 57 份备份全部解码成功；主文件解出 114 轨、2,684 个片段、784 个素材、2,190 个摆放项（1,110 个片段 + 1,080 个淡变）、30 个记忆位置。这些结果与研究仓库的 Python 参考解析器逐项一致；该解析器的轨道顺序、名称、类型、文件夹关系和 30 个记忆位置此前已与同一文件的宿主读回核对过 |
| 轨道 ID | 与此前保存的一份 `GetTrackList` 结果（同一工程的副本）比对：114 条轨道的 ID、名称、类型全部一致 |
| 转写缓存 | 159 个素材、6,464 个词事件全部解码。单位由数据确定：以 48 kHz 素材长度为界，没有一个词的起点落在文件之外，没有逆序；203 对相邻词在“时长为毫秒”的假设下首尾相接，误差不超过 2 个采样。语言索引与文字脚本相符（含汉字的 5,636 个词里 5,634 个标为 `zh`，59 个谚文词全部标为 `ko`）。**只有 48 kHz 素材**，其他采样率未验证 |
| 波形缓存 | 824 条记录（1、2、6、7 声道）全部解码。抽 6 条记录、两档分辨率、前两个声道共 24 条峰值流、133,436 个格，与 Python 参考实现比对条数、最大值与最小值的总和及首尾值，全部相同。参考实现的峰值此前与 PCM 核对过，误差小于 0.5 LSB |
| 缓存索引的三个字段 | 对 159 个素材核对：两个时间戳分别等于素材文件的创建时间和修改时间，大小字段等于素材文件大小，全部吻合 |
| 备份与主文件的先后 | 实测到 57 份备份里有 35 份比主文件新（最后一次手动保存之后的自动备份），工具据此按修改时间排序并提示 |
| 在线只读 | **未做**：`get_session_changes` 只在离线测试里用假网关跑过。它发出的 PTSL 读取（走带、选区、轨道列表、记忆位置、片段列表、工程文本导出）都是其他工具已实机验证过的读取，但这个工具本身还没连过 Pro Tools |
| 在测试工程上实机写入 | 不适用：六个工具都不写工程 |
| 真实音频验收 | **未做**：没有在 Pro Tools 里按转写给出的位置听过；素材位置到时间线位置的换算需要人工抽查 |

未覆盖：格式版本不是 12 的工程文件、大端文件、旧式 XOR 编码（代码路径存在，无样本）；MIDI 片段的摆放只读出位置，未核对；部分播放列表对不上唯一的轨道（样本里有 8 条），这些行的 `track_name` 为空。

## 2026-12-03 · 实验入口验证状态

本次新增的七个实验入口和原生 workflow 状态机尚未连接 Pro Tools，也未编译或运行离线测试。现有历史记录不能作为本次实机或测试通过的证据。使用可丢弃工程、明确前台授权及真实宿主后，需分别核对宿主接受、单次送达、各轴读回、异常和音频结果；不能把任一层当作另一层的证明。

## 0.4.0（开发中，分支 `claude/protools-mcp`）· 2026-11-25

环境：macOS，Pro Tools 26.11.1.270。默认请求头仍是 2026.4.0；标注处用环境变量临时改为 2026.11.0。本轮只发只读查询，没有写入任何工程。

文档同步（2026-12-03）：接口文档已按 62 工具契约更新，新增只读 `get_track_playlists`、`get_playlist_elements`，`create_tracks` 增加可选插入位置。这些新增项与插入位置尚未在本机实机验证；下表仍是 2026-11-25 的历史记录，不代表新契约已验证。历史验证（26.11）只覆盖原生 After 插入，且锚点为文件夹成员时才能进入已有非空文件夹；以文件夹自身为锚时为并排。

| 层级 | 结果 |
| --- | --- |
| 离线 | TypeScript 检查与全部离线测试通过（数量见 `CHANGELOG.md` 当日条目） |
| 命令目录 | 从已安装库重新提取：168 条命令（比 26.4.1 多 `GetSessionTempoMode`、`SetSessionTempoMode`、`QuitProTools`） |
| 在线 doctor | 11/11 通过，43 个工具 |
| 请求头 | 主机同时接受 2026.4.0 与 2026.11.0 请求头；`GetPTSLVersion` 返回 2026.11.0 |
| `GetSessionTempoMode` | 两种请求头下都实机可读，测试工程返回 `STMode_Ruler` |
| 私有读取命令 | `GetTrackControlInfo`、`GetTrackControlBreakpoints`、`GetPlaylistElements` 在 26.11.1 上仍返回 `Private API has not been enabled in this session` |
| `GetTrackPlaylists` | 实机可读，返回播放列表 ID、名称与类型 |
| `get_timeline_clips` | 修复前在中文界面的主机上直接报错（只认英文表头）。修复后实机只读通过：61 条音频轨、944 个片段行、923 个淡变行，轨道 ID、静音状态、源文件关联均返回 |
| `get_session_report` | 实机只读通过：1131 个在线文件、1 个离线文件、4 个离线片段、9 种插件、11 条轨道带插入效果器 |
| 标记写入（实机，`FOR_CLAUDE_2`） | 首次验证发现缺陷：中文界面下默认标记标尺名为“标记点”，`create_marker` 建出标记却报读回不符，改、删被拒。修复后 `create_marker`、`edit_marker`、`delete_marker` 实机通过，测试标记已删除，标记列表与验证前一致 |
| 选区写入（实机，`FOR_CLAUDE_2`） | 首次验证发现缺陷：samples 形式在旧预卷位置晚于新起点时报读回不符。修复后时间码形式与 samples 形式均实机通过；选区与预卷位置已恢复到验证前的数值 |
| 轨道写入（实机，`FOR_CLAUDE_2`） | `create_tracks`、`rename_track`、`delete_tracks`、`select_tracks`（恢复 51 条轨的选择）实机通过并读回一致 |
| **`set_track_state` mute（实机）** | **造成了连带改动**：工程启用了覆盖全部轨道的编组，给测试轨静音使全部 76 条可静音轨一起静音；取消静音同样连带，全部变为未静音。工具报了连带变化错误，但无法逐轨恢复。验证前有 9 条音频轨是静音的，现在是未静音，需在挂起编组后恢复。〔后续：2026-12-06 起写 mute/solo 前先读编组列表并拒绝，扩散时报错附原状态表；已在可丢弃工程上实机验证，见“2026-12-06 · 编组预检与写前快照”〕 |
| `spot_clips`（实机） | 失败：`SpotClipsByID` 返回主机内部断言（`URegionListSelection.cpp` 118 行），时间线读回确认没有片段被放置。〔已被取代：2026-12-05 在 26.11.2 临时轨上实机放置成功，见“2026-12-05 · 未测功能的实机补测与修复”。这条是 26.11.1 开发期记录，当时的片段 ID、轨道声道格式和片段来源没有记下，两次的条件差异无法对照〕 |
| `delete_marker`（实机，部署后复验） | 用修复后的工具删除 Stream Deck 会话留下的 10 号测试标记，读回确认标记列表与最初基线一致 |
| 辅助功能授权 | 2026-11-25 晚用户授权后读到 `accessibility_permission: true`；临时编译、同一签名的桥同样被信任，说明授权按“标识 + 证书”生效，重新编译不需要再授权 |
| `ui_get_state`（实机） | 通过：窗口类型、对话框、文本焦点、工程是否打开、各命令可用性与开关状态都能读到。中文界面下 tracks 类 8 条命令有 3 条报 `menu_not_found_or_ambiguous`（`track_suspend_groups`、`rename_track`、`track_hide_selected`），是共用桥的菜单标签表问题 |
| `ui_invoke rx_connect`（实机，`FOR_CLAUDE_2`） | 打开与关闭都成功并读回窗口可见性；但各有一次首次调用被拒（打开时桥报 `audio_suite_context_changed`，关闭时前置检查报文本焦点未知），原样重试后成功。被拒时没有发出任何动作。原因是 Pro Tools 被切到前台后的短暂过渡状态，尚未做成自动等待 |
| 读取编组（实机，只读） | 可行：编辑窗口里有标识为 `EdGp` 的 Group List 表格，行内按钮标题为 `Active ! - <全部>`，据此确认该工程的 <全部> 编组处于启用状态，这正是此前单轨静音连带全部轨道的原因 |
| 挂起编组 | **未做**。菜单栏里没有这条命令（Stream Deck 会话只读列菜单得出，`d198020`）。已保存的界面导出显示编组列表旁有一个标识为 `EGlb` 的“组列表弹出框”按钮（支持 `AXShowMenu`），挂起命令很可能在这个弹出菜单里；菜单内容和快捷键 ⌘⇧G 尚未核实，核实需要打开弹出菜单，属于界面动作。两条可行路线：按 `EdGp` 表里的编组行逐个停用，或打开 `EGlb` 菜单选挂起；都需要给共用桥加新操作 |
| AudioSuite 窗口控件（实机，只读） | 可行：窗口头部控件有与语言无关的四字符标识，例如渲染 `proc`、分析 `anal`、输出模式 `file`、输入模式 `src `、选区参考 `area`、预设 `StTl`、旁通 `aswn`。插件自身的参数界面不暴露，只有一个 `PluginView` 容器 |
| 过期路径 | 用错误的 `expected_session_path` 调写工具被拒，错误里带回当前工程路径 |
| 未验证 | `SetSessionTempoMode`（只在主机目录中，不在公开 SDK 中）没有发送过；界面层与虚拟 HUI 的全部实机动作 |

### 虚拟 HUI：弹窗风险评估（未实测，暂不接入）

结论：**在有常驻方案之前，不要在 Peripherals 里添加这个 HUI 控制器。**

- 依据一（设计事实，已核对代码）：两个虚拟 MIDI 端口只在某个客户端调用过 `hui_*` 工具之后才出现，并随那个客户端的 MCP 进程退出而消失。同一时间只有一个客户端能持有端口。
- 依据二（HUI 的通用行为，本机未实测）：Pro Tools 对已配置的 HUI 每秒发一次探测，控台停止应答时会弹出“无法与 HUI 通讯”的对话框。原生自检只验证了我们这一侧会应答探测，没有验证 Pro Tools 26.11 在端口消失时的表现。
- 推论：只要 Peripherals 里配了这个控制器，每次客户端退出、重启或切换，都可能在用户做正式工程时弹一次对话框。
- 需要实测才能确定的三件事：端口消失时是否弹窗、弹窗是否阻塞走带、端口重新出现后 Pro Tools 是否自动重连。实测需要有人在 Peripherals 里添加控制器，并且应当在用户不做正式工作时进行。
- 建议的解决办法：让 HUI 组件作为登录后常驻的后台服务持有端口并持续应答探测，MCP 改为经本机套接字与它通信，端口寿命不再跟随客户端。安装常驻服务属于持久性系统配置，需要用户本人同意后再做。

公开 SDK 2026.11 相对 2026.04 的协议变化：新增 `GetSessionTempoMode`、`QuitProTools`；`CreateSession` 新增 `input_output_settings_user_defined_name`；`RecordMode` 的旧别名 `RM_*` 编号与 `RMode_*` 对齐（本服务按名称发送，不受影响）；删除 `EMFType_Null`。

## 2026-11-25 · Pro Tools 26.11.1 / PTSL 2026.11 兼容核对

只做离线描述符对比和两次只读查询，没有发送任何写命令，也没有改动打开的工程。

- 用 `scripts/discover-ptsl.py --library` 离线读取 `Pro Tools 26.11.1.270` 安装包内的 `libPTSL.dylib`（不连接 Pro Tools），与 2026-10-18 从 26.4.1 提取的描述符对比：命令由 165 个增至 168 个，新增 `GetSessionTempoMode`（166）、`SetSessionTempoMode`（167）、`QuitProTools`（168）；原有命令 **ID 全部不变**，没有删除。`CreateSessionRequestBody` 新增可选字段 `input_output_settings_user_defined_name`；`RecordMode` 只修正了旧 `RM_*` 别名的编号，`RMode_*` 不变；新增枚举 `SessionTempoMode`、`TempoResolution`。
- 新命令归类：`GetSessionTempoMode` 只读；`SetSessionTempoMode` 需要 `session` 权限；`QuitProTools` 禁止调用。此前未归类的命令默认落到 `advanced` 权限，而四个客户端都开着 `advanced`，所以在本次修复之前，`QuitProTools` 可以经 `execute_command` 发出。
- 在线只读：`get_session_info` 返回宿主 PTSL `2026.11.0`，`is_host_ready: true`；`get_server_status` 显示 MCP 仍按 `PTSL_VERSION=2026.4.0` 请求，读取正常。默认版本暂不改为 2026.11：改动请求版本可能影响宿主对枚举的解释，需要先在测试工程上做写入回归。
- 离线：TypeScript 检查与 174 项测试通过（新增 2026.11 分类测试）。新命令仍是 `descriptor-only`，未做实机写入验证。
- 本机命令目录 `.local/ptsl-descriptor.json`（不进 git）仍是 26.4.1 的提取结果；更新它会改变正在使用的 MCP 的 `list_commands`/`describe_command` 输出，留待单独确认后再替换。

## 0.3.1 · 2026-10-19

本轮优化接入、诊断与教程，没有新增 Pro Tools 写入权限，也没有编辑生产工程。

- 本机完成 TypeScript 检查、172 项离线测试与构建。新增测试覆盖 CLI 环境覆盖、缺少构建文件、诊断脱敏/离线隔离、失败报告更新。
- 新进程 doctor 离线检查通过：服务版本 0.3.1，43 个工具，本机目录 165 条，诊断写权限为 0，`host_contacted: false`。
- 在线 doctor 正确报告 PTSL 端口不可连接，并跳过宿主和工程查询；这次没有完成新版本的实机 smoke。以下 44/24 实机结果仍属于 0.3.0 的历史验证，不作为本轮复测结果。
- 教程提供 GitHub Markdown 与本地离线 HTML 两个版本；不嵌入真实工程、素材或私有报告。浏览器检查覆盖桌面与 390px 手机宽度、无整页横向溢出和导航；16 个调用示例通过真实工具 schema 离线校验，20 个复制目标有效，复制按钮出现反馈，未独立验证系统剪贴板内容。

## 0.3.0 · 历史实机验证

记录日期：2026-10-18，版本 **0.3.0**。只记录观察结果，不包含真实工程、素材名称或路径。详细实机报告保存在忽略提交的 `.local/`，权限为 0600。

## 构建与接入

| 项目 | 结果 |
| --- | --- |
| 环境 | macOS，Pro Tools 26.4.1.179 / PTSL 2026.4.0 |
| 离线检查 | TypeScript 检查和 154 个测试通过 |
| 构建 / MCP stdio | 构建成功，新进程发现 43 个工具，只读 smoke 通过 |
| 本机命令目录 | 165 个原生命令的结构定义；27 个功能组映射全部 50 个只读查询与对应的独立写入/删除命令，非 165 项实机通过记录 |
| 当前聊天接入 | 已通过原生 MCP 读取宿主与工程；新版本 43 工具通过独立 SDK stdio 客户端验证，现有聊天进程可能仍保留旧工具清单 |

目录从本机已安装库提取描述符，不加载该库或激活 API。完整 SDK、本机生成目录、会话文件、媒体和含元数据的测试报告均不随源码发布。升级 Pro Tools 后应重新生成目录并复测。

## 只读实机结果

| 范围 | 观察结果 |
| --- | --- |
| 工程 / 轨道 | 48 kHz、24 fps；49 条轨道 |
| Clip List | 完整读取 3,194 条，包含未使用素材；跨 500 条分页验证通过 |
| 时间线 | 41 条导出音频轨道、1,583 个事件，含淡化事件；不等于独立源文件数量 |
| 标记 / 选区 | 10 个标记；读取时间线和编辑选区的精确采样位置 |
| 媒体、播放列表、输出 | 媒体文件信息、轨道播放列表、主输出分配、导出混音源列表和颜色表获 API 接受 |
| 时间换算 | 采样 0 转换到全部 8 种高层单位通过；返回规范格式并保留原始宿主正文 |
| 时间算术 | 原位置加 1 采样、0−0、0+1 通过；使用安全 JSON 整数，字符串参数被宿主拒绝 |
| 权限 / 输入 | 默认只读、虚构字段、内部 API 激活调用均在发送前拒绝 |

三个只读探测报告合并去重为 **44 个获得成功 API 响应的原生命令**。这不是 44 项独立语义正确性证明：通用结果始终保留 `verified: false`。基线探测为 30 个；扩展增加 11 个；数值兼容修复后增加 3 个时间算术命令。

全部 50 个明确只读策略命令已分类：

| 分类 | 数量 | 证据 |
| --- | --- | --- |
| API 接受 | 44 | 上述三组探测 |
| 私有 API 拒绝 | 3 | `GetPlaylistElements`、`GetTrackControlInfo`、`GetTrackControlBreakpoints` |
| 宿主不支持 | 1 | `GetDynamicProperties` 返回 UnsupportedCommand |
| 已完成任务编号过期 | 1 | `GetTaskStatus` 查询同连接刚返回的完成任务编号，返回 InvalidTask；不能据此推断失败或完成 |
| 缺少既有 batch handle | 1 | `GetBatchJobStatus` 未执行；未为了测试创建批处理 |

[Avid 官方说明私有 API 需要联系 Audio SDK 团队确认资格](https://duc.avid.com/showthread.php?p=2732847)。本项目未调用激活接口、猜测密钥或绕过该限制。未声称自动化控制点或插件参数已可使用。

私有证据文件：`live-smoke.json`、`capability-probe.json`、`capability-probe-extended.json`、`capability-probe-time-arithmetic.json`、`capability-probe-time-formats-retest.json`。旧失败记录保留。

## 受控写入与恢复

在用户已备份的当前工程内运行显式启用的验证脚本；没有保存、关闭工程、启动播放或录音，也没有导入或编辑生产音频。0.3.0 将原轨道测试改为调用新增专用工具，并增加选区验证。

| 实测命令 | 验证方法 |
| --- | --- |
| CreateNewTracks / RenameTargetTrack / DeleteTracks | 创建唯一名称空轨，按新 ID 改名并读回，最后删除且确认不存在 |
| SetTrackMuteState / SetTrackHiddenState / SetTrackInactiveState | 仅临时轨道执行 true→false，专用工具读回目标并检查其他轨道 |
| SetTrackSoloState / SetTrackSoloSafeState | 原工程无 Solo 时，仅空白临时轨道执行 true→false，并检查其他轨道 |
| SetTrackHeight / SetTrackTimebase / SetTrackColor | 仅临时轨道修改高度、samples→ticks→samples、颜色，再读取轨道字段 |
| ClearTrackMainOutputAssignments / SetTrackMainOutputAssignments | 仅临时轨道清空默认输出，读回，再恢复原输出 ID 并精确比较 |
| SelectTracksByName / SetTimelineSelection | 专用工具按 ID 选中临时轨道，选区起止各加 1 采样后恢复；保留独立播放起点与前后 roll 状态 |
| SetEditMode / SetEditTool | 切换一个不同值，读回后恢复原值 |
| SetMainCounterFormat / SetSubCounterFormat | 切换计数器单位，读回后恢复原值 |
| SetEditModeOptions | 仅切换 insertion_follows_playback，读回全部八个选项，再恢复原值 |
| SetSessionInterleavedState | 切换 interleaved 标志，读回后恢复；没有录制或转换媒体 |
| CreateMemoryLocation / EditMemoryLocation / ClearMemoryLocation | 创建唯一名称临时点标记，编辑备注，读回后删除 |

共 **24 种写命令**通过上述受控验证。0.3.0 新增的 `set_timeline_range` 独立保持播放起点与 roll 状态，现已通过精确采样选区往返验证。旧的时间码定位测试仍未在该选区基线上运行。

新增设置脚本通过专用工具逐项往返六组设置；结束后完整比较全部编辑器/工程/transport 模式设置、轨道、标记、采样 timeline/edit 选区，均与基线一致。播放及录音模式只用当前值验证幂等分支，确认 `mutation_sent:false`；没有发送 SetPlaybackMode/SetRecordMode，不计为实机写入验证。

各组测试比较完整轨道、标记列表，以及 **TLType_Samples 时间线选区和编辑选区**。结果均与各自基线完全一致，临时轨道和标记均已清除。未对工程未保存标志、撤销历史、所有隐藏 UI 状态或物理音频输出做完整恢复保证。测试自身可能留下撤销历史；没有使用 UndoAll 或清空历史。

轨道测试要求停止且未录音待命，且 Timeline/Edit Selection 已链接；不符合条件时不创建测试轨道。清理只允许本次唯一名称与新 ID 对应的空轨，拒绝删除获得片段或自动化的轨道。失败后也先读回身份与所有权，不自动重试原写入。

报告：`.local/track-verification.json`、`.local/editor-verification.json`、`.local/action-verification.json`、`.local/settings-verification.json`。本轮轨道/设置脚本遇到已知 pending、等待输入或未知结果会暂停后续清理写入，保留报告供检查，不将重试或进程重启作为恢复证明。

## 实测发现与修复

- 宿主分页 `total` 可能只是当前页条数。列表读取检测重复 ID 和冲突总数。无筛选时直接按宿主偏移读取；有筛选时按匹配行计数，有下一页就返回 `next_offset`。无法从当前读到的页确定总数时，`total` 为 `null`。需要全量快照的写入预检仍以 10,000 条为限。
- GetClipList 实际返回 `clip_list`，描述符列出 `clips`。专用查询兼容两者，冲突时失败；通用入口保留原文。
- 时间码百分之一帧不能表示每个采样点。标记工具现按精确采样快照恢复时间线，测试同时比较编辑选区。
- 时间算术的 int64 字段在此宿主要求 JSON 数字；校验接受安全整数或有界字符串，不做精度损失或自动转换。
- 原生 bars/beats、minutes/seconds 返回空格填充，feet/frames 含小数帧。规范化后 8 个单位全部通过，原始响应保留。
- SetTrackColor 的索引从 1 开始；清空单轨输出后查询返回 `[""]`。测试已按观测语义修正，两次早期断言失败后均完成临时轨清理并精确恢复基线，最终整套通过。
- EditMemoryLocation 即使只改备注也需要原始位置；专用工具发送完整当前快照。备注长度上限采用 999 字符。
- 进行中 / 等待用户的响应保留 task ID、状态、进度和正文，同进程阻塞后续写入。即使正文损坏，只要 header 明确仍在运行也保持阻塞。
- 轨道选择的 Unknown/缺失值不能解释为未选择。专用选择工具遇到未知值直接拒绝，避免将无法确认的取消选择报告为成功。

## 任务状态与并发边界

`get_task_status` 无需打开工程。只有同一 task ID 的正文状态 Completed 或 Failed 才释放已知挂起写入；缺失、过期、状态不明、坏终态或查询失败不会被当作完成。工具不自动轮询、重放或取消任务，也不把宿主完成等同于结果已验证。

纯 gRPC 超时或断连仍返回未知结果、不自动重试；没有有效任务编号时无法证明宿主是否继续执行，应先只读检查真实状态。它不形成全局事务锁。已知 pending 阻塞仅属于当前服务进程，重启或其他客户端不共享它；重启也不能证明宿主任务结束。用户界面操作同样不共享队列。

## 未验证范围

（这是 0.3.0 当时的范围。其中保存、录音、导入、剪辑、创建或切换工程、AudioSuite 等此后已有实机结果，以文件上方 2026-12 各节为准。）

生产素材剪辑、导入、冻结、渲染、保存、录音、实际播放、创建或切换工程、信号路径创建/删除、其他帧率、drop-frame、音频 pull、MIDI 位置、插件界面、AudioSuite、RX Connect 和任意 GUI 控制尚未实机验证或尚未实现。目录可调用不等于这些功能已经可用。

物理监听、音质、Clip Gain、发送、完整 Atmos 对象路由、导出成品及交付均无本次证据。轨道状态比对和路由 ID 读回不能替代这些验证。

154 个离线测试覆盖协议/任务错误、注册超时、不重试、严格结构及数值校验、策略权限、会话身份、分页、八种时间表示、轨道读回及连带变化、样本精度恢复、标记字段、播放/录音隔离与时间线解析。新增覆盖包括轨道结构/输出、16 设置组、按 ID 解析的唯一名称片段改名、精确选区编辑、Spot 参数、165 命令关系，以及专用工具与通用命令之间共享的身份/挂起任务保护。片段编辑与导出结果仍需后续受控实机验证。

客户端连接旧进程时仍可能看见旧版本，需以工具发现与版本查询确认实际加载结果。
