# Changelog

## 未发布

### 2026-12-10 · 新增 MIT 许可与 Avid PTSL 来源声明

- 新增标准 MIT `LICENSE` 并在 `package.json` 声明 `MIT`；中英文 README 说明授权范围。
- `NOTICE.md` 标明 Avid PTSL 命令 ID/名称清单不纳入 MIT 授权。

### 2026-12-06 · AudioSuite Analyze / Render 按下后不再误报“结果未知”

- 原因：界面桥每读一次属性都把该元素的辅助功能应答超时设成 0.05 秒，按钮也不例外。Analyze（RX Connect 用它把选区发到 RX）和 Render 会让 Pro Tools 在按钮处理里直接处理音频，应答超过 0.05 秒就返回 `kAXErrorCannotComplete`，桥报 `audio_suite_button_press_unknown`。Stream Deck 插件因此每按一次都弹警示并进入“待核对”，之后的按键也一起被拦。
- 修复（`native/ui-bridge/PTDirectBridge.swift`）：按下前把按钮的应答超时放宽到 0.5 秒；应答仍超时视为已送达、Pro Tools 正在处理（`action_delivered_processing`，不算已验证，不重发）；按钮明确拒绝时报 `audio_suite_button_press_refused`。处理中不再强制重扫菜单。按下前的失败原因细分出 `pro_tools_not_frontmost`、`expired_deadline`。
- 验证：Stream Deck 插件按同一源码编译，自检 29/29；本仓离线检查见下。本仓自己的 `PTUIBridge.app` 没有重编，MCP 的 `ui_invoke` 要等重编并重启客户端后才用上新逻辑。

### 2026-12-06 · 编组预检、写前快照与证据口径

- 编组连带（缺口清单 F1）：`set_track_state` 写 `mute`/`solo`、`hui_strip_switch` 按 mute/solo 之前，服务经界面桥只读编辑窗口编组列表，有生效的编组（启用且未挂起）就拒绝、什么都不发；挂起或停用后原样再调就放行，`groups_suspended:true` 只是列表仍显示启用时的担保放行。扩散仍发生时，报错列出每条被带动的轨原来的状态，供挂起编组后逐条恢复。编组列表看不到成员和共享属性，检查从严。
- 写前快照（缺口清单 S1 最小版，配合 S3）：各可写档位下，服务在写入每个已存盘版本前复制磁盘上的 `.ptx`（`src/lib/session-snapshots.ts`），每工程留 20 份；同一存盘版本跨服务进程也只留一份（快照的修改时间等于源文件的保存时间，据此认出已留过）。只保住上次保存的状态，不含未保存改动；失败只警告。`RELAXED` / `FULL` 的指引从“不先备份”改为“服务替你留了快照”。
- 证据口径（F2、F3）：Skill 配方里的“实测”必须引用 `docs/validation.md` 的小节（`test/skill.test.ts` 校验）；没有验证记录的旧说法改标“会话记录”，“导入工程数据”改回“结构”。`docs/validation.md` 给 11-25 的 `spot_clips` 失败和单轨静音扩散两条旧记录注明后续进展；README 删去重复的两行。
- 实机（26.11.2 中文界面，可丢弃工程）：编组预检的拒绝、挂起后放行、故意扩散后按原状态表恢复、写前快照与 `compare_session_files` 都已跑通。实机发现并改掉两处：挂起的编组在列表里读作未启用，所以挂起后不必带 `groups_suspended:true`，相关说明全部改写；每个新的服务进程会给同一存盘版本重复留快照，已去重。详见 `docs/validation.md`。

### 2026-12-05 · 安全档位

- 新增四档安全档位 `READONLY` / `GUARDED` / `RELAXED` / `FULL`（`src/security.ts`），用 `set_security_level` 或 `/security <档位>` 切换，保存后本机各客户端共用。默认 `GUARDED`，与此前行为一致。
- `RELAXED`：工程路径自动补；界面动作在发出前被瞬时状态打断时自动重试；返回的 `guidance` 让 AI 不再逐项确认、不先备份、对不上先跳过。`FULL`：再放开走带检查、未决写入的阻挡和被策略禁止的命令。
- 只做了离线测试（422 项通过）；`RELAXED` 的自动重试和 `FULL` 的各项放开没有在实机上跑过。

### 2026-12-05 · Atmos：轨道接已有对象

- `ui_atmos_object_experimental` 新增 `assign_object`：在轨道头 Object 列选对象（菜单项带格式后缀）并切到对象模式，按源轨名找回控件读回。实机（外部渲染器已连接）：重复分配、改分配、总线模式轨新分配，全部 `verified`。
- 原 `create_map_and_assign` 第一步找的“轨道格式”文字在轨道头里并不存在，仍未实机验证。

### 2026-12-05 · 虚拟 HUI 实测

- 在 Pro Tools 周边设备里加了第 3 个 HUI，指向本服务的两个虚拟端口；接收端口要先在“MIDI 输入设备”里启用。按用户要求关掉了未连接的 X-Touch One，它原来会触发“找不到 MIDI 设备”的提示。
- `hui_bank`、`hui_set_fader`、`hui_strip_switch`（mute、solo、select）、`hui_write_fader_ramp`（Touch 模式写出音量自动化，Read 回放中段推子随之降低）实机通过。推子回显 512 级，核对容差改为 64。

