# Pro Tools MCP 接口变更记录

给**不负责 MCP 的会话和客户端**看的：工具有没有新增、删除、改名、改参数、改权限归类，或者出现了更好的调用流程。
只记对调用方有影响的变化，内部重构不记。最新的写在最上面，每条一到三行。

改了 `src/server.ts`、`src/ptsl/capabilities.ts`、`src/policy.ts` 里对外可见的东西，就在**同一次提交**里加一条。
调用方每次拉取后只需要看这个文件的新增部分：`git diff <上次同步的提交>..main -- INTERFACE_CHANGES.md`。2026-11-27 起本工程独立成仓，此前的提交号属于原 ControlWorkbench 仓库。

格式：`- 日期 提交 [新增|删除|改名|改参数|改权限|流程] 内容。对调用方的影响。`

## 记录

- 2026-12-06 `main` [流程] `ui_invoke` 的 `audiosuite_analyze` / `audiosuite_render`：Pro Tools 处理音频期间按钮应答超时，此前返回 `ok:false`、`delivered:null`、`audio_suite_button_press_unknown`（结果未知）；现在按下已被接收时返回 `ok:true`、`delivered:true`、`outcome:"action_delivered_processing"`（处理仍在进行，`verified` 仍为 false）。按下前被拒的原因细分出 `pro_tools_not_frontmost`、`expired_deadline`，按钮明确拒绝时为 `audio_suite_button_press_refused`。需重编界面桥（`native/build.sh`）并重启客户端才生效。
- 2026-12-06 `main` [改参数] `set_track_state`（`state` 为 `mute`/`solo`）与 `hui_strip_switch`（`switch` 为 `mute`/`solo`）新增可选 `groups_suspended`。发送前服务经界面桥读编辑窗口编组列表（`EdGp`）：有生效的编组（启用且未挂起）就报 `Refused before sending anything: … group(s) are enabled`，什么都不发；挂起（⌘⇧G）或停用编组后列表不再显示启用，原样再调即放行。`groups_suspended:true` 跳过这道检查（`warnings` 里 `MIX_GROUPS_ASSERTED_SUSPENDED`），只在列表仍显示启用而用户确认改动不会被编组带走时用。读不到列表时（界面桥没装、编辑窗口没开）照常写并给 `MIX_GROUPS_UNKNOWN`。`ui_get_state` 的 `active_mix_groups` 含义随之明确为“启用且未挂起”。此前会先扩散再报错的调用，现在会在发送前被拒。
- 2026-12-06 `main` [流程] `Collateral changes detected` 报错末尾新增 `Pre-write states …` 一段：每条被带动的轨原来的 `mute`/`solo`（JSON，最多 200 条），挂起编组后逐条用 `set_track_state` 设回。
- 2026-12-06 `main` [新增] 写前快照：各可写档位下，第一次写入每个已存盘版本前，服务把磁盘上的 `.ptx` 复制到 `~/.protools-mcp-control/snapshots/`（每工程留 20 份，同一存盘版本只留一份，`PT_MCP_SNAPSHOTS=off` 关闭）。返回 `warnings` 里新增 `PRE_WRITE_SNAPSHOT`（带 `snapshot.path`）或 `PRE_WRITE_SNAPSHOT_FAILED`（写入照常）；`get_session_info` 的 `security` 新增 `pre_write_snapshots`。`RELAXED` / `FULL` 的 `guidance` 不再说“不先备份”，改为“不用自己备份，服务留了快照”。

