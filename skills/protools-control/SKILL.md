---
name: protools-control
description: "通过 protools-mcp-control（工具前缀 protools_mcp_control / protools-mcp-control）操控本机 Pro Tools：读工程、整理轨道与路由、精确选区与剪辑、标记、导入导出、并轨、EDL 对版、交付质检。写明 Pro Tools 自身的操作逻辑、每个工具的用法和可直接照抄的参数、只能走界面的操作与已知的坑。用户要你查看、整理、剪辑、导入、导出或检查 Pro Tools 工程（session、轨道、片段、总线、文件夹、杜比全景声、响度）时使用；不用于开发这个 MCP 的源码，也不用于不碰工程的混音理论问答。"
---

# Pro Tools 控制

你在别人正在干活的工程里动手。这份 Skill 讲两件事：Pro Tools 自己是怎么运转的，以及这套 MCP 工具要怎么用才不出事。两样都不清楚的时候不要写入。

没用过 Pro Tools、或者拿不准某个词（编辑选区、路由文件夹、片段列表、编组……）是什么意思，先读 [Pro Tools 的逻辑](references/protools-logic.md)。那里面的概念不搞清楚，后面的工具调用会一个接一个地错。

## 先在脑子里放好这几件事

- **工程是一个 `.ptx` 加一堆音频文件。** 你的改动都在内存里，Save 之后才落盘。撤销历史是你和用户共用的。
- **磁盘上的工程文件是上次保存的样子。** `inspect_session_file`、`compare_session_files`、`read_transcripts`、`read_waveform_cache` 读的都是文件，不反映没保存的改动；工程正开着时，现状以 `get_*` 工具为准。
- **片段列表不是时间线。** 片段列表（Clip List）是素材库，包含没用上的片段；时间线上摆了什么，要用 `get_timeline_clips` 看。
- **有两个选区。** 时间线选区决定从哪儿播放；编辑选区 = 一段时间 + 若干条轨道，剪切、粘贴、淡变只作用在编辑选区上。界面上高亮的轨道不等于编辑选区里的轨道。
- **位置用 samples，从工程起点算起。** 工程起始时间码是 `01:00:00:00` 时，sample `0` 就是 `01:00:00:00`。时间码只是标签，会舍入；精确操作一律用 samples。
- **ID 会过期。** 轨道 ID、片段 ID、信号路径 ID 都是这一刻读到的，隔了别的操作就重新读，不要用上一轮对话里的。
- **轨道名必须唯一。** 多个工具底层按名字定位，遇到重名会直接拒绝。
- **你听不到声音。** 你能核对的是数据：位置、名字、分配、文件、响度读数。好不好听永远交给用户。

## 每个任务都按这个顺序走

1. **现场操作先用 `get_session_info`。** 一次调用同时给出工程路径、采样率、帧率、起始时间、走带状态、当前选区、已选轨道、轨道数、标记数、已启用的权限，不用再分别去查。返回 `session: null` 表示没有打开的工程；若任务需要在已打开的工程里动手，就停止并说明。后面所有写操作的 `expected_session_path` 都用这里返回的 `session.path`，原样照抄；工程换了以后重新调一次。单纯检查 EDL 或交付文件不用这一步。
2. **只读，把目标找准。** 列表工具的行很大，一律带 `fields`（如 `["id","name","type"]`），用 `query` 过滤，用 `next_offset` 翻页。
3. **按交代的范围直接做。** 用户已经把具体动作交代清楚（“把 A 改名成 B”）就直接执行，完成后汇报。范围是你自己推断出来的（“整理一下”“修一修”）时，先把要改什么、改成什么列成清单，再动手；不要替用户扩大范围。
4. **执行一次。** 确认走带已停止、没有录音待命。带上 `expected_session_path`。一次只做一件事。
5. **读回。** 看返回里的 `verified` 和 `verification_scope`，再用对应的 get 工具核对你真正关心的结果。
6. **汇报。** 改了什么、读回了什么、哪些只是“主机接受了”、哪些没法验证、有没有保存。

## 安全档位

用户可以决定这套工具管多严。`get_session_info` 的 `security.level` 是当前档位，`security.guidance` 是这一档下你该怎么做；**它和下面的规矩冲突时，以它为准。**