### 2026-12-05 · 新建与关闭工程的核对、AudioSuite 实测

- `session_command create` 自动补 `is_cloud_project:false`，并按工程名与文件位置核对；`close` 按“之后没有工程打开”核对。实机：关闭、新建两次（含不带该字段）、重开原工程，全部 `verified`。
- AudioSuite 实测：选区内片段用 RX 12 De-click 渲染，片段被替换为渲染后的新片段、范围不变，工程 Audio Files 里多了对应 wav；`audiosuite_close` 读回窗口已关。

### 2026-12-05 · 发送与插件界面工作流实机跑通

- `ui_send_experimental`：按 26.11.2 中文界面的真实结构重写定位（“发送选项A”弹菜单、“分配发送端A”读值和开窗口），目标菜单项带格式后缀与“总线菜单 1-128”分层，新建辅助轨对话框的控件名；发送窗口按里面的轨道与槽位值绑定（标题可能为空）；电平按 0.1 dB 原始格以增减动作逼近。分配、换目标、新建辅助轨、读写电平均实机读回通过。
- `ui_plugin_experimental`：插入菜单“插件 ▸ 类别 ▸ 插件名”逐类查找；插件窗口按轨道、槽位、插件三项绑定；参数用同样的逼近写入。插入、移除、打开、读写参数均实机读回通过。
- 界面桥稳定性：会弹模态对话框的菜单项只等 1 秒；身份判断不了的过渡状态限时重判；切到前台后等 Pro Tools 恢复应答；浮动窗口获得焦点时逐个检查文本框代替焦点元素；新建轨道后按源轨名找回控件；认领对话框加等待，失败时按“取消”关掉对话框。
- 新错误码 `send_slot_not_visible`、`insert_slot_not_visible`。

### 2026-12-05 · 实机复验与轨道结构、导出的修复

- 上一轮修完未复验的几项在 26.11.2 上复验通过：六个自动化模式命令、`move_to_folder` 读回、`set_track_state record_enabled` 不再误报连带改动、AAF 与片段导出目录自动补斜杠。
- 界面桥：自动化模式切换在 Pro Tools 原本不在前台时，首次调用误报 `automation_focus_changed`；现在等应用到前台、窗口和焦点都落定再检查（实机复验两次后台调用都一次通过）。
- 新增 `move_to_top_level`；路由文件夹分配做独立的输出读回；折叠文件夹里的轨道发送前给出明确错误。
- 同级重排查清做不到：Pro Tools 的辅助功能命中测试只返回到滚动区域（已按实际结构修正判定），但它不理会按进程发送的拖拽，真实光标拖拽在展开的文件夹边界会落进文件夹。`reorder` 改为发送前拒绝；原生拖拽的各道检查改为分别报码。
- `export_clips` 增加写出文件核对和空导出警告。

### 2026-12-05 · 删除依赖 Avid Private API 的工具

- 删除 `get_playlist_elements`、`get_track_automation_curve`、`export_track_automation_curve`、`set_track_automation_curve_experimental`、`inspect_automation_curve_file`，以及 `transport_command` 的三个 scrub 动作、`event_command` 的两个菜单回调动作；工具数 81→76。曲线文件格式 `contract/automation-curve.v1.schema.json` 和 `src/automation/` 一并删除。
- 原因：这些功能依赖的 9 条 PTSL 命令要 Avid Private API。Pro Tools 26.11.1 和 26.11.2 实机都以“Private API has not been enabled in this session”拒绝（26.11.2 上 `BeginScrub`、`InstallMenuHandler`、`GetPlaylistElements` 于 2026-12-05 重新探测确认），普通用户的 Pro Tools 用不了。
- 这 9 条命令在 `src/policy.ts` 改为 `blocked`，`execute_command` 发送前就拒绝；能力表新增 `private-api` 组收纳它们，原来的 `control-automation`、`menu-integration` 组取消（功能组 27→26，只读查询 51→48）。PTSL 命令覆盖变为 152 条有入口、16 条硬拦截。
- 保留：`get_track_playlists`（实机可用）、事件订阅、虚拟 HUI（`hui_write_fader_ramp` 是写音量自动化的公开路线）。
- 文档、Skill、README（中英）、首页与插图已同步。

### 2026-12-05 · 可丢弃工程上的补测与修复

