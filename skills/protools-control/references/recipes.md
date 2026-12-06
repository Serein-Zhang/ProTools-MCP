# 配方

整套调用顺序和可以直接抄的参数。占位值要换成真实的：

- `/path/to/MyFilm/MyFilm.ptx` → `get_session_info` 返回的 `session.path`
- `<TRACK_ID>`、`<CLIP_ID>`、`<SIGNALPATH_ID>` → 刚读到的 ID
- 所有 sample 值按你的工程重新算

每段配方标了来源，证据只认一处：仓库的 `docs/validation.md`。

- **实测**：这组参数在真实工程上跑通过，后面必须跟〔验证：日期 · 小节名〕，指向 `docs/validation.md` 里那一节（`test/skill.test.ts` 会检查这一节真的存在）。离线测试不算实测。
- **会话记录**：早先某次会话里报过成功，但 `docs/validation.md` 没有记下条件；风险按“结构”看待，第一次用照样在可丢弃的工程上试，跑通后补进验证记录再改成实测。
- **结构**：字段和枚举来自主机的命令描述符，在本仓的验证记录里还没有实机成功的记录，第一次用要在可丢弃的工程上试。

## 目录

- [开工体检](#开工体检)
- [批量改名](#批量改名)
- [检查和修主输出](#检查和修主输出)
- [标准剪辑流程](#标准剪辑流程)
- [把一段内容搬到别处](#把一段内容搬到别处)
- [把循环环境声铺满一场戏](#把循环环境声铺满一场戏)
- [头尾淡变](#头尾淡变)
- [导入](#导入)
- [导出和并轨](#导出和并轨)
- [工程文件](#工程文件)
- [标记](#标记)
- [单轨静音和独奏](#单轨静音和独奏)
- [加混响、调发送](#加混响调发送)
- [片段增益](#片段增益)
- [AudioSuite 和 RX](#audiosuite-和-rx)
- [EDL 对版](#edl-对版)
- [交付质检](#交付质检)
- [看工程变了什么](#看工程变了什么)
- [查存档历史、比两个版本](#查存档历史比两个版本)
- [找台词、找有声段](#找台词找有声段)
- [把单声道拼成多声道轨](#把单声道拼成多声道轨)
- [通用入口的例子](#通用入口的例子)
- [读备选播放列表](#读备选播放列表)

## 开工体检

全部只读。

1. `get_session_info`：路径、采样率、帧率、起始时间、走带、选区、权限。
2. `get_session_report`（`section:"summary"`）：轨道数、片段数、离线文件。
3. 轨道树：

<!-- call:get_track_list -->
```json
{ "fields": ["id", "name", "type", "format", "parent_folder_name", "is_muted", "is_inactive", "is_hidden"], "limit": 500 }
```

4. 路由：`get_signal_paths`，看 `in_use`；再对可疑的轨用 `get_track_outputs`。
5. 插件：`get_session_report`（`section:"tracks"`，`fields:["name","plugins","state_flags","clip_count"]`）。
6. 标记：`get_markers`（`fields:["number","name","start_timecode"]`）。

汇报时指出：离线文件、没挂主输出的轨、重名或默认名的轨（`Audio 1`、`xxx.dup1`）、静音却有片段的轨、空轨、采样率或位深和交付要求不符。只列出来，不要动。

## 读备选播放列表

先按 [开工体检](#开工体检) 读取会话和完整轨道列表，再按这两步读取。`get_track_playlists` 的轨道名必须在完整快照中精确唯一匹配；优先使用 `track_id`。该工具解析后只把 ID 交给宿主。

<!-- call:get_track_playlists -->
```json
{ "track_id": "<TRACK_ID>", "offset": 0, "limit": 50 }
```

从返回的 `playlists` 中选目标播放列表，优先用其 ID。名称选择器原样交给宿主且不保证全工程唯一。

播放列表里的片段元素没有可用的读取命令（`GetPlaylistElements` 要 Avid Private API，普通 Pro Tools 不开放）。要看当前目标播放列表在时间线上的摆放，用 `get_timeline_clips`。

## 批量改名

1. 读全表（上面那条 `get_track_list`，至少带 `id`、`name`）。
2. 列出“旧名 → 新名”给用户看。检查：新名字之间不重复；新名字不和不改名的轨重复；不超过 128 字符。
3. 按用户交代的改名逐条调用：

<!-- call:rename_track -->
```json
{ "expected_session_path": "/path/to/MyFilm/MyFilm.ptx", "track_id": "<TRACK_ID>", "new_name": "DX_01" }
```

4. 每条看 `verified:true`。中途有一条失败就停，汇报已改和未改的。
5. A、B 要互换名字时，先把 A 改成一个临时名。

## 检查和修主输出

找没挂输出的轨：

<!-- call:get_track_outputs -->
```json
{ "track_ids": ["<TRACK_ID_1>", "<TRACK_ID_2>", "<TRACK_ID_3>"] }
```

`tracks` 里 `signalpath_ids` 为空的就是。`skipped` 里 `no_output_section` 的是基础文件夹和视频轨，正常。

把轨接到某条总线上：先找一条已经接在那条总线上的“样板轨”，读出它的 ID，再设给目标轨。

<!-- call:set_track_outputs -->
```json
{ "expected_session_path": "/path/to/MyFilm/MyFilm.ptx", "track_id": "<TRACK_ID>", "signalpath_ids": ["<SIGNALPATH_ID>"] }
```

目标轨是未激活的，加 `"activate_temporarily": true`。

没有任何轨在用的总线拿不到 ID：请用户先在界面里把任意一条轨接上去，或者由用户在界面里完成这次分配。

## 标准剪辑流程

任何 `edit_timeline` 之前都走一遍。

1. 走带：`get_session_info` 的 `context.transport.state` 是 `TState_TransportStopped`，`record_armed` 是 `false`。
2. 编辑模式：

<!-- call:get_editor_settings -->
```json
{ "setting": "edit_mode" }
```

   `current` 是 `EMode_Shuffle` 就停下来告诉用户。Slip 和 Grid 继续。

3. 目标轨的上级文件夹都是展开的（`get_track_list` 里文件夹的 `is_open`）。收起的话用 `set_track_state state:"open" enabled:true` 展开。
4. 选轨道：

<!-- call:select_tracks -->
```json
{ "expected_session_path": "/path/to/MyFilm/MyFilm.ptx", "track_ids": ["<TRACK_ID>"], "mode": "replace" }
```

5. 设范围：

<!-- call:set_timeline_selection -->
```json
{ "expected_session_path": "/path/to/MyFilm/MyFilm.ptx", "start_sample": "480000", "end_sample": "960000" }
```

6. 读实际的编辑选区：`get_edit_selection`。确认 `in_sample`、`out_sample` 是你设的，`track_ids` 正好是你要的那些轨。不是就停，查链接选项，不要硬来。
7. 编辑，`expected_selection` 照抄第 6 步：

<!-- call:edit_timeline -->
```json
{
  "expected_session_path": "/path/to/MyFilm/MyFilm.ptx",
  "action": "clear",
  "expected_selection": { "in_sample": "480000", "out_sample": "960000", "track_ids": ["<TRACK_ID>"] }
}
```

8. 核对结果：

<!-- call:get_timeline_clips -->
```json
{ "track_ids": ["<TRACK_ID>"], "range_start_sample": "0", "range_end_sample": "1440000", "fields": ["name", "start_sample", "end_sample", "kind", "muted"] }
```

连续做多次编辑时，每次都重新走 4–7 步。上一次编辑会改变选区。

## 把一段内容搬到别处

没有“移动”命令。在同一个工程里：

1. 按上面的流程选中源范围，`action:"copy"`。
2. 选中目标轨，`set_timeline_selection` 设到目标位置（只给 `start_sample` 就是一个插入点；想替换一段就给完整范围）。
3. `get_edit_selection`。
4. 粘贴。分层编辑开着、又想干净替换时带 `clear_first`：

<!-- call:edit_timeline -->
```json
{
  "expected_session_path": "/path/to/MyFilm/MyFilm.ptx",
  "action": "paste",
  "clear_first": true,
  "expected_selection": { "in_sample": "2400000", "out_sample": "2880000", "track_ids": ["<TRACK_ID>"] }
}
```

5. 核对目标位置。
6. 需要的话回到源范围 `action:"clear"`。

复制了几条轨的内容，粘贴时编辑选区里就要有同样数量的轨。剪贴板不跨工程：关掉工程就清空，跨工程搬东西看 [从另一个工程导入轨道](#从另一个工程导入轨道)。

## 把循环环境声铺满一场戏

**实测**〔验证：2026-12-05 · 未测功能的实机补测与修复〕。一个 24 秒的循环片段在 sample 5184000，要铺到 11520000。

1. 选中这条轨，范围正好是这个片段（5184000–6336000），`get_edit_selection`。
2. 重复。需要的份数 = 向上取整((11520000 − 6336000) ÷ 1152000) = 5：

<!-- call:edit_timeline -->
```json
{
  "expected_session_path": "/path/to/MyFilm/MyFilm.ptx",
  "action": "repeat",
  "repeats": 5,
  "expected_selection": { "in_sample": "5184000", "out_sample": "6336000", "track_ids": ["<TRACK_ID>"] }
}
```

3. 铺过头的部分（11520000–12096000）另选出来 `action:"clear"`。
4. 头尾各做一次淡变，见下一节。**不要**把整段选中做淡变：每个接缝都会被淡出再淡入。
5. `repeat` 会盖住后面已有的内容。铺之前用 `get_timeline_clips` 确认那段是空的。

## 头尾淡变

**实测**〔验证：2026-12-05 · 未测功能的实机补测与修复〕。预设名是 `~/Documents/Pro Tools/Fade Presets/Batch Fade/` 下的文件名（不带 `.fdpreset`）。选区长度就是淡变长度。

淡入：选区从片段起点开始，长度等于想要的淡变时长（例：8000 samples ≈ 167 毫秒）。

<!-- call:edit_timeline -->
```json
{
  "expected_session_path": "/path/to/MyFilm/MyFilm.ptx",
  "action": "fades",
  "fade_preset_name": "Only Fade Ins",
  "auto_adjust_bounds": true,
  "expected_selection": { "in_sample": "5184000", "out_sample": "5192000", "track_ids": ["<TRACK_ID>"] }
}
```

淡出：选区结束在片段终点，预设用 `Only Fade Outs`。两个片段之间的交叉淡变：选区跨在接缝两边，预设用 `Only Crossfades`，两边片段要有余量。

淡变的形状由预设决定，这里改不了。用户有自己存的预设就用用户的。

## 导入

### 先看清楚文件

导入前用 `qc_audio_files`（`analysis:"metadata"`，秒回）看每个文件的声道数、采样率、位深、时长：

<!-- call:qc_audio_files -->
```json
{ "paths": ["/path/to/stems"], "analysis": "metadata" }
```

文件夹里有多个版本（立体声和 7.1.2、24 bit 和 32 bit float）时，把清单给用户，问清楚要哪些。采样率和工程不一致时也要先说。

### 导入音频并直接建轨

**实测**〔验证：2026-12-05 · 可丢弃工程上的补测〕。每个文件一条新轨，从工程起点开始。

<!-- call:media_command -->
```json
{
  "expected_session_path": "/path/to/MyFilm/MyFilm.ptx",
  "action": "import_data",
  "wait_seconds": 120,
  "params": {
    "import_type": "IType_Audio",
    "audio_data": {
      "file_list": ["/path/to/stems/music.wav", "/path/to/stems/sfx.wav"],
      "audio_operations": "AOperations_CopyAudio",
      "destination_path": "/path/to/MyFilm/Audio Files",
      "audio_destination": "MDestination_NewTrack",
      "audio_location": "MLocation_SessionStart",
      "location_data": { "location_type": "SLType_Start", "location": { "location": "0", "time_type": "TLType_Samples" } }
    }
  }
}
```

- `audio_operations`：`AOperations_CopyAudio` 把文件复制进工程的 `Audio Files`；`AOperations_AddAudio` 只链接原位置（文件已经在工程文件夹里时用它）；`AOperations_ConvertAudio` 转换格式。
- `location_data` 必须有，缺了发送前就被拒。
- 导完用 `get_track_list` 看新轨、`get_timeline_clips` 看片段位置。新轨的名字是文件名。
- 没写声道布局的多声道 WAV 会变成每声道一条单声道轨（`文件名.A1` … `文件名.A10`），返回里有 `import_notes`。**保持原样**，按用户给的声道顺序改名即可。

### 导入到片段列表，再放到已有的轨上

**实测**〔验证：2026-12-05 · 可丢弃工程上的补测〕〔验证：2026-12-05 · 未测功能的实机补测与修复〕。适合往现成的轨里加素材。

<!-- call:media_command -->
```json
{
  "expected_session_path": "/path/to/MyFilm/MyFilm.ptx",
  "action": "import_audio",
  "wait_seconds": 300,
  "params": {
    "file_list": ["/path/to/library/room_tone.wav"],
    "audio_operations": "AOperations_CopyAudio",
    "destination_path": "/path/to/MyFilm/Audio Files"
  }
}
```

返回的 `response.body.file_list[].destination_file_list[].clip_id_list` 就是新片段的 ID。然后放置：

<!-- call:spot_clips -->
```json
{ "expected_session_path": "/path/to/MyFilm/MyFilm.ptx", "clip_ids": ["<CLIP_ID>"], "track_id": "<TRACK_ID>", "start_sample": "5184000" }
```

放完用 `get_timeline_clips` 核对。立体声文件可能给出两个声道各一个片段 ID，放到立体声轨时把同一个文件的 ID 一起传（**会话记录**：96 kHz 立体声文件转换导入后拆成 `.L`、`.R` 两个文件，两个 ID 一起放到立体声轨上，左右声道各就各位）。

采样率和工程不一样的文件，`audio_operations` 必须用 `AOperations_ConvertAudio`，并给 `destination_path`。返回的 `warnings` 里会逐个说明“必须转换才能使用因为采样率与当前工程采样率不同”，属于正常提示。20 个 96 kHz 立体声文件（约 900 MB）实测在等待时间内完成。

一次导很多文件或文件在网络盘上时，默认的 10 秒不够，所以上面传了 `wait_seconds`。超时后先看 `get_clip_list` 里有没有，不要重发。

### 从另一个工程导入轨道

**结构**（参数结构经主机校验；`track_data_preset_path` 必须是用户机器上由 Pro Tools 对话框保存的真实预设，手写的会被拒；验证记录里仍列为未测）。相当于 文件 → 导入 → 工程数据。跨工程搬轨道、搬片段只有这一条路。

<!-- call:media_command -->
```json
{
  "expected_session_path": "/path/to/MyFilm/MyFilm.ptx",
  "action": "import_data",
  "wait_seconds": 300,
  "params": {
    "import_type": "IType_Session",
    "session_path": "/path/to/Other/Other.ptx",
    "session_data": {
      "audio_options": "AMOptions_LinkToSourceAudio",
      "audio_handle_size": 1000,
      "video_options": "VMOptions_LinkToSourceVideo",
      "match_options": "MTOptions_ImportAsNewTrack",
      "playlist_options": "MPOptions_ImportReplaceExistingPlaylists",
      "track_data_to_import": {
        "track_data_preset_path": "/Users/you/Documents/Pro Tools/Pro Tools Presets/Track Data to Import/Clips Only.ptpreset",
        "clips_and_media": true,
        "clip_gain": true,
        "volume_automation": false
      },
      "timecode_mapping_units": "TCMOptions_MaintainAbsoluteTimeCodeValues",
      "adjust_session_start_time_to_match_source": false
    }
  }
}
```

- 上面每个字段都是必填的，缺任何一个工具会一次性列出来。
- `track_data_preset_path` 是 Pro Tools 自己存的加密预设，**写不出来也生成不了**。让用户在“导入工程数据”对话框里勾好要导入的轨道数据，用那一栏的预设菜单“设置存储为…”存一个，默认在 `~/Documents/Pro Tools/Pro Tools Presets/Track Data to Import/`。目录里没有预设时，停下来请用户存。
- `match_options`：`MTOptions_ImportAsNewTrack` 全部作为新轨进来；`MTOptions_MatchTracks` 按同名匹配到已有轨上。
- `playlist_options`：匹配到已有轨时，`MPOptions_ImportReplaceExistingPlaylists` 替换原内容，`MPOptions_ImportOverlayNewOnExistingPlaylists` 叠加。替换会丢掉目标轨原来的内容，先确认。
- `audio_options`：`AMOptions_LinkToSourceAudio` 链接源工程的音频；`AMOptions_CopyFromSourceAudio` 复制进来。
- 源工程和当前工程起始时间码不同时，`TCMOptions_MaintainAbsoluteTimeCodeValues` 保持绝对时间码位置。
- 导完对照 `get_track_list` 前后差异。

## 导出和并轨

### 按总线导出混音

**会话记录**（单个总线源）。`export_mix` 本身是**实测**〔验证：2026-12-05 · 可丢弃工程上的补测〕，但那次没有记下源类型。

先拿到可导出的源名字：`get_signal_paths` 的 `names`。`mix_source_list` 里的 `name` 必须和那里的名字一字不差，`source_type` 对应它所在的类别（`bus` → `EMSType_Bus`，`output` → `EMSType_Output`，`physical_out` → `EMSType_PhysicalOut`，`renderer` → `EMSType_Renderer`）。

<!-- call:media_command -->
```json
{
  "expected_session_path": "/path/to/MyFilm/MyFilm.ptx",
  "action": "export_mix",
  "params": {
    "file_name": "MyFilm_DX_v1",
    "file_type": "EMFType_WAV",
    "mix_source_list": [{ "source_type": "EMSType_Bus", "name": "DX" }],
    "audio_info": {
      "compression_type": "CType_PCM",
      "export_format": "EFormat_Interleaved",
      "bit_depth": "BDepth_24",
      "sample_rate": "SRate_48000",
      "pad_to_frame_boundary": "TBool_True",
      "delivery_format": "EMDFormat_FilePerMixSource"
    },
    "location_info": {
      "import_after_bounce": "TBool_False",
      "file_destination": "EMFDestination_Directory",
      "directory": "/path/to/MyFilm/Bounced Files/v1"
    },
    "offline_bounce": "TBool_True",
    "start_time": { "location": "01:00:00:00", "time_type": "TLType_TimeCode" },
    "end_time": { "location": "01:10:00:00", "time_type": "TLType_TimeCode" }
  }
}
```

- 目标目录要先存在。用一个新的子目录，`output_check` 才好判断。
- 默认最长等 1 小时。长片可以把 `wait_seconds` 加大（上限 14400）。
- 看返回的 `output_check.files`：文件名、大小、声道数、采样率、位深、时长。时长应该等于你给的范围。
- 多个源一次导出（`mix_source_list` 里放多项）时每个源一个文件，耗时相应变长。
- 导完用 `qc_audio_files` 测响度和峰值。
- 等待超时：Pro Tools 可能还在导。看它的进度窗口和目标目录，**不要重发**。

### 单轨并轨

**结构。**

<!-- call:media_command -->
```json
{
  "expected_session_path": "/path/to/MyFilm/MyFilm.ptx",
  "action": "bounce_track",
  "params": {
    "src_track_id": "<TRACK_ID>",
    "file_name_prefix": "MyFilm_FX01_",
    "file_type": "EMFType_WAV",
    "audio_info": {
      "compression_type": "CType_PCM",
      "export_format": "EFormat_Interleaved",
      "bit_depth": "BDepth_24",
      "sample_rate": "SRate_48000"
    },
    "location_info": {
      "import_after_bounce": "TBool_False",
      "file_destination": "EMFDestination_Directory",
      "directory": "/path/to/MyFilm/Bounced Files/tracks"
    },
    "offline_bounce": "TBool_True",
    "in_location": { "location": "0", "time_type": "TLType_Samples" },
    "out_location": { "location": "28800000", "time_type": "TLType_Samples" },
    "automation_options": { "render_volume_automation": true, "render_pan_automation": true }
  }
}
```

返回的 `output_check` 按主机报告的 `file_paths` 逐个检查。

### 导出 AAF、导出片段

**实测**〔验证：2026-12-05 · 可丢弃工程上的补测〕。两者都作用在“当前选中的轨 / 选中的片段”上，没有按 ID 指定的参数：先 `select_tracks` 和 `set_timeline_selection`，再调用，再检查磁盘上的文件。目录要先存在。

<!-- call:media_command -->
```json
{
  "expected_session_path": "/path/to/MyFilm/MyFilm.ptx",
  "action": "export_aaf_omf",
  "wait_seconds": 300,
  "params": {
    "file_type": "EAAFFType_WAV", "bit_depth": "AAFFBDepth_Bit24", "copy_option": "COption_CopyFromSourceMedia",
    "enforce_media_composer_compatibility": false, "quantize_edits_to_frame_boundaries": true, "export_stereo_as_multichannel": false,
    "container_file_name": "MyFilm_DX", "container_file_location": "/path/to/out/aaf/", "asset_file_location": "/path/to/out/aaf/media/",
    "comments": "", "sequence_name": "MyFilm_DX"
  }
}
```

<!-- call:media_command -->
```json
{
  "expected_session_path": "/path/to/MyFilm/MyFilm.ptx",
  "action": "export_clips",
  "wait_seconds": 300,
  "params": { "file_path": "/path/to/out/clips/", "format": "EFormat_MultipleMono", "file_type": "EFType_WAV", "bit_depth": "BDepth_24", "duplicate_names": "RDNBy_AutoRenaming", "enforce_avid_compatibility": false }
}
```

- 目录参数要以 `/` 结尾（工具会补，26.11.2 实机验证过不带斜杠的两种导出）；不带时 Pro Tools 报的是内部断言而不是参数错误。
- `export_clips` 只导出**选中的片段**：先 `select_tracks` `{"action":"select_all_clips","params":{"track_id":"..."}}`。只设时间线范围时 Pro Tools 照样报完成，但可能一个文件也不写；`output_check` 会列出写出的文件。
- `export_clips` 的 `format`：单声道片段也用 `EFormat_MultipleMono`，`EFormat_Mono` 会被主机拒绝。
- 其余取值用 `describe_command` 查 `ExportSelectedTracksAsAAFOMF` 和 `ExportClipsAsFiles`。

## 工程文件

保存。只在用户交代过要保存时做：

<!-- call:session_command -->
```json
{ "expected_session_path": "/path/to/MyFilm/MyFilm.ptx", "action": "save", "params": {} }
```

另存为（**实测**〔验证：2026-12-05 · 可丢弃工程上的补测〕）。做大改动前留一个版本的常用办法。之后工作文件就是新的，重新 `get_session_info` 拿新路径：

<!-- call:session_command -->
```json
{
  "expected_session_path": "/path/to/MyFilm/MyFilm.ptx",
  "action": "save_as",
  "params": { "session_name": "MyFilm_v2", "session_location": "/path/to/MyFilm" }
}
```

关闭（**实测**〔验证：2026-12-05 · 新建、关闭工程与 AudioSuite〕）：

<!-- call:session_command -->
```json
{ "expected_session_path": "/path/to/MyFilm/MyFilm.ptx", "action": "close", "params": { "save_on_close": false } }
```

打开另一个工程（**实测**〔验证：2026-12-05 · 可丢弃工程上的补测〕）。默认不保存当前工程：

<!-- call:session_command -->
```json
{
  "expected_session_path": "/path/to/MyFilm/MyFilm.ptx",
  "action": "open",
  "save_current": true,
  "params": { "session_path": "/path/to/Other/Other.ptx" }
}
```

- 没有工程打开时 `expected_session_path` 写 `null`，不带 `save_current`。
- 加载大工程要几十秒到几分钟，工具最长等 `wait_seconds`（默认 600）。
- 报“is not open after N s”：读报错。是 PACE 授权窗口或“缺少文件”之类的对话框就请用户处理，然后调 `get_session_info` 看 `pending_open`。**不要再发一次 open。**
- 打开后所有 ID 都作废，重新读。

新建（**结构**）。先把当前工程关掉：

<!-- call:session_command -->
```json
{
  "expected_session_path": null,
  "action": "create",
  "params": {
    "session_name": "MyFilm_Test",
    "session_location": "/path/to/Sessions",
    "file_type": "FType_WAVE",
    "sample_rate": "SRate_48000",
    "bit_depth": "BDepth_24",
    "input_output_settings": "IOSettings_Last",
    "is_interleaved": true,
    "create_from_template": false
  }
}
```

- 26.11.2 实机：主机要求 `is_cloud_project`，缺了只回“CEType_PT_UnknownError: is_cloud_project”；工具在命令目录有这个字段时自动补 `false`，并在结果里给 `defaulted`。
- 新建后读回的工程名与 `<session_location>/<名称>/<名称>.ptx` 一致、文件在盘上才算 `verified`；`close` 之后确认没有工程打开也算 `verified`。

## 标记

<!-- call:create_marker -->
```json
{ "expected_session_path": "/path/to/MyFilm/MyFilm.ptx", "number": 12, "name": "SC05 厨房", "start_time": "01:04:12:08", "comments": "环境声待补" }
```

- `number` 必须是空号：先 `get_markers`（`fields:["number"]`，翻完所有页）取最大值加一。
- 只有 samples 位置时先 `convert_time`（`from_type:"samples"`，`to_type:"timecode"`）。
- 批量建场次标记：按时间顺序建，编号连续，名字用用户的命名习惯。

## 单轨静音和独奏

1. 查编组（需要界面桥）：

<!-- call:ui_get_state -->
```json
{ "category": "tracks" }
```

   `mix_groups` 是一个列表（如 `[{name:"<全部>",active:false},{name:"BGM",active:true}]`）时，看 `active_mix_groups`：空数组才继续。`mix_groups` 是 `null` 表示读不到或读不准（界面桥没装、没授权、编组列表没显示，或某一行认不出组名），这时把风险告诉用户，请用户看一眼编辑窗口左下角的编组列表确认。旧版界面桥会把行里的描述句当成组名、把启用中的组读成未启用；读到 `Track selection …` 这类名字说明界面桥没更新，同样按 `null` 处理。

2. 有启用的编组：用户交代要挂起时直接调用（会改变编组状态，汇报里写清挂起了哪些组）：

<!-- call:ui_invoke -->
```json
{ "expected_session_path": "/path/to/MyFilm/MyFilm.ptx", "command": "track_suspend_groups" }
```

   这是开关（**实测**〔验证：2026-12-06 · 编组预检与写前快照〕：中文界面下发送成功）。它自己不返回状态，发完再调一次 `ui_get_state`：`active_mix_groups` 变空就是挂起了，挂起的组和停用的组读起来一样。全部做完后再发一次恢复，恢复后 `active_mix_groups` 里应当重新出现原来的组。

3. 改状态（**实测**〔验证：2026-12-06 · 编组预检与写前快照〕）。服务自己也会在写 `mute`/`solo` 前读一次编组列表：有生效的编组就报 `Refused before sending anything`，什么都没发；挂起或停用之后原样调用就会放行：

<!-- call:set_track_state -->
```json
{ "expected_session_path": "/path/to/MyFilm/MyFilm.ptx", "track_id": "<TRACK_ID>", "state": "mute", "enabled": true }
```

   编组列表读不到时（比如只开着混音窗口、编辑窗口没开），返回的 `warnings` 里有 `MIX_GROUPS_UNKNOWN`，写入照常进行，事后比对仍会抓扩散。`groups_suspended:true` 会跳过这道检查：只在列表仍显示启用、而用户确认这次改动不会被编组带走时才加，不要为了绕过拒绝而加。

4. 报 `Collateral changes detected`：别的轨被带着改了。停下来，把被波及的轨告诉用户。不要趁编组还开着发相反的指令。报错里那段 `Pre-write states …` 列出了每条被带动的轨原来的 `mute`/`solo`；用户同意恢复后先挂起编组（`ui_get_state` 的 `active_mix_groups` 为空），再逐条用 `set_track_state` 设回去，最后用 `get_track_list` 核对（**实测**〔验证：2026-12-06 · 编组预检与写前快照〕）。

## 加混响、调发送

用户说“对白加点混响”“要点房间感”“给音效加个空间”这类话时。来源：一次真实会话的复盘（2026-12-01）。

`ui_send_experimental` 和 `ui_plugin_experimental` 在 26.11.2 中文界面实机跑通（**实测**〔验证：2026-12-05 · 发送与插件界面工作流实机打通〕）：分配发送、新建辅助轨、读写发送电平、插入/移除插件、读写插件参数。前提是源轨唯一选中、编辑窗口显示发送栏；26.11 的 `CreateSignalPath` 建总线不实现，建返回轨用 `new_aux`。界面结构认不出时工具会拒绝，交由用户处理，不用通用入口绕过。

1. **找现成的返回轨。** 工程里多半已经有对白、音效各自的混响返回（常见名字 `DX_VERB`、`RVB_DX`、`FX_VERB`，类型是辅助输入）。

<!-- call:get_session_report -->
```json
{ "section": "tracks", "query": "VERB", "fields": ["name", "plugins", "state_flags", "clip_count"] }
```

   看它挂了什么插件、在不在用（未激活、静音），用 `get_track_list` 的 `parent_folder_name` 看它在哪个文件夹里，用 `get_track_outputs` 看它回到哪条总线。混响返回应该回到它所服务的分轨总线（对白的回 DX），见 [后期工程惯例](post-conventions.md#信号结构)。

2. **说清楚现状和方案。** 用户没指定时，至少给两条路：
   - 用现有的返回轨。它现在是什么插件、作什么用，你读不到参数，要说明。
   - 另建一条短的房间混响，原来那条不动。房间感一般是短衰减（约 0.3–0.8 秒）、短预延迟、发送量不大；具体听感交给用户。

   现有混响是用户调好的，**不要因为一句“加点混响”就改它的参数**。用户明确要改，先把原值读出来记下。

3. **MCP 能做的部分。**
- 另建辅助轨并插入已有文件夹时，使用高层 `create_tracks` 的 `TIPoint_After`，锚定一个现有文件夹成员；参数见本节“通用入口的例子”之后的 `create_tracks` 示例。该专用工具会读回同级位置和父文件夹，但新封装目前尚未实机验证。历史 26.11 原生 `After` 测试显示成员锚可进入非空文件夹，文件夹自身锚则会并排。
- 新辅助轨输入、发送与插件参数必须分别核对；实验工作流无法识别控件时交给用户处理。
- 新建返回轨并接上发送（**实测**〔验证：2026-12-05 · 发送与插件界面工作流实机打通〕）。源轨先唯一选中：

<!-- call:ui_send_experimental -->
```json
{ "expected_session_path": "/path/to/MyFilm/MyFilm.ptx", "track_id": "<TRACK_ID>", "slot": "A", "action": "assign", "destination": { "kind": "new_aux", "name": "DX_ROOM", "format": "stereo" } }
```

- 把发送推到起步电平（**实测**〔验证：2026-12-05 · 发送与插件界面工作流实机打通〕；0.5 dB 一格的值才能精确到达）：

<!-- call:ui_send_experimental -->
```json
{ "expected_session_path": "/path/to/MyFilm/MyFilm.ptx", "track_id": "<TRACK_ID>", "slot": "A", "action": "set_level", "value": -20, "value_unit": "db" }
```

- 在返回轨上挂插件、读参数（**实测**〔验证：2026-12-05 · 发送与插件界面工作流实机打通〕）。返回轨先唯一选中；参数值是插件界面滑块的原始值，先读再改：

<!-- call:ui_plugin_experimental -->
```json
{ "expected_session_path": "/path/to/MyFilm/MyFilm.ptx", "track_id": "<TRACK_ID>", "slot": "A", "plugin_name": "EQ3 7-Band", "action": "insert" }
```

<!-- call:ui_plugin_experimental -->
```json
{ "expected_session_path": "/path/to/MyFilm/MyFilm.ptx", "track_id": "<TRACK_ID>", "slot": "A", "plugin_name": "EQ3 7-Band", "action": "read_parameter", "parameter_label": "Low Band Gain" }
```

4. **出待办清单，交给用户。** 逐条写清楚：
   - 哪些对白轨（或哪个对白文件夹）的哪个发送槽（A–J）选哪条总线、推到多少 dB 起步（比如 −20 dB 起，边听边推）。用户要整组一起推，提醒他发送电平也会跟着编组走。
   - 返回轨上挂什么插件、湿声 100%（返回轨上通常全湿，干声在原轨上）。
   - 返回轨的输出回哪条总线。

5. **用户明确要你代点。** 先按 [界面与限制](ui-and-limits.md#用别的桌面控制工具点-pro-tools-时) 拿锁。动任何已有参数前读出原值。一个控件点两次不成（窗口跳走、焦点丢失）就停，改交清单，不要拉着用户挪窗口配合。

6. **汇报。** 写明：用的是哪条返回轨；哪些参数改了，“原值 → 新值”；哪些发送还没推起来（没推起来就等于还没有混响）；工程没保存。

## 片段增益

`ui_clip_gain_experimental` 可在准确片段和带 dB 单位的可读控件均可辨识时尝试绝对值读取或设置，但尚未实机验证。下方 `ui_adjust` 是历史相对步进路线，不提供绝对值读回。

1. 只选中一条轨，编辑选区盖住要调的片段（走标准剪辑流程的 4–6 步）。
2. 一次最多 10 步，默认每步 0.5 dB：

<!-- call:ui_adjust -->
```json
{ "expected_session_path": "/path/to/MyFilm/MyFilm.ptx", "control": "clip_gain", "ticks": -6, "expected_track_name": "DX_01" }
```

3. 返回的 `estimated_change_db` 是按默认步长估的。用户改过步长的话数值不对，要说明。
4. 返回 `remaining_ticks` 说明中途停了，查清选区后再决定补不补。

## AudioSuite 和 RX

界面命令。先 `ui_get_state category:"repair"` 看哪些插件命令可用（清单是按本机装的插件定的）。

1. 走标准剪辑流程选好要处理的片段。
2. 打开插件窗口，例如 `ui_invoke command:"rx_connect"`。第一次可能因为 Pro Tools 刚被切到前台而被拒，这时什么都没发出去：再读一次 `ui_get_state`，状态干净就原样再调一次。
3. 发送或渲染。这两个命令会处理选中的音频；`confirm_audio_processing` 省略时默认同意，明确传 `false` 则拒绝。示例中显式传 `true`：

<!-- call:ui_invoke -->
```json
{ "expected_session_path": "/path/to/MyFilm/MyFilm.ptx", "command": "audiosuite_render", "confirm_audio_processing": true }
```

4. 结果不会被验证。渲染会写新文件并替换时间线上选中的音频。做完对比处理前后的 `get_timeline_clips`，并请用户听。
5. 插件自己的参数调不了，只能用窗口里当前的设置。

## EDL 对版

导演改了画面，要知道声音哪里跟着动。

<!-- call:compare_edl -->
```json
{ "old_path": "/path/to/edl/reel1_v3.edl", "new_path": "/path/to/edl/reel1_v4.edl", "frame_rate": "24", "sample_rate": 48000 }
```

- `frame_rate` 问用户或看工程的 `timecode_rate`，不要猜。23.976 和 24 差千分之一，错了后面全错。
- `regions` 里 `action:"keep"` 的不动；`action:"move"` 的给出旧位置、新位置和偏移；另有被删掉的区间和新增的区间。
- `summary.ambiguous_segments` 和 `speed_change_events_skipped` 不为零时，这些地方要人工看。
- 这只是清单。真要在工程里跟着挪，是大量的剪辑操作：先把清单给用户，约定范围，另存一个版本，再一段一段做，每段读回。

## 交付质检

不需要 Pro Tools。

<!-- call:qc_audio_files -->
```json
{
  "paths": ["/path/to/delivery"],
  "recursive": true,
  "spec": { "preset": "netflix", "expect_same_length": true },
  "report_path": "/path/to/delivery_qc/qc_report.md"
}
```

<!-- call:delivery_manifest -->
```json
{ "folder": "/path/to/delivery", "recursive": true, "name_pattern": "^MyFilm_(DX|MX|FX|MIX)_(51|20)_v\\d+\\.wav$", "checksum": "sha256" }
```

- 规格以用户或交付方给的为准。预设只是三个常见的起点。
- `report_path` 不要放在交付文件夹里面。
- 把工具自己的限制一起转告：响度不是对白门限的；每个文件单独测；数字不代表听感。

## 看工程变了什么

**实测**〔验证：2026-12-05 · 未测功能的实机补测与修复〕（在线只读首次实机通过；离线测试另算，不计入实测）。用户说“我刚改了点东西，你看看”，或者你做完一批写操作想确认没碰别的。

开工时先记一次基线：

<!-- call:get_session_changes -->
```json
{}
```

第一次返回 `baseline:"first_call"`，什么都不比。之后再调：

<!-- call:get_session_changes -->
```json
{ "sections": ["tracks", "markers", "timeline"], "limit": 100 }
```

- `timeline` 要跑一次工程文本导出，轨道多的工程会慢一些；不关心片段摆放就不加。
- 做一批写操作前后各调一次，`changes` 里出现了你没打算改的东西，就停下来查。
- 想反复对着同一个起点比（比如看用户一下午总共改了什么），带 `"keep_baseline": true`。
- 看到的是两次读取之间的净变化；这不是事件记录，改了又改回去的不会出现。

## 查存档历史、比两个版本

**实测**〔验证：2026-12-04 · 工程文件、缓存读取与变化跟踪〕（真实工程的 57 份备份全部能解码；轨道、片段、摆放、标记与同一文件的宿主读回一致）。不需要 Pro Tools 开着。用户问“昨天下午的版本和现在差在哪”“那条轨是什么时候没的”。

<!-- call:list_session_backups -->
```json
{ "session_path": "/path/to/MyFilm/MyFilm.ptx", "summarize": true, "limit": 60 }
```

从返回里找 `counts_changed_from_older:true` 的行，那就是数量发生变化的存档点。挑两份比：

<!-- call:compare_session_files -->
```json
{
  "old_path": "/path/to/MyFilm/Session File Backups/MyFilm.bak.012.ptx",
  "new_path": "/path/to/MyFilm/MyFilm.ptx",
  "sections": ["tracks", "placements", "markers"]
}
```

要看某个版本里某条轨上具体有什么：

<!-- call:inspect_session_file -->
```json
{ "file_path": "/path/to/MyFilm/Session File Backups/MyFilm.bak.012.ptx", "section": "placements", "track": "DX_Boom", "limit": 200 }
```

- 这些都是存盘时的内容。工程正开着、用户还没保存时，文件比现状旧；现状用 `get_timeline_clips`、`get_track_list`。
- `backups_newer_than_session` 大于 0 时提醒用户：最后一次保存之后还有自动备份，里面可能有主文件没有的东西。
- 比较结果只说“哪里不一样”。数量没变不代表没改过：自动化、插件参数、片段增益不在比较范围内。
- 要恢复旧版本，让用户在 Pro Tools 里打开那份备份另存，或用 `media_command import_data` 把需要的轨道导进来。**不要复制、覆盖或改写这些文件。**

## 找台词、找有声段

**实测**〔验证：2026-12-04 · 工程文件、缓存读取与变化跟踪〕（真实工程：159 个素材、6,464 个词；824 条波形记录全部解码，抽查的 13 万个峰值格与参考实现一致）。不需要 Pro Tools 开着。前提是用户在 Pro Tools 里对素材做过转写。

<!-- call:read_transcripts -->
```json
{ "file_path": "/path/to/MyFilm/AnalysisData.ptadb", "query": "开始", "context_words": 8 }
```

`matches` 里的 `start_sample` 是素材文件内的位置。落到时间线上要再查这个素材被哪个片段用了：

<!-- call:inspect_session_file -->
```json
{ "file_path": "/path/to/MyFilm/MyFilm.ptx", "section": "clips", "query": "Boom_01" }
```

片段的 `source_offset` 是它在素材里的起点，`duration` 是长度；命中的 `start_sample` 落在 `source_offset` 到 `source_offset + duration` 之间，这个片段才包含这句话。时间线位置 = 该片段在 `placements` 里的 `position` + `start_sample` − `source_offset`。

找素材里哪里有声音：

<!-- call:read_waveform_cache -->
```json
{ "file_path": "/path/to/MyFilm/WaveCache.wfm", "filename": "Boom_01.wav", "active_above_dbfs": -50, "min_gap_samples": 24000 }
```

- `filename` 报“多条同名”时，先不带选择器列一次清单，用 `index` 或 `media_id`。
- 转写文字是机器识别的，会错；`min_score` 低的命中先让用户确认。
- 波形缓存给的是峰值，判断“有没有声音”够用，判断响度不够。
- 算出来的时间线位置，第一次用之前让用户在那个位置听一下，确认没算偏。

## 把单声道拼成多声道轨

**只在用户明确要求时做。会话记录**（7.1.2，2026-11-28 会话；`docs/validation.md` 没有这次的条目）。前提是每个声道的文件已经在片段列表里，并且知道各自的 `file_id`（`get_clip_list` 的 `file_id`）。

1. 建多声道片段。7.1.2 的 `dst_channel` 名字依次是 `SChannel_Left`、`SChannel_Right`、`SChannel_Center`、`SChannel_LFE`、`SChannel_LeftSide`、`SChannel_RightSide`、`SChannel_LeftSurround`、`SChannel_RightSurround`、`SChannel_LeftFrontHeight`、`SChannel_RightFrontHeight`。每个声道一项，下面只写了前两项：

<!-- call:execute_command -->
```json
{
  "expected_session_path": "/path/to/MyFilm/MyFilm.ptx",
  "command": "CreateAudioClips",
  "params": {
    "clip_list": [{
      "name": "MUSIC_712",
      "channel_format": "SFormat_7_1_2",
      "clip_info": [
        { "file_id": "<FILE_ID_L>", "src_start_point": { "position": 0, "time_type": "BTType_Samples" }, "src_end_point": { "position": 8352000, "time_type": "BTType_Samples" }, "dst_channel": { "name": "SChannel_Left" } },
        { "file_id": "<FILE_ID_R>", "src_start_point": { "position": 0, "time_type": "BTType_Samples" }, "src_end_point": { "position": 8352000, "time_type": "BTType_Samples" }, "dst_channel": { "name": "SChannel_Right" } }
      ]
    }]
  }
}
```

2. 声道名不对时主机会在 `warnings` 里列出这个格式接受哪些声道名，照它的改。
3. `create_tracks` 建一条 `TFormat_7_1_2` 的音频轨。
4. `spot_clips`，`clip_ids` 用第 1 步返回的 `response.body.clip_list[0].clip_ids`。
5. `get_timeline_clips`（`include_sources:true`）逐声道核对源文件。
6. 原来的单声道轨删不删，问用户。

## 通用入口的例子

查某个命令的参数：

<!-- call:describe_command -->
```json
{ "command": "ExportSelectedTracksAsAAFOMF", "depth": 2 }
```

在指定轨道前后或轨道列表开头/末尾建轨，优先用高层工具：

<!-- call:create_tracks -->
```json
{
  "expected_session_path": "/path/to/MyFilm/MyFilm.ptx",
  "count": 1,
  "name": "FX_09",
  "type": "TType_Aux",
  "format": "TFormat_Mono",
  "timebase": "TTimebase_Samples",
  "insertion_point_position": "TIPoint_After",
  "insertion_point_track_name": "FX_08"
}
```

省略 `insertion_point_position` 保持原有建在末尾的行为。`TIPoint_Before` / `TIPoint_After` 要给唯一的 `insertion_point_track_name`；`TIPoint_First` / `TIPoint_Last` 禁止给锚点。成功返回 `insertion` 并由服务按完整轨道列表核对父文件夹和精确位置；不一致时报 `insertion_unverified`，先查现状，不重发。

2026-11 在 Pro Tools 26.11 上的原生 `After` 历史验证：锚定文件夹成员会进入已有非空文件夹，锚定文件夹本身则与文件夹并排。新 `create_tracks` 封装以及 `Before` / `First` / `Last` 尚未实机验证。新轨的输出仍可能被 Pro Tools 分配到其他总线，建完看 `default_outputs` 和 `routing_warnings`，再用 `set_track_outputs` 明确设置。