- 2026-12-05 `main` [新增] 安全档位：`set_security_level`（`level` 取 `READONLY` / `GUARDED` / `RELAXED` / `FULL`，不带则只读当前档位），`get_session_info` 与 `get_server_status` 返回里新增 `security`。默认 `GUARDED`，行为与此前一致。选择存在 `~/.protools-mcp-control/security.json`，本机各客户端共用、立即生效；`PT_MCP_SECURITY` 设默认，`PT_MCP_SECURITY_MAX` 设上限。Claude Code 里的 `/security <档位>` 由 `npm run install-skill -- --client claude` 安装。
- 2026-12-05 `main` [改参数] 所有写工具的 `expected_session_path` 在发布的参数表里改为可选：`GUARDED` 下缺省仍被拒（`Invalid expected_session_path: it is required`），`RELAXED` / `FULL` 下由服务按当前工程补上；明确传了就照常核对。
- 2026-12-05 `main` [流程] `RELAXED` / `FULL` 下，`ui_invoke`、`ui_adjust` 和五个界面实验流程在动作发出前被拒（`delivered:false` 且原因是失焦、选区或目标变化、界面被占用等瞬时状态）时自动重试 3 / 8 次，成功的返回里带 `auto_retries`。已发出或结果未知的动作不重放。
- 2026-12-05 `main` [改权限] `FULL` 下：不再要求走带停止且未待录；上一条写入结果未知不再拦后续写入（返回 `UNSETTLED_WRITE_IGNORED` 警告）；`QuitProTools`、批处理和需要 Private API 的命令可经 `execute_command` 交给主机。连接注册、授权、API 激活在任何档位都拦截。`READONLY` 下所有写权限失效。以上只有离线测试。
- 2026-12-05 `main` [新增] `ui_atmos_object_experimental` 新增动作 `assign_object`（`track_id`、`object_name`、`acknowledge_track_is_not_lfe`）：把单声道轨接到 I/O 渲染器页已建好的对象并切到对象模式，读回路径与模式。26.11.2 实机跑通。轨道头没有 Object 列时报 `object_column_not_visible`。
- 2026-12-05 `main` [流程] `hui_set_fader` 的核对容差从 32 放宽到 64：Pro Tools 回显的推子位置只有 512 级（32 的整数倍），与请求值最多差 48。`hui_get_state` 未连接时的说明补上“接收列表里没有端口就先在 MIDI 输入设备里启用”和“多个 HUI 各管 8 条”。
- 2026-12-05 `main` [流程] `session_command create` 没给 `is_cloud_project` 时自动补 `false`（26.11.2 缺这个字段只回“UnknownError: is_cloud_project”），结果带 `defaulted`；新建后工程名与 `<位置>/<名称>/<名称>.ptx` 一致且文件在盘上才 `verified:true`；`close` 之后确认没有工程打开即 `verified:true`。
- 2026-12-05 `main` [流程] `ui_send_experimental` 与 `ui_plugin_experimental` 已在 26.11.2 中文界面实机跑通（发送：assign 总线/输出、`new_aux`、`read_level`、`set_level`；插件：insert、remove、open、read_parameter、set_parameter）。前提：编辑窗口显示发送栏。新错误码 `send_slot_not_visible`、`insert_slot_not_visible`（轨道太矮，调高后重试）。`set_level` 的 `db` 写入按 0.1 dB 原始格逐步逼近，不在格上的值落到最近一格并报 `readback_mismatch`。`new_aux` 读回新增 `new_aux_track`，与 `slot_assignment` 都 matched 才 `verified`。`plugin_name` 可写不带格式后缀的名字，同名多格式时写完整菜单项文字。
- 2026-12-05 `main` [新增/流程] `ui_track_structure_experimental` 新增动作 `move_to_top_level`（把文件夹里的轨道移出到顶级，无额外参数，实机跑通）。`reorder` 改为发送前一律拒绝（`reorder_unavailable`）：Pro Tools 不认程序发出的拖拽，同级重排请用户手动拖。轨道在折叠文件夹里时报新错误码 `track_in_closed_folder` 并给出要展开的文件夹 ID。路由文件夹勾分配时新增读回 `readback.folder_routing`，核对上才 `verified:true`。
- 2026-12-05 `main` [流程] `media_command export_clips` 现在返回 `output_check`（写出的文件、声道、采样率、位深、时长）；一个文件都没写时带 `CLIP_EXPORT_WROTE_NOTHING` 警告。导出前先用 `select_tracks` 的 `select_all_clips` 选中片段，时间线范围选区不够。
- 2026-12-05 `main` [删除/改权限] 删除五个工具，工具总数 81→76：`get_playlist_elements`、`get_track_automation_curve`、`export_track_automation_curve`、`set_track_automation_curve_experimental`、`inspect_automation_curve_file`；`transport_command` 去掉 `begin_scrub`/`continue_scrub`/`end_scrub`，`event_command` 去掉 `install_menu_handler`/`uninstall_menu_handler`。对应的 9 条 PTSL 命令（`GetPlaylistElements`、`GetTrackControlInfo`、`GetTrackControlBreakpoints`、`SetTrackControlBreakpoints`、`BeginScrub`、`ContinueScrub`、`EndScrub`、`InstallMenuHandler`、`UninstallMenuHandler`）改为 `blocked`，`execute_command` 也发不出去；能力表归到 `private-api` 组（功能组 27→26）。
  原因：它们要 Avid Private API，Pro Tools 26.11.1 与 26.11.2 实机都回“Private API has not been enabled in this session”，普通用户用不了。写音量自动化改用 `hui_write_fader_ramp`；看播放列表里的片段改用 `get_timeline_clips`。`get_track_playlists` 不变。错误码 `private_api_not_enabled` 不再由工具返回。
- 2026-12-05 `main` [改参数] `ui_clip_gain_experimental`、`ui_send_experimental`、`ui_plugin_experimental`、`ui_track_structure_experimental` 的工具清单现在带完整参数定义（此前是空参数表，带对象或数组的参数会被客户端当成字符串）。字段和取值没有变，各 `action` 需要哪些字段写在 `action` 的说明里。
- 2026-12-05 `main` [流程] `play` 发出后最多等 2.5 秒确认播放；超时报“已发送、未确认”，不要重发。`edit_timeline` 的 `paste` + `clear_first:true` 现在可用于范围选区。`create_tracks` 建基础文件夹不再误报 `insertion_unverified`。
- 2026-12-05 `main` [流程] 实验界面工作流在 26.11.2 中文界面上能通过走带检查了，但尚无一个实机走到写入；首次切前台的调用可能报 `session_changed`（什么都没发）。
- 2026-12-04 `main` [新增] 六个只读工具，工具总数 75→81，既有工具的名称、参数和权限都没有变。五个离线工具不连 Pro Tools、不需要权限：`inspect_session_file`（读已保存的 `.ptx` 与备份：`section` 为 `summary`/`tracks`/`placements`/`clips`/`media`/`markers`/`io`）、`compare_session_files`（`old_path`、`new_path`，轨道按 ID 配对）、`list_session_backups`（`session_path`，可选 `summarize`）、`read_transcripts`（`AnalysisData.ptadb`，可选 `query` 检索）、`read_waveform_cache`（`WaveCache.wfm`，按 `index`/`media_id`/`filename` 取峰值，可选 `active_above_dbfs`）。
  它们读到的是文件上次落盘的内容，不含未保存的改动；工程开着时现状仍以 `get_*` 工具为准。`inspect_session_file` 返回的轨道 `id` 与 `get_track_list` 的 ID 相同。转写里的 `start_sample` 是素材文件内的位置，不是时间线位置。