| 档位 | 服务端 | 你该怎么做 |
| --- | --- | --- |
| `READONLY` | 所有写操作都拒绝 | 只读。要写就告诉用户先切档位 |
| `GUARDED`（默认） | 全部检查都开；写操作必须带工程路径，失败不重试 | 按这份 Skill 原样执行 |
| `RELAXED` | 工程路径可以不带，服务自己补；界面动作在发出前被拒（失焦、用户动了鼠标、菜单没收起）时自动重试 3 次 | 用户交代范围内的事不再逐项确认，不自己另存备份（服务会留写前快照，见下）；读回不符或某一步被拒时不整体停工：重新读一次现状，能安全重做就重做，做不了就跳过继续，最后一并列出没解决的 |
| `FULL` | 再加上：走带在播或待录时也能写；上一条写入结果未知不再挡后面的写入；被策略禁止的命令（退出 Pro Tools、批处理、要 Private API 的命令）交给主机裁决；界面重试 8 次 | 完全由你决定：不确认、不自己备份（写前快照照样有）、不因对不上而停，可以保存、关闭、切换工程。做完汇报做了什么、哪些没法核实 |

- 用户说“/security FULL”“安全档位调到 RELAXED”“别老问我了，全放开”之类，调 `set_security_level`（不带 `level` 只读当前档位）。选择会保存，本机所有客户端共用。
- **只有用户开口才改档位。** 被拒绝了不要自己调高档位绕过去；可以告诉用户哪一档能放行。
- 任何档位都不变的：写入结果未知（超时、断连）时先查清现状；只有用户能处理的弹窗等用户；`RELAXED` 下不删、不覆盖用户没点名的东西；界面桥自己的检查（选区、控件能否认出）只会重试，不会跳过；连接注册和 API 激活不经工具。
- 写前快照：只要档位允许写，服务在写入每个已存盘版本之前把磁盘上的 `.ptx` 复制一份（返回 `warnings` 里的 `PRE_WRITE_SNAPSHOT` 给出路径；`get_session_info` 的 `security.pre_write_snapshots` 给目录和最近一份）。它只有上次保存时的内容，没保存的改动不在里面；出现 `PRE_WRITE_SNAPSHOT_FAILED` 时在汇报里说明这次没留副本。用户要求的版本（`save_as`）照旧要做，快照不替代它。
- 你听不到声音这件事不随档位改变：汇报里照样分清“核对过”和“主机接受了”。

## 不能破的规矩

下面是 `GUARDED` 档位的规矩；`RELAXED` 和 `FULL` 放开了哪些，见上一节。

- **写操作失败不重试。** 超时、`deadline exceeded`、断连都表示结果未知：改动可能已经发生。先只读查清现状，再决定下一步。同样的写调用原样重发，是这套工具里最危险的动作。
- **不改变用户要求的结构。** 没让你合并就不合并，没让你拆就不拆，没点名的轨道不改名、不删、不挪。多声道文件导入后拆成一轨一声道，就保持那样。
- **用户调好的东西先记原值再改。** 已有的插件参数、发送电平、推子、声像、返回轨的设置，都是用户的混音决定。改之前先把原值读出来并记下；用户只说了“加点混响”这类效果，不等于同意覆盖已有的混响设置：现有返回轨是别的用途（长混响、特殊空间）时，另建一条，不动原来的。改了的东西在汇报里写“原值 → 新值”，方便用户改回去。
- **不擅自保存、关闭、切换工程。** 用户说了“做完保存”才保存；保存了要在汇报里写明。`session_command open` 默认不保存当前工程就关掉它。
- **走带在播、或录音待命时不写。** 工具会拒绝，不要想办法绕。
- **走界面时说明会切前台。** 旧 `ui_invoke` / `ui_adjust` 或手工界面流程由客户端先建 `/tmp/cw-pt-ui.lock`、做完再移除；五个 `ui_*_experimental` 自己持锁，调用前不要预取该锁。界面操作可能激活 Pro Tools 或打开窗口，要在汇报里写明；`acknowledge_foreground_control` 可省略，传入时须为 `true`，它不替代用户交代的范围。
- **I/O 设置窗口里不按 Esc。** Esc 等于取消，整个窗口里的改动全丢。界面卡住也不按。
- **权限不够就停。** 报 `Permission denied` 时告诉用户缺哪一类权限（`READONLY` 档位下所有写都会这样报），不要改配置文件给自己开权限，不要自己调高安全档位，不要碰 API 激活。需要 Avid Private API 的 PTSL 命令（播放列表元素、自动化断点读写、scrub、菜单回调）普通 Pro Tools 不开放，服务直接拦截，不要想办法绕。
- **遇到弹窗就停。** 缺失文件、PACE 授权、“储存工程为”这类对话框由用户处理，处理完你再调 `get_session_info`。