- `ui_invoke` 的六个自动化模式命令（`automation_read` 等）此前一律被界面桥以 `selected_automation_context_unavailable` 拒绝：服务端没有把选中轨令牌传过去。现在传，并要求恰好选中一条可见轨。（单元测试已覆盖，实机复验要等重启客户端。）
- `set_track_state` 的 `record_enabled`：轨道待录时 Pro Tools 自己会把输入监听置为 `TAState_SetImplicitly`，此前被当成连带改动报错（待录其实已生效）。现在只对待录这一项放行这个变化。
- `media_command` 的 `export_aaf_omf`、`export_clips`：目录参数不带结尾斜杠时 Pro Tools 报内部断言（`Sys_FileLocMacOS.cpp line 127`）。发送前自动补上。
- `stop` 的说明改对：它从任何状态停下走带，包括结束正在进行的录音（实机确认，已录内容保留）；此前说明写的是“拒绝干预录音”，与实现不符。
- `ui_track_structure_experimental`：读回父文件夹不符时等轨道列表稳定后再读（最多 6 次、每次 400 ms）。实机上动作已生效但第一次读到旧结构，被报成 `readback_mismatch`。
- 界面桥：`clip_mute` 按实机菜单名“静音片段”/“对片段取消静音”识别；`save_copy` 补上“工程副本保存位置...”；往文本框输入后等键盘焦点落定（中文名输入后焦点会短暂读不到）；“将轨道分配至新文件夹”勾选框不可写值，改为按一下切换并读回。
- 验证：`npm run check` 437/437，`native/build.sh --test` 通过；实机情况见 `docs/validation.md`。界面桥这次改了 `PTDirectBridge.swift`（两条菜单路径），ProTools-Deck 那边要重编。

### 2026-12-05 · 轨道进文件夹的两条界面工作流实机跑通

- `ui_track_structure_experimental` 的 `move_to_new_folder` 在 Pro Tools 26.11.2 中文界面上第一次走到写入并读回一致：单轨进基本文件夹、单轨进立体声路由文件夹、两条轨一起进基本文件夹。
- 界面桥按实机结构改了五处：模态对话框或弹出菜单打开期间“关闭工程”菜单项读不到，会话身份改按编辑/混音窗口的文档与窗口编号核对（此前一开对话框就报 `session_changed`，并把对话框留在屏幕上）；刚切到前台时最多等 1.2 秒让会话令牌稳定（此前首次调用必报 `session_changed`）；对话框文本框不允许写 `AXValue` 时，仅在该文本框持有键盘焦点的情况下只向 Pro Tools 进程发“全选 + 逐字输入”并读回核对；认识 Pro Tools 的弹出菜单（独立的无标题窗口，子项全是 `AXMenuItem`），它不再被当成未认领的对话框，按弹出按钮和菜单项时容忍菜单跟踪期间的 `cannotComplete`；轨道列表行的中文标签后缀按实机补全（“ - 音频 轨道”等）。
- “移到新文件夹”对话框按实机标签定位：名称框叫“轨道名称”，类型和格式弹出按钮的标题就是当前值，格式按钮在选了路由文件夹后才出现。按“创建”之前任何一步失败都会按一次“取消”，选菜单失败会重选原值把菜单收起。
- `move_to_folder` 不再用鼠标拖拽，改走轨道右键菜单的“移动...”子菜单（对轨道列表里的名称按钮做 `AXShowMenu`，再按文件夹名选项），不要求轨道行滚在可见区域内，并且支持一次移多条轨；单轨和两条轨进已有基本文件夹都读回一致。原先的拖拽被拒是因为两条轨道行滚在轨道列表可见区域之外，位置和命中检查都不过。菜单展开后若失败，会在没有任何对话框的前提下向 Pro Tools 发一次 Esc 收起菜单。
- 仍然拒绝的：`reorder` 仍靠拖拽，轨道行不在可见区域时拒绝；`ui_clip_gain_experimental` 定位不到片段（Pro Tools 的辅助功能树不暴露时间线上的片段）；`ui_send_experimental`、`ui_plugin_experimental` 用的槽位标签与实机不符（实机是“插入选项A”“插入分配 A”这类）。
- 验证：`npm run check` 436/436，`native/build.sh --test` 通过；实机情况见 `docs/validation.md`。界面桥改了 `WorkflowAX.swift`、`WorkflowCore.swift`、`TrackStructureWorkflow.swift`，都不在 ProTools-Deck 编译的两个文件里，那边不用重编。

### 2026-12-05 · 实机补测发现的六处修复

- `create_tracks`：基础文件夹读回的 `TFormat_None` / `TTimebase_None` 不再算读回不符（此前轨道已建出却报 `insertion_unverified`）。
- `edit_timeline` 的 `paste` + `clear_first:true`：Clear 之后选区收成起点处的插入点算目标未变，粘贴照常发出；选区挪到别处或轨道变了仍然拒绝。
- `play`：发出后最多等 2.5 秒读到播放状态，不再只读一次就报读回不符。
- `ui_clip_gain_experimental`、`ui_send_experimental`、`ui_plugin_experimental`、`ui_track_structure_experimental`：工具清单里发布摊平后的参数定义（此前是空参数表）；调用时的严格校验不变。
- 界面桥的走带检查改按 26.11.2 的实际界面识别：走带区 `Transport View Cluster`，录音键 `Rec ` / “录音启用”，按钮点亮与否看 `AXValue` 里有没有 `selected`。此前五个实验界面工作流都过不了这一步。
- 界面桥的推子读数把中文界面的“减”“加”前缀规范成 `-` / `+`。
- 验证：`npm run check` 436/436，`native/build.sh --test` 通过；实机情况见 `docs/validation.md` 当日条目。界面桥改了 `PTDirectBridge.swift`、`WorkflowAX.swift`、`WorkflowCore.swift`，ProTools-Deck 那边要重编。

### 2026-12-05 · 为插件化分发整理打包目录