- 2026-12-04 `main` [新增/流程] `get_session_changes`（只读，无需权限）：报告打开的工程从上一次调用到现在的变化。第一次调用、换工程后的第一次调用和 `reset:true` 只记基线。默认比较 `transport`、`selection`、`tracks`、`markers`、`clips`；`timeline` 需显式列出（会跑一次工程文本导出，只含音频轨）。因 26.11.1 不投递事件，需要“变了什么”时用它，不要依赖 `event_command`。基线存在服务进程里，重启后重记。
- 2026-12-04 `main` [流程] `create_marker` 读回只比较调用方指定的字段；`edit_marker`、`delete_marker` 支持命名标尺标记，轨道标记仍明确拒绝。
- 2026-12-04 `main` [改参数] `PollEvents` 的 `params.timeout_ms` 可选，范围为 100–60000 毫秒；到期返回 `events: []`、`timed_out: true`、`timeout_source: "client_deadline"` 和 `waited_ms`。
- 2026-12-04 `main` [改参数/流程] `SubscribeToEvents` 的 `events` 必须非空，每项需有 `event_id`；轨道事件可传 `track_id`（编码进 `event_data_json`）。26.11.1 实机确认宿主接受 11 种事件订阅，但未观察到事件投递。
- 2026-12-04 `main` [流程] 无外部渲染器时调用 `ShowRendererWindow` 会打开模态 I/O 设置并阻塞 PTSL；超时后按“取消”关闭，不要按 Esc。
- 2026-12-04 `main` [流程] `transport_command stop` 在非停止状态发送，已停止时不发送。`stop`、`toggle_record_enable`、`play_half_speed`、`record_half_speed`、`begin_scrub`、`end_scrub` 发送后最多轮询读回 2.5 秒；超时只报告“已发送、状态未确认”，不要重发。`continue_scrub` 只返回状态快照，不标记为已验证。
- 2026-12-04 `main` [改参数] `create_audio_clips` 的源范围位置必须是整数；字符串形式不被 Pro Tools 接受。
- 2026-12-04 `main` [改权限] Pro Tools 26.11.1 会以私有 API 未启用拒绝 `BeginScrub`；`ClearSpecial` 会以 `Forbidden` 拒绝，不要依赖它执行。
- 2026-12-04 `main` [流程] `CreateAudioClips` 创建的片段不进入撤销历史，且不能按 ID 删除；调用方不能假设可用常规撤销或按 ID 清理。
- 2026-12-04 `main` [流程] 实机验证 `UndoAll` 后配对 `RedoAll` 可恢复状态；使用这组操作时应成对执行。
- 2026-12-03 `main` [新增/改参数/流程] 26.11.1 描述符的 168 条 PTSL 命令中，161 条有专用工具或动作，7 条硬拦截。工具总数 70→75，新增 `get_media_info`、`delete_signal_paths`、`transport_command`、`event_command`、`get_batch_job_status`；既有工具保留旧参数，新原生动作使用 `action` 和 `params`。已接管的写命令不能走 `execute_command` 绕过检查。
  `event_command` 的动作共用同一连接，`poll` 打开限时服务端流。批创建、完成及取消仍拦截：描述符未给出可完整核验的批中命令绑定。运行 `npm run ptsl:coverage` 核对本机描述符及新增命令。
- 2026-12-03 `main` [新增/改权限/流程] 新增只读离线 `inspect_automation_curve_file`（69→70），唯一必填参数 `file_path` 是绝对本地 `.json` 路径，不读取工程。成功返回有效校验及来源/精确性、会话/轨道/控件、时基/单位、点数/范围/分段与警告/限制；非法文件返回 `ok:false` 与无效校验。
  自动系统权限可由 `PT_MCP_REQUEST_PERMISSIONS=0`/`false` 关闭；默认首次进入界面桥时申请，HUI/纯离线不触发。macOS 决定授权；完全磁盘访问设置页自动打开最多一次，手动 `ui_request_permission` 始终可重开，默认授予全部类别不变。
  未分类 PTSL 命令归 `advanced` 并标注未分类，要求走带停止且未录音待命；退出、注册/授权/激活、批执行/控制继续硬拦截，`GetBatchJobStatus` 只读。已知私有查询仍发宿主且不绕过授权拒绝，146/150 仍用专用实验写工具。`acknowledge_foreground_control`、`acknowledge_unverified_write_semantics`、`acknowledge_host_limitations` 可省略（传入须为 `true`）；`confirm_audio_processing` 省略默认同意、`false` 拒绝。保留 `acknowledge_track_is_not_lfe` 事实输入及精确路径、停带/未待命、锁、单次发送、读回、不重放约束。

- 2026-12-03 `main` [新增] 七个始终注册的实验工具（62→69）：`set_track_automation_curve_experimental`、`create_signal_path_experimental` 及五个 `ui_*_experimental`（Clip Gain、Send、Plugin、轨道结构、Atmos Object）。都要求精确工程路径、权限及走带停止/未待命；界面调用在该阶段曾要求显式前台确认。宿主接受、送达与独立读回分别报告；失败或结果未知不重放。这些接口尚未实机验证，界面结构无法证明时拒绝。
- 2026-12-03 `main` [流程] `execute_command` 对 `SetTrackControlBreakpoints`、`CreateSignalPath` 及别名返回 `dedicated_tool_required`，须使用相应实验工具；`QuitProTools` 继续硬阻断。界面实验工作流自己持有 `/tmp/cw-pt-ui.lock`，调用前不要手工持锁。