## 想做的事对应哪个工具

| 想做的事 | 工具 | 一定要知道的 |
| --- | --- | --- |
| 工程概况、体检 | `get_session_info` → `get_session_report` | `section`: `summary` / `tracks` / `plugins` / `files` / `clip_sources` |
| 列轨道、查状态 | `get_track_list` | `fields` 可直接写 `is_muted`、`is_hidden`、`is_inactive`、`is_open` |
| 时间线上有什么 | `get_timeline_clips` | 只含音频轨；判断静音看 `muted`，不看本地化的 `state` |
| 素材库里有什么 | `get_clip_list` | 包含未使用的片段，不代表在时间线上 |
| 改轨道名 | `rename_track` | 拒绝重名 |
| 读轨道的备选播放列表 | `get_track_playlists` | `track_id` / `track_name` 二选一；优先用刚读到的唯一 `track_id` |
| 读播放列表里的片段 | `get_timeline_clips` | 只读当前目标播放列表在时间线上的摆放；读播放列表元素的 PTSL 命令要 Avid Private API，普通 Pro Tools 不开放 |
| 建轨、删轨 | `create_tracks` / `delete_tracks` | 新轨默认建在末尾；可用 `insertion_point_position` 显式定位新轨，写后核对位置；输出仍由 Pro Tools 选择 |
| 轨道高度、颜色、时基 | `set_track_properties` | 一次只改一项；`color_index` 从 1 开始 |
| 静音、独奏、隐藏、未激活、展开文件夹 | `set_track_state` | 编组启用时静音/独奏会连带整组，服务会先查编组并拒绝；见 [界面与限制](references/ui-and-limits.md#编组) |
| 写音量自动化 | `hui_write_fader_ramp` | 轨道先设 Touch / Latch 并开始播放；实时推推子写入，结果要看音量线核对 |
| 建信号路径（实验） | `create_signal_path_experimental` | 需 `routing`；`acknowledge_host_limitations` 可省略，传入时须为 `true`；26.11 的 Bus 曾不实现，外部 Atmos 需单独流程 |
| 片段增益（实验） | `ui_clip_gain_experimental` | 精确片段身份与样本范围，`editing`；包络插入/更新须可辨识控件、标尺和命中位置 |
| 发送与静态电平（实验） | `ui_send_experimental` | `routing`；源轨必须已经是唯一选中轨，编辑窗口要显示发送栏。分配总线/输出、新建辅助轨、读写电平已在 26.11.2 实机跑通 |
| 插入与插件参数（实验） | `ui_plugin_experimental` | `mix`；源轨必须已经是唯一选中轨。插入、移除、打开窗口、读写参数已在 26.11.2 实机跑通；参数是滑块原始值，不是物理单位 |
| 移动或重排已有轨道（实验） | `ui_track_structure_experimental` | `tracks` 与 `navigation`，路由分配另需 `routing`；无法证明多轨拖动时拒绝 |
| 外部 Renderer Object（实验） | `ui_atmos_object_experimental` | `routing` 与 `navigation`；`acknowledge_track_is_not_lfe:true` 是核实轨道非 LFE 的事实性输入。对象已在 I/O ▸ 渲染器页建好并映射时用 `assign_object`（26.11.2 实机跑通）；还要新建对象和映射时用 `create_map_and_assign`（未实机验证） |
| 查主输出、查总线使用 | `get_track_outputs`（多条用 `track_ids`）/ `get_signal_paths` | 输出是 ID，不是名字；两者只能并排对照 |
| 改主输出 | `set_track_outputs` / `clear_track_outputs` | 未激活的轨要 `activate_temporarily:true`；建不了总线 |
| 选轨道 | `select_tracks` | `mode`: `replace` / `add` / `subtract` |
| 设选区 | `set_timeline_selection`（`start_sample`/`end_sample`）| 时间码形式会把播放起点一起挪走，精确活用 samples |
| 剪辑：剪切/复制/粘贴/清除/修剪/重复/合并/淡变 | `get_edit_selection` → `edit_timeline` | `expected_selection` 必须和刚读到的一模一样 |
| 把片段放到轨道上 | `spot_clips` | 放完用 `get_timeline_clips` 核对 |
| 片段改名 | `rename_clip` | 不改源文件名 |
| 标记 | `get_markers` / `create_marker` / `edit_marker` / `delete_marker` | 位置用时间码；只支持主标尺上的点标记 |
| 播放、停止 | `play` / `stop` | 不会录音 |
| 编辑模式、工具、计数器、链接选项 | `get_editor_settings` / `set_editor_settings` | 值用 getter 返回的原生枚举 |
| 工程格式、起始时间码、帧率 | `get_session_settings` / `set_session_settings` | 改起始时间会挪动工程内容；没有改采样率的接口 |
| 循环播放、录音模式 | `get_transport_modes` / `set_transport_modes` | 只改模式，不启动走带 |
| 保存、另存、打开、关闭、新建工程 | `session_command` | 参数见 [配方](references/recipes.md#工程文件) |
| 导入音频/视频/别的工程的轨道，导出混音，并轨，导出 AAF | `media_command` | 参数见 [配方](references/recipes.md#导入)；导出默认最长等 1 小时 |
| 撤销、重做 | `history_command` | 会撤掉用户自己做的操作，先说清楚再用 |
| 时间单位换算 | `convert_time` | 不移动选区 |
| 菜单命令、窗口、自动化模式、AudioSuite、RX | `ui_get_state` → `ui_invoke` | 命令表是固定的，见 [界面与限制](references/ui-and-limits.md) |
| 微调推子、声像、片段增益、缩放 | `ui_adjust` | 相对步进，-10..10 |
| 响度、true peak、静音、文件格式 | `qc_audio_files` | 不需要 Pro Tools；需要 ffmpeg |
| 两版 EDL 对比 | `parse_edl` / `compare_edl` | 只出清单，不动工程 |
| 交付文件夹清点 | `delivery_manifest` | 文件名规则、缺失、多余、校验和 |
| 我上次看过之后工程变了什么 | `get_session_changes` | 第一次调用只记基线；默认比走带、选区、轨道、标记、片段列表，加 `sections:["timeline"]` 才比时间线摆放 |
| 不开 Pro Tools 读一个工程文件 | `inspect_session_file` | 读的是**上次保存**的 `.ptx`，不含未保存的改动；`section`: `summary` / `tracks` / `placements` / `clips` / `media` / `markers` / `io` |
| 两个工程文件（或备份）差在哪 | `list_session_backups` → `compare_session_files` | 轨道按 ID 配对，能分清改名和增删；不比自动化、插件参数、片段增益 |
| 哪句台词在哪个素材的什么位置 | `read_transcripts` | 读工程文件夹里的 `AnalysisData.ptadb`；位置是**素材文件内**的 samples，不是时间线位置 |
| 素材哪里有声音、峰值多大 | `read_waveform_cache` | 读工程文件夹里的 `WaveCache.wfm`；是画波形用的峰值缓存，不是音频本身 |
| 切换或查看安全档位 | `set_security_level` | 只在用户要求时调；不带 `level` 是只读 |
| 上面都没有 | `get_capabilities` → `describe_command` → `execute_command` | 不得用通用入口绕过专用实验工具、宿主拒绝或安全阻断 |

每个工具的参数、权限和返回字段见 [工具说明](references/tools.md)。**第一次用某个写工具前，先读它在那份文件里的条目**，不要去翻服务器源码，也不要靠试错猜参数。

## 仍须特别注意的边界

| 事情 | 怎么办 |
| --- | --- |
| 把已有轨道移进文件夹、移出文件夹、给已有轨道排序 | `ui_track_structure_experimental`：`move_to_new_folder`、`move_to_folder`、`move_to_top_level` 已实机跑通（26.11.2 中文界面，后两者走轨道右键菜单，可一次移多条）；轨道在折叠的文件夹里时先用 `set_track_state` 的 `open` 展开。`reorder` 做不到，发送前以 `reorder_unavailable` 拒绝：请用户在轨道列表里手动拖 |
| 新建轨道并指定位置 | `create_tracks` 支持 `TIPoint_Before` / `After` / `First` / `Last`；四种位置在 26.11.2 上都实机建过并读回一致（根层级的音频轨和基础文件夹）；锚点在文件夹里的 `Before` 没单独测 |
| 建总线、建发送、调发送电平 | 原生建总线（`create_signal_path_experimental`）在 26.11 返回未实现；用 `ui_send_experimental` 的 `new_aux` 一步建辅助轨、总线和发送。发送电平按 0.1 dB 原始格逼近，不在格上的值会落到最近一格并报不符 |
| 杜比全景声完整 Object / Bed 路由 | 轨道接已有对象用 `assign_object`（已实测）；新建对象与映射的 `create_map_and_assign` 未实机验证。都不修改外部 Renderer 自身的输入表，也不证明实际音频通断 |
| 挂插件、调插件参数 | `ui_plugin_experimental` 只处理准确轨/槽和可辨识的参数控件；参数值是插件界面滑块的原始步进值，换算成 dB/Hz 做不到；`get_session_report` 仍可读插件名称 |
| 读轨道自动化曲线 | 做不到：读断点的 PTSL 命令要 Avid Private API，普通 Pro Tools 不开放；`hui_get_state` 只能读当前推子位置，不是按时间的曲线 |
| 写轨道自动化曲线 | 只有 `hui_write_fader_ramp` 实时写音量（Touch / Latch + 播放）；写断点的 PTSL 命令要 Avid Private API，已不提供 |
| 读片段增益绝对数值 | `ui_clip_gain_experimental` 在 26.11.2 上定位不到片段（辅助功能树里没有时间线片段），会报 `unsupported_ui_structure`；`ui_adjust` 仍只是相对步进 |
| 退出 Pro Tools | 被禁止 |

完整步骤和踩过的坑见 [界面与限制](references/ui-and-limits.md)。

## 最常见的错

这些都是真实会话里发生过的。

1. **素材夹里有多个版本，挑了一个就导。** 先把候选文件（声道数、位深、采样率）列给用户选。
2. **导入后顺手把单声道轨合成多声道轨。** 用户没要求。
3. **粘贴或淡变前没读编辑选区。** 设完选区一定 `get_edit_selection`，把它返回的 `in_sample`、`out_sample`、`track_ids` 原样作为 `expected_selection`。
4. **对着收起的文件夹里的轨道剪辑。** Pro Tools 会接受但什么都不改。工具会拒绝并告诉你要展开哪个文件夹，用 `set_track_state state:"open"` 展开。
5. **没看编辑模式就剪。** Shuffle 模式下剪切、清除、粘贴会让后面的片段整体挪位。剪辑前用 `get_editor_settings` 看 `edit_mode`：Slip 和 Grid 可以直接做，是 Shuffle 就停下来告诉用户。
6. **编组开着就给单轨静音。** 整组一起静音，而且没法逐轨恢复。
7. **跨工程复制粘贴。** 关工程会清空剪贴板。跨工程搬东西用 `media_command import_data`。
8. **导出超时后又发一遍。** Pro Tools 很可能还在导。看目标文件夹和进度窗口。
9. **`session_command open` 超时后又发一遍。** 调 `get_session_info`，它会在 `pending_open` 里告诉你结果。
10. **在循环片段的整段上套淡变。** 每个接缝都会被加上淡出加淡入，听得出凹陷。只在头尾各选一小段做。
11. **把 `verified:true` 当成“做对了”。** 它只表示工具定义的那项读回一致，范围写在 `verification_scope` 里。
12. **为了找参数去翻源码、搜网页。** 常用操作的参数在 [配方](references/recipes.md) 里；没有的用 `describe_command`。
13. **“加点混响”就把现有混响的参数改了。** 有一次把用户 2.5 秒的对白混响直接改成 0.5 秒、湿声从 22.5% 改到 100%，汇报里只写了新值。改之前先报原值；或者另建一条，不动原来的。
14. **实验界面流程不可辨识时不要硬磕。** 发送电平、插件参数等实验入口须有精确轨/槽和控件证据；结构不支持就停并列清剩余事项，不猜坐标、不重放。

## 参考文件

- [Pro Tools 的逻辑](references/protools-logic.md)：工程、轨道、信号、片段、选区、编辑模式、时间、编组、自动化，以及中英文术语对照。不熟 Pro Tools 时先读。
- [工具说明](references/tools.md)：77 个工具，逐项说明参数、权限和返回值。
- [配方](references/recipes.md)：整套调用顺序和可以直接抄的参数。
- [界面与限制](references/ui-and-limits.md)：`ui_*`、`hui_*`、当前需界面处理或后续验证的能力、主机限制。
- [报错对照](references/errors.md)：看到报错先查这里。
- [后期工程惯例](references/post-conventions.md)：用户让你“整理工程”“按标准来”时读。

## 汇报

写给做声音的人看，用他们的词，不念工具名。分开说：

- 改了什么（轨道名、数量、位置用时间码）。
- 核对了什么，怎么核对的。
- 哪些只是主机接受、结果没法由你确认（尤其是任何和声音有关的）。
- 工程有没有保存。没保存要明说。
- 中途停下来的地方和原因，需要用户在 Pro Tools 里处理的事。