- 本工程今后按插件来做（服务 + Skill + 原生组件 + 各客户端清单），仓库名与服务名不改。新增 `packaging/`，集中放各客户端的清单和共用图标，说明见 `packaging/README.md`。
- 迁入：`mcpb/manifest.json` → `packaging/mcpb/manifest.json`；`mcpb/icon.png`、`icon.svg` → `packaging/`；根目录的 `plugin.json`、`mcp.json` → `packaging/agent-plugins/`（这两个文件从未装进客户端验证过，本机 Codex 实际读的是 `.codex-plugin/` 或 `.claude-plugin/`）。
- 打包脚本移到 `scripts/pack/`：各目标共用的“摆好运行时”步骤抽成 `scripts/pack/stage.mjs`，`.mcpb` 的封包留在 `scripts/pack/mcpb.mjs`。`npm run pack-mcpb` 用法不变，暂存目录改为 `artifacts/stage-mcpb/`。
- 没有新增打包目标；工具、参数和权限归类没有变化。

### 2026-12-05 · 规整目录结构

- `src/` 原先 43 个文件平铺，按职责分进子目录：`src/ptsl/`（PTSL 动作表、覆盖、能力归类、实验命令）、`src/tools/`（各类工具的参数与实现）、`src/automation/`（自动化曲线）、`src/ui/`（界面桥与虚拟 HUI）、`src/lib/`（时间码、时间线、工程路径、宿主探测）；`src/offline/` 不变。顶层只留入口与公共基础：`index`、`server`、`service`、`config`、`version`、`policy`、`project-root`、`ptsl`、`catalog`、`commands` 和 `protocol.proto`。文件名都没改，只改了所在目录和相对引用。
- `scripts/` 顶层只留启动、构建、打包、安装和只读的 `smoke`/`call`；要连着 Pro Tools 跑的 `probe-capabilities.ts`、`probe-extended.ts`、`verify-actions.ts`、`verify-editor.ts`、`verify-settings.ts`、`verify-tracks.ts` 移到 `scripts/live/`。
- `native/PTHuiBridge.swift` 移到 `native/hui-bridge/`，与 `native/ui-bridge/` 并列；`native/ui-bridge/` 没动，ProTools-Deck 那边不用改。
- 随之修正：`npm run probe`、`scripts/copy-assets.mjs`（自动化曲线 schema 现在拷到 `dist/src/automation/`）、`native/build.sh`、`test/project-root.test.ts`、`AGENTS.md` 入口表、`docs/reference.md`、`docs/capabilities.md`。
- 工具、参数和权限归类没有变化；`scripts/launch.mjs` 与 `dist/src/index.js` 的位置不变，客户端配置不用改，重建后重启客户端即可。
- 验证：`npm run check` 433/433，`npm run build`、`npm run doctor -- --offline`（工具数 81）通过。`scripts/live/` 的脚本没有连 Pro Tools 实跑；`native/build.sh` 没有整体重跑（重编会重签界面桥），只单独检查了脚本语法和 HUI 源文件能通过编译器解析。

### 2026-12-05 · Stream Deck 插件迁出并改名 ProTools-Deck

- 配套的 Stream Deck 插件从 ControlWorkbench 迁出为独立仓库 `~/Developer/protools-deck`（ProTools-Deck），显示名 Deck for Pro Tools，UUID `com.serein.protoolsdeck`。本仓只改了说明文字和契约副本：`contract/ptsl-contract.json` 里插件的 PTSL 注册名 `SereinControlsForProTools` → `ProToolsDeck`（契约正本现在在 ProTools-Deck 仓的 `contract/`），`AGENTS.md`、`native/build.sh`、`native/ui-bridge/commands.json` 的描述、测试注释里的“ControlWorkbench 的 Stream Deck 插件”改为 ProTools-Deck。工具与界面命令没有变化。

### 2026-12-04 · 工程文件与缓存的离线读取、会话变化跟踪

- 新增六个只读工具，工具数 75→81；既有工具定义未变（合约快照只有新增）。来源是 `PIP_CODEX_TEST` 研究仓库里已核对过的磁盘格式解析，按本仓的离线工具结构用 TypeScript 重写，不引入新依赖，运行时不需要 Python。
- `inspect_session_file`、`compare_session_files`、`list_session_backups`：解码已保存的 `.ptx`（格式版本 12、小端、带末尾偏移索引）。读出采样率、位深、轨道（类型、文件夹层级、与 PTSL 相同的轨道 ID）、片段列表、时间线摆放、素材、记忆位置、I/O 与插件名称。比较时轨道按 ID、标记按编号配对，摆放区分移动与增删。读取前后比对文件大小、修改时间和 inode，Pro Tools 正在保存时报错让调用方重试，不返回半个文件。
- `read_transcripts`：解码语音转写缓存 `AnalysisData.ptadb`，支持跨词、不分大小写与全半角的短语检索。研究仓库里标为未定的字段这次由数据确定：词起点是素材文件内的采样位置，时长是毫秒，标志字的高字节是语言索引、低字节是标签索引，分组号是短语序号。
- `read_waveform_cache`：解码 `WaveCache.wfm` 的两档峰值包络，按范围和声道返回，可合并到指定的值数，并按电平阈值给出有声区间。同时确定了两类缓存索引里三个未定字段的含义：素材文件的创建时间、修改时间和大小。
- `get_session_changes`：服务进程保存上一次读取，下一次调用逐项比较并只返回差异；轨道新增或删除不会被误报为重排，时间线上同名片段的移动按最近原位置配对。
- 不做的事：不写任何工程文件或缓存；不解码自动化、插件参数、发送、片段增益、速度与拍号；不提供播放中的位置（主计数器的辅助功能标识还没有实机确认）。
- 修复 `.mcpb` 打包：12 月 3 日起编译产物引用 `dist/contract/ptsl-commands-26.11.1.json`，打包脚本只拷了 `dist/src`，打出的扩展包装进 Claude 桌面应用后服务起不来。现在一并拷入，并在打包前从暂存目录加载一遍服务模块、核对工具数与接口快照一致，缺文件会在打包时报错。
- 验证：`npm run check` 433/433。真实工程文件夹只读运行：主文件与 57 份备份全部解码，114 条轨道的 ID、名称、类型与此前保存的 `GetTrackList` 结果全部一致，其余各项与研究仓库的 Python 参考解析器逐项相同；159 个素材的 6,464 个词和 824 条波形记录全部解码。`get_session_changes` 尚未连接 Pro Tools 实测；没有做听感验收。分层结果见 `docs/validation.md`。