- 2026-12-03 `main` [新增] `get_track_playlists`、`get_playlist_elements`（只读，两项合计 60→62 个工具）。`get_track_playlists` 以 `track_id` / `track_name` 二选一；名称在完整轨道快照中必须精确唯一，传给 PTSL 154 的只有 `track_id`。返回 `track_id`、`track_name`、宿主原样 `playlists` 与分页字段。
  `get_playlist_elements` 以 `playlist_id` / `playlist_name` 二选一；名称原样交宿主，不保证全工程唯一。`start_time`、`end_time` 同时提供或同时省略，各自严格为 `{location,time_type}` 且单位一致；`time_format` 限八个具名 `TLType_*`（不含 Unknown，默认 `TLType_Samples`）。返回实际选择器、原样 `elements_list`、`time_format` 与分页字段。
  两工具每次只取一页，默认 `offset=0`、`limit=50`；`offset` 为非负 int32，`limit` 为 1–500。按实际返回行数推进 `next_offset`，不以 `total` 等于当前页行数判定结束；结果附 `pagination_response`、`offset`、`limit`、`has_more`、`next_offset`、`session`、`warnings`。错误保留 PTSL 明细；MCP 错误为 `isError:true`、`verified:false`。`private_api_not_enabled` 仅在目标命令返回 `Failed` + `CannotBeDone` 且含精确宿主提示时分类；`unsupported_command` 单独分类。
- 2026-12-03 `main` [改参数] `create_tracks` 保留原参数；新增可选 `insertion_point_position`：`TIPoint_Before` / `TIPoint_After` 需同时给 `insertion_point_track_name`，`TIPoint_First` / `TIPoint_Last` 禁止该锚点。省略位置仍为原有 `Last` 行为和返回；显式位置成功时新增 `insertion`，写后按完整轨道列表核对新轨同父文件夹及精确同级位置，并确认原轨顺序和父文件夹不变。保留原有工程路径、`tracks` 与 armed 写保护和单次发送；预检不符不发送，核对不符返回 `insertion_unverified` 且不重发。26.11 历史验证仅覆盖原生 `After`：以文件夹成员为锚时插入既有非空文件夹，以文件夹自身为锚时同级排列。
- 2026-12-03 `main` [流程] 本次不新增高层 `set_track_automation_curve` 或 `create_signal_path`：前者的 150 请求未能确定替换/合并、范围端点、空数组与角色语义，149 私有 API 门控不能证明 150 的回包契约；后者的 146 回包不能自证创建结果，导出仅列名称、输出分配仅列 ID、`renderer-out` 也不是完整清单，26.11 的 Bus 未实现，Object/Bed 需要内置渲染器且不等于 Atmos 映射。两者留待后续阶段实验或界面桥实施，并非永久能力结论。
  当时 Clip Gain 绝对值/包络、send、轨道插件插入及静态参数、已有轨道移动/排序、完整 Atmos 也尚未交付；后续实验入口见上方新增记录。`Quit` 仍由写保护硬阻止。既有原生限制与风险证据见 `docs/validation.md:14-15`、本文件历史记录及 `skills/protools-control/references/recipes.md`。
- 2026-12-03 `main` [新增] `export_track_automation_curve`（`export` 权限，59→60 个工具）：要求已打开且匹配的 `expected_session_path`，以及 `track_id` / `track_name` 二选一、已有绝对 `output_directory` 和单层 `.json` `file_name`。只导出主输出 Volume 的 PTSL 断点为 `automation-curve.v1` 文件；不改工程、不覆盖已有文件。保留宿主原始值且 `value_unit:"host_unspecified"`；样点坐标必要时由宿主换算，JSON 不含工程绝对路径。需要 Avid Private API 授权，未授权报错不改走 HUI。此阶段没有授权后实机数据，也没有 AAX 产物；沿用现有 npm 构建与 MCPB 打包。
- 2026-12-03 `main` [新增] `get_track_automation_curve`（只读，58→59 个工具）：`track_id` / `track_name` 二选一。不传控件参数或传 `control_type:"volume"` 时读主输出音量；也可单独传版本匹配的目录所定义的 `control_id`。返回 `track_id`、`track_name`、`control_id`、`control_info`、`breakpoints`、`ptsl`（宿主 PTSL 版本）、`session`、`warnings`，以及 `source:"ptsl"`、`exact:true`、`value_unit:"host_unspecified"`。保留宿主原始 `TimelineLocation` 和数值，不按 dB 解释；按时间升序，同一排序位置保留宿主顺序，无点返回 `[]`。
  失败返回 `isError:true`；已归类的失败可读 `structuredContent.error_code`。`private_api_not_enabled` 附 `authorization.contact`（`audiosdk@avid.com`）、`authorization.sdk_url` 与宿主原始错误，不换用 HUI。其他错误码：`unsupported_command`、`session_changed`、`track_not_found`、`ambiguous_track`、`invalid_track`、`invalid_control`、`catalog_unavailable`、`invalid_host_response`。
- 2026-12-02 `main` [流程] 当时服务启动不再申请界面桥权限；移除 `PT_MCP_REQUEST_PERMISSIONS` 与 MCPB `request_permissions` 配置。仅显式调用 `ui_request_permission` 或由用户从仓库根目录运行 `native/build/self-responsible native/build/PTUIBridge.app/Contents/MacOS/PTUIBridge --request-permissions` 时申请缺失权限：辅助功能（macOS 27 名为 System & App Protection Override）可弹系统提示，完全磁盘访问缺失时打开设置页并在访达选中桥。工具返回字段不变：`ui_request_permission` 保留 `trusted`、`full_disk_access`、`full_disk_access_settings_opened`，`ui_get_state` 保留 `full_disk_access`。
- 2026-12-01 `main` [改参数] `ui_get_state` 的 `mix_groups` 修正：编组列表每行的选中状态指示按钮（`Track selection partially contains group` 等）不再被当成组名，组名按钮（`Active a - BGM`）才算；某一行认不出组名时 `mix_groups` 与 `active_mix_groups` 为 `null`（未知），不再给出可能漏掉启用编组的列表。需重跑 `native/build.sh`。
- 2026-12-01 `main` [流程] 界面桥的正本移到本仓库 `native/ui-bridge/`（Swift 源码、协议说明、命令清单 `commands.json`、单元测试），`native/build.sh` 不再读取任何别的工程；`PT_MCP_PLUGIN_NATIVE`、`PT_MCP_PLUGIN_CATALOG` 两个环境变量取消。工具与参数不变。

