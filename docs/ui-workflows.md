# Pro Tools 界面工作流与历史手工路线

五个 `ui_*_experimental` 工作流尝试片段增益、发送、插件、轨道结构和外部 Renderer Object。按用户已交代的任务直接做；前台切换和实际结果在完成后汇报。仍要求精确工程路径、走带停止且未录音待命。原生请求期间持操作锁、每次只发送一次并尝试读回；结果未知或超时不要重发。辅助功能结构不足时拒绝，不能通过任意坐标或脚本绕过。`acknowledge_foreground_control`、`acknowledge_unverified_write_semantics`、`acknowledge_host_limitations` 可省略，传入时必须为 `true`；`confirm_audio_processing` 省略默认同意，明确 `false` 会拒绝；`acknowledge_track_is_not_lfe` 保留用于核实轨道是否为 LFE 的事实性输入。这些流程尚未实机验证。下文保留 26.11 的手工路线。

来源：2026-11-26 在 Pro Tools 26.11 上实测（外部 Dolby Atmos Renderer，经 Dolby Audio Bridge 连接），以及 2026-11-28 一次 GPT 会话里踩到的坑。界面标签是中文版 Pro Tools 的原文。

## 动手之前

- 界面操作可能抢焦点。`ui_invoke` 可能把 Pro Tools 切到前台，后台合成输入在弹窗里经常没反应。改走外部桌面工具时，遵守该工具自身的前台控制权限。
- 2026-11-28 那次会话里，后台输入试验期间 Pro Tools 崩溃过一次。后台合成输入别当成可靠路线，失败了就停下来说明情况。
- 旧界面命令和手工流程开始前 `mkdir /tmp/cw-pt-ui.lock`，结束后 `rmdir`；实验工作流自己持锁，调用前不要预取。超时后锁会保留到原生请求结束或辅助进程退出。
- 改完用 PTSL 读回来核对（`get_track_list`、`get_track_outputs`），不要只看界面上的样子。

## 把已有轨道放进文件夹

- PTSL 没有“把轨道移进文件夹”的命令。`create_tracks` 能建 `TType_RoutingFolder` / `TType_BasicFolder`，但不能把已有轨道移进去；直接建在文件夹里的轨道也不会自动接到文件夹总线上。`ui_invoke` 没有这条固定命令，`ui_track_structure_experimental` 的 `move_to_new_folder` 已在 26.11.2 中文界面实机跑通（基本文件夹、立体声路由文件夹、多轨）；`move_to_folder` 与 `move_to_top_level` 走轨道右键菜单的“移动...”子菜单，也已实机跑通（单轨、多轨进已有基本/路由文件夹，移出到顶级）。同级重排做不到：Pro Tools 不理会发给进程的拖拽事件；用真实光标拖到展开的文件夹下方一行，会落进那个文件夹末尾。请手动拖。
- 轨道在折叠的文件夹里时不在轨道列表里，界面工作流拿不到它；先用 `set_track_state` `open` 展开文件夹。
- Pro Tools 的辅助功能命中测试（按坐标找元素）在轨道列表上只返回到一个滚动区域，不会返回行或按钮；按父链往上走，轨道按钮的祖先是表格 `ShHd`，并不经过这个滚动区域。
- 界面路线：先用 `select_tracks` 选中这些轨道，然后点轨道菜单里的“移动至新文件夹...”，在弹出的“移动到新文件夹”对话框里选路由文件夹和格式（勾着“将轨道分配至新文件夹”），再确认。
- 这个对话框收不到后台输入（2026-11-28 实测），手工路线只能在前台操作。
- 在界面里改完路由后，`get_track_outputs` 头几秒可能还是旧值，过一会儿再读一次。

## 杜比全景声 Object（外部渲染器）

PTSL 的 `CreateSignalPath` 建 Object 和 Bed 需要内置渲染器处于启用状态，用外部渲染器时建不了。`set_track_outputs` 也不能把轨道设成 Object：Object 不是一种输出分配。整套流程都在界面里完成。

1. **渲染器连接**在 设置 → I/O 的“渲染器”页，不在“周边设备”里。
2. **建对象：** 先在 I/O 的“输出”页建单声道输出（勾“添加默认声道分配”，不勾“自动创建相关总线路径”）。然后到“渲染器”页建对象：渲染器 ID 必须等于桥接器的通道号，勾“映射到输出”（会按通道号自动选中对应输出），再设好组（Dialog/Effects/Backgrounds 等）。
3. **把轨道接成对象：** 输出菜单里没有这个选项。要在编辑窗口的“对象”列里操作：在输出框旁边的“对象输出路径选择”下拉（默认显示“无对象”）里选好对象，再点下面的“总线/对象切换”按钮，变成橙色才算切换成功。
4. **LFE：** 普通 Object 没有专用 LFE 目的地。先核对声道分配；LFE 轨留在 Bed 的 LFE 上，只把已核实非 LFE 的轨设成 Object。
5. **渲染器端：** 外部渲染器自己的输入配置（哪些输入是 Object、哪些属于 Bed）要在 Dolby Atmos Renderer 里另外设置，并和 Pro Tools 端的 ID 对上。

### I/O 对话框里的坑

- **I/O 设置窗口里按 Esc 等于点“取消”**，整个窗口里没保存的改动都会丢掉。界面卡住时也别按 Esc。
- “新路径”对话框里，下拉没展开时按回车会直接触发“创建”。
- 下拉菜单用鼠标点选项常常点不中，用方向键加回车更可靠。
- 2026-11-28 用辅助功能去点开渲染器页的对象编号下拉后，Pro Tools 停止响应，PTSL 也跟着超时（`deadline exceeded`），最后只能强制退出。这一步改用方向键选，点开之后不要在下拉上反复用辅助功能读写。

## 多声道文件导入

- 没写声道布局的多声道 WAV（例如 10 声道 7.1.2），`media_command import_data` 导入后**每个声道会变成一条单声道轨**，名字是 `文件名.A1` 到 `文件名.A10`（2026-11-28 实测）。`import_data` 的返回里会有 `import_notes` 提醒这一点。
- 保持这些单声道轨原样，按用户给的声道顺序重命名即可。**用户没要求就别合成多声道轨**，这是那次会话里被用户直接指出的错误。
- 用户确实要多声道轨时，`execute_command CreateAudioClips` 能按声道拼出多声道片段（`channel_format: "SFormat_7_1_2"`，7.1.2 的 `dst_channel` 依次是 `SChannel_Left`、`Right`、`Center`、`LFE`、`LeftSide`、`RightSide`、`LeftSurround`、`RightSurround`、`LeftFrontHeight`、`RightFrontHeight`），再 `create_tracks` 建一条 `TFormat_7_1_2` 轨，用 `spot_clips` 放上去。
- 素材旁边如果已经有拆好的单声道文件（例如 `712_mono/`）或交接说明，先读一遍再决定怎么导入。
- 导入音频到新轨（`audio_destination: "MDestination_NewTrack"`）必须带 `audio_data.location_data`，例如 `{"location_type":"SLType_Start","location":{"location":"0","time_type":"TLType_Samples"}}`。缺了的话，现在会在发送前直接报错。