### 2026-12-04 · PTSL 26.11.1 实测行为与调用边界

- 标记工具的创建读回只核对调用方指定字段；`edit_marker`、`delete_marker` 支持命名标尺标记，轨道标记仍拒绝。`PollEvents` 新增可选 `params.timeout_ms`（100–60000 毫秒），超时结果明确返回客户端截止原因与等待时间。
- 事件订阅要求 `events` 非空且每项有 `event_id`；轨道事件可指定 `track_id`。宿主接受了 11 种订阅，但未观察到事件投递。无外部渲染器时 `ShowRendererWindow` 会打开模态 I/O 设置并阻塞 PTSL，超时后按“取消”恢复，不能按 Esc。
- `stop` 仅在走带未停止时发送；相关走带命令发送后最多读回 2.5 秒，超时报告状态未确认且不重发。`ContinueScrub` 只提供状态快照；`BeginScrub` 因私有 API 未启用被拒，`ClearSpecial` 被宿主以 `Forbidden` 拒绝。
- `CreateAudioClips` 的源范围位置须为整数；创建的片段不进入撤销历史，也不能按 ID 删除。实测 `UndoAll` 后配对 `RedoAll` 可恢复状态。
- 验证：`npm run check` 412/412；在 Pro Tools 26.11.1 测试工程实测 `create_marker`、`delete_marker`、`event_command` 的订阅/轮询/取消订阅、`transport_command` 的录音启停与 `begin_scrub`、`edit_timeline` 的 `create_audio_clips` 和 `clear_special`，以及 `history_command` 的 `UndoAll`/`RedoAll`。结果概要：标记可按指定字段读回，宿主接受事件订阅但未观察到投递，录音启停可读回，`BeginScrub`/`ClearSpecial` 分别被拒，数值源位置创建的片段成功但不可撤销或按 ID 删除，成对撤销全部/重做全部可恢复状态。

### 2026-12-03 · PTSL 26.11.1 专用命令覆盖

- 增加时间运算、原生选区、标记、剪辑、编辑历史、媒体、编辑器和输出查询动作；工具数 70→75。新增 `get_media_info`、`delete_signal_paths`、`transport_command`、`event_command`、`get_batch_job_status`。`npm run ptsl:coverage` 从本机描述符生成覆盖报告；离线清单固定 168 条命令（161 个专用入口、7 个硬拦截）。
- 实机收到 `SubscribeToEvents` 和 `UnsubscribeFromEvents` 的成功空响应；`PollEvents` 的空请求能打开流，无匹配事件时验证到等待并超时，未验证事件投递或菜单回调。原生拒绝保留。批创建、完成及取消保持硬拦截：请求只有元数据或任务 ID，不能核验完整的子命令绑定。

### 2026-12-03 · 离线自动化曲线检查与权限/策略边界

- 新增只读离线 `inspect_automation_curve_file`（69→70），唯一必填参数 `file_path` 是绝对本地 `.json` 路径。不读取 Pro Tools 工程；成功返回有效校验、曲线来源/精确性、会话/轨道/控件、时基/单位、点数/范围/分段及警告/限制，非法文件返回 `ok:false` 与无效校验。
- 自动系统权限可用 `PT_MCP_REQUEST_PERMISSIONS=0`/`false` 关闭；默认首次进入界面桥时申请，HUI 与纯离线流程不触发。macOS 决定是否授权；完全磁盘访问设置页自动打开最多一次，手动 `ui_request_permission` 始终可重开，默认授予全部类别不变。
- 未分类 PTSL 命令归 `advanced` 并注明未分类，要求走带停止且未录音待命；退出、注册/授权/激活、批执行/控制继续硬拦截，`GetBatchJobStatus` 只读。已知私有查询仍发给宿主，宿主拒绝授权时不绕过；146/150 仍走专用实验写工具。三项确认可省略（传入须为 `true`），音频确认省略默认同意、显式 `false` 拒绝；保留 LFE 核实输入及精确路径、停带/未待命、锁、单次发送、读回、不重放约束。