- 2026-12-01 `main` [改参数] `qc_audio_files`：RIFF 头声明的长度只比文件多 1 字节、而所有块都完整落在文件内时，不再判 `WAV_STRUCTURE_ERROR`，改为 `info` 级的 `WAV_HEADER_IRREGULAR`，每个文件的 `wav` 新增 `structure_notes`。真正截断的文件照旧判失败。`delivery_manifest` 与导出核对读到的 WAV 信息同样放宽。

- 2026-12-01 `main` [流程] 新增写给调用方的 Skill：`skills/protools-control/`（Pro Tools 的操作逻辑、调用顺序、58 个工具说明、可照抄的参数、只能走界面的事、报错对照、后期工程惯例）。用 `npm run install-skill -- --client <codex|claude|antigravity|omp|agents>` 装进客户端。**用这些工具干活前先读它**，不要靠翻源码或试错找参数。
- 2026-12-01 `main` [改参数] MCP 握手的 `instructions` 增加一句指向这份 Skill；`get_server_status` 新增 `usage_guide{skill, path, note}`，`path` 是本机 `SKILL.md` 的绝对路径（找不到时为 `null`）。只读，其余字段不变。

- 2026-11-29 `main` [改参数] `ui_get_state` 新增 `dialog_titles`（弹窗/Sheet 标题列表）、`mix_groups` 与 `active_mix_groups`（只读解析编辑窗口 `EdGp` 编组列表行启用状态及 `<ALL>`/`<全部>` 标记；全局 `⌘⇧G` 挂起状态仍不可读）；`ui_invoke`/`ui_adjust` 被弹窗拒发时 `helper_state` 附带 `dialog_titles`，`session_command open` 加载被弹窗挡住时直接报出弹窗标题。需重编 `PTUIBridge.app`（本机已完成签名重编）。
- 2026-11-29 `main` [流程] 离线工具（`qc_audio_files`、`delivery_manifest`、`parse_edl`、`compare_edl`）支持客户端 `AbortSignal` 取消，中途取消会立即终止正在运行的 `ffmpeg`/`ffprobe` 或哈希读取且不写出半截报告。写守卫的 `expected_session_path` 与 `PT_MCP_EXPECTED_SESSION_PATH` 统一按 Unicode `NFC` 归一化比对中文工程路径（仍要求精确原路径、拒绝软链别名）。
- 2026-11-29 `main` [流程] 客户端取消排队或预检中的调用时，尚未提交的首个写操作会停止。已经派发的写入继续完成读回与收尾。原生 UI 返回 `ok:false` 时，MCP 设置 `isError`，保留部分执行信息。交付状态未知时 `delivered` 为 `null`。
- 2026-11-29 `main` [流程] 切换工程前会检查目标 .ptx 可读，并识别指向当前工程的路径别名。导入预检接受描述符支持的字段别名。导出按目标目录前后变化核对文件，BounceTrack 优先核对宿主给出的路径。
- 2026-11-29 `main` [流程] 轨道、剪辑和标记列表可通过 `next_offset` 翻过第 10,000 行。当前页不足以确定精确总数时，`total` 为 `null`。时间码标签保留工程起始子帧，导出轨道标签有多个候选时返回空 ID。
- 2026-11-29 `main` [流程] HUI 写操作在原生桥核对当前分组和条带名，推子及开关用本次写入后的宿主反馈验证。升级时需重建 HUI 桥。CLI 按长任务所需时间等待，失败返回非零退出码。
- 2026-11-29 `main` [流程] 音频 QC 对缺失的必需测量项返回警告，对截断 WAV 返回失败。压缩 WAV 的帧数和时长只在有可靠计数时返回。EDL 按轨道和素材事件比对，识别需人工复核的变速段。混合 DF/NDF 时按共同零点比较帧数，两版分别显示自己的时间码。

- 2026-11-28 `main` [流程] MCP 握手新增 `instructions`，写明哪些事没有工具、只能走界面：把轨道移进文件夹（轨道菜单“移动至新文件夹...”）、外部渲染器下的杜比全景声 Object（I/O 建对象，编辑窗口“对象”列切换），以及 I/O 窗口里按 Esc 会丢掉全部改动。完整步骤见 `docs/ui-workflows.md`。`create_tracks`、`set_track_outputs`、`media_command` 的描述同步补了一句。
- 2026-11-28 `main` [流程] `media_command import_data`（`IType_Audio`）发送前检查：导入到新轨（`MDestination_NewTrack`）时缺 `audio_data.location_data` 会直接报错并给出示例，`file_list` 必须是绝对路径。源文件里有超过 2 声道、又没写声道布局的 WAV 时，返回值带 `import_notes`：Pro Tools 会按声道拆成单声道轨，除非用户要求，否则不要合并。
- 2026-11-27 独立成仓 [流程] 本工程从 ControlWorkbench 迁出为独立仓库，工具与参数不变。客户端改指向新位置的 `scripts/launch.mjs`；契约测试并入 `npm test`（`test/ptsl-contract.test.ts`）。
- 2026-11-27 `claude/protools-mcp` [改参数] `get_server_status` 的 `version` 与 MCP 握手里的服务版本改为 `0.4.0`（与 `package.json` 同源），`limitations` 不再说“界面控制未实现”，改为写明 `ui_*` 只能发固定命令表、`hui_*` 需在 Pro Tools 里设好 HUI 外设且推子值不是 dB。只读，调用方式不变。
- 2026-11-26 `claude/bold-davinci-2dc719` [流程] `edit_timeline` 目标轨的任一上级文件夹收起（`is_open:false`）时**发送前拒绝**，报错给出要展开的文件夹 ID（Pro Tools 会接受但不改任何东西）；编辑后编辑选区里一条轨都不剩时报错，不再当成功。`select_tracks` 选中收起文件夹里的轨时返回 `collapsed_folders` 与 `collapsed_folder_warning`。
- 2026-11-26 `claude/bold-davinci-2dc719` [改参数] `edit_timeline` 新增 `clear_first`（仅 paste）：先 Clear 选区、再核对选区、再 Paste，剪贴板不变。不传时若分层编辑开着，结果带 `layered_editing_note`：粘贴内容为空的地方，旧片段会留下（如露出没淡化的尾巴）。
- 2026-11-26 `claude/bold-davinci-2dc719` [流程] `import_data` 的预设引导更新：在“要导入的轨道数据”里勾选（对白合并：片段和媒体、片段增益、片段特效），用 Librarian 菜单“设置存储为…”保存，默认存到 `~/Documents/Pro Tools/Pro Tools Presets/Track Data to Import/`；报错会列出该目录里的预设。片段特效只能靠预设带入。

