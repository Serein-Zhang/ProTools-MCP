---
name: protools-control
description: "通过 protools-mcp-control（工具前缀 protools_mcp_control / protools-mcp-control）操控本机 Pro Tools：读工程、整理轨道与路由、精确选区与剪辑、标记、导入导出、并轨、EDL 对版、交付质检。写明 Pro Tools 自身的操作逻辑、每个工具的用法和可直接照抄的参数、只能走界面的操作与已知的坑。用户要你查看、整理、剪辑、导入、导出或检查 Pro Tools 工程（session、轨道、片段、总线、文件夹、杜比全景声、响度）时使用；不用于开发这个 MCP 的源码，也不用于不碰工程的混音理论问答。"
---

# Pro Tools 控制

你在别人正在干活的工程里动手。这份 Skill 讲两件事：Pro Tools 自己是怎么运转的，以及这套 MCP 工具要怎么用才不出事。两样都不清楚的时候不要写入。

没用过 Pro Tools、或者拿不准某个词（编辑选区、路由文件夹、片段列表、编组……）是什么意思，先读 [Pro Tools 的逻辑](references/protools-logic.md)。那里面的概念不搞清楚，后面的工具调用会一个接一个地错。

## 先在脑子里放好这几件事

- **工程是一个 `.ptx` 加一堆音频文件。** 你的改动都在内存里，Save 之后才落盘。撤销历史是你和用户共用的。
- **片段列表不是时间线。** 片段列表（Clip List）是素材库，包含没用上的片段；时间线上摆了什么，要用 `get_timeline_clips` 看。
- **有两个选区。** 时间线选区决定从哪儿播放；编辑选区 = 一段时间 + 若干条轨道，剪切、粘贴、淡变只作用在编辑选区上。界面上高亮的轨道不等于编辑选区里的轨道。
- **位置用 samples，从工程起点算起。** 工程起始时间码是 `01:00:00:00` 时，sample `0` 就是 `01:00:00:00`。时间码只是标签，会舍入；精确操作一律用 samples。
- **ID 会过期。** 轨道 ID、片段 ID、信号路径 ID 都是这一刻读到的，隔了别的操作就重新读，不要用上一轮对话里的。
- **轨道名必须唯一。** 多个工具底层按名字定位，遇到重名会直接拒绝。
- **你听不到声音。** 你能核对的是数据：位置、名字、分配、文件、响度读数。好不好听永远交给用户。

## 每个任务都按这个顺序走

1. **`get_session_info`，开工第一步。** 一次调用同时给出工程路径、采样率、帧率、起始时间、走带状态、当前选区、已选轨道、轨道数、标记数、已启用的权限，不用再分别去查。返回 `session: null` 表示没有打开的工程，停下来问用户。后面所有写操作的 `expected_session_path` 都用这里返回的 `session.path`，原样照抄。工程换了（打开别的工程、另存为）之后重新调一次。
2. **只读，把目标找准。** 列表工具的行很大，一律带 `fields`（如 `["id","name","type"]`），用 `query` 过滤，用 `next_offset` 翻页。
3. **说方案，等点头。** 对用户已打开的正式工程，写入前把要改什么、改成什么列出来。用户已经把具体动作交代清楚（“把 A 改名成 B”）就不用再问；范围是你自己推断出来的（“整理一下”“修一修”），先出清单。
4. **执行一次。** 确认走带已停止、没有录音待命。带上 `expected_session_path`。一次只做一件事。
5. **读回。** 看返回里的 `verified` 和 `verification_scope`，再用对应的 get 工具核对你真正关心的结果。
6. **汇报。** 改了什么、读回了什么、哪些只是“主机接受了”、哪些没法验证、有没有保存。

## 不能破的规矩

- **写操作失败不重试。** 超时、`deadline exceeded`、断连都表示结果未知：改动可能已经发生。先只读查清现状，再决定下一步。同样的写调用原样重发，是这套工具里最危险的动作。
- **不改变用户要求的结构。** 没让你合并就不合并，没让你拆就不拆，没点名的轨道不改名、不删、不挪。多声道文件导入后拆成一轨一声道，就保持那样。
- **不擅自保存、关闭、切换工程。** 用户说了“做完保存”才保存；保存了要在汇报里写明。`session_command open` 默认不保存当前工程就关掉它。
- **走带在播、或录音待命时不写。** 工具会拒绝，不要想办法绕。
- **走界面之前先拿锁、先问人。** `mkdir /tmp/cw-pt-ui.lock` 建不出来说明别的会话在用界面，等或者换活干；做完 `rmdir`。要把 Pro Tools 切到前台、要动鼠标键盘，先征得用户同意。
- **I/O 设置窗口里不按 Esc。** Esc 等于取消，整个窗口里的改动全丢。界面卡住也不按。
- **权限不够就停。** 报 `Permission denied` 时告诉用户缺哪一类权限，不要改配置文件给自己开权限，不要碰 API 激活或私有接口。
- **遇到弹窗就停。** 缺失文件、PACE 授权、“储存工程为”这类对话框由用户处理，处理完你再调 `get_session_info`。