### 2026-12-03 · 实验性原生与界面工作流

- 增加两个原生实验写入口和五个参数化界面入口，工具数 62→69；权限、精确工程、走带、目标与读回证据分开检查，未知结果不重试。
- `set_track_automation_curve_experimental` 不推断替换/合并或空点语义；`create_signal_path_experimental` 保留 26.11 的 Bus 与 Renderer 限制，不把宿主回包当作创建证明。通用命令入口不得绕过二者。
- 界面工作流可激活 Pro Tools 或打开对话框；该阶段曾要求显式前台确认。身份或结构不可信时拒绝，部分送达或超时报告未知。外部 Atmos 结果不代表 Renderer 输入配置或实际声音。
- 该阶段离线验收通过：TypeScript 364/364、Swift 工作流夹具 27/27；未连接或操作 Pro Tools，七个实验工具没有新增实机会话验证。更新 Skill 后需重新安装客户端副本，并重建界面桥。

### 2026-12-03 · 新增播放列表读取与轨道插入位置控制

- 新增只读 `get_track_playlists` 与 `get_playlist_elements`，工具总数 60→62。前者按 `track_id` / `track_name` 二选一，轨道名须在完整快照中精确唯一，PTSL 154 只接收 `track_id`；后者按 `playlist_id` / `playlist_name` 二选一，名称原样交宿主且不保证全工程唯一。结果保留宿主原始播放列表/元素，并附选择器、`session`、`warnings` 与分页信息。
- 两工具每次请求一页，默认 `offset=0`、`limit=50`（`offset` 非负 int32，`limit` 1–500），按本页实际行数推进，不以 `total` 与页行数相等误判结束。`get_playlist_elements` 的 `start_time` / `end_time` 须同时提供或同时省略；每项严格为 `{location,time_type}` 且单位相同。`time_format` 限八个具名 `TLType_*`（不含 Unknown，默认 `TLType_Samples`）。
- 服务始终注册这两个工具，并在调用前后核对工程身份；保留 PTSL 错误明细。`private_api_not_enabled` 只匹配目标命令 `Failed` + `CannotBeDone` 和精确宿主提示，`unsupported_command` 独立返回；MCP 错误为 `isError:true`、`verified:false`。
- `create_tracks` 增加可选 `insertion_point_position`（`TIPoint_Before`、`TIPoint_After`、`TIPoint_First`、`TIPoint_Last`）。省略仍沿用原有 `Last` 行为和返回；Before/After 需给 `insertion_point_track_name`，First/Last 禁止该锚点。显式位置写后按完整轨道列表核对父文件夹、精确同级位置及原有顺序/父文件夹；成功增加 `insertion`，预检不符不发送，保留 `tracks`、精确工程路径与 armed 写保护及单次发送，核对不符返回 `insertion_unverified` 且不重发。26.11 历史验证限原生 After：文件夹成员为锚时插入既有非空文件夹，文件夹自身为锚时同级排列。
- 本次不新增高层 `set_track_automation_curve`：150 仅有请求形状，替换/合并、范围端点、空数组和角色语义未明；149 的私有 API 门控不能证明 150 的响应契约。也不新增 `create_signal_path`：146 回包不足以自证创建，导出仅给名称、分配仅给 ID、`renderer-out` 非完整清单；26.11 Bus 未实现，Object/Bed 需内置渲染器且不等于 Atmos 映射。两项留待后续实验或界面桥实施，不作为永久能力结论。
- 该阶段尚未交付 Clip Gain 绝对值/包络、send、轨道插件插入及静态参数、已有轨道移动/排序、完整 Atmos；后续新增的实验入口见上节。`Quit` 仍由写保护硬阻止。既有证据：`docs/validation.md:14-15`、`INTERFACE_CHANGES.md` 历史记录及 `skills/protools-control/references/recipes.md`。
- Skill 同步本次接口变更后，已安装客户端需重新安装/更新：`npm run install-skill -- --client <客户端>`，随后重启客户端。

### 2026-12-03 · 新增自动化曲线文件导出器

- 新增 `export_track_automation_curve`（`export` 权限）：要求匹配当前已打开工程的 `expected_session_path`，按 `track_id` / `track_name` 二选一选轨，并指定已存在的绝对 `output_directory` 和单层 `.json` `file_name`。只导出主输出 Volume 的 PTSL 断点；写成新文件，不覆盖目标，也不修改 Pro Tools 工程。
- 输出遵循 `contract/automation-curve.v1.schema.json`：含 `source:"ptsl"`、`exact:true`、`value_unit:"host_unspecified"`、原始宿主位置和值，以及样点坐标；JSON 不含工程绝对路径，只含工程名和规范化路径的 SHA-256 提示。数值单位不明，不按 dB 解释。
- 此功能依赖 Avid Private API 授权；未授权时保留授权错误，不尝试启用/绕过，也不回退到 HUI。本阶段没有授权后实机数据、AAX 实现或 AAX 产物。
- 使用既有 `npm run build` 与 `npm run pack-mcpb` 构建/打包；没有新增包形态。Skill 已同步到 60 个工具，已安装的客户端需重装/更新：`npm run install-skill -- --client <客户端>`，随后重启客户端。