- 2026-11-26 `claude/bold-davinci-2dc719` [改参数] `session_command open` 新增 `save_current`（默认 false）：先关当前工程且**默认不存盘**，再打开（原来 Pro Tools 会静默保存当前工程，备份副本还会写出 `X.恢复.ptx`）。返回 `previous_session`（`file_modified`、`ptx_written`）。`close` 也返回 `disk_check`。`execute_command OpenSession` 在已有工程打开时改为拒绝。
- 2026-11-26 `claude/bold-davinci-2dc719` [流程] `session_command open` 等加载完成（`wait_seconds` 默认 600）：OpenSession 15 秒不回话时改为轮询工程路径确认，`verified:true`。等不到时报错写明 PACE “Software Activation” 窗口（经 `ps` 识别，早停）和 Pro Tools 对话框（标题待原生桥支持），并挡住其他写操作，直到 `get_session_info` 看到工程打开（返回 `pending_open`）。**不要重发 open。**
- 2026-11-26 `claude/bold-davinci-2dc719` [改参数] `get_session_info` 没有打开的工程时返回 `session: null`（原来报 `CEType_PT_NoOpenedSession`）。
- 2026-11-26 `claude/bold-davinci-2dc719` [流程] `media_command import_data`（`IType_Session`）发送前一次列出所有缺失字段，并检查源 .ptx 与 `track_data_preset_path` 存在、预设不是 JSON。预设只能在 Pro Tools 的导入工程数据对话框里用轨道数据的 Librarian 菜单保存（加密 .ptpreset），无法随工具附带；报错会列出 `Pro Tools Presets` 下名字含 import/track data 的预设。关工程会清空剪贴板，跨工程 copy→paste 必然失败，改用 import_data。

