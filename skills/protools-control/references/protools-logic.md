# Pro Tools 的逻辑

给没在 Pro Tools 里干过活的智能体看。每一节先讲 Pro Tools 自己是怎么回事，再讲它在这套 MCP 里对应什么、会在哪里绊倒你。

## 目录

1. [工程和文件](#工程和文件)
2. [轨道](#轨道)
3. [信号怎么走](#信号怎么走)
4. [片段、播放列表、片段列表](#片段播放列表片段列表)
5. [两个选区](#两个选区)
6. [编辑模式和编辑选项](#编辑模式和编辑选项)
7. [编辑动作的含义](#编辑动作的含义)
8. [时间](#时间)
9. [走带](#走带)
10. [标记](#标记)
11. [编组](#编组)
12. [自动化](#自动化)
13. [术语对照](#术语对照)

## 工程和文件

一个工程（session）是一个文件夹：

```text
MyFilm/
  MyFilm.ptx              工程文件：轨道、片段位置、路由、自动化，全在这里
  Audio Files/            录进来或复制进来的音频
  Bounced Files/          并轨导出的默认位置
  Session File Backups/   Pro Tools 定时自动存的备份 .ptx
  Rendered Files/  Clip Groups/  Video Files/  WaveCache.wfm
```

- `.ptx` 只记“哪个文件的哪一段放在哪条轨的哪个位置”，不含音频本身。音频可以在工程文件夹外面（链接），移走就变离线（offline）。
- **编辑是非破坏性的。** 剪、移、淡变都不改源文件。会写出新文件的只有：录音、合并片段（Consolidate）、AudioSuite 渲染、并轨导出、冻结/提交。
- **改动在内存里，Save 才落盘。** Save As 之后你工作的就是新文件；Save Copy In 不切换。
- 从 `Session File Backups` 里打开的备份，名字会带“.恢复”（英文界面 `.recovered`），再存会弹“储存工程为”。
- 同一时间 Pro Tools 只开一个工程。打开另一个会先关掉当前的。

在 MCP 里：

- `get_session_info` 返回的 `session.path` 就是这个 `.ptx` 的绝对路径，是所有写操作的身份凭证。
- `session_command` 管保存、另存、打开、关闭、新建。`open` 默认**不保存**就关掉当前工程，要保存得显式 `save_current:true`。
- 没有任何专用工具会自动保存。你不调 `session_command save`，工程就一直是未保存状态，用户关掉 Pro Tools 时会被问要不要存。

## 轨道

| 类型 | 原生枚举 | 是什么 |
| --- | --- | --- |
| 音频轨 | `TType_Audio` | 放音频片段，有输入、输出、插入、发送 |
| 辅助输入 | `TType_Aux` | 不放片段，只让信号经过：混响返回、子编组总线 |
| 主推子 | `TType_Master` | 控制某个输出或总线的总电平，没有输入选择 |
| VCA | `TType_Vca` | 不过音频，只远程控制一组轨道的推子 |
| 基础文件夹 | `TType_BasicFolder` | 纯收纳，不过音频，没有输出 |
| 路由文件夹 | `TType_RoutingFolder` | 收纳 + 一条辅助输入：成员的信号可以汇到它身上 |
| MIDI / 乐器 | `TType_Midi` / `TType_Instrument` | 后期里少见 |
| 视频 | `TType_Video` | 画面参考 |

声道格式（`TFormat_Mono`、`TFormat_Stereo`、`TFormat_5_1`、`TFormat_7_1_2` …）在建轨时定死，之后不能改。一条 7.1.2 轨是一条轨，不是十条。

轨道的几种“关掉”要分清：

| 状态 | 效果 | `set_track_state` 的 `state` |
| --- | --- | --- |
| 静音 Mute | 不出声，仍占用处理资源 | `mute` |
| 未激活 Inactive | 整条轨停用，插件不加载，名字变斜体 | `inactive` |
| 隐藏 Hide | 只是看不见，照常出声 | `hidden` |
| 冻结 Freeze | 渲染成临时文件省资源，会写文件 | `frozen` |
| 文件夹收起 | 成员看不见，照常出声；**对成员的编辑不生效** | `open`（`enabled:false` 是收起）|

时基（timebase）：音频轨默认按 samples（`TTimebase_Samples`），位置固定在绝对时间上；按 ticks 的轨会跟着速度变。影视后期里音频轨应该都是 samples。

在 MCP 里：

- `get_track_list` 一行的字段：`id`、`name`、`type`、`format`、`timebase`、`index`、`color`、`height`、`parent_folder_id`、`parent_folder_name`、`track_attributes{…}`。
- `track_attributes` 里 `is_muted`、`is_soloed`、`is_open`、`is_frozen`、`contains_clips` 是布尔值；`is_hidden`、`is_inactive`、`is_selected`、`has_edit_selection`、`is_input_monitoring_on` 是枚举：`TAState_None` 表示否，`TAState_SetExplicitly` 表示本轨自己被设置，`TAState_SetImplicitly` 表示被上级文件夹或编组带着。
- `parent_folder_id` 是上一级文件夹的轨道 ID，据此可以还原整棵文件夹树。
- `create_tracks` 默认在末尾建轨，也可用 `insertion_point_position` 把**新轨**放在列表开头/末尾或锚点前/后。显式位置会读回核对；2026-11 的历史原生验证只覆盖 `After`，新封装及其他位置尚未实机验证。移动/排序已有轨道与新轨插入不同，目前无已交付工具。

## 信号怎么走

```text
片段 → 片段增益 → 插入(插件) → 推子/声像 → 主输出 ─┬→ 物理输出（去监听/去渲染器）
                        └→ 发送 → 总线 → 辅助输入   └→ 内部总线 → 另一条辅助/路由文件夹 → …
```

- **输出（Output）** 通向声卡或渲染器；**总线（Bus）** 是工程内部的通道，用来把多条轨汇到一条辅助输入或路由文件夹上。这些“路径”在 设置 → I/O 里定义。
- 一条轨可以有多个主输出。主输出是空的话这条轨没声音。
- **路由文件夹**的成员要把输出指到这个文件夹的输入总线上，信号才会经过文件夹。界面的“移动至新文件夹...”勾上“将轨道分配至新文件夹”会自动做这件事；用工具在文件夹里新建的轨不会自动接。
- **发送（Send）** 是并联的一路，可以取推子前或推子后的信号，典型用途是送混响。
- 文件夹套文件夹、总线喂总线，最后汇到分轨总线（DX/MX/FX）再到总输出。回路（A 的输出进 B，B 的输出又进 A）会啸叫。

在 MCP 里：

- 主输出能读能改：`get_track_outputs`、`set_track_outputs`、`clear_track_outputs`。它们用的是 **信号路径 ID**（形如 `0x3000006e`），不是名字。
- 名字来自另一个地方：`get_signal_paths` 的 `names`（按 `bus`/`output`/`physical_out`/`renderer` 分类）。**PTSL 不提供名字和 ID 的对应关系。** 要知道某个 ID 是哪条总线，看 `in_use`：它列出每个 ID 被哪些轨道用着，再对照你知道的“这条轨输出到 DX 总线”来推断。`likely_folder_input` 是工具替你做的同类推断。
- 想把轨道接到某条总线：找一条已经接在那条总线上的轨，读它的 `signalpath_ids`，把这个 ID 设给目标轨。没有任何轨在用的总线拿不到 ID。
- PTSL 不提供输入、发送、插入和推子/声像的完整参数设置；`get_session_report section:"tracks"` 可读插入的插件名称。`ui_send_experimental` 与 `ui_plugin_experimental` 提供实验性的发送电平及插件参数入口，依赖用户同意前台控制和准确可辨识的轨/槽与控件，尚未实机验证；结构不支持时拒绝，部分送达或超时结果未知，不要重放。历史宿主限制见 [界面与限制](ui-and-limits.md#当前未交付的能力)。

## 片段、播放列表、片段列表

```text
音频文件 ──被引用──▶ 片段（文件里的一段：起点、终点、同步点）──被摆放──▶ 轨道的播放列表（时间线）
                        └────────── 全部登记在 ──────────▶ 片段列表（Clip List）
```

- **片段（Clip）** 是对音频文件某一段的引用。剪一刀得到两个片段，源文件不变。同一个片段可以在时间线上出现很多次。
- **片段列表（Clip List）** 是工程的素材库：导入过、录过、剪出来过的片段都在，包括现在没用在时间线上的。
- **播放列表（Playlist）** 是一条轨上的片段排列。一条轨可以有多个备选播放列表，同一时间只有一个在用。
- **淡变（Fade）** 是片段边界上的独立对象：淡入、淡出、两个片段之间的交叉淡变。交叉淡变需要两边片段在边界外还有余量（handle）。
- **片段增益（Clip Gain）** 跟着片段走，在插件之前；**音量自动化**跟着轨道的时间走，在插件之后。
- **时间戳**：广播 WAV 文件里带原始时间码（original timestamp），可以据此把片段放回拍摄时的位置。

在 MCP 里：

- `get_clip_list` 读片段列表。字段：`clip_id`、`clip_full_name`、`clip_root_name`、`clip_type`、`is_online`、`file_id`、`start_point`、`end_point`、`original_timestamp_point`。这里的 ID 是**素材** ID。
- `get_timeline_clips` 读时间线。字段：`track_name`、`track_id`、`channel`、`name`、`start_sample`、`end_sample`、`duration_samples`、`start_timecode`、`end_timecode`、`kind`（`clip` 或淡变）、`muted`、`timestamp_sample`。多声道轨每个声道一行。时间线上的每次摆放没有自己的 ID。
- 这两个列表的数量对不上是正常的：一个是素材，一个是摆放。
- 备选播放列表元数据用 `get_track_playlists` 读取；原生 `GetTrackPlaylists` 在 26.11.1 曾实机读取。播放列表元素用 `get_playlist_elements` 读取，但依赖 Avid Private API entitlement；`GetPlaylistElements` 在 26.11.1 曾被精确拒绝，拒绝时不要改走通用命令。
- `rename_clip` 改的是片段名，不改磁盘上的文件名。

## 两个选区

这是最容易错的地方。

- **时间线选区（Timeline Selection）**：标尺上的一段时间。决定播放从哪儿开始、到哪儿结束，也决定并轨导出的范围。
- **编辑选区（Edit Selection）**：轨道区域里的一个矩形，等于一段时间加若干条轨道。所有编辑命令作用在它上面。长度为零的编辑选区就是一个插入点（光标）。

两个编辑选项决定它们之间的关系（都在 `get_editor_settings` 的 `edit_mode_options` 里）：

| 选项 | 开着时 | 关着时 |
| --- | --- | --- |
| `link_timeline_and_edit_selection` | 两个选区的时间范围永远相同 | 各管各的 |
| `link_track_and_edit_selection` | 选中轨道（轨道名高亮）就把它加进编辑选区 | 选轨道不影响编辑选区在哪些轨上 |

“选中的轨道”和“编辑选区里的轨道”是两回事。轨道名高亮只说明它被选中了。

在 MCP 里，标准做法是三步：

1. `select_tracks` 选好轨道。
2. `set_timeline_selection`（`start_sample`/`end_sample`）设时间范围。
3. `get_edit_selection` 读出**实际的**编辑选区：`in_sample`、`out_sample`、`track_ids`。

第 3 步读到的才是 Pro Tools 真正会动的范围。`track_ids` 是编辑选区里的轨，`selected_track_ids` 是被选中的轨，两者不一样时以 `track_ids` 为准。如果 `track_ids` 不是你要的轨，多半是上面两个链接选项里有一个关着：读 `get_editor_settings`，把情况告诉用户，由用户决定要不要改这个选项，不要自己悄悄改。

没有“直接设置编辑选区”的命令，只能通过时间线选区加链接、加选轨道间接得到。

## 编辑模式和编辑选项

编辑模式决定片段被移动、删除时周围的东西怎么反应。

| 模式 | `edit_mode` | 行为 |
| --- | --- | --- |
| Slip | `EMode_Slip` | 想放哪儿放哪儿，别的片段不动。用工具剪辑没问题 |
| Grid | `EMode_GridAbsolute` / `EMode_GridRelative` | 鼠标操作吸附到网格，别的片段不动。按 samples 给选区的工具剪辑在这个模式下同样正常，不用为此切模式 |
| Shuffle | `EMode_Shuffle` | 波纹式：删掉一段，后面的片段全部往前补；插入一段，后面的全部往后推。**会让整条轨后面的内容失去同步** |
| Spot | `EMode_Spot` | 每次移动都弹对话框问位置。弹窗会卡住后续操作 |

剪辑前读 `get_editor_settings setting:"edit_mode"`。Slip 和 Grid 直接做。是 Shuffle 就停下来告诉用户：在这个模式下剪切、清除、粘贴会挪动后面所有片段。得到同意后可以 `set_editor_settings` 切到 `EMode_Slip`，做完切回原来的模式。Spot 模式下没有实测过工具剪辑，同样先问。

会改变编辑结果的选项（`edit_mode_options`）：

- `layered_editing` 分层编辑：粘贴或移动片段盖住别的片段时，被盖住的片段保留在“下面”。开着时，粘贴内容里空着的地方会露出原来的片段。要干净替换用 `edit_timeline` 的 `clear_first:true`。
- `automation_follows_edit`：剪切、移动片段时自动化跟不跟着走。
- `insertion_follows_playback`：停止播放后光标停在停的地方还是回到起点。
- `tab_to_transients`、`markers_follow_edit`、`mirrored_midi_editing`：按字面意思。

`set_editor_settings` 改 `edit_mode_options` 时一次只传一个布尔项，例如 `{"layered_editing": false}`，其余选项工具会保留。

## 编辑动作的含义

`edit_timeline` 的 `action`，都作用在当前编辑选区上：

| action | 做什么 | 留意 |
| --- | --- | --- |
| `copy` | 把选区内容放进剪贴板 | 剪贴板不跨工程 |
| `cut` | 复制并删除 | Shuffle 下后面会补上来 |
| `clear` | 删除，不进剪贴板 | 同上 |
| `paste` | 从选区起点开始贴 | 剪贴板里有几条轨，就要有几条目标轨；分层编辑见上 |
| `duplicate` | 在选区后面紧跟着放一份 | 选区长度就是间隔 |
| `repeat` | 在后面连续放 `repeats` 份 | 铺循环环境声用它；会盖住后面的内容 |
| `trim` | 把片段修剪到选区，选区外的部分去掉 | 只影响被选区碰到的片段 |
| `consolidate` | 把选区渲染成一个新的连续片段 | **写新音频文件** |
| `fades` | 按预设在选区内**每个**片段边界建淡变 | 需要 `fade_preset_name` 和 `auto_adjust_bounds` |
| `group` / `ungroup` / `ungroup_all` / `regroup` | 片段编组（把几个片段打包成一个） | 和轨道编组无关 |

没有 `action` 的常用编辑：

- 切一刀（Separate）、片段静音、修剪到光标、淡变到片段头尾：走 `ui_invoke`（`separate`、`clip_mute`、`trim_start`、`trim_end`、`fade_start`、`fade_end`）。
- 把片段从一个位置搬到另一个位置：没有“移动”。做法是 `copy` → 改选区 → `paste`，再回原处 `clear`；或者用片段 ID 加 `spot_clips` 重新放一份。

## 时间

- **采样率**（如 48000）决定一秒多少个 sample。
- **时间码帧率**（如 24、23.976、25）决定一秒多少帧。
- **工程起始时间**（session start）是时间线最左端的时间码，影视里常见 `01:00:00:00` 或 `00:58:00:00`。

本 MCP 里凡是叫 `*_sample` 的位置，都是**从工程起点算起**的 samples。换算：

```text
sample = (时间码 − 工程起始时间码) 换成秒 × 采样率
例：48 kHz、24 fps、起始 01:00:00:00
    01:00:10:00 → 10 秒 → 480000
    01:02:03:12 → 123 秒 + 12 帧 = 123.5 秒 → 5928000
```

- 23.976、29.97 这类帧率下，时间码的“一秒”不等于真实的一秒（差千分之一）。不要自己心算，用 `convert_time`，或者直接读工具返回的 `*_timecode` 标签。
- 时间码写法：`HH:MM:SS:FF`，可带百分之一帧 `HH:MM:SS:FF.ss`。一帧里有很多个 sample，时间码表达不了每一个，所以精确选区用 samples。
- 丢帧（drop-frame）工程：读没问题，按时间码**写**（时间码选区、建标记）会被拒绝。
- 开了音频 pull up/down 的工程：返回里的时间码标签是 `null`，并带 `timecode_note`。
- `convert_time` 支持 `samples`、`timecode`、`seconds`、`min_secs`、`frames`、`feet_frames`、`bars_beats`、`ticks`。

## 走带

- 状态：停止、播放、录音，还有半速、快进、预备等中间态。
- **录音待命（record arm）**：走带上的录音键亮着，按播放就开始录。轨道自己还有录音启用（record enable）。
- 预卷/后卷（pre/post-roll）：播放时在选区前后多放一段。
- 循环播放、动态走带是播放模式；QuickPunch、Destructive 等是录音模式。**破坏性录音会覆盖源文件**，不要切到它。

在 MCP 里：

- 几乎所有写操作都要求走带停止且没有录音待命，否则拒绝。这是有意的：播放中改轨道状态或选区，结果不可预期。
- `play` / `stop` 只管普通播放。检测到录音或待命就拒绝，不会去动录音。
- `set_track_state state:"record_enabled"` 会让轨道进入待录状态。没有明确要求不要用。

## 标记

Pro Tools 里叫内存位置（Memory Location）。分两种：点标记（Marker，一个时间点）和选区标记（存了一段范围）。还可以附带存缩放、轨道显隐、编组启用等状态，调用时一并恢复。新版本里标记可以在主标尺上，也可以在某条轨道上，或者在额外的命名标尺上。

在 MCP 里：

- `get_markers` 全都能读，位置是 samples 加时间码标签。
- `create_marker`、`edit_marker`、`delete_marker` 只处理**主标尺上的点标记**。轨道标记、选区标记、别的标尺上的标记会被拒绝。
- 建标记要自己给一个没被占用的编号（`number`），位置用时间码字符串。
- 中文界面里默认标尺的名字是“标记点”，工具已经认识。

## 编组

轨道编组（Group）让一组轨道联动：动一条的推子、静音、独奏，全组一起动；编辑编组让选区也联动。有一个内置的全部（`<ALL>` / `<全部>`）编组，启用时所有轨道联动。

这是 PTSL 的盲区：**PTSL 看不到编组，也挂不起编组。** 所以：

- 编组启用时，`set_track_state` 给一条轨静音或独奏，Pro Tools 会带上整组。工具事后会报“连带变化（collateral）”错误，但改动已经发生，而且发相反的指令同样会连带，没法逐轨还原。
- 动单轨的静音、独奏之前，先看有没有启用的编组：`ui_get_state` 返回 `mix_groups` 和 `active_mix_groups`（需要界面桥和辅助功能授权）。`mix_groups` 是 `null` 表示读不准，这时请用户自己看一眼编组列表，见 [界面与限制](ui-and-limits.md#编组)。
- 有启用的编组就停下来问用户。可以请用户自己挂起编组（⌘⇧G），或者经同意后用 `ui_invoke command:"track_suspend_groups"`。这是个开关，状态读不回来，按完请用户确认编组名变灰了。做完记得再按一次恢复。

## 自动化

每条轨有自动化模式：

| 模式 | 行为 |
| --- | --- |
| Off | 忽略自动化 |
| Read | 按已有曲线回放 |
| Touch | 手碰到推子时写，松开回到原曲线 |
| Latch | 手碰到开始写，松开后保持在最后的值继续写，直到停止 |
| Write | 一播放就无条件覆盖。危险 |
| Trim | 在已有曲线上做相对调整 |

在 MCP 里：

- `set_track_automation_curve_experimental` 是已注册的实验性轨道自动化断点写入口，需显式确认、匹配工程和 `mix` 权限。替换/合并、范围端点、空数组与角色语义仍未确定；宿主接受不等于独立验证，也没有实机写入验证。私有接口授权不证明 setter 可用，未知结果不要重放。
- `ui_invoke` 能切所选轨道的模式（`automation_read`、`automation_touch`、`automation_latch`、`automation_off` 等）和各类写入开关（`automation_enable_volume` 等）。命令表里故意没有 Write。
- `hui_write_fader_ramp` 可以在播放中实时“推”出一条音量曲线，前提是用户已经配置了虚拟 HUI，见 [界面与限制](ui-and-limits.md#虚拟-hui)。
- 轨道处于 Touch/Latch 且在播放时，任何推子动作（`ui_adjust selected_fader`、`hui_set_fader`）都会被记成自动化。

## 术语对照

用来听懂用户的话。界面上的实际文字随版本和语言变化，要点界面时以 `ui_get_state` 和屏幕上看到的为准。

| 用户可能说 | 英文 | 在本 MCP 里 |
| --- | --- | --- |
| 工程、会话、PT 文件 | Session | `session`，`.ptx` |
| 轨、轨道 | Track | `track` |
| 片段、块、素材条、region | Clip（旧称 Region）| `clip` |
| 片段列表、素材库、片段池 | Clip List | `get_clip_list` |
| 时间线、编辑窗口 | Timeline / Edit window | `get_timeline_clips` |
| 调音台、混音窗口 | Mix window | `ui_invoke window_mix` |
| 选区、选中的范围 | Selection | 时间线选区 / 编辑选区 |
| 光标、插入点 | Insertion point | 长度为零的选区 |
| 淡变、淡入淡出、fade | Fade | `edit_timeline action:"fades"` |
| 交叉淡变、叠化 | Crossfade | 同上，预设决定 |
| 合并、整合、渲染成一条 | Consolidate | `action:"consolidate"` |
| 并轨、导出、bounce、出混音 | Bounce / Export Mix | `media_command export_mix` / `bounce_track` |
| 分轨、stem | Stem | 按总线分别导出 |
| 对位、定位、贴到时间码 | Spot | `spot_clips` |
| 总线、bus、母线 | Bus | 信号路径，`get_signal_paths` |
| 输出、通道、线路 | Output | `get_track_outputs` |
| 发送、send | Send | 读不到 |
| 插入、插件位、insert | Insert | 只能读插件名 |
| 辅助轨、aux、返回 | Aux Input | `TType_Aux` |
| 主推子、master | Master Fader | `TType_Master` |
| 文件夹、路由文件夹 | Folder / Routing Folder | `TType_BasicFolder` / `TType_RoutingFolder` |
| 编组、group | Group | PTSL 看不到，见 [编组](#编组) |
| 标记、marker、记号 | Marker / Memory Location | `get_markers` 等 |
| 静音、哑 | Mute | `set_track_state mute` |
| 独奏、solo | Solo | `set_track_state solo` |
| 关掉、停用、未激活 | Inactive | `set_track_state inactive` |
| 隐藏 | Hide | `set_track_state hidden` |
| 冻结 | Freeze | `set_track_state frozen` |
| 走带、播放头 | Transport | `play` / `stop` |
| 预卷、后卷 | Pre-roll / Post-roll | 选区工具会保留 |
| 片段增益、clip gain | Clip Gain | `ui_adjust clip_gain`（只能相对调）|
| 自动化、包络、写推子 | Automation | 见 [自动化](#自动化) |
| 床、bed | Bed | 杜比全景声的声道基底，如 7.1.2 |
| 对象、object | Object | 界面里设置，见 [界面与限制](ui-and-limits.md) |
| 渲染器 | Renderer | Dolby Atmos Renderer |
| 响度、LUFS、LKFS | Loudness | `qc_audio_files` |
| 对版、套底、conform | Conform | `compare_edl` |
| 离线、丢素材、红了 | Offline media | `get_session_report section:"files"` |