### 2026-12-03 · 新增只读自动化曲线工具，写清虚拟 HUI 的不足

- 新增 `get_track_automation_curve`（只读）：按轨道读取音量（默认主输出）或指定控件的自动化断点，走 PTSL 的 `GetTrackControlInfo` 与 `GetTrackControlBreakpoints`，按时间升序返回。值的单位由宿主定义，不标注为 dB。工具数 58 → 59。
- 受限：这两个命令属于 Avid 的私有接口。宿主没有为本插件开启授权时，工具返回 `private_api_not_enabled`，并附 Avid 的授权联系方式和 SDK 页面。本项目不绕过授权，失败时也不改用 HUI 采样代替。
- 虚拟 HUI 的不足已写进 README：没有采样入口，读不回已有曲线；推子值是 HUI 原始位置 0–16383，不是 dB；音量自动化只能播放时实时写入。
- 验证：本条没有在实机上验证。授权成功后的曲线读取没有实测，虚拟 HUI 的自动化写入仍未实机验证。历史条目中的工具数和验证结果保持原样。
- 接口细节见 `INTERFACE_CHANGES.md`。Skill 同步到新工具后，已装的客户端需重跑 `npm run install-skill -- --client <客户端>`。

### 2026-12-02 · 界面桥权限按需申请（历史规则，已由 2026-12-03 条目更新）

- 当时服务启动时不申请系统权限。仅明确调用 `ui_request_permission`，或由用户从仓库根目录显式执行 `native/build/self-responsible native/build/PTUIBridge.app/Contents/MacOS/PTUIBridge --request-permissions` 时才申请缺失的权限；辅助功能在 macOS 27 上显示为 System & App Protection Override，完全磁盘访问没有弹窗，缺少时打开设置页并在访达里选中界面桥。
- 移除旧的 `PT_MCP_REQUEST_PERMISSIONS` 环境变量和 MCPB `request_permissions` 用户配置。`ui_request_permission` 返回字段仍为 `trusted`、`full_disk_access`、`full_disk_access_settings_opened`；`ui_get_state` 的 `full_disk_access` 字段不变。

### 2026-12-01 · Claude 桌面应用扩展（.mcpb）

- 新增 `mcpb/manifest.json`、`mcpb/icon.png` 和 `npm run pack-mcpb`：打出 `artifacts/protools-mcp-control-<版本>.mcpb`，拖进 Claude 设置 → 扩展即可安装；写权限、PTSL 地址/超时/版本在扩展「配置」里改。工具清单从接口快照生成，只装运行依赖，原生组件用 ditto 复制以保留签名。用 Claude 内置 Node（实测 24.22.3，满足 `>=24`），不改调系统 node。
- 初版验证：离线 299 项、原生自检 28 项通过；解包后的扩展用 Node 24 启动，列出 58 个工具，包内界面桥签名校验通过。尚未在 Claude 桌面应用里实装验证，界面桥当时是临时签名（ad hoc）。
### 2026-12-01 · 界面桥正本移入本仓库，修好编组列表读取

- `native/plugin-src/`（ControlWorkbench 插件原生桥的副本）改为本仓库自己的正本 `native/ui-bridge/`：两个 Swift 文件、协议说明、命令清单 `commands.json`（从插件 `catalog.json` 拆出的 `commands`，页面布局留在插件），并移入窗口可见性单元测试（`zsh native/build.sh --test`）。删除副本清单 `contract/plugin-src-manifest.json` 与同步测试，新增 `test/ui-bridge-source.test.ts`。ControlWorkbench 那边同时改为从本仓库编译并同步命令清单。
- 编组列表读取：中文界面上每行第一个按钮是选中状态指示，原解析把它的描述句当成组名，启用中的组被读成未启用。现在只认“编号 - 组名”格式，某行认不出就整份报未知。
- 验证：离线 299 项、原生自检 28 项、窗口可见性单元测试通过；新桥用原证书签名（辅助功能授权保留），实机只读读到 `<全部>` 未启用、`BGM` 启用，与界面一致。

### 2026-12-01 · 交付质检不再误判 RIFF 长度多 1 字节的 WAV

- 一批 96 kHz 音乐分轨的 RIFF 头比实际多算 1 字节（逐块加补齐字节后正好走到文件末尾），`qc_audio_files` 把 20 个文件全判为结构损坏，而 Pro Tools 能正常导入。现在只容忍恰好多 1 字节的 RIFF 头，按文件真实长度逐块检查，报 `info` 级 `WAV_HEADER_IRREGULAR`；多出更多或有块被截断仍判失败。
- 验证：300 项离线测试通过；用这 20 个真实文件复测，全部通过，时长与 ffprobe 一致。

### 2026-12-01 · 写给智能体的使用 Skill