- 2026-11-26 `claude/bold-davinci-2dc719` [改参数] `media_command` 新增 `wait_seconds`（10–14400）。`export_mix`、`bounce_track` 默认等 3600 秒（PTSL 离线导出完成才回话，原来 10 秒必然超时）；完成后返回 `output_check`：`params.location_info.directory` 里以 `params.file_name` 开头、调用开始后写出的文件，WAV 附声道、采样率、位深、时长。等待超时时报错提示宿主可能仍在导出，不要重发。
- 2026-11-26 `claude/bold-davinci-2dc719` [流程] `ui_adjust clip_gain`：换选区后的第一次调用若中途报 `clip_gain_selection_changed`，而 PTSL 读到的选区与轨道没变，会对剩余步数续发一次（`continued_after_selection_check`）；选区真变了则不续发，返回 `remaining_ticks`。
- 2026-11-26 `claude/bold-davinci-2dc719` [改参数] `ui_adjust clip_gain` 的 `value_before` 不再是标签文字 "Clip Gain"（读不到时为 `null`）；新增 `estimated_change_db`（按默认 0.5 dB/步估算）。片段的绝对增益仍读不到。
- 2026-11-26 `claude/bold-davinci-2dc719` [改参数] `get_timeline_clips` 新增 `track_ids`（1–256 条，与 `track_id` 二选一），与 `select_tracks` 一致。
- 2026-11-26 `claude/bold-davinci-2dc719` [流程] `edit_timeline fades` 会在选区内每个片段边界套用预设：首尾相接的循环片段每个接缝都会加淡出+淡入（凹陷可闻）。循环铺底只在首尾选小段做，选区长度就是淡化长度（已写进工具描述）。
- 2026-11-26 `claude/bold-davinci-2dc719` [新增] `get_signal_paths`（只读）：按类别列出信号路径名字（bus/output/physical_out/renderer，来自导出源列表），并列出各轨正在用的输出 ID 及使用它的轨道；某 ID 的使用者都直属同一个路由文件夹时给出 `likely_folder_input`。PTSL 没有名字↔ID 的对照，两者只能并排给出，文件夹归属是推断。
- 2026-11-26 `claude/bold-davinci-2dc719` [改参数] `create_tracks` 返回新增 `default_outputs`（新轨默认输出）、`routing_warnings`（默认输出落在别的路由文件夹总线上时，路由文件夹另提示反馈回路风险）、`routing_note`。在路由文件夹里新建的轨不会自动接文件夹总线，需自己 `set_track_outputs`。
- 2026-11-26 `claude/bold-davinci-2dc719` [流程] `set_track_outputs`/`clear_track_outputs` 读回不符时会再读，最多 5 次、约 3.2 秒，返回 `readback_attempts`。在 Pro Tools 界面里改路由（如“移动至新文件夹”）后，`get_track_outputs` 头几秒可能读到旧值，要再读一次。
- 2026-11-26 `claude/bold-davinci-2dc719` [改参数] `get_session_report` 的 `summary` 段也支持 `fields`（键名或点路径，如 `"host_counts.audio_tracks"`）。
- 2026-11-26 `claude/bold-davinci-2dc719` [流程] `CreateSignalPath` 在 26.11 上建 Bus 返回“尚未实现”，建 Object/Bed 要求开内置渲染器；`describe_command`/`get_capabilities` 现标为 `known-host-limitation`。建总线请走 Pro Tools 界面：发送选择器里的“新轨道…”一步建好辅助轨、总线和发送。
- 2026-11-26 `claude/bold-davinci-2dc719` [流程] 单轨 mute/solo 前挂起编组：`ui_invoke command:"track_suspend_groups"`（发 ⌘⇧G，开关式，状态读不回）。**前提是主目录重跑过 `native/build.sh`**（需本地签名证书，否则辅助功能授权失效），截至本条尚未重跑。连带变化报错里已写明这个入口。
- 2026-11-25 `claude/bold-davinci-2dc719` [流程] 修误报：`rename_track` 改文件夹名时，子孙轨的 `parent_folder_name`/`parent_folder_id` 跟着变不再算连带变化；`set_track_state state:"open"` 开关文件夹时，文件夹本身和子孙轨的选中状态（`is_selected`/`has_edit_selection`）变化也不再算。两者改记到 `warnings`（`FOLDER_MEMBERS_UPDATED`、`FOLDER_SELECTION_CHANGED`）。mute/solo 等其他字段的连带检测不变；连带错误现在会列出每条轨变了哪些字段。
- 2026-11-25 `claude/bold-davinci-2dc719` [改参数] `get_track_outputs` 新增 `track_ids`（1–256 条，与 `track_id` 二选一）：逐轨读取，返回 `tracks[{track_id,track_name,signalpath_ids}]` 与 `skipped[{track_id,reason}]`（基础文件夹、视频轨为 `no_output_section`，另有 `not_found`、`read_failed`）。不要再用 `execute_command GetTrackMainOutputAssignments` 批量查：宿主回的是一个不分轨的平铺列表，且混进文件夹整次失败。
- 2026-11-25 `claude/bold-davinci-2dc719` [改参数] `set_track_outputs`/`clear_track_outputs`：未激活轨在发送前就被拒，报错给出做法；新增可选 `activate_temporarily:true`（另需 `tracks` 权限），自动“激活→改输出→恢复未激活”，每步回读；中途失败不回滚，报错写明轨道停在激活状态。
- 2026-11-25 `claude/bold-davinci-2dc719` [改参数] 列表工具的 `fields` 支持点路径（如 `"track_attributes.is_muted"`）；`get_track_list` 还可直接写 `is_muted`、`is_soloed`、`is_hidden`、`is_inactive`、`is_selected`、`is_open` 等轨道属性名，返回键与传入的名字一致。
- 2026-11-25 `claude/bold-davinci-2dc719` [改参数] `list_commands` 默认只返回 `{name, permission, read_only}`，新增 `next_offset`；需要 ID、类型、策略原因时传 `detail:"full"`（每页最多 20 条，超过会被压到 20）。