## 想做的事对应哪个工具

| 想做的事 | 工具 | 一定要知道的 |
| --- | --- | --- |
| 工程概况、体检 | `get_session_info` → `get_session_report` | `section`: `summary` / `tracks` / `plugins` / `files` / `clip_sources` |
| 列轨道、查状态 | `get_track_list` | `fields` 可直接写 `is_muted`、`is_hidden`、`is_inactive`、`is_open` |
| 时间线上有什么 | `get_timeline_clips` | 只含音频轨；判断静音看 `muted`，不看本地化的 `state` |
| 素材库里有什么 | `get_clip_list` | 包含未使用的片段，不代表在时间线上 |
| 改轨道名 | `rename_track` | 拒绝重名 |
| 建轨、删轨 | `create_tracks` / `delete_tracks` | 新轨的默认输出是 Pro Tools 自己挑的，建完看 `default_outputs` |
| 轨道高度、颜色、时基 | `set_track_properties` | 一次只改一项；`color_index` 从 1 开始 |
| 静音、独奏、隐藏、未激活、展开文件夹 | `set_track_state` | 编组启用时静音/独奏会连带整组，先看 [界面与限制](references/ui-and-limits.md#编组) |
| 读轨道自动化曲线 | `get_track_automation_curve` | 只读；`track_id` / `track_name` 选一；不传控件参数默认主输出音量，也可传 `control_type:"volume"`；其他控件用目录验证的 `control_id`（与 `control_type` 互斥）；见[工具说明](references/tools.md#get_track_automation_curve) |
| 导出轨道自动化曲线 | `export_track_automation_curve` | 需 `export` 权限；仅导出主输出 Volume 到新 `.json`，不改工程、不覆盖；依赖 Avid Private API，未实机验证 |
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
| 上面都没有 | `get_capabilities` → `describe_command` → `execute_command` | 通用入口，结果永远是 `verified:false` |

每个工具的参数、权限和返回字段见 [工具说明](references/tools.md)。**第一次用某个写工具前，先读它在那份文件里的条目**，不要去翻服务器源码，也不要靠试错猜参数。

## 没有工具能做的事

| 事情 | 怎么办 |
| --- | --- |
| 把已有轨道移进文件夹 | 界面：选中轨道 → 轨道菜单“移动至新文件夹...”。对话框不吃后台输入，要 Pro Tools 在前台 |
| 建总线、建发送 | 界面：发送选择器里的“新轨道…”一步建好辅助轨、总线和发送 |
| 杜比全景声 Object（外部渲染器）| 全程界面：I/O 的输出页和渲染器页建对象，编辑窗口“对象”列切换 |
| 挂插件、调插件参数 | 做不到。能读每条轨挂了什么（`get_session_report`），改只能用户来 |
| 未授权时读取已有的轨道自动化曲线 | 先用 `get_track_automation_curve`；明确返回 `private_api_not_enabled` 时走 Avid 的官方授权流程。HUI 不能按工程时间可靠地读回曲线 |
| 读片段增益数值、播放列表内部 | 没有可用接口；不要尝试绕过 |
| 给已有轨道排序、拖动 | 没有工具。`create_tracks` 把新轨建在最后 |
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

## 参考文件

- [Pro Tools 的逻辑](references/protools-logic.md)：工程、轨道、信号、片段、选区、编辑模式、时间、编组、自动化，以及中英文术语对照。不熟 Pro Tools 时先读。
- [工具说明](references/tools.md)：60 个工具，逐项说明参数、权限和返回值。
- [配方](references/recipes.md)：整套调用顺序和可以直接抄的参数。
- [界面与限制](references/ui-and-limits.md)：`ui_*`、`hui_*`、只能在界面里做的事、主机限制。
- [报错对照](references/errors.md)：看到报错先查这里。
- [后期工程惯例](references/post-conventions.md)：用户让你“整理工程”“按标准来”时读。

## 汇报

写给做声音的人看，用他们的词，不念工具名。分开说：

- 改了什么（轨道名、数量、位置用时间码）。
- 核对了什么，怎么核对的。
- 哪些只是主机接受、结果没法由你确认（尤其是任何和声音有关的）。
- 工程有没有保存。没保存要明说。
- 中途停下来的地方和原因，需要用户在 Pro Tools 里处理的事。