- 新增 `skills/protools-control/`：一份主文件加六份参考（Pro Tools 的逻辑、工具说明、配方、界面与限制、报错对照、后期工程惯例），内容来自源码、现有文档和几次真实会话里智能体的实际失误（擅自合并轨道、超时后重发、反复翻源码找参数、在 I/O 窗口按 Esc 等）。附 `agents/openai.yaml`。
- 新增 `scripts/install-skill.mjs`（`npm run install-skill`）：把 Skill 复制进 Codex、Claude Code、Antigravity、OMP 或 `~/.agents` 的 skills 目录，`--check` 比对已安装副本。
- 握手 `instructions` 指向这份 Skill，`get_server_status` 返回它在本机的绝对路径，没有技能机制的客户端也能找到。
- 新增 `test/skill.test.ts`：工具、动作、轨道状态、设置项、权限、界面命令有增删而 Skill 没跟上时测试失败；配方里的每组参数都按工具结构校验，本机有命令目录时再按原生命令结构校验；文件间链接和锚点逐个检查。
- 验证范围：离线测试。配方中标“实测”的参数取自此前在真实工程上跑通的调用，本次没有对任何工程做写操作；标“结构”的参数只通过了描述符校验。

### 2026-11-29 · 原生桥对话框/编组只读识别、路径归一化与离线取消

- 同步 `ControlWorkbench` 新版 `PTDirectBridge.swift` 并用本地证书重编 `PTUIBridge.app`：`ui_get_state` 新增 `dialog_titles`、`mix_groups` 与 `active_mix_groups`（只读编辑窗口 `EdGp` 编组列表），`session_command open` 加载受阻与 `ui_*` 弹窗拒发时可上报弹窗标题。
- 写守卫（`expected_session_path`、`PT_MCP_EXPECTED_SESSION_PATH` 及 `doctor`）统一按 Unicode `NFC` 归一化比较中文工程路径，保持拒绝软链别名的精确路径约束；离线四项工具接入 `AbortSignal` 取消。本机 `.local/ptsl-descriptor.json` 切换至 26.11.1（168 条命令）。
- 验证：类型检查与 292 项离线测试全部通过，离线 doctor 通过（58 个工具、168 条目录命令），原生 UI 桥自测 26/26、HUI 桥自测 14/14 通过；未在真实打开的 Pro Tools 工程上做实机复测。

### 2026-11-29 · 全仓审查修复

- 修复工程切换、取消排队写入、HUI 切组和 MIDI 多包读取。UI 和 CLI 传递原生错误及交付状态，离线 doctor 报告实际启动权限。
- 修复交付 QC 的未测误报、WAV 块边界与压缩时长、目录循环与双报告部分写入。EDL 逐轨比对事件覆盖范围，正确处理变速及重叠素材，并减少大工程的重复扫描。
- 缩短宿主列表读取与会话摘要查询，保留起始子帧并识别 SDK 时基别名。优化轨道和剪辑的 ID 核验，修复导入预检及导出产物核验。
- 本轮类型检查和 290 项离线测试通过。发布入口离线发现 58 个工具，使用独立端口的原生 HUI 自测 14 项通过。本轮未在真实 Pro Tools 工程上验证自动化录制或监听结果。

### 此前改动

- 新增 `docs/ui-workflows.md`：记录 PTSL 做不到、要在 Pro Tools 界面里完成的事（轨道移进文件夹、外部渲染器下的杜比全景声 Object、多声道文件导入），以及 I/O 窗口里的按键坑。`AGENTS.md` 加了入口。起因是 2026-11-28 一次 GPT 会话：这些步骤只能现查，在 I/O 窗口里按了 Esc，Pro Tools 无响应 2 次，崩溃 1 次。
- MCP 握手带上 `instructions`，把上面几点的要点直接发给客户端。
- `media_command import_data`（音频）：导入到新轨缺 `audio_data.location_data` 时，发送前就报错；没有声道布局的多声道 WAV 会在返回值的 `import_notes` 里提醒。
- 内部结构整理与门禁补齐：`src/service.ts` 拆出 `marker-tools.ts`、`workflow-tools.ts`、`inspection-tools.ts`、`track-state-tools.ts`；新增 `src/project-root.ts` 统一根路径解析；新增 58 工具离线 MCP 契约快照测试、`native/plugin-src/` SHA-256 同步校验（`contract/plugin-src-manifest.json`）及离线 CI（`.github/workflows/ci.yml`）。对外工具名、参数与权限行为不变。
- 验证：类型检查和离线测试 260/260 通过，离线 doctor 通过（58 个工具）；音频导入预检和提示已用那次的真实 7.1.2 素材核对过。本次结构整理未在 Pro Tools 上实机验证。

## 0.4.0 · 2026-11-27 — 独立成仓

- 从 ControlWorkbench 仓库（`apps/protools/protools-mcp/`）迁出为独立工程，工具与参数不变。迁出前的变更历史见 `INTERFACE_CHANGES.md` 与 `docs/validation.md`。
- 原生界面桥改为从仓内 `native/plugin-src/`（Stream Deck 插件原生桥源码与命令表副本）编译，可用 `PT_MCP_PLUGIN_NATIVE` / `PT_MCP_PLUGIN_CATALOG` 指向插件检出。
- PTSL 连接契约副本放在 `contract/ptsl-contract.json`，检查并入 `npm test`（`test/ptsl-contract.test.ts`）。
- `get_server_status` 版本 `0.4.0`，`limitations` 写明 `ui_*` 与 `hui_*` 的实际边界。
- 验证：离线 250/250、类型检查、离线 doctor 通过（58 个工具）；原生桥从仓内副本带本地证书重编，自测 23/23，命令表与迁出前一致。未在真实 Pro Tools 上验证。