- 2026-11-25 `claude/protools-mcp` [新增] `ui_invoke` 可用的命令随共用桥新增 `audiosuite_render`（按 AudioSuite 窗口的“渲染”）和 `audiosuite_analyze`（按“分析”，RX Connect 用它把选区发送到 RX），需要 `editing` 权限。两者会处理所选音频，**必须带 `confirm_audio_processing:true`**，否则拒绝且不发送；结果从不标记为已验证，调用后请自行比较片段列表与时间线。
- 2026-11-25 `claude/protools-mcp` [改参数] `ui_invoke` / `ui_adjust` 被拒时返回里新增 `helper_state`（前台、对话框、文本焦点、工程是否打开），用来区分失焦、弹窗和工程变化；返回里不再带内部身份令牌。
- 2026-11-25 `claude/protools-mcp` [流程] `ui_invoke` 打开或关闭 AudioSuite 窗口时，首次调用可能因 Pro Tools 刚被切到前台而被拒（`audio_suite_context_changed` 或文本焦点未知），此时没有发出动作，读一次 `ui_get_state` 确认状态干净后原样重试即可。
- 2026-11-25 `claude/protools-mcp` [流程] **`hui_*` 工具暂不要启用**：在有常驻方案之前不要在 Peripherals 里添加 HUI 控制器。虚拟端口随客户端进程退出而消失，届时 Pro Tools 可能弹“无法与 HUI 通讯”对话框打断正式工作。评估见 `docs/validation.md`，尚未实测。
- 2026-11-25 `claude/protools-mcp` [流程] **`set_track_state` 的 mute/solo 在编组启用时会连带整组**：实测在启用了覆盖全部轨道的编组的工程上，给一条轨静音会让所有轨一起静音（工具事后报“连带变化”错误，但改动已发生，且无法经 PTSL 逐轨恢复）。PTSL 读不到也挂不起编组。调用前请先让用户挂起编组（Suspend Groups），或确认没有启用的编组。
- 2026-11-25 `claude/protools-mcp` [流程] `spot_clips` 在 Pro Tools 26.11.1 上实测失败：`SpotClipsByID` 返回主机内部断言（`URegionListSelection.cpp` 118 行），片段没有被放置。原因未查明，暂时不要依赖它。
- 2026-11-25 `claude/protools-mcp` [流程] 修复：中文界面的主机上 `create_marker` 会建出标记却报“读回不符”，`edit_marker`/`delete_marker` 一律被拒（默认标记标尺的名字是本地化的“标记点”）。现已识别，三个工具在 `FOR_CLAUDE_2` 上实机通过。
- 2026-11-25 `claude/protools-mcp` [流程] 修复：`set_timeline_range` 与 `set_timeline_selection` 的 samples 形式在预卷位置晚于新起点时会报“读回不符”（选区其实已改）。现在预卷/后卷按长度随选区移动；主机自行调整卷边界时返回 `roll_positions_set_by_host: true`，不再算失败；真正不符时报错会指出是哪个字段。
- 2026-11-25 `claude/protools-mcp` [流程] 开工先调一次 `get_session_info`：现在同一次调用返回 `context`（播放状态、选区的 samples 与时间码、所选轨道（最多 25 条，另有 `selected_track_count`）、轨道数、标记数），不必再分别调 `get_transport_state`、`get_timeline_selection`、`get_track_list`、`get_markers`。只要身份时传 `context:false`。
- 2026-11-25 `claude/protools-mcp` [改参数] 列表类工具（`get_track_list`、`get_clip_list`、`get_markers`、`get_timeline_clips`、`get_session_report` 的各列表段）：默认 `limit` 由 100 改为 **50**；新增 `fields`（只返回指定字段）；返回里新增 `next_offset`（没有下一页时为 `null`）。轨道和标记的整行很大，建议总是传 `fields`，例如 `["id","name","type"]`。
- 2026-11-25 `claude/protools-mcp` [改参数] 时间单位：`get_markers` 每行新增 `start_timecode`/`end_timecode`，`get_timeline_clips` 每行新增 `start_timecode`/`end_timecode`，`get_edit_selection` 新增 `in_timecode`/`out_timecode`，`get_timeline_selection` 新增 `samples`。samples 是精确单位，时间码标签精确到 1/100 帧；丢帧或带 pull 的工程标签为 `null` 并附 `timecode_note`。
- 2026-11-25 `claude/protools-mcp` [改参数] `set_timeline_selection` 也接受 `start_sample`/`end_sample`（与 `start_time`/`end_time` 二选一）。samples 形式走精确选区写入，保留 pre/post roll，要求走带停止。
- 2026-11-25 `claude/protools-mcp` [改参数] 工具报错时，只要已读到当前工程，错误里会带 `current_session: {name, path}`，路径过期时可直接据此改正，不必再读一次。
- 2026-11-25 `claude/protools-mcp` [改权限] 未归类的命令现在真的被拒绝（`blocked`）。`da25f85` 的记录写了这一条，但代码当时仍把它们归到 `advanced`；本次补上实现和测试。
- 2026-11-25 `claude/protools-mcp` [新增] 虚拟 HUI 控台 5 个工具：`hui_get_state`（只读）、`hui_set_fader`、`hui_write_fader_ramp`、`hui_strip_switch`、`hui_bank`。推子值是 HUI 原始位置 0–16383，不是 dB；写操作必须带 `expected_strip_name`。需先运行 `native/build.sh`，并在 Pro Tools 的 Peripherals 里添加一次 HUI 控制器。尚未实机验证。
- 2026-11-25 `claude/protools-mcp` [新增] 辅助功能界面 4 个工具：`ui_get_state`（只读）、`ui_request_permission`、`ui_invoke`、`ui_adjust`。命令 id 与直连插件的 `catalog.json` 相同，权限按命令类别归类（edit/repair→`editing`，automation/mix→`mix`，window→`navigation`，session→`session`，tracks→`tracks`，transport→`transport`）。需先运行 `native/build.sh` 并给 “Pro Tools MCP UI Bridge” 辅助功能授权。尚未实机验证。
- 2026-11-25 `claude/protools-mcp` [新增] 离线工具 4 个，不连接 Pro Tools、不需要权限：`qc_audio_files`（响度、true peak、静音、格式，需 ffmpeg）、`parse_edl`、`compare_edl`（conform 变更清单）、`delivery_manifest`。
- 2026-11-25 `claude/protools-mcp` [新增] `get_session_report`（只读）：`section` 取 `summary`/`tracks`/`plugins`/`files`/`clip_sources`，提供每轨插入效果器、离线媒体、片段到源文件的对应。
- 2026-11-25 `claude/protools-mcp` [改参数] `get_timeline_clips`：修复中文界面主机上报错的问题；新增可选参数 `track_id`、`range_start_sample`、`range_end_sample`、`include_fades`、`include_sources`；每行新增 `muted`、`track_id`、`timestamp_sample`、淡变的 `fade_type`。原有字段不变，`state` 仍是主机的本地化原文，判断静音请用 `muted`。
- 2026-11-25 `claude/protools-mcp` [改参数] `get_session_settings` / `set_session_settings` 新增设置项 `tempo_mode`，值为 `{mode: STMode_Manual|STMode_Ruler, manual_tempo_bpm?, tempo_resolution?}`。读取在 2026.4.0 请求头下可用；写入未实测。
- 2026-11-25 `da25f85` [新增] 通用命令 `GetSessionTempoMode`（只读，无需权限）、`SetSessionTempoMode`（需 `session` 权限），经 `execute_command` 调用。来自 Pro Tools 26.11 描述符。
- 2026-11-25 `da25f85` [改权限] `QuitProTools` 列为禁止命令，任何权限下都不能调用。
- 2026-11-25 `da25f85` [改权限] 描述符里未归类的新命令不再默认落到 `advanced` 权限，改为拒绝；遇到“未归类”报错说明需要先在 `src/capabilities.ts` 里归类。
- 2026-11-25 `da25f85` [流程] 新增 `shared/ptsl/contract.json` 与 `shared/ptsl/test_ptsl_contract.py`：插件和 MCP 两份 PTSL 连接实现的共同契约，改连接参数后跑这个测试。
