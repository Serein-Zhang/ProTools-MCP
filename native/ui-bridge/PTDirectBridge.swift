import AppKit
import ApplicationServices
import Foundation
import CryptoKit

// Original local Accessibility implementation. No PTSL SDK, discovered binary
// descriptors, SoundFlow code or arbitrary user-supplied shortcuts are included.
private let bundleID = "com.avid.ProTools"
private let null = NSNull()
// Only these exact editor-window menu actions may proceed when AX cannot
// report the focused element. A confirmed text field still blocks them.
private let focusUnknownEditorNavigation: Set<String> = ["window_edit", "window_mix"]
private func now() -> Double { Date().timeIntervalSince1970 * 1000 }

// 权限：macOS 27 起「辅助功能」在系统设置里改名为「System & App Protection Override」，
// 底层仍是 kTCCServiceAccessibility。完全磁盘访问（kTCCServiceSystemPolicyAllFiles）没有系统弹窗，
// 只能打开对应设置页，并在访达里选中本 app，让用户拖进列表或打开开关。
private let accessibilityPane = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
private let fullDiskAccessPane = "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"

/// 读只有完全磁盘访问才能打开的文件来判断是否已授权，以第一个存在的为准；都不存在时返回 nil。
/// macOS 27 上用户级 TCC.db 已不存在，所以先试系统级 TCC.db。
private func fullDiskAccessGranted() -> Bool? {
    let home = NSHomeDirectory()
    let probes = ["/Library/Application Support/com.apple.TCC/TCC.db",
                  home + "/Library/Application Support/com.apple.TCC/TCC.db",
                  home + "/Library/Safari/Bookmarks.plist"]
    for probe in probes {
        let fd = Darwin.open(probe, O_RDONLY)
        if fd >= 0 { Darwin.close(fd); return true }
        if errno == EPERM || errno == EACCES { return false }
    }
    return nil
}

private struct AutomaticFullDiskAccessAttempt {
    let url: URL
    let device: dev_t
    let inode: ino_t
}

private func automaticFullDiskAccessMarkerURL(in applicationSupportDirectory: URL) -> URL {
    applicationSupportDirectory
        .appendingPathComponent("ProToolsMCP", isDirectory: true)
        .appendingPathComponent("PTDirectBridge", isDirectory: true)
        .appendingPathComponent("automatic-full-disk-access-page-opened", isDirectory: false)
}

/// 原子占位后再尝试打开设置页；路径稳定于当前用户的 Application Support，不随构建或进程变化。
private func reserveAutomaticFullDiskAccessAttempt(in applicationSupportDirectory: URL) -> AutomaticFullDiskAccessAttempt? {
    let markerURL = automaticFullDiskAccessMarkerURL(in: applicationSupportDirectory)
    do {
        try FileManager.default.createDirectory(at: markerURL.deletingLastPathComponent(),
                                                withIntermediateDirectories: true)
    } catch {
        return nil
    }
    let fd = Darwin.open(markerURL.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, mode_t(0o600))
    guard fd >= 0 else { return nil }
    var info = stat()
    let identified = Darwin.fstat(fd, &info) == 0
    let synchronized = Darwin.fsync(fd) == 0
    Darwin.close(fd)
    guard identified && synchronized else { return nil }
    return AutomaticFullDiskAccessAttempt(url: markerURL, device: info.st_dev, inode: info.st_ino)
}

/// 仅在系统明确拒绝打开设置页时释放本次原子占位，以便后续自动请求恢复。
private func releaseAutomaticFullDiskAccessAttemptAfterOpenFailure(_ attempt: AutomaticFullDiskAccessAttempt) {
    var current = stat()
    guard Darwin.lstat(attempt.url.path, &current) == 0,
          current.st_dev == attempt.device, current.st_ino == attempt.inode else { return }
    _ = Darwin.unlink(attempt.url.path)
}

/// 申请两项权限。自动请求在不能可靠占位时不打开设置页；手动请求保持原有行为。
private func requestPermissions(automatic: Bool = false) -> [String: Any] {
    let bundleURL = Bundle.main.bundleURL
    var trusted = AXIsProcessTrusted()
    if !trusted {
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        trusted = AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
    }
    let disk = fullDiskAccessGranted()
    var paneOpened = false
    if disk == false, let url = URL(string: fullDiskAccessPane) {
        if automatic {
            if let applicationSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first,
               let attempt = reserveAutomaticFullDiskAccessAttempt(in: applicationSupport) {
                paneOpened = NSWorkspace.shared.open(url)
                if paneOpened {
                    NSWorkspace.shared.activateFileViewerSelecting([bundleURL])
                } else {
                    releaseAutomaticFullDiskAccessAttemptAfterOpenFailure(attempt)
                }
            }
        } else {
            paneOpened = NSWorkspace.shared.open(url)
            NSWorkspace.shared.activateFileViewerSelecting([bundleURL])
        }
    }
    return ["trusted": trusted, "fullDiskAccess": disk as Any? ?? null, "fullDiskAccessPaneOpened": paneOpened, "bundlePath": bundleURL.path]
}
private func attr(_ element: AXUIElement, _ name: String) -> Any? {
    AXUIElementSetMessagingTimeout(element, 0.05)
    var result: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &result) == .success else { return nil }
    return result
}
private func element(_ value: Any?) -> AXUIElement? {
    guard let value, CFGetTypeID(value as CFTypeRef) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}
private func children(_ element: AXUIElement) -> [AXUIElement] { attr(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] }
private func text(_ element: AXUIElement, _ key: String) -> String { attr(element, key) as? String ?? "" }
private func boolean(_ value: Any?) -> Bool? {
    guard let value = value as? NSNumber, value.doubleValue == 0 || value.doubleValue == 1 else { return nil }
    return value.boolValue
}
private func normalized(_ value: String) -> String {
    value.replacingOccurrences(of: "…", with: "...")
        .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
}
private func titleMatches(_ actual: String, _ expected: String) -> Bool {
    let a = normalized(actual), e = normalized(expected)
    if expected.hasSuffix("*") { return a.hasPrefix(String(e.dropLast())) }
    return a.replacingOccurrences(of: "...", with: "") == e.replacingOccurrences(of: "...", with: "")
}
private func menuKey(_ value: String) -> String {
    normalized(value).replacingOccurrences(of: "...", with: "")
}

// Bilingual (en / zh-Hans) window title and UI helpers verified against Pro Tools 26.11 Localizable.strings.
private let editWindowPrefixes = ["Edit:", "编辑：", "编辑:"]
private let mixWindowPrefixes = ["Mix:", "混音：", "混音:"]
private let audioSuiteWindowPrefixes = ["Audio Suite: ", "Audio Suite：", "Audio Suite:", "AudioSuite: ", "AudioSuite：", "AudioSuite:"]
private let closeSessionPaths = [["File", "Close Session"], ["文件", "关闭工程"]]
private let closeWindowPaths = [["Window", "Close Window"], ["窗口", "关闭窗口"]]
private let windowMixPaths = [["Window", "Mix"], ["窗口", "混音"]]

private func stripWindowPrefix(_ title: String, prefixes: [String]) -> String? {
    for prefix in prefixes where title.hasPrefix(prefix) {
        return title.dropFirst(prefix.count).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    return nil
}
private func editWindowName(_ title: String) -> String? { stripWindowPrefix(title, prefixes: editWindowPrefixes) }
private func mixWindowName(_ title: String) -> String? { stripWindowPrefix(title, prefixes: mixWindowPrefixes) }
private func isEditWindow(_ title: String) -> Bool { editWindowName(title) != nil }
private func isMixWindow(_ title: String) -> Bool { mixWindowName(title) != nil }
private func editorSessionName(_ title: String) -> String? {
    let name = editWindowName(title) ?? mixWindowName(title)
    return (name?.isEmpty == false) ? name : nil
}
private func audioSuiteWindowPlugin(_ title: String) -> String? {
    guard let plugin = stripWindowPrefix(title, prefixes: audioSuiteWindowPrefixes), !plugin.isEmpty else { return nil }
    return plugin
}
private func isAudioSuiteWindow(_ title: String) -> Bool { audioSuiteWindowPlugin(title) != nil }
// AudioSuite window header buttons, matched by Pro Tools' own AXIdentifier (language independent; observed
// 2026-11-25 on Pro Tools 26.11 Chinese UI with RX 12 Connect: "anal" = 分析/Analyze, which RX Connect uses to
// send the selection to RX, and "proc" = 渲染/Render).
private let audioSuiteButtonIDs = ["audiosuite_analyze": "anal", "audiosuite_render": "proc"]
private func audioSuiteButton(_ window: AXUIElement, _ identifier: String) -> AXUIElement? {
    let matches = children(window).filter { text($0, kAXRoleAttribute) == kAXButtonRole && text($0, kAXIdentifierAttribute) == identifier }
    return matches.count == 1 ? matches[0] : nil
}
private func isDisabledMenuLabel(_ title: String) -> Bool {
    let n = normalized(title)
    return n.hasPrefix("can't ") || n.hasPrefix("不能")
}
private func isSelectedControlValue(_ value: String) -> Bool {
    ["selected", "已选项", "选择的", "所选项"].contains(normalized(value))
}
private func canonicalAutomationToken(_ token: String) -> String? {
    switch normalized(token) {
    case "read", "读取": return "read"
    case "touch", "触摸": return "touch"
    case "latch", "拴连": return "latch"
    case "touch/latch", "t/ltch", "触摸/拴连": return "touch/latch"
    case "trim", "修整", "修剪": return "trim"
    case "off", "关", "关闭": return "off"
    default: return nil
    }
}
private func automationContainsTrim(_ value: String) -> Bool {
    let n = normalized(value)
    return n.contains("trim") || n.contains("修整") || n.contains("修剪")
}
private func canonicalAutomationBaseMode(_ value: String) -> String {
    var tokens = normalized(value).split(whereSeparator: { $0.isWhitespace }).map(String.init)
    tokens = tokens.filter { !["auto", "自动", "trim", "修整", "修剪"].contains($0) }
    var joined = tokens.joined(separator: " ")
    for prefix in ["自动", "修整", "修剪"] where joined.hasPrefix(prefix) && joined.count > prefix.count {
        joined = String(joined.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    return canonicalAutomationToken(joined) ?? joined
}
private func parseMixGroupButtonLabel(_ raw: String) -> [String: Any]? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let activePrefixes = ["Active. ", "Active ", "已激活。 ", "已激活。", "已激活 "]
    let inactivePrefixes = ["Inactive. ", "Inactive ", "未激活。 ", "未激活。", "未激活 "]
    var active = false
    var body = trimmed
    if let prefix = activePrefixes.first(where: { body.hasPrefix($0) }) {
        active = true
        body = String(body.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
    } else if let prefix = inactivePrefixes.first(where: { body.hasPrefix($0) }) {
        body = String(body.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    guard !body.isEmpty else { return nil }
    // A group's name button reads "<ID> - <name>" (e.g. "Active a - BGM"). Each row also has a selection-indicator
    // button whose label is a sentence ("Track selection partially contains group"); without the separator it is not a group.
    guard let separator = body.range(of: " - ") else { return nil }
    let symbol = String(body[..<separator.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
    let name = String(body[separator.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !name.isEmpty, !symbol.isEmpty, !symbol.contains(" ") else { return nil }
    let allGroup = symbol == "!" || ["<all>", "<全部>"].contains(name.lowercased())
    return ["name": name, "symbol": symbol, "active": active, "allGroup": allGroup, "rawLabel": trimmed]
}

private struct Spec {
    let id: String
    let paths: [[String]]
    let needsSession: Bool
    let toggle: Bool
    init(_ id: String, _ paths: [[String]] = [], session: Bool = true, toggle: Bool = false) {
        self.id = id; self.paths = paths; self.needsSession = session; self.toggle = toggle
    }
}

// Exact visible menu paths only (English + Pro Tools 26.11 Simplified Chinese).
// Entries without confirmed paths deliberately remain unavailable rather than
// sending undocumented/focus-dependent keys.
private let specs: [Spec] = [
    Spec("undo", [["Edit", "Undo*"], ["Edit", "Can't Undo"], ["编辑", "撤销*"], ["编辑", "不能撤销"]]),
    Spec("redo", [["Edit", "Redo*"], ["Edit", "Can't Redo"], ["编辑", "重做*"], ["编辑", "不能重做"]]),
    Spec("cut", [["Edit", "Cut"], ["编辑", "剪切"]]),
    Spec("copy", [["Edit", "Copy"], ["编辑", "拷贝"]]),
    Spec("paste", [["Edit", "Paste"], ["编辑", "粘贴"]]),
    Spec("duplicate", [["Edit", "Duplicate"], ["编辑", "复制"]]),
    Spec("separate", [["Edit", "Separate", "At Selection"], ["Edit", "Separate Clip", "At Selection"], ["编辑", "分割", "在选区"], ["编辑", "分割片段", "在选区"]]),
    Spec("consolidate", [["Edit", "Consolidate"], ["Edit", "Consolidate Clip"], ["编辑", "合并"], ["编辑", "合并片段"]]),
    Spec("trim_selection", [["Edit", "Trim", "To Selection"], ["Edit", "Trim Clip", "To Selection"], ["编辑", "修整", "到选区"], ["编辑", "修整片段", "到选区"]]),
    Spec("trim_start", [["Edit", "Trim", "Start to Insertion"], ["编辑", "修整", "始端到插入点"], ["编辑", "修整片段", "始端到插入点"]]),
    Spec("trim_end", [["Edit", "Trim", "End to Insertion"], ["编辑", "修整", "末端到插入点"], ["编辑", "修整片段", "末端到插入点"]]),
    Spec("fade_start", [["Edit", "Fades", "Fade to Start"], ["编辑", "淡变", "淡变到始端"]]),
    Spec("fade_end", [["Edit", "Fades", "Fade to End"], ["编辑", "淡变", "淡变到末端"]]),
    // 26.11.2 中文界面实机：菜单项叫“静音片段”，已静音时变成“对片段取消静音”。
    Spec("clip_mute", [["Edit", "Mute Clips"], ["Edit", "Unmute Clips"], ["Edit", "Mute"], ["Edit", "Unmute"], ["编辑", "静音片段"], ["编辑", "对片段取消静音"], ["编辑", "取消静音片段"], ["编辑", "静音"], ["编辑", "取消静音"]]),
    Spec("clip_gain_line", [["View", "Clip", "Clip Gain Line"], ["查看", "片段", "片段增益线"]], toggle: true),
    Spec("clip_gain_info", [["View", "Clip", "Clip Gain Info"], ["查看", "片段", "片段增益信息"]], toggle: true),
    Spec("clip_gain_bypass", [["Clip", "Clip Gain", "Bypass"], ["片段", "片段增益", "忽略"], ["片段", "片段增益", "旁通"], ["片段", "片段增益", "直通"]], toggle: true),
    Spec("automation_follows_edit", [["Options", "Automation Follows Edit"], ["选项", "自动化跟随编辑"]], toggle: true),
    Spec("automation_read"), Spec("automation_touch"), Spec("automation_latch"), Spec("automation_touch_latch"), Spec("automation_trim"), Spec("automation_off"),
    Spec("fades_dialog", [["Edit", "Fades", "Create..."], ["编辑", "淡变", "创建..."]]),
    Spec("clear", [["Edit", "Clear"], ["编辑", "清除"]]),
    Spec("selection_all", [["Edit", "Select All"], ["编辑", "全选"]]),
    Spec("window_edit", [["Window", "Edit"], ["窗口", "编辑"]], toggle: true),
    Spec("window_mix", [["Window", "Mix"], ["窗口", "混音"]], toggle: true),
    Spec("window_transport", [["Window", "Transport"], ["窗口", "走带控制"]], toggle: true),
    Spec("window_memory", [["Window", "Memory Locations"], ["窗口", "位置记忆"], ["窗口", "记忆位置"]], toggle: true),
    Spec("window_automation", [["Window", "Automation"], ["窗口", "自动化"]], toggle: true),
    Spec("window_clip_list", [["View", "Other Displays", "Clip List"], ["查看", "其他显示", "片段列表"]], toggle: true),
    Spec("clip_effects", [["View", "Other Displays", "Clip Effects"], ["查看", "其他显示", "片段特效"]], toggle: true),
    Spec("audiosuite_close"), Spec("audiosuite_analyze"), Spec("audiosuite_render"),
    Spec("mode_slip"), Spec("mode_grid"), Spec("mode_spot"), Spec("mode_shuffle"),
    Spec("tool_zoom"), Spec("tool_trim"), Spec("tool_selector"), Spec("tool_grabber"), Spec("tool_smart"),
    Spec("save", [["File", "Save Session"], ["文件", "保存工程"]]),
    Spec("save_as", [["File", "Save Session As..."], ["文件", "将工程另存为..."], ["文件", "储存工程为..."]]),
    Spec("new_session", [["File", "New..."], ["文件", "新建..."]], session: false),
    Spec("open_session", [["File", "Open", "Session..."], ["文件", "打开", "工程..."]], session: false),
    Spec("import_audio", [["File", "Import", "Audio..."], ["文件", "导入", "音频..."]]),
    Spec("import_session", [["File", "Import", "Session Data..."], ["文件", "导入", "工程数据..."]]),
    Spec("bounce_mix", [["File", "Bounce Mix..."], ["文件", "并轨混音..."]]),
    Spec("export_clips", [["Clip", "Export Clips as Files..."], ["片段", "导出片段为文件..."]]),
    Spec("export_session_text", [["File", "Export", "Session Info as Text..."], ["文件", "导出", "工程信息为文本..."]]),
    Spec("new_tracks", [["Track", "New..."], ["轨道", "新建..."]]),
    Spec("rename_track", [["Track", "Rename..."], ["轨道", "重命名..."]]),
    Spec("track_duplicate", [["Track", "Duplicate..."], ["轨道", "复制..."]]),
    Spec("track_group", [["Track", "Group..."], ["轨道", "建立组..."]]),
    // Pro Tools 26.11 has no menu-bar item for Suspend All Groups (only the Groups list pop-up); the fixed
    // Avid shortcut Command+Shift+G was verified on the Chinese UI on 2026-11-25 (suspends, then restores).
    Spec("track_suspend_groups"),
    Spec("track_make_inactive", [["Track", "Make Inactive"], ["轨道", "不激活"]]),
    Spec("track_hide_selected", [["Track", "Hide"], ["轨道", "隐藏"]]),
    Spec("play"), Spec("stop"), Spec("zoom_in"), Spec("zoom_out"), Spec("zoom_fit"), Spec("zoom_session"),
    Spec("rx_connect", [["AudioSuite", "Noise Reduction", "RX 12 Connect"]]),
    Spec("rx_voice", [["AudioSuite", "Noise Reduction", "RX 12 Voice De-noise"]]),
    Spec("rx_spectral", [["AudioSuite", "Noise Reduction", "RX 12 Spectral De-noise"]]),
    Spec("rx_dehum", [["AudioSuite", "Noise Reduction", "RX 12 De-hum"]]),
    Spec("rx_mouth", [["AudioSuite", "Noise Reduction", "RX 12 Mouth De-click"]]),
    Spec("rx_declick", [["AudioSuite", "Noise Reduction", "RX 12 De-click"]]),
    Spec("rx_declip", [["AudioSuite", "Noise Reduction", "RX 12 De-clip"]]),
    Spec("rx_plosive", [["AudioSuite", "Noise Reduction", "RX 12 De-plosive"]]),
    Spec("rx_ambience", [["AudioSuite", "Noise Reduction", "RX 12 Ambience Match"]]),
    Spec("rx_dialogue", [["AudioSuite", "Noise Reduction", "RX 12 Dialogue Isolate"]]),
    Spec("rx_rustle", [["AudioSuite", "Noise Reduction", "RX 12 De-rustle"]]),
    Spec("rx_dereverb", [["AudioSuite", "Noise Reduction", "RX 12 De-reverb"]]),
    Spec("rx_breath", [["AudioSuite", "Noise Reduction", "RX 12 Breath Control"]]),
    Spec("deroom_pro2", [["AudioSuite", "Noise Reduction", "DeRoomPro2"]]),
    Spec("chameleon_surround", [["AudioSuite", "Reverb", "ChameleonSurround"]]),
    Spec("spectral_balance2", [["AudioSuite", "EQ", "SpectralBalance2"]]),
    Spec("dxsplit", [["AudioSuite", "Noise Reduction", "dxSplit"]]),
    Spec("dxrevive_pro", [["AudioSuite", "Noise Reduction", "dxRevive Pro"]]),
    Spec("hush_mix", [["AudioSuite", "Noise Reduction", "Hush Mix"]]),
    Spec("hush_split", [["AudioSuite", "Noise Reduction", "Hush Split"]]),
    Spec("fabfilter_proq", [["AudioSuite", "EQ", "FabFilter Pro-Q 4"]]),
    Spec("fabfilter_prods", [["AudioSuite", "Dynamics", "FabFilter Pro-DS"], ["AudioSuite", "动态", "FabFilter Pro-DS"]]),
    Spec("fabfilter_prog", [["AudioSuite", "Dynamics", "FabFilter Pro-G"], ["AudioSuite", "动态", "FabFilter Pro-G"]]),
    Spec("import_video", [["File", "Import", "Video..."], ["文件", "导入", "视频..."]]),
    Spec("export_aaf", [["File", "Export", "Selected Tracks as AAF/OMF..."], ["File", "Export", "Selected Tracks as New AAF/OMF..."], ["文件", "导出", "所选轨道为新的AAF/OMF..."]]),
    Spec("export_tracks", [["File", "Export", "Selected Tracks as New Session..."], ["文件", "导出", "所选轨道为新的工程..."]]),
    Spec("save_copy", [["File", "Save Copy In..."], ["文件", "工程副本保存位置..."], ["文件", "储存副本到..."], ["文件", "保存副本于..."]]),
    Spec("rename_clip", [["Clip", "Rename..."], ["片段", "重命名..."]]),
    Spec("scroll_track", [["Track", "Scroll to Track..."], ["轨道", "滚屏到轨道..."], ["轨道", "滚动到轨道..."]]),
    Spec("session_setup", [["Setup", "Session..."], ["设置", "工程..."]]),
    Spec("window_color", [["Window", "Color Palette"], ["窗口", "调色板"]], toggle: true),
    Spec("window_undo_history", [["Window", "Undo History"], ["窗口", "撤销历史"], ["窗口", "撤销历史记录"]], toggle: true),
    Spec("window_system_usage", [["Window", "System Usage"], ["窗口", "系统使用"], ["窗口", "系统用量"]], toggle: true),
    Spec("window_task_manager", [["Window", "Task Manager"], ["窗口", "任务管理器"]], toggle: true),
    Spec("window_video", [["Window", "Video"], ["窗口", "视频"]], toggle: true),
    Spec("io_setup", [["Setup", "I/O..."], ["设置", "I/O..."]], session: false),
    Spec("playback_engine", [["Setup", "Playback Engine..."], ["设置", "播放引擎..."]], session: false),
    Spec("preferences", [["Pro Tools", "Preferences..."], ["Setup", "Preferences..."], ["Pro Tools", "偏好设置..."], ["设置", "偏好设置..."]], session: false)
]

// These identities were observed in Pro Tools 26.4.1's Edit window. Matching
// requires both the owning toolbar cluster and exact child identifier.
private let controlSpecs: [String: (cluster: String, id: String)] = [
    "zoom_out": ("ZmQC", "ZmOu"), "zoom_in": ("ZmQC", "ZmIn"),
    "_waveform_zoom": ("ZmQC", "ZmAu"),
    "mode_shuffle": ("EdMC", "SHFL"), "mode_spot": ("EdMC", "SPOT"),
    "mode_slip": ("EdMC", "SLIP"), "mode_grid": ("EdMC", "GRID"),
    "tool_zoom": ("CuTC", "Zoom"), "tool_trim": ("CuTC", "Line"),
    "tool_selector": ("CuTC", "Slct"), "tool_grabber": ("CuTC", "Hand"),
    "tool_smart": ("CuTC", "Uvsl")
]

private let automationModes = ["automation_read": "read", "automation_touch": "touch", "automation_latch": "latch", "automation_touch_latch": "touch/latch", "automation_trim": "trim", "automation_off": "off"]

private let allTrackedMenuPaths: [[String]] = specs.flatMap { $0.paths } + closeSessionPaths + closeWindowPaths + windowMixPaths
private let allowedTopMenus: Set<String> = Set(allTrackedMenuPaths.compactMap { $0.first.map(menuKey) })
private let allowedBranchPrefixes: Set<[String]> = {
    var prefixes = Set<[String]>()
    for path in allTrackedMenuPaths where path.count > 1 {
        for len in 1..<path.count {
            prefixes.insert(path[0..<len].map(menuKey))
        }
    }
    return prefixes
}()

private final class SnapshotCache {
    let windows: [AXUIElement]?
    private var titles: [(AXUIElement, String)] = []
    private var allWindowInfoLoaded = false
    private var cachedAllWindowInfo: [[String: Any]]?
    private var onscreenWindowInfoLoaded = false
    private var cachedOnscreenWindowInfo: [[String: Any]]?
    private var ancestorEnabled: [(AXUIElement, Bool)] = []
    init(windows: [AXUIElement]?) { self.windows = windows }
    func title(_ window: AXUIElement) -> String {
        if let hit = titles.first(where: { CFEqual($0.0, window) }) { return hit.1 }
        let value = text(window, kAXTitleAttribute)
        titles.append((window, value))
        return value
    }
    func allWindowInfo() -> [[String: Any]]? {
        if !allWindowInfoLoaded {
            allWindowInfoLoaded = true
            cachedAllWindowInfo = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
        }
        return cachedAllWindowInfo
    }
    func onscreenWindowInfo() -> [[String: Any]]? {
        if !onscreenWindowInfoLoaded {
            onscreenWindowInfoLoaded = true
            cachedOnscreenWindowInfo = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
        }
        return cachedOnscreenWindowInfo
    }
    func cachedAncestorEnabled(_ element: AXUIElement) -> Bool? {
        ancestorEnabled.first(where: { CFEqual($0.0, element) })?.1
    }
    func storeAncestorEnabled(_ element: AXUIElement, value: Bool) {
        ancestorEnabled.append((element, value))
    }
}

private struct Entry {
    let path: [String]
    let element: AXUIElement
    let ancestors: [AXUIElement]
}

private struct SelectedTrack {
    let name: String
    let row: AXUIElement
    let header: AXUIElement
    let token: String
}

private struct AudioSuiteWindowObservation {
    let plugin: String?
    let window: AXUIElement?
    let reason: String?
    let windowID: Int?
    let onscreenVisible: Bool?
    let observedAt: Double?
    init(plugin: String?, window: AXUIElement?, reason: String?, windowID: Int? = nil,
         onscreenVisible: Bool? = nil, observedAt: Double? = nil) {
        self.plugin = plugin; self.window = window; self.reason = reason
        self.windowID = windowID; self.onscreenVisible = onscreenVisible; self.observedAt = observedAt
    }
}

private final class Bridge {
    private var cachedPid: pid_t = 0
    private var cachedAppVersion: String?
    private var menuEntries: [Entry] = []
    private var specTargets: [String: Entry] = [:]
    private var closeSessionEntry: Entry?
    private var windowMixEntry: Entry?
    private var scanAt: Double = 0
    private var scanComplete = false
    private var application: AXUIElement?
    private var lastFrontmost = false
    private var controls: [String: AXUIElement] = [:]
    private var controlsAt: Double = 0
    private let sessionSalt = UUID().uuidString
    private var sessionGeneration = 0
    private var sessionIdentity: String?
    private var sessionWindows: [AXUIElement] = []
    private var sessionWindowIDs = Set<Int>()
    private var selectedTrackRow: AXUIElement?
    private var selectedTrackName: String?
    private var selectedTrackGeneration = 0
    private var selectedTrackHeader: AXUIElement?
    #if PT_EXPERIMENTAL_WORKFLOWS
    private var workflowPreviousRows: [AXUIElement] = []
    private var workflowSelectionGeneration = 0
    #endif
    private var trackHeaderCache: [(header: AXUIElement, name: String, headerLabel: String)] = []
    private var trackHeaderCacheAt: Double = 0
    private var trackHeaderCacheWindow: AXUIElement?
    private var trackHeaderCacheCount = 0
    private var mixGroupsCache: [[String: Any]]?
    private var mixGroupsCacheAt: Double = 0
    private var mixGroupsCacheToken: String?
    private var lastPointerCheck: [String: Any] = [:]
    // Only a completed close visibility proof can suppress an offscreen AX
    // ghost. This never authorizes an action and is cleared on PID changes.
    private var closedSuiteWindowIDs = Set<Int>()
    private func frontmost(_ app: NSRunningApplication) -> Bool {
        NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier
    }

    private func running() -> NSRunningApplication? {
        let instances = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).filter { !$0.isTerminated }
        return instances.count == 1 ? instances[0] : nil
    }
    private func updateApplication(_ app: NSRunningApplication) -> AXUIElement {
        if app.processIdentifier != cachedPid || application == nil {
            cachedPid = app.processIdentifier
            cachedAppVersion = app.bundleURL.flatMap { Bundle(url: $0)?.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String }
            application = AXUIElementCreateApplication(cachedPid)
            AXUIElementSetMessagingTimeout(application!, 0.08)
            menuEntries = []; specTargets = [:]; closeSessionEntry = nil; windowMixEntry = nil
            scanAt = 0; scanComplete = false; controls = [:]; controlsAt = 0
            sessionGeneration += 1; sessionIdentity = nil; sessionWindows = []; sessionWindowIDs = []
            selectedTrackName = nil; selectedTrackRow = nil; selectedTrackHeader = nil
            #if PT_EXPERIMENTAL_WORKFLOWS
            workflowPreviousRows.removeAll()
            #endif
            trackHeaderCache = []; trackHeaderCacheAt = 0; trackHeaderCacheWindow = nil; trackHeaderCacheCount = 0
            mixGroupsCache = nil; mixGroupsCacheAt = 0; mixGroupsCacheToken = nil
            closedSuiteWindowIDs = []
        }
        return application!
    }
    private func scanControls(_ ax: AXUIElement, force: Bool, cache: SnapshotCache? = nil) {
        let ttl: Double = controls.count == controlSpecs.count ? 15000 : (controls.isEmpty ? 1500 : 5000)
        if !force && now() - controlsAt < ttl { return }
        controlsAt = now(); controls = [:]
        guard let windows = cache?.windows ?? (attr(ax, kAXWindowsAttribute) as? [AXUIElement]) else { return }
        let editWindows = windows.filter { isEditWindow(cache?.title($0) ?? text($0, kAXTitleAttribute)) }
        guard editWindows.count == 1 else { return }
        var queue: [(AXUIElement, String?, Int)] = [(editWindows[0], nil, 0)]
        var offset = 0
        let start = now()
        var found: [String: [AXUIElement]] = [:]
        while offset < queue.count && offset < 1600 && now() - start < 350 {
            let (node, ownerCluster, depth) = queue[offset]; offset += 1
            AXUIElementSetMessagingTimeout(node, 0.025)
            let identifier = text(node, kAXIdentifierAttribute)
            let role = text(node, kAXRoleAttribute)
            // Toolbar clusters (EdMC/CuTC/ZmQC) never live inside track headers,
            // tables, outlines or counter clusters; skip them to avoid walking 77+ tracks.
            if ownerCluster == nil && (["LHdr", "CHdr", "CoDC", "TrkV", "ShHd"].contains(identifier) || [kAXTableRole, kAXOutlineRole].contains(role)) {
                continue
            }
            let cluster = ["EdMC", "CuTC", "ZmQC"].contains(identifier) ? identifier : ownerCluster
            if let cluster, [kAXButtonRole, kAXCheckBoxRole, kAXRadioButtonRole].contains(role) {
                for (command, spec) in controlSpecs where spec.cluster == cluster && spec.id == identifier {
                    found[command, default: []].append(node)
                }
            }
            if depth < 10 && ![kAXTableRole, kAXOutlineRole].contains(role) {
                for child in children(node) { queue.append((child, cluster, depth + 1)) }
            }
            if Set(found.keys) == Set(controlSpecs.keys) { break }
        }
        for (command, nodes) in found where nodes.count == 1 { controls[command] = nodes[0] }
    }
    private func controlState(_ node: AXUIElement) -> Bool? {
        // Pro Tools exposes AXSelected=false even for selected toolbar buttons;
        // its actual radio/tool state is the observed AXValue string.
        guard let value = attr(node, kAXValueAttribute) as? String else { return nil }
        if isSelectedControlValue(value) { return true }
        if value.isEmpty { return false }
        return nil
    }
    private func pressAvailable(_ node: AXUIElement) -> Bool {
        var actions: CFArray?
        return AXUIElementCopyActionNames(node, &actions) == .success &&
            (actions as? [String] ?? []).contains(kAXPressAction) && boolean(attr(node, kAXEnabledAttribute)) == true
    }
    private func resolveUniqueEntry(for paths: [[String]]) -> Entry? {
        let found = menuEntries.filter { e in paths.contains { matches(e, $0) } }
        var unique: [Entry] = []
        for entry in found where !unique.contains(where: { CFEqual($0.element, entry.element) }) { unique.append(entry) }
        return unique.count == 1 ? unique[0] : nil
    }
    private func scanMenus(_ ax: AXUIElement, force: Bool) {
        let elapsed = now() - scanAt
        if !force && elapsed < (scanComplete ? 15000 : 2000) { return }
        scanAt = now(); scanComplete = false; menuEntries = []
        specTargets = [:]; closeSessionEntry = nil; windowMixEntry = nil
        guard let bar = element(attr(ax, kAXMenuBarAttribute)) else { return }
        let start = now()
        var queue: [(AXUIElement, [String], [AXUIElement], Int)] = [(bar, [], [], 0)]
        var offset = 0
        while offset < queue.count && offset < 2000 && now() - start < 900 {
            let (node, path, ancestors, depth) = queue[offset]; offset += 1
            AXUIElementSetMessagingTimeout(node, 0.04)
            let role = text(node, kAXRoleAttribute)
            if role == kAXMenuBarRole || role == kAXMenuRole {
                if depth < 7 {
                    for child in children(node) { queue.append((child, path, ancestors, depth + 1)) }
                }
                continue
            }
            let isMenuLabel = role == kAXMenuItemRole || role == kAXMenuBarItemRole
            guard isMenuLabel else { continue }
            let title = text(node, kAXTitleAttribute)
            if role == kAXMenuBarItemRole && !allowedTopMenus.contains(menuKey(title)) {
                continue
            }
            let nextPath = title.isEmpty ? path : path + [title]
            menuEntries.append(Entry(path: nextPath, element: node, ancestors: ancestors))
            if depth < 7 && !nextPath.isEmpty && allowedBranchPrefixes.contains(nextPath.map(menuKey)) {
                let nextAncestors = ancestors + [node]
                for child in children(node) { queue.append((child, nextPath, nextAncestors, depth + 1)) }
            }
        }
        scanComplete = offset == queue.count && !menuEntries.isEmpty
        // Pre-resolve every spec target once per menu scan instead of running
        // O(specs * entries) string normalization on every snapshot tick.
        var resolved: [String: Entry] = [:]
        for spec in specs where !spec.paths.isEmpty {
            if let entry = resolveUniqueEntry(for: spec.paths) { resolved[spec.id] = entry }
        }
        specTargets = resolved
        closeSessionEntry = resolveUniqueEntry(for: closeSessionPaths)
        windowMixEntry = resolveUniqueEntry(for: windowMixPaths)
    }
    private func matches(_ entry: Entry, _ path: [String]) -> Bool {
        entry.path.count == path.count && zip(entry.path, path).allSatisfy { titleMatches($0.0, $0.1) }
    }
    private func target(_ spec: Spec) -> Entry? {
        specTargets[spec.id]
    }
    // Resolve only the requested exact path from the live menu bar. No cached
    // menu proxy or catalog scan authorizes an AudioSuite window operation.
    private func directTarget(_ ax: AXUIElement, path: [String]) -> Entry? {
        guard let bar = element(attr(ax, kAXMenuBarAttribute)), !path.isEmpty else { return nil }
        var parent = bar, ancestors: [AXUIElement] = []
        for (index, title) in path.enumerated() {
            guard let nodes = attr(parent, kAXChildrenAttribute) as? [AXUIElement] else { return nil }
            var direct: [AXUIElement] = []
            for node in nodes {
                if text(node, kAXRoleAttribute) == kAXMenuRole {
                    guard let items = attr(node, kAXChildrenAttribute) as? [AXUIElement] else { return nil }
                    direct.append(contentsOf: items)
                } else { direct.append(node) }
            }
            let found = direct.filter {
                [kAXMenuBarItemRole, kAXMenuItemRole].contains(text($0, kAXRoleAttribute)) && titleMatches(text($0, kAXTitleAttribute), title)
            }
            guard found.count == 1 else { return nil }
            let node = found[0]
            var owner: pid_t = 0
            guard AXUIElementGetPid(node, &owner) == .success, owner == cachedPid else { return nil }
            if index == path.count - 1 { return Entry(path: path, element: node, ancestors: ancestors) }
            ancestors.append(node); parent = node
        }
        return nil
    }
    private func directTarget(_ ax: AXUIElement, paths: [[String]]) -> Entry? {
        var unique: [Entry] = []
        for path in paths {
            guard let entry = directTarget(ax, path: path) else { continue }
            if !unique.contains(where: { CFEqual($0.element, entry.element) }) { unique.append(entry) }
        }
        return unique.count == 1 ? unique[0] : nil
    }
    private func enabled(_ entry: Entry, cache: SnapshotCache? = nil) -> Bool {
        if isDisabledMenuLabel(entry.path.last ?? "") { return false }
        guard let leafEnabled = boolean(attr(entry.element, kAXEnabledAttribute)) else {
            if cache != nil { scanAt = 0 }
            return false
        }
        guard leafEnabled else { return false }
        return entry.ancestors.allSatisfy { ancestor in
            if let hit = cache?.cachedAncestorEnabled(ancestor) { return hit }
            let value = boolean(attr(ancestor, kAXEnabledAttribute)) != false
            cache?.storeAncestorEnabled(ancestor, value: value)
            return value
        }
    }
    private func menuState(_ entry: Entry, spec: Spec) -> Bool? {
        guard spec.toggle else { return nil }
        // AXMenuItemMarkChar is the menu's actual checked state. An unsupported
        // attribute is unknown, not false.
        guard let mark = attr(entry.element, "AXMenuItemMarkChar") as? String else { return nil }
        return !mark.isEmpty
    }
    // Window title and plugin selector were observed in Pro Tools 26.4.1.
    // Require both identities and a single Audio Suite window: never guess
    // between duplicate windows or partial/similarly named plugin titles.
    private func audioSuiteWindowObservation(_ ax: AXUIElement, cache: SnapshotCache? = nil) -> AudioSuiteWindowObservation {
        guard let windows = cache?.windows ?? (attr(ax, kAXWindowsAttribute) as? [AXUIElement]) else {
            return AudioSuiteWindowObservation(plugin: nil, window: nil, reason: "audio_suite_state_unavailable")
        }
        let candidates = windows.filter { isAudioSuiteWindow(cache?.title($0) ?? text($0, kAXTitleAttribute)) }
        // An AX object may survive after its visible window is gone. Never let
        // that ghost relight ON. Only complete fresh visibility evidence may
        // exclude it; an unreadable/mismatched window stays unknown.
        let onscreen = cache?.onscreenWindowInfo() ?? (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]])
        guard let visibility = OwnedWindowVisibility.parse(onscreen, pid: cachedPid, onscreenOnly: true) else {
            return AudioSuiteWindowObservation(plugin: nil, window: nil, reason: "audio_suite_visibility_unknown")
        }
        let visibilityAt = now()
        let foreground = running().map { frontmost($0) } == true
        var suite: [(AXUIElement, Int)] = []
        if !candidates.isEmpty {
            let info = cache?.allWindowInfo() ?? (CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]])
            for window in candidates {
                guard let id = serverWindowID(window, info: info) else {
                    return AudioSuiteWindowObservation(plugin: nil, window: nil, reason: "audio_suite_visibility_unknown")
                }
                if visibility.onscreenIDs.contains(id) { closedSuiteWindowIDs.remove(id); suite.append((window, id)) }
                else if closedSuiteWindowIDs.contains(id) { continue }
                else if !foreground { suite.append((window, id)) }
                else { return AudioSuiteWindowObservation(plugin: nil, window: nil, reason: "audio_suite_visibility_unknown") }
            }
        }
        guard suite.count <= 1 else { return AudioSuiteWindowObservation(plugin: nil, window: nil, reason: "audio_suite_window_ambiguous") }
        guard let (window, number) = suite.first else {
            guard !windows.isEmpty else { return AudioSuiteWindowObservation(plugin: nil, window: nil, reason: "audio_suite_state_unavailable") }
            return AudioSuiteWindowObservation(plugin: nil, window: nil, reason: nil, onscreenVisible: false, observedAt: visibilityAt)
        }
        let title = cache?.title(window) ?? text(window, kAXTitleAttribute)
        let selectors = children(window).filter { text($0, kAXIdentifierAttribute) == "name" && text($0, kAXRoleAttribute) == kAXPopUpButtonRole }
        guard selectors.count == 1, let value = attr(selectors[0], kAXValueAttribute) as? String,
              audioSuiteWindowPlugin(title) == value else { return AudioSuiteWindowObservation(plugin: nil, window: nil, reason: "audio_suite_identity_unavailable") }
        var owner: pid_t = 0
        guard AXUIElementGetPid(window, &owner) == .success, owner == cachedPid else {
            return AudioSuiteWindowObservation(plugin: nil, window: nil, reason: "audio_suite_identity_unavailable")
        }
        // A background app can auto-hide a still-open floating window. Keep
        // its logical state/identity, but publish no OFF marker for that case.
        let visibleMarker: Bool? = visibility.onscreenIDs.contains(number) ? true : nil
        return AudioSuiteWindowObservation(plugin: value, window: window, reason: nil, windowID: number,
                                           onscreenVisible: visibleMarker, observedAt: visibleMarker == nil ? nil : visibilityAt)
    }
    private func audioSuiteObservation(_ ax: AXUIElement, spec: Spec,
                                       observation: AudioSuiteWindowObservation? = nil) -> (state: Bool?, window: AXUIElement?, reason: String?) {
        guard spec.paths.first?.first == "AudioSuite", let plugin = spec.paths.first?.last else { return (nil, nil, "audio_suite_state_unavailable") }
        let observed = observation ?? audioSuiteWindowObservation(ax)
        if let reason = observed.reason { return (nil, nil, reason) }
        guard observed.plugin == plugin else { return (false, nil, nil) }
        return (true, observed.window, nil)
    }
    private func modal(_ ax: AXUIElement, cache: SnapshotCache? = nil) -> Bool? {
        guard let windows = cache?.windows ?? (attr(ax, kAXWindowsAttribute) as? [AXUIElement]) else { return nil }
        for window in windows {
            if boolean(attr(window, kAXModalAttribute)) == true { return true }
            if let sheets = attr(window, "AXSheets") as? [AXUIElement], !sheets.isEmpty { return true }
            if [kAXSystemDialogSubrole, "AXDialog"].contains(text(window, kAXSubroleAttribute)) { return true }
        }
        return false
    }
    private func dialogSummary(_ node: AXUIElement, subroleOverride: String? = nil, cache: SnapshotCache? = nil) -> [String: Any] {
        var resolvedTitle = (cache?.title(node) ?? text(node, kAXTitleAttribute)).trimmingCharacters(in: .whitespacesAndNewlines)
        if resolvedTitle.isEmpty {
            // Cocoa alert sheets and modal prompts often leave AXTitle empty and expose the prompt in AXStaticText.
            for child in children(node).prefix(16) where text(child, kAXRoleAttribute) == kAXStaticTextRole {
                let candidate = label(child)
                if !candidate.isEmpty {
                    resolvedTitle = candidate.count > 160 ? String(candidate.prefix(160)) : candidate
                    break
                }
            }
        }
        let subrole = subroleOverride ?? text(node, kAXSubroleAttribute)
        return ["title": resolvedTitle, "subrole": subrole.isEmpty ? null : subrole, "modal": boolean(attr(node, kAXModalAttribute)) ?? true]
    }
    private func dialogs(_ ax: AXUIElement, cache: SnapshotCache? = nil) -> [[String: Any]]? {
        guard let windows = cache?.windows ?? (attr(ax, kAXWindowsAttribute) as? [AXUIElement]) else { return nil }
        var found: [[String: Any]] = []
        for window in windows {
            let subrole = text(window, kAXSubroleAttribute)
            let isWindowDialog = boolean(attr(window, kAXModalAttribute)) == true || [kAXSystemDialogSubrole, "AXDialog"].contains(subrole)
            if isWindowDialog { found.append(dialogSummary(window, subroleOverride: subrole, cache: cache)) }
            if let sheets = attr(window, "AXSheets") as? [AXUIElement] {
                for sheet in sheets.prefix(8) { found.append(dialogSummary(sheet, subroleOverride: "AXSheet")) }
            }
            if found.count >= 8 { break }
        }
        return found
    }
    private func textFocus(_ ax: AXUIElement) -> Bool? {
        guard let focused = element(attr(ax, kAXFocusedUIElementAttribute)) else {
            return floatingWindowWithoutTextFocus(ax) ? false : nil
        }
        return [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole, "AXSearchField"].contains(text(focused, kAXRoleAttribute))
    }
    /// 26.11.2 实机：插件窗口、发送窗口这类非模态浮动窗口获得焦点时，Pro Tools 不报告焦点元素。
    /// 这时逐个看窗口里的文本输入控件，都不在输入状态才算“没有文本焦点”。
    func floatingWindowWithoutTextFocus(_ ax: AXUIElement) -> Bool {
        guard let window = element(attr(ax, kAXFocusedWindowAttribute)), text(window, kAXSubroleAttribute) == "AXFloatingWindow",
              boolean(attr(window, kAXModalAttribute)) != true else { return false }
        var queue = children(window), index = 0
        while index < queue.count && index < 400 {
            let item = queue[index]; index += 1
            if [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole, "AXSearchField"].contains(text(item, kAXRoleAttribute)) {
                if boolean(attr(item, kAXFocusedAttribute)) != false { return false }
            } else { queue.append(contentsOf: children(item)) }
        }
        return index < 400
    }
    private func windowKind(_ ax: AXUIElement) -> String? {
        guard let window = element(attr(ax, kAXFocusedWindowAttribute)) ?? element(attr(ax, kAXMainWindowAttribute)) else { return nil }
        let title = text(window, kAXTitleAttribute)
        if isEditWindow(title) { return "edit" }
        if isMixWindow(title) { return "mix" }
        return "other"
    }
    private func sessionOpen() -> Bool? {
        guard let close = closeSessionEntry else { return nil }
        return boolean(attr(close.element, kAXEnabledAttribute))
    }
    private func serverWindowID(_ window: AXUIElement, info: [[String: Any]]? = nil) -> Int? {
        guard let axBounds = frame(window), let list = info ?? (CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) else { return nil }
        let title = text(window, kAXTitleAttribute)
        let matches = list.compactMap { item -> Int? in
            guard (item[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == cachedPid,
                  let number = item[kCGWindowNumber as String] as? NSNumber,
                  let boundsData = item[kCGWindowBounds as String] as? [String: Any],
                  let bounds = CGRect(dictionaryRepresentation: boundsData as CFDictionary),
                  abs(bounds.minX - axBounds.minX) <= 1, abs(bounds.minY - axBounds.minY) <= 1,
                  abs(bounds.width - axBounds.width) <= 1, abs(bounds.height - axBounds.height) <= 1 else { return nil }
            // AudioSuite's WindowServer name is the fixed "AudioSuite",
            // while AX exposes the precise "Audio Suite: <plugin>" title.
            if let observedTitle = item[kCGWindowName as String] as? String, !observedTitle.isEmpty, observedTitle != title,
               !(observedTitle == "AudioSuite" && isAudioSuiteWindow(title)) { return nil }
            return number.intValue
        }
        return matches.count == 1 ? matches[0] : nil
    }
    private func sessionToken(_ ax: AXUIElement, session: Bool?, cache: SnapshotCache? = nil) -> String? {
        if session == false {
            // Close Session can be disabled transiently while a popup or modal
            // owns input. Existing editor windows make absence unproven; never
            // reset the document generation merely because that item disabled.
            guard let windows = cache?.windows ?? (attr(ax, kAXWindowsAttribute) as? [AXUIElement]),
                  !windows.contains(where: { let t = cache?.title($0) ?? text($0, kAXTitleAttribute); return isEditWindow(t) || isMixWindow(t) }) else { return nil }
            if sessionIdentity != nil { sessionGeneration += 1 }
            sessionIdentity = nil; sessionWindows = []; sessionWindowIDs = []
            return "no-session"
        }
        guard session == true, let windows = cache?.windows ?? (attr(ax, kAXWindowsAttribute) as? [AXUIElement]) else { return nil }
        let editors = windows.filter { let title = cache?.title($0) ?? text($0, kAXTitleAttribute); return isEditWindow(title) || isMixWindow(title) }
        let documents = Set(editors.compactMap { window -> String? in
            guard let value = attr(window, kAXDocumentAttribute) as? String, !value.isEmpty else { return nil }
            return value
        })
        let names = Set(editors.compactMap { window -> String? in
            editorSessionName(cache?.title(window) ?? text(window, kAXTitleAttribute))
        })
        let identity: String
        if documents.count == 1 { identity = "document:" + documents.first! }
        else if documents.isEmpty && names.count == 1 { identity = "title:" + names.first! }
        else { return nil }
        // Prefer public WindowServer window numbers when PID/title/bounds match
        // uniquely. Pro Tools can rebuild AX proxies on zoom without replacing
        // the real editor window. A real close/reopen gets new server numbers.
        let allInfo = cache?.allWindowInfo()
        let ids = editors.compactMap { serverWindowID($0, info: allInfo) }
        let completeServerIdentity = !editors.isEmpty && ids.count == editors.count && Set(ids).count == editors.count
        if !sessionWindowIDs.isEmpty && !completeServerIdentity { return nil }
        let sharesAXGeneration = editors.contains { current in sessionWindows.contains { CFEqual(current, $0) } }
        let sharesWindowGeneration = completeServerIdentity && !sessionWindowIDs.isEmpty ? !Set(ids).isDisjoint(with: sessionWindowIDs) : sharesAXGeneration
        if sessionIdentity != identity || !sharesWindowGeneration {
            sessionGeneration += 1; sessionIdentity = identity; sessionWindows = editors
        } else {
            for window in editors where !sessionWindows.contains(where: { CFEqual(window, $0) }) { sessionWindows.append(window) }
            if sessionWindows.count > 8 { sessionWindows = editors }
        }
        if completeServerIdentity { sessionWindowIDs = Set(ids) }
        let digest = SHA256.hash(data: Data("\(sessionSalt):\(cachedPid):\(sessionGeneration):\(identity)".utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }
    private func label(_ node: AXUIElement) -> String {
        for key in [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute] {
            if let value = attr(node, key) as? String, !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return value.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return ""
    }
    private func withoutTrackStatePrefix(_ value: String) -> String {
        var result = value.trimmingCharacters(in: .whitespacesAndNewlines)
        let prefixes = [
            "Selected. ", "Implicitly Selected. ", "Open. ", "Closed. ", "Shown. ", "Hidden. ", "Expanded. ", "Collapsed. ",
            "所选项 ", "所选项", "间接选中。 ", "打开。 ", "关闭。 ", "已显示。 ", "已隐藏。 ", "已展开。 ", "已折叠。 "
        ]
        for _ in 0..<6 {
            guard let prefix = prefixes.first(where: { result.hasPrefix($0) }) else { break }
            result = String(result.dropFirst(prefix.count))
        }
        return result.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    private func selectedTrack(_ ax: AXUIElement, token: String?, cache: SnapshotCache? = nil) -> SelectedTrack? {
        guard let token, token != "no-session",
              let windows = cache?.windows ?? (attr(ax, kAXWindowsAttribute) as? [AXUIElement]) else { return nil }
        let editWindows = windows.filter { isEditWindow(cache?.title($0) ?? text($0, kAXTitleAttribute)) }
        guard editWindows.count == 1 else { return nil }
        let editWindow = editWindows[0]
        let nodes = children(editWindow)
        let tables = nodes.filter { text($0, kAXIdentifierAttribute) == "ShHd" && text($0, kAXRoleAttribute) == kAXTableRole }
        guard tables.count == 1 else { return nil }
        let rows = (attr(tables[0], kAXSelectedRowsAttribute) as? [AXUIElement]) ??
            children(tables[0]).filter { boolean(attr($0, kAXSelectedAttribute)) == true }
        guard rows.count == 1 else { return nil }
        let nameCells = children(rows[0]).filter { text($0, kAXIdentifierAttribute).contains(":CELL:1:") }
        guard nameCells.count == 1 else { return nil }
        let nameButtons = children(nameCells[0]).filter { text($0, kAXRoleAttribute) == kAXButtonRole }
        guard nameButtons.count == 1 else { return nil }
        let selectedLabel = withoutTrackStatePrefix(label(nameButtons[0]))
        guard !selectedLabel.isEmpty else { return nil }
        let knownTrackSuffixes = [
            " - Audio Track", " - Aux Track", " - Aux Input Track", " - Master Track", " - Master Fader Track",
            " - Routing Folder Track", " - Basic Folder Track", " - Instrument Track", " - MIDI Track",
            " - Video Track", " - VCA Track", " - VCA Master Track",
            " - 音频轨", " - 辅助输入", " - 辅助轨", " - 主推子", " - 主控轨",
            " - 路由文件夹", " - 基本文件夹", " - 乐器轨", " - MIDI轨",
            " - 视频轨", " - VCA 主推子", " - VCA主推子"
        ]
        func labelMatches(_ name: String, _ headerLabel: String) -> Bool {
            selectedLabel == headerLabel || selectedLabel == name || knownTrackSuffixes.contains(where: { selectedLabel == name + $0 })
        }
        let headerNodes = nodes.filter { text($0, kAXIdentifierAttribute) == "LHdr" }
        var matchedPair: (AXUIElement, String)?
        // Passive snapshot polling caches the 77+ track header index for 5s and
        // live-verifies the matched header's name child. Write-time guards always
        // pass cache == nil and execute a complete live scan.
        if cache != nil,
           now() - trackHeaderCacheAt < 5000,
           trackHeaderCacheCount == headerNodes.count,
           trackHeaderCacheWindow.map({ CFEqual($0, editWindow) }) == true {
            let cachedMatches = trackHeaderCache.filter { labelMatches($0.name, $0.headerLabel) }
            if cachedMatches.count == 1 {
                let candidate = cachedMatches[0]
                let liveNames = children(candidate.header).filter { text($0, kAXIdentifierAttribute) == "name" }
                if liveNames.count == 1,
                   let liveName = attr(liveNames[0], kAXValueAttribute) as? String,
                   liveName == candidate.name {
                    matchedPair = (candidate.header, liveName)
                } else {
                    trackHeaderCache = []; trackHeaderCacheAt = 0
                }
            }
        }
        if matchedPair == nil {
            var scanned: [(header: AXUIElement, name: String, headerLabel: String)] = []
            var matches: [(AXUIElement, String)] = []
            for header in headerNodes {
                let names = children(header).filter { text($0, kAXIdentifierAttribute) == "name" }
                guard names.count == 1, let name = attr(names[0], kAXValueAttribute) as? String, !name.isEmpty else { continue }
                let headerLabel = withoutTrackStatePrefix(label(header))
                scanned.append((header, name, headerLabel))
                if labelMatches(name, headerLabel) {
                    matches.append((header, name))
                }
            }
            if cache != nil {
                trackHeaderCache = scanned
                trackHeaderCacheAt = now()
                trackHeaderCacheWindow = editWindow
                trackHeaderCacheCount = headerNodes.count
            }
            guard matches.count == 1 else { return nil }
            matchedPair = matches[0]
        }
        guard let (header, name) = matchedPair else { return nil }
        if selectedTrackName != name || selectedTrackRow.map({ CFEqual($0, rows[0]) }) != true ||
            selectedTrackHeader.map({ CFEqual($0, header) }) != true {
            selectedTrackGeneration += 1; selectedTrackName = name; selectedTrackRow = rows[0]; selectedTrackHeader = header
        }
        let digest = SHA256.hash(data: Data("\(sessionSalt):\(token):\(selectedTrackGeneration):\(name)".utf8))
        let trackToken = digest.map { String(format: "%02x", $0) }.joined()
        return SelectedTrack(name: name, row: rows[0], header: header, token: trackToken)
    }
    // Passive read of the Edit window's Group List table (AXIdentifier "EdGp"). Never opens menus or mutates state.
    private func mixGroups(_ ax: AXUIElement, token: String?, cache: SnapshotCache? = nil, force: Bool = false) -> [[String: Any]]? {
        guard let token, token != "no-session",
              let windows = cache?.windows ?? (attr(ax, kAXWindowsAttribute) as? [AXUIElement]) else { return nil }
        if !force, mixGroupsCacheToken == token, let cached = mixGroupsCache, now() - mixGroupsCacheAt < 2000 {
            return cached
        }
        let editWindows = windows.filter { isEditWindow(cache?.title($0) ?? text($0, kAXTitleAttribute)) }
        guard editWindows.count == 1 else { return nil }
        let tables = children(editWindows[0]).filter { text($0, kAXIdentifierAttribute) == "EdGp" && text($0, kAXRoleAttribute) == kAXTableRole }
        guard tables.count == 1 else { return nil }
        let rows = children(tables[0]).filter { text($0, kAXRoleAttribute) == kAXRowRole }
        var groups: [[String: Any]] = []
        for row in rows.prefix(128) {
            var buttons = children(row).filter { text($0, kAXRoleAttribute) == kAXButtonRole }
            if buttons.isEmpty {
                for cell in children(row).prefix(4) {
                    buttons.append(contentsOf: children(cell).filter { text($0, kAXRoleAttribute) == kAXButtonRole })
                }
            }
            guard let parsed = buttons.lazy.compactMap({ parseMixGroupButtonLabel(self.label($0)) }).first else {
                // A row without a recognisable group button: the list cannot be trusted, so report it as unknown
                // rather than as a shorter (possibly empty) list of groups.
                mixGroupsCache = nil; mixGroupsCacheAt = 0; mixGroupsCacheToken = nil
                return nil
            }
            groups.append(parsed)
        }
        mixGroupsCache = groups
        mixGroupsCacheAt = now()
        mixGroupsCacheToken = token
        return groups
    }
    private func automationTarget(_ ax: AXUIElement, track: SelectedTrack, cache: SnapshotCache? = nil) -> (AXUIElement, AXUIElement)? {
        guard let windows = cache?.windows ?? (attr(ax, kAXWindowsAttribute) as? [AXUIElement]) else { return nil }
        // Fast path: selectedTrack already resolved the exact Edit LHdr header.
        let editWindows = windows.filter { isEditWindow(cache?.title($0) ?? text($0, kAXTitleAttribute)) }
        if editWindows.count == 1 {
            let popups = children(track.header).filter { text($0, kAXIdentifierAttribute) == "auto" }
            if popups.count == 1 && pressAvailable(popups[0]) {
                return (popups[0], editWindows[0])
            }
        }
        let preferred = windows.sorted { isEditWindow(cache?.title($0) ?? text($0, kAXTitleAttribute)) && !isEditWindow(cache?.title($1) ?? text($1, kAXTitleAttribute)) }
        for window in preferred where isEditWindow(cache?.title(window) ?? text(window, kAXTitleAttribute)) || isMixWindow(cache?.title(window) ?? text(window, kAXTitleAttribute)) {
            let headers = children(window).filter { ["LHdr", "CHdr"].contains(text($0, kAXIdentifierAttribute)) && children($0).contains(where: { text($0, kAXIdentifierAttribute) == "name" && text($0, kAXValueAttribute) == track.name }) }
            guard headers.count == 1 else { continue }
            let popups = children(headers[0]).filter { text($0, kAXIdentifierAttribute) == "auto" }
            guard popups.count == 1, pressAvailable(popups[0]) else { continue }
            return (popups[0], window)
        }
        return nil
    }
    private func automationValue(_ popup: AXUIElement) -> String? {
        let value = normalized(text(popup, kAXValueAttribute))
        return value.isEmpty ? nil : value
    }
    private func automationBaseMode(_ value: String) -> String {
        canonicalAutomationBaseMode(value)
    }
    private func popupItems(_ ax: AXUIElement, popup: AXUIElement) -> [(AXUIElement, String)] {
        var roots = children(ax).filter { text($0, kAXRoleAttribute) != kAXMenuBarRole && !isEditWindow(text($0, kAXTitleAttribute)) && !isMixWindow(text($0, kAXTitleAttribute)) }
        roots.append(popup)
        if let focused = element(attr(AXUIElementCreateSystemWide(), kAXFocusedUIElementAttribute)) {
            roots.append(focused)
            var node: AXUIElement? = focused
            for _ in 0..<8 {
                guard let current = node else { break }
                if text(current, kAXRoleAttribute) == kAXMenuRole { roots.append(current); break }
                node = element(attr(current, kAXParentAttribute))
            }
        }
        var queue = roots.map { ($0, 0) }, offset = 0, found: [(AXUIElement, String)] = []
        let started = now()
        while offset < queue.count && offset < 300 && now() - started < 150 {
            let (node, depth) = queue[offset]; offset += 1
            let role = text(node, kAXRoleAttribute)
            if role == kAXMenuItemRole {
                let rawName = normalized(label(node)).trimmingCharacters(in: CharacterSet(charactersIn: "✓✔ "))
                if let name = canonicalAutomationToken(rawName), automationModes.values.contains(name), !found.contains(where: { CFEqual($0.0, node) }) { found.append((node, name)) }
            }
            if depth < 6 && ![kAXMenuBarRole, kAXTableRole, kAXOutlineRole].contains(role) {
                for child in children(node) { queue.append((child, depth + 1)) }
            }
        }
        return found
    }
    private func cancelOwnPopup(_ popup: AXUIElement) {
        // Cancel only an actual menu reachable from the exact popup opened by
        // this invocation. An unrelated or unidentifiable menu is left alone.
        var queue = children(popup).map { ($0, 0) }, offset = 0
        var menus: [AXUIElement] = []
        while offset < queue.count && offset < 100 {
            let (node, depth) = queue[offset]; offset += 1
            if text(node, kAXRoleAttribute) == kAXMenuRole { menus.append(node); continue }
            if depth < 3 { queue.append(contentsOf: children(node).map { ($0, depth + 1) }) }
        }
        guard menus.count == 1 else { return }
        var owner: pid_t = 0, actions: CFArray?
        guard AXUIElementGetPid(menus[0], &owner) == .success, owner == cachedPid,
              AXUIElementCopyActionNames(menus[0], &actions) == .success,
              (actions as? [String] ?? []).contains(kAXCancelAction) else { return }
        _ = AXUIElementPerformAction(menus[0], kAXCancelAction as CFString)
    }
    private func setAutomationMode(_ request: [String: Any], id: Any, desired: String, app: NSRunningApplication, token: String, deadline: Double, before: [String: Any]) -> [String: Any] {
        var menuCheck: [String: Any] = [:]
        func result(_ ok: Bool, _ reason: String, delivered: Any, verified: Bool = false, choices: [String] = [], observedState: [String: Any]? = nil) -> [String: Any] {
            var out: [String: Any] = ["id": id, "ok": ok, "delivered": delivered, "verified": verified, "outcome": reason, "state": observedState ?? snapshot()]
            if !ok { out["error"] = reason }
            if !choices.isEmpty { out["choices"] = choices }
            if !ok && !lastPointerCheck.isEmpty { out["pointerCheck"] = lastPointerCheck }
            if !ok && !menuCheck.isEmpty { out["modeGuard"] = menuCheck }
            return out
        }
        guard let expectedTrack = request["expectedSelectedTrackToken"] as? String, expectedTrack.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
              let ax = application, let track = selectedTrack(ax, token: token), track.token == expectedTrack,
              let (initialPopup, window) = automationTarget(ax, track: track), let original = automationValue(initialPopup), transportEvidenceAllowsAdjustment(request, maxAge: 1500) else { return result(false, "selected_automation_context_unavailable", delivered: false) }
        if desired != "trim" && automationBaseMode(original) == desired { return result(true, "already_selected", delivered: false, verified: true) }
        let expectedWindowID = serverWindowID(window)
        let alreadyFocused = element(attr(ax, kAXFocusedWindowAttribute)).map { CFEqual($0, window) || (expectedWindowID != nil && serverWindowID($0) == expectedWindowID) } ?? false
        if !alreadyFocused { _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString) }
        // 实机：Pro Tools 原本不在前台时，窗口先拿到焦点，应用过几百毫秒才成为前台，焦点也要稍后才落定。
        // 三个条件一起等，避免第一次调用误报 automation_focus_changed。
        let focusUntil = min(deadline, now() + 1200)
        while now() < focusUntil {
            if let focused = element(attr(ax, kAXFocusedWindowAttribute)), CFEqual(focused, window) || (expectedWindowID != nil && serverWindowID(focused) == expectedWindowID),
               frontmost(app), textFocus(ax) == false { break }
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.02))
        }
        guard frontmost(app), now() < deadline, modal(ax) == false, textFocus(ax) == false else { return result(false, "automation_focus_changed", delivered: false) }
        guard sessionToken(ax, session: sessionOpen()) == token, let currentTrack = selectedTrack(ax, token: token), currentTrack.token == expectedTrack else { return result(false, "automation_identity_changed", delivered: false) }
        guard let (popup, currentWindow) = automationTarget(ax, track: currentTrack), automationValue(popup) == original,
              CFEqual(currentWindow, window) || (expectedWindowID != nil && serverWindowID(currentWindow) == expectedWindowID) else { return result(false, "automation_target_changed", delivered: false) }
        // AXPress is the primary popup route: Pro Tools reports some scrolled
        // track-header screen frames in unscrolled content coordinates. This is
        // an exact owner/selection-bound AX target, never a coordinate fallback.
        let openStatus = AXUIElementPerformAction(popup, kAXPressAction as CFString)
        var choices: [(AXUIElement, String)] = []
        let until = min(deadline, now() + 600)
        repeat {
            choices = popupItems(ax, popup: popup)
            if choices.contains(where: { $0.1 == desired }) { break }
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.03))
        } while now() < until
        let target = choices.filter { $0.1 == desired }
        // Opening a popup must not change the track's automation mode. If the
        // host changed it before item selection, do not compound that mutation.
        guard let openedTrack = selectedTrack(ax, token: token), openedTrack.token == expectedTrack,
              let (openedPopup, _) = automationTarget(ax, track: openedTrack), automationValue(openedPopup) == original else {
            cancelOwnPopup(popup); return result(false, "automation_context_unknown", delivered: NSNull(), choices: choices.map { $0.1 })
        }
        let menuSessionOpen = sessionOpen()
        let menuSessionToken = sessionToken(ax, session: menuSessionOpen)
        menuCheck = ["targetCount": target.count, "frontmost": frontmost(app), "withinDeadline": now() < deadline, "sessionOpen": menuSessionOpen as Any? ?? null, "sameSession": menuSessionToken == token, "pressAvailable": target.count == 1 && pressAvailable(target[0].0), "transportAgeMs": now() - ((request["transportObservedAt"] as? NSNumber)?.doubleValue ?? 0)]
        menuCheck["frontmostPid"] = NSWorkspace.shared.frontmostApplication.map { Int($0.processIdentifier) } as Any? ?? null
        menuCheck["frontmostBundleId"] = NSWorkspace.shared.frontmostApplication?.bundleIdentifier as Any? ?? null
        if target.count == 1 { menuCheck["actions"] = adjustmentActions(target[0].0); menuCheck["enabled"] = boolean(attr(target[0].0, kAXEnabledAttribute)) as Any? ?? null }
        guard target.count == 1, frontmost(app), now() < deadline, pressAvailable(target[0].0), menuSessionToken == token else {
            cancelOwnPopup(popup); return result(false, "automation_mode_menu_unavailable", delivered: false, choices: choices.map { $0.1 })
        }
        guard transportEvidenceAllowsAdjustment(request, maxAge: 1500) else { cancelOwnPopup(popup); return result(false, "automation_transport_evidence_expired", delivered: false, choices: choices.map { $0.1 }) }
        var owner: pid_t = 0
        guard AXUIElementGetPid(target[0].0, &owner) == .success, owner == app.processIdentifier else { cancelOwnPopup(popup); return result(false, "target_changed", delivered: false) }
        let selectionStatus = AXUIElementPerformAction(target[0].0, kAXPressAction as CFString)
        _ = openStatus; _ = selectionStatus
        // Refresh the selected target after the menu closes. Pro Tools can
        // replace its popup AX proxy when changing its displayed mode.
        var after = snapshot()
        let readUntil = min(deadline + 500, now() + 700)
        func desiredMatches(_ state: [String: Any]) -> Bool {
            guard let observed = state["selectedAutomationMode"] as? String else { return false }
            return desired == "trim" ? automationContainsTrim(observed) != automationContainsTrim(original) : automationBaseMode(observed) == desired
        }
        while !desiredMatches(after), (after["sessionToken"] as? String == token || after["sessionToken"] is NSNull), now() < readUntil {
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.04)); after = snapshot()
        }
        let matches = desiredMatches(after)
        let observedTrack = selectedTrack(ax, token: after["sessionToken"] as? String)
        // The selected row must remain the exact same AX object. A changed
        // popup can rebuild its enclosing header proxy; that redraw alone
        // advances the next track token without invalidating this readback.
        let identity = after["sessionToken"] as? String == token && observedTrack?.name == track.name && observedTrack.map { CFEqual($0.row, track.row) } == true
        return result(matches && identity, matches && identity ? "state_changed" : "automation_readback_unknown", delivered: true, verified: matches && identity, choices: choices.map { $0.1 }, observedState: after)
    }
    private func editCounterToken(_ ax: AXUIElement, sessionToken: String?, track: SelectedTrack?, cache: SnapshotCache? = nil) -> String? {
        guard let sessionToken, let track,
              let windows = cache?.windows ?? (attr(ax, kAXWindowsAttribute) as? [AXUIElement]) else { return nil }
        let edit = windows.filter { isEditWindow(cache?.title($0) ?? text($0, kAXTitleAttribute)) }
        guard edit.count == 1 else { return nil }
        let clusters = children(edit[0]).filter { text($0, kAXIdentifierAttribute) == "CoDC" }
        guard clusters.count == 1 else { return nil }
        let counters = children(clusters[0])
        let starts = counters.filter { text($0, kAXIdentifierAttribute).trimmingCharacters(in: .whitespaces) == "STRT" }
        let ends = counters.filter { text($0, kAXIdentifierAttribute).trimmingCharacters(in: .whitespaces) == "END" }
        guard starts.count == 1, ends.count == 1 else { return nil }
        let start = text(starts[0], kAXValueAttribute), end = text(ends[0], kAXValueAttribute)
        // These toolbar counters can follow timeline insertion independently
        // of the host's edit range. Nonzero edit selection is established by
        // the caller's fresh, exact PTSL selection preflight; equality here is
        // permitted while their token still detects intervening UI changes.
        guard !start.isEmpty, !end.isEmpty else { return nil }
        let digest = SHA256.hash(data: Data("\(sessionSalt):\(sessionToken):\(track.token):\(start):\(end)".utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }
    private func adjustmentTarget(_ control: String, track: SelectedTrack) -> AXUIElement? {
        let ids = control == "selected_fader" ? ["avol"] : (control == "selected_pan" ? ["panl", "panr"] : [])
        guard !ids.isEmpty else { return nil }
        // Only the selected track's Audio IO container can own these controls.
        let io = children(track.header).filter { text($0, kAXIdentifierAttribute) == "ETIO" }
        guard io.count == 1 else { return nil }
        let found = children(io[0]).filter { ids.contains(text($0, kAXIdentifierAttribute)) }
        // A stereo/surround panner with several controls is deliberately ambiguous.
        return found.count == 1 ? found[0] : nil
    }
    private func adjustmentActions(_ node: AXUIElement) -> [String] {
        var actions: CFArray?
        guard AXUIElementCopyActionNames(node, &actions) == .success else { return [] }
        return actions as? [String] ?? []
    }
    private func adjustmentValue(_ node: AXUIElement, control: String) -> String? {
        guard let raw = attr(node, kAXValueAttribute) as? NSNumber, raw.doubleValue.isFinite else { return nil }
        if control == "selected_pan" { return String(format: "%.0f", raw.doubleValue) }
        // The host's AXValue is an internal scale; display its own description,
        // rather than assuming a dB conversion or writing that internal scale.
        let description = text(node, kAXValueDescriptionAttribute)
        if !description.isEmpty { return plainSign(description) }
        let help = text(node, kAXHelpAttribute).split(separator: "\n").last.map(String.init) ?? ""
        return help.isEmpty ? nil : plainSign(help)
    }
    /// 中文界面把负号读成“减”（26.11.2 实测 "减0.3"）。只在后面紧跟数字时换成 ASCII 符号，其余原样返回。
    private func plainSign(_ value: String) -> String {
        for (word, sign) in [("减", "-"), ("负", "-"), ("−", "-"), ("加", "+"), ("正", "+")] where value.hasPrefix(word) {
            let rest = value.dropFirst(word.count)
            if let first = rest.first, first.isNumber { return sign + rest }
        }
        return value
    }
    private func adjustmentState(_ control: String, track: SelectedTrack?, ready: Bool, reason: String) -> [String: Any] {
        if control == "clip_gain" {
            return ["available": false, "value": "Clip Gain", "label": "Clip Gain", "unit": "steps", "reason": "edit_counter_context_unavailable"]
        }
        if ["horizontal_zoom", "waveform_zoom"].contains(control) {
            var state: [String: Any] = ["available": false, "value": "Zoom", "label": control == "horizontal_zoom" ? "Horizontal Zoom" : "Waveform Zoom", "unit": "steps"]
            guard ready else { state["reason"] = reason; return state }
            let ids = control == "horizontal_zoom" ? ["zoom_out", "zoom_in"] : ["_waveform_zoom"]
            guard ids.allSatisfy({ controls[$0].map { pressAvailable($0) } == true }) else { state["reason"] = "show_zoom_controls"; return state }
            if !CGPreflightPostEventAccess() { state["reason"] = "post_event_permission_required"; return state }
            state["available"] = true
            return state
        }
        var result: [String: Any] = ["available": false, "value": null, "label": control == "selected_fader" ? "Fader" : "Pan", "unit": control == "selected_fader" ? "dB" : "%"]
        guard ready, let track else { result["reason"] = reason; return result }
        result["trackName"] = track.name; result["trackToken"] = track.token
        guard let node = adjustmentTarget(control, track: track), let value = adjustmentValue(node, control: control) else {
            result["reason"] = "selected_track_control_unavailable"; return result
        }
        let actions = adjustmentActions(node)
        guard actions.contains(kAXIncrementAction), actions.contains(kAXDecrementAction), boolean(attr(node, kAXEnabledAttribute)) != false else {
            result["reason"] = "control_not_adjustable"; return result
        }
        result["available"] = true; result["value"] = value
        return result
    }
    private func fastSessionOpen(_ ax: AXUIElement, fresh: Bool = false) -> Bool? {
        if fresh {
            guard let close = directTarget(ax, paths: closeSessionPaths) else { return nil }
            return boolean(attr(close.element, kAXEnabledAttribute))
        }
        if let cached = closeSessionEntry, let enabled = boolean(attr(cached.element, kAXEnabledAttribute)) { return enabled }
        // A first guard may precede any full snapshot. Inspect only File's direct
        // menu children; never recursively scan recent files or other menus.
        guard let close = directTarget(ax, paths: closeSessionPaths) else { return nil }
        return boolean(attr(close.element, kAXEnabledAttribute))
    }
    // This is a deliberately partial observation, never a full command/control
    // authorization snapshot. The caller must invalidate its full authorization
    // state and obtain a normal snapshot before a subsequent audio operation.

    // Mix is a window toggle, not a repeat of Window > Mix (which only raises it).
    // Edit must remain as a session anchor before a Mix close is writable.
    private func mixObservation(_ ax: AXUIElement, cache: SnapshotCache? = nil) -> (visible: Bool?, window: AXUIElement?, id: Int?, reason: String?) {
        guard let windows = cache?.windows ?? (attr(ax, kAXWindowsAttribute) as? [AXUIElement]) else { return (nil,nil,nil,"mix_windows_unknown") }
        let edits = windows.filter { isEditWindow(cache?.title($0) ?? text($0,kAXTitleAttribute)) }
        let mixes = windows.filter { isMixWindow(cache?.title($0) ?? text($0,kAXTitleAttribute)) }
        guard edits.count == 1, mixes.count <= 1 else { return (nil,nil,nil,"mix_editor_ambiguous") }
        let allInfo = cache?.allWindowInfo()
        var owner: pid_t = 0
        guard AXUIElementGetPid(edits[0], &owner) == .success, owner == cachedPid,
              serverWindowID(edits[0], info: allInfo) != nil else { return (nil,nil,nil,"mix_edit_anchor_unknown") }
        let mixMenu = cache != nil ? (windowMixEntry ?? directTarget(ax, paths: windowMixPaths)) : directTarget(ax, paths: windowMixPaths)
        guard let menu = mixMenu, enabled(menu, cache: cache) else { return (nil,nil,nil,"menu_not_found_or_ambiguous") }
        // A missing menu checkmark is not evidence either way. Prove absence
        // by a complete owned onscreen set mapped to the complete AX window list.
        func absentFromScreen() -> Bool {
            let rows = cache?.onscreenWindowInfo() ?? (CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements],kCGNullWindowID) as? [[String:Any]])
            let ids = Set(windows.compactMap { serverWindowID($0, info: allInfo) })
            return OwnedWindowVisibility.mixAbsenceEvidence(rows,pid:cachedPid,mappedAXIDs:ids)
        }
        guard let window = mixes.first else {
            guard absentFromScreen() else { return (nil,nil,nil,"mix_visibility_unknown") }
            return (false,nil,nil,nil)
        }
        let editName = editWindowName(cache?.title(edits[0]) ?? text(edits[0],kAXTitleAttribute)) ?? ""
        let mixName = mixWindowName(cache?.title(window) ?? text(window,kAXTitleAttribute)) ?? ""
        let onscreen = cache?.onscreenWindowInfo() ?? (CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements],kCGNullWindowID) as? [[String:Any]])
        guard !editName.isEmpty, editName == mixName,
              AXUIElementGetPid(window,&owner) == .success, owner == cachedPid,
              let number = serverWindowID(window, info: allInfo),
              let visible = OwnedWindowVisibility.parse(onscreen,pid:cachedPid,onscreenOnly:true),
              true else { return (nil,nil,nil,"mix_visibility_unknown") }
        if !visible.onscreenIDs.contains(number) {
            guard running().map({ frontmost($0) }) == true, absentFromScreen() else { return (nil,nil,nil,"mix_visibility_unknown") }
            return (false,nil,nil,nil)
        }
        return (true,window,number,nil)
    }
    private func mixCloseTarget(_ ax: AXUIElement, window: AXUIElement) -> (element: AXUIElement, menu: Bool)? {
        if let close = element(attr(window,kAXCloseButtonAttribute)), pressAvailable(close) { return (close,false) }
        guard let focused = element(attr(ax,kAXFocusedWindowAttribute)), CFEqual(focused,window),
              let menu = directTarget(ax,paths:closeWindowPaths), enabled(menu), pressAvailable(menu.element) else { return nil }
        return (menu.element,true)
    }
    private func mixState() -> [String:Any] {
        let started = now(), trusted = AXIsProcessTrusted(), app = running()
        var state: [String:Any] = ["timestamp":started,"running":app != nil,"trusted":trusted,
            "pid":app.map { Int($0.processIdentifier) } as Any? ?? null,"frontmost":app.map { frontmost($0) } ?? false,
            "sessionOpen":null,"sessionToken":null,"modal":null,"textFocus":null,"stateScope":"window","observedCommand":"window_mix"]
        var entry: [String:Any] = ["available":false,"state":null]
        if !trusted { entry["reason"] = "accessibility_permission_required" }
        else if let app {
            let ax = updateApplication(app), session = fastSessionOpen(ax,fresh:true)
            let isModal = modal(ax), typing = textFocus(ax), token = sessionToken(ax,session:session)
            let observed = mixObservation(ax)
            state["sessionOpen"] = session as Any? ?? null; state["sessionToken"] = token as Any? ?? null
            state["modal"] = isModal as Any? ?? null; state["textFocus"] = typing as Any? ?? null
            entry["state"] = observed.visible as Any? ?? null; entry["targetWindowId"] = observed.id as Any? ?? null
            if isModal != false { entry["reason"] = "dialog_open" }
            else if typing == true { entry["reason"] = "text_field_focused" }
            else if session != true || token == nil { entry["reason"] = "session_identity_unavailable" }
            else if let reason = observed.reason { entry["reason"] = reason }
            else if observed.visible == true {
                if let w = observed.window, mixCloseTarget(ax,window:w) != nil { entry["available"] = true }
                else { entry["reason"] = "mix_close_unavailable" }
            } else if let menu = directTarget(ax,paths:windowMixPaths), enabled(menu), pressAvailable(menu.element) { entry["available"] = true }
            else { entry["reason"] = "menu_disabled" }
        } else { entry["reason"] = "pro_tools_not_running" }
        state["commands"] = ["window_mix":entry]; state["durationMs"] = now()-started
        return state
    }
    private func invokeMix(id: Any, app: NSRunningApplication, token: String, expectedVisible: Bool, expectedID: Int?, deadline: Double, sentAt: Double?) -> [String:Any] {
        let started = now()
        var timing: [String:Double] = ["nativeStartedAt":started]
        var guardChecks: [String:Bool] = [:]
        if let sentAt { timing["requestSentAt"] = sentAt; timing["queueMs"] = max(0,started-sentAt) }
        func checks(_ state: [String:Any], first: Bool) -> [String:Bool] {
            ["firstGuard":first,"freshGuard":!first,
             "actualFront":frontmost(app),"runningPIDEqual":running()?.processIdentifier == app.processIdentifier,
             "applicationPresent":application != nil,"statePIDEqual":state["pid"] as? Int == Int(app.processIdentifier),
             "trustedTrue":state["trusted"] as? Bool == true,
             "tokenPresent":state["sessionToken"] is String,"tokenEqual":state["sessionToken"] as? String == token,
             "sessionOpenTrue":state["sessionOpen"] as? Bool == true,
             "modalFalse":state["modal"] as? Bool == false,"modalTrue":state["modal"] as? Bool == true,"modalUnknown":state["modal"] is NSNull,
             "focusFalse":state["textFocus"] as? Bool == false,"focusTrue":state["textFocus"] as? Bool == true,"focusUnknown":state["textFocus"] is NSNull,
             "available":(state["commands"] as? [String:[String:Any]])?["window_mix"]?["available"] as? Bool == true,
             "withinDeadline":now()<deadline]
        }
        func failure(_ reason: String, _ state: [String:Any]) -> [String:Any] {
            timing["guardFailureAt"] = now()
            timing["totalMs"] = now()-started
            return ["id":id,"ok":false,"delivered":false,"error":reason,"state":state,"timing":timing,"guardChecks":guardChecks]
        }
        if !frontmost(app) {
            if app.isHidden { _ = app.unhide() }
            _ = app.activate(options:[.activateAllWindows,.activateIgnoringOtherApps])
            let until = min(deadline,now()+500)
            while !frontmost(app) && now()<until { RunLoop.current.run(until:Date(timeIntervalSinceNow:0.015)) }
        }
        var before = mixState()
        // Activation can briefly withdraw the AX tree. Reobserve only explicit
        // unknowns before delivery; never wait away a known unsafe/changed state.
        let observationDeadline = min(deadline, now()+800)
        while (before["modal"] is NSNull || before["sessionOpen"] is NSNull || before["sessionToken"] is NSNull),
              before["modal"] as? Bool != true, before["sessionOpen"] as? Bool != false,
              before["textFocus"] as? Bool != true,
              (before["sessionToken"] is NSNull || before["sessionToken"] as? String == token),
              before["pid"] as? Int == Int(app.processIdentifier), before["trusted"] as? Bool == true,
              running()?.processIdentifier == app.processIdentifier, frontmost(app), now()<observationDeadline {
            RunLoop.current.run(until:Date(timeIntervalSince1970:min(observationDeadline,now()+25)/1000))
            if now()>=observationDeadline { break }
            before = mixState()
        }
        guardChecks = checks(before,first:true)
        guard guardChecks["runningPIDEqual"] == true, guardChecks["actualFront"] == true, let ax = application,
              guardChecks["tokenEqual"] == true, guardChecks["modalFalse"] == true,
              guardChecks["available"] == true else { return failure("mix_context_changed",before) }
        let observed = mixObservation(ax)
        guard observed.visible == expectedVisible else { return failure("mix_visibility_changed",before) }
        let target: AXUIElement
        var closeViaMenu = false
        if expectedVisible {
            guard let expectedID, observed.id == expectedID, let window = observed.window,
                  let close = mixCloseTarget(ax,window:window) else { return failure("mix_target_changed",before) }
            target = close.element; closeViaMenu = close.menu
        } else {
            guard expectedID == nil, let menu = directTarget(ax,paths:windowMixPaths), enabled(menu), pressAvailable(menu.element) else { return failure("mix_target_changed",before) }
            target = menu.element
        }
        // Fresh minimal identity/context and exact target immediately before one press.
        let fresh = mixState(), current = mixObservation(ax)
        guardChecks = checks(fresh,first:false)
        guardChecks["visibilityKnown"] = current.visible != nil
        guardChecks["visibilityEqual"] = current.visible == expectedVisible
        guardChecks["windowIDEqual"] = current.id == expectedID
        guardChecks["closeViaMenu"] = closeViaMenu
        guard guardChecks["tokenEqual"] == true, guardChecks["sessionOpenTrue"] == true,
              guardChecks["modalFalse"] == true, guardChecks["focusTrue"] == false,
              guardChecks["available"] == true, guardChecks["visibilityEqual"] == true,
              guardChecks["runningPIDEqual"] == true, guardChecks["actualFront"] == true,
              guardChecks["withinDeadline"] == true else { return failure("mix_context_changed",fresh) }
        if expectedVisible {
            guard current.id == expectedID, let w = current.window, let old = observed.window, CFEqual(w,old),
                  let close = mixCloseTarget(ax,window:w), close.menu == closeViaMenu, CFEqual(close.element,target) else { return failure("mix_target_changed",fresh) }
        } else {
            guard let menu = directTarget(ax,paths:windowMixPaths), CFEqual(menu.element,target), enabled(menu) else { return failure("mix_target_changed",fresh) }
        }
        var owner: pid_t = 0
        guard AXUIElementGetPid(target,&owner) == .success, owner == app.processIdentifier, pressAvailable(target), now()<deadline else { return failure("target_changed_or_expired",fresh) }
        let identityAt = now()
        timing["clickAt"] = identityAt
        let status = AXUIElementPerformAction(target,kAXPressAction as CFString)
        timing["axActionMs"] = now()-identityAt
        scanAt = 0; controlsAt = 0
        var proof: [String:Any]?
        let until = min(started+4000,deadline+1500)
        repeat {
            guard running()?.processIdentifier == app.processIdentifier, frontmost(app) else { break }
            let after = mixObservation(ax)
            if after.visible == !expectedVisible, let number = expectedVisible ? expectedID : after.id,
               sessionToken(ax,session:fastSessionOpen(ax,fresh:true)) == token,
               let visible = OwnedWindowVisibility.parse(CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements],kCGNullWindowID) as? [[String:Any]],pid:app.processIdentifier,onscreenOnly:true),
               visible.onscreenIDs.contains(number) == !expectedVisible {
                let at = now()
                proof = ["requestId":String(describing:id),"originPid":Int(app.processIdentifier),"originSessionToken":token,
                    "command":"window_mix","targetWindowId":number,"identityVerifiedAt":identityAt,"observedAt":at,
                    "exactTargetVerified":true,"desiredVisible":!expectedVisible,"visible":!expectedVisible,
                    "evidence":expectedVisible ? "mix-title-owned-window-closed" : "mix-title-and-onscreen"]
                timing["visibilityObservedAt"] = at; break
            }
            if now()>=until { break }
            RunLoop.current.run(until:Date(timeIntervalSinceNow:0.015))
        } while now()<until
        timing["totalMs"] = now()-started
        let after: [String:Any] = ["timestamp":now(),"running":running() != nil,"trusted":AXIsProcessTrusted(),"pid":Int(app.processIdentifier),
            "sessionToken":null,"sessionOpen":null,"modal":null,"textFocus":null,"stateScope":"window","observedCommand":"window_mix",
            "commands":["window_mix":["available":false,"state":null,"reason":"post_action_identity_unverified"]]]
        var result: [String:Any] = ["id":id,"ok":status == .success || proof != nil,"delivered":status == .success ? true : null,
            "verified":false,"state":after,"timing":timing,"outcome":proof != nil ? "window_visibility_observed" : "action_delivered"]
        if let proof { result["displayObservation"] = proof }
        if status != .success && proof == nil { result["error"] = "ax_action_outcome_unknown"; result["outcome"] = "unknown" }
        return result
    }

    private func audioSuiteState(_ spec: Spec) -> [String: Any] {
        let started = now(), trusted = AXIsProcessTrusted(), app = running()
        var state: [String: Any] = ["timestamp": started, "running": app != nil, "trusted": trusted,
            "pid": app.map { Int($0.processIdentifier) } as Any? ?? null,
            "frontmost": app.map { frontmost($0) } ?? false,
            "modal": null, "textFocus": null, "sessionOpen": null, "sessionToken": null, "windowKind": null,
            "stateScope": "window", "observedCommand": spec.id, "backend": "macos-accessibility-audio-suite"]
        var entry: [String: Any] = ["available": false, "state": null]
        guard trusted, let app else {
            entry["reason"] = trusted ? "pro_tools_not_running" : "accessibility_permission_required"
            state["commands"] = [spec.id: entry]; state["durationMs"] = now() - started; return state
        }
        let ax = updateApplication(app), session = fastSessionOpen(ax, fresh: true)
        let isModal = modal(ax), typing = textFocus(ax), token = sessionToken(ax, session: session)
        let observed = audioSuiteObservation(ax, spec: spec)
        state["modal"] = isModal as Any? ?? null; state["textFocus"] = typing as Any? ?? null
        state["sessionOpen"] = session as Any? ?? null; state["sessionToken"] = token as Any? ?? null
        state["windowKind"] = windowKind(ax) as Any? ?? null
        entry["state"] = observed.state as Any? ?? null
        let focusedExactWindow = observed.window.map { window in
            element(attr(ax, kAXFocusedWindowAttribute)).map { CFEqual($0, window) } == true
        } ?? false
        if isModal != false { entry["reason"] = isModal == true ? "dialog_open" : "ui_state_unavailable" }
        else if typing != false && !(typing == nil && observed.state == true && focusedExactWindow) {
            entry["reason"] = typing == true ? "text_field_focused" : "focus_state_unavailable"
        } else if session != true { entry["reason"] = session == false ? "no_session" : "session_state_unavailable" }
        else if token == nil { entry["reason"] = "session_identity_unavailable" }
        else if let reason = observed.reason { entry["reason"] = reason }
        else if observed.state == true {
            if let window = observed.window, let close = element(attr(window, kAXCloseButtonAttribute)), pressAvailable(close) { entry["available"] = true }
            else { entry["reason"] = "audio_suite_close_unavailable" }
        } else if observed.state == false, !spec.paths.isEmpty, let item = directTarget(ax, paths: spec.paths) {
            entry["available"] = enabled(item) && pressAvailable(item.element)
            if entry["available"] as? Bool != true { entry["reason"] = "menu_disabled" }
        } else { entry["reason"] = "menu_not_found_or_ambiguous" }
        state["commands"] = [spec.id: entry]; state["durationMs"] = now() - started
        return state
    }
    private func invokeAudioSuite(_ spec: Spec, id: Any, app: NSRunningApplication,
                                  expectedToken: String, expectedVisible: Bool, deadline: Double) -> [String: Any] {
        let started = now()
        var timing: [String: Double] = [:]
        func failure(_ reason: String, _ state: [String: Any]) -> [String: Any] {
            timing["totalMs"] = now() - started
            return ["id": id, "ok": false, "delivered": false, "verified": false, "error": reason, "state": state, "timing": timing]
        }
        if !frontmost(app) {
            if app.isHidden { _ = app.unhide() }
            _ = app.activate(options: [.activateAllWindows, .activateIgnoringOtherApps])
            let until = min(deadline, now() + 500)
            while !frontmost(app) && now() < until { RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.015)) }
        }
        timing["activationMs"] = now() - started
        var before = audioSuiteState(spec)
        let observationDeadline = min(deadline, now() + 800)
        while before["sessionToken"] is NSNull && frontmost(app) && now() < observationDeadline {
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.025)); before = audioSuiteState(spec)
        }
        guard now() < deadline else { return failure("expired_deadline", before) }
        guard running()?.processIdentifier == app.processIdentifier, frontmost(app),
              let ax = application else { return failure("target_changed", before) }
        guard before["sessionToken"] as? String == expectedToken else { return failure("session_changed_or_unknown", before) }
        guard let command = (before["commands"] as? [String: [String: Any]])?[spec.id],
              command["available"] as? Bool == true else { return failure((before["commands"] as? [String: [String: Any]])?[spec.id]?["reason"] as? String ?? "command_unavailable", before) }
        let observed = audioSuiteObservation(ax, spec: spec)
        guard observed.reason == nil, let wasOpen = observed.state,
              command["state"] as? Bool == wasOpen else { return failure("audio_suite_identity_changed", before) }
        guard wasOpen == expectedVisible else { return failure("audio_suite_visibility_changed", before) }
        let targetElement: AXUIElement
        let originalMenu: Entry?
        let windowID: Int?
        if wasOpen {
            guard let window = observed.window, let number = serverWindowID(window),
                  let close = element(attr(window, kAXCloseButtonAttribute)), pressAvailable(close) else {
                return failure("audio_suite_close_context_unavailable", before)
            }
            targetElement = close; originalMenu = nil; windowID = number
        } else {
            guard !spec.paths.isEmpty, let menu = directTarget(ax, paths: spec.paths), enabled(menu), pressAvailable(menu.element) else {
                return failure("menu_not_found_or_ambiguous", before)
            }
            targetElement = menu.element; originalMenu = menu; windowID = nil
        }
        // Read PID/session/modal/focus and target identity again immediately
        // before the one AXPress. Never turn an observed close into an open.
        let fresh = audioSuiteState(spec)
        guard fresh["pid"] as? Int == Int(app.processIdentifier), running()?.processIdentifier == app.processIdentifier,
              frontmost(app), fresh["modal"] as? Bool == false,
              fresh["sessionOpen"] as? Bool == true, fresh["sessionToken"] as? String == expectedToken,
              (fresh["commands"] as? [String: [String: Any]])?[spec.id]?["available"] as? Bool == true,
              (fresh["commands"] as? [String: [String: Any]])?[spec.id]?["state"] as? Bool == wasOpen else {
            return failure("audio_suite_context_changed", fresh)
        }
        let current = audioSuiteObservation(ax, spec: spec)
        if wasOpen {
            guard current.state == true, let window = current.window, let prior = observed.window,
                  CFEqual(window, prior), serverWindowID(window) == windowID,
                  let close = element(attr(window, kAXCloseButtonAttribute)), CFEqual(close, targetElement) else {
                return failure("audio_suite_identity_changed", fresh)
            }
        } else {
            guard fresh["textFocus"] as? Bool == false, current.state == false,
                  let menu = originalMenu, let target = directTarget(ax, path: menu.path),
                  CFEqual(menu.element, target.element), enabled(target) else { return failure("audio_suite_identity_changed", fresh) }
        }
        var owner: pid_t = 0
        guard AXUIElementGetPid(targetElement, &owner) == .success, owner == app.processIdentifier,
              pressAvailable(targetElement), now() < deadline else { return failure("target_changed_or_expired", fresh) }
        var beforeVisible: OwnedWindowVisibility?
        if wasOpen {
            let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
            guard let set = OwnedWindowVisibility.parse(rows, pid: app.processIdentifier, onscreenOnly: true),
                  let windowID, set.onscreenIDs.contains(windowID) else { return failure("audio_suite_visibility_unknown", fresh) }
            beforeVisible = set
        }
        guard running()?.processIdentifier == app.processIdentifier, frontmost(app), now() < deadline else {
            return failure("target_changed_or_expired", fresh)
        }
        let preIdentityVerifiedAt = now()
        timing["preActionMs"] = now() - started
        let actionStarted = now()
        let result = AXUIElementPerformAction(targetElement, kAXPressAction as CFString)
        timing["axActionMs"] = now() - actionStarted
        scanAt = 0; controlsAt = 0
        // After this one delivery only observe. In particular, closing RX takes
        // about three seconds even without this helper; do not flood that host
        // transition with AX/session/catalog reads or mislabel a ghost as visible.
        let readbackStarted = now()
        // Also account for time this request spent queued behind a snapshot.
        // A normal 2.2s write deadline leaves a bounded read-only tail, rather
        // than granting a new write or exceeding the caller's 6s request budget.
        let until = min(min(started + 5500, deadline + 3200), readbackStarted + (wasOpen ? 4200 : 1500))
        var display: [String: Any]?
        func observation(targetID: Int, visible: Bool?, identityAt: Double, observedAt: Double, evidence: String) -> [String: Any] {
            ["requestId": String(describing: id), "originPid": Int(app.processIdentifier), "originSessionToken": expectedToken,
             "command": spec.id, "targetWindowId": targetID, "identityVerifiedAt": identityAt, "observedAt": observedAt,
             "exactTargetVerified": true, "desiredVisible": !wasOpen, "visible": visible as Any? ?? null, "evidence": evidence]
        }
        repeat {
            guard running()?.processIdentifier == app.processIdentifier else { display = nil; break }
            if wasOpen, let windowID, let beforeVisible {
                // Close readback makes no AX calls. A complete owned-ID set
                // detects unknown replacement without relying on CG titles.
                let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
                let current = OwnedWindowVisibility.parse(rows, pid: app.processIdentifier, onscreenOnly: true)
                var visible = current?.visible(targetID: windowID, comparedTo: beforeVisible)
                if visible == false && !frontmost(app) {
                    // App deactivation can merely hide a floating window.
                    // In background require complete object absence as well.
                    let all = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
                    visible = current?.visible(targetID: windowID, comparedTo: beforeVisible, foreground: false,
                                               allOwnedIDs: OwnedWindowVisibility.ownedIDs(all, pid: app.processIdentifier))
                }
                display = observation(targetID: windowID, visible: visible, identityAt: preIdentityVerifiedAt,
                                      observedAt: now(), evidence: visible == false ? "preverified-owned-window-offscreen" : "unknown")
                if visible == false {
                    if closedSuiteWindowIDs.count >= 32 { closedSuiteWindowIDs.removeAll() }
                    closedSuiteWindowIDs.insert(windowID); break
                }
            } else {
                // Menu acceptance does not prove ON. Establish the new unique
                // exact title+selector and its owned visible WindowServer ID.
                let current = audioSuiteObservation(ax, spec: spec)
                if current.state == true, let window = current.window, let number = serverWindowID(window) {
                    let identityAt = now()
                    let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
                    if let visible = OwnedWindowVisibility.parse(rows, pid: app.processIdentifier, onscreenOnly: true),
                       visible.onscreenIDs.contains(number), running()?.processIdentifier == app.processIdentifier {
                        display = observation(targetID: number, visible: true, identityAt: identityAt,
                                              observedAt: now(), evidence: "ax-title-selector-and-onscreen")
                        break
                    }
                }
            }
            if now() >= until { break }
            RunLoop.current.run(until: Date(timeIntervalSinceNow: min(0.025, max(0, (until - now()) / 1000))))
        } while now() < until
        timing["readbackMs"] = now() - readbackStarted; timing["totalMs"] = now() - started
        // No heavy post-action session read. This is explicitly unknown live
        // authorization; the origin token exists only in display provenance.
        let currentApp = running()
        let after: [String: Any] = ["timestamp": now(), "running": currentApp != nil, "trusted": AXIsProcessTrusted(),
            "pid": currentApp.map { Int($0.processIdentifier) } as Any? ?? null,
            "frontmost": currentApp.map { frontmost($0) } ?? false,
            "sessionToken": null, "sessionOpen": null, "modal": null, "textFocus": null,
            "stateScope": "window", "observedCommand": spec.id, "backend": "macos-accessibility-audio-suite",
            "commands": [spec.id: ["available": false, "state": null, "reason": "post_action_identity_unverified"]]]
        let confirmed = display?["visible"] as? Bool == !wasOpen && display?["evidence"] as? String != "unknown"
        var response: [String: Any] = ["id": id, "ok": true, "delivered": result == .success ? true : null,
            "verified": false, "outcome": confirmed ? "window_visibility_observed" : (wasOpen ? "audio_suite_close_requested" : "action_delivered"),
            "state": after, "timing": timing]
        if let display { response["displayObservation"] = display }
        if result != .success {
            response["axError"] = result.rawValue
            if wasOpen {
                response["accepted"] = true
            } else {
                response["ok"] = false; response["error"] = "ax_action_outcome_unknown"; response["outcome"] = "unknown"
            }
        }
        return response
    }
    private func guardState() -> [String: Any] {
        let started = now(), trusted = AXIsProcessTrusted(), app = running()
        var state: [String: Any] = ["timestamp": started, "running": app != nil, "trusted": trusted,
            "pid": app.map { Int($0.processIdentifier) } as Any? ?? null, "frontmost": app.map { frontmost($0) } ?? false,
            "appHidden": app?.isHidden as Any? ?? null, "appActive": app?.isActive as Any? ?? null,
            "appActivationPolicy": app?.activationPolicy.rawValue as Any? ?? null, "appFinishedLaunching": app?.isFinishedLaunching as Any? ?? null,
            "canPostEvents": CGPreflightPostEventAccess(),
            "modal": null, "textFocus": null, "sessionOpen": null, "sessionToken": null, "backend": "macos-accessibility-guard"]
        guard trusted, let app else { return state }
        let ax = updateApplication(app)
        let session = fastSessionOpen(ax)
        state["modal"] = modal(ax) as Any? ?? null
        state["textFocus"] = textFocus(ax) as Any? ?? null
        state["sessionOpen"] = session as Any? ?? null
        state["sessionToken"] = sessionToken(ax, session: session) as Any? ?? null
        if let window = element(attr(ax, kAXFocusedWindowAttribute)) ?? (attr(ax, kAXWindowsAttribute) as? [AXUIElement])?.first,
           let positionValue = attr(window, kAXPositionAttribute), let sizeValue = attr(window, kAXSizeAttribute),
           CFGetTypeID(positionValue as CFTypeRef) == AXValueGetTypeID(), CFGetTypeID(sizeValue as CFTypeRef) == AXValueGetTypeID() {
            var point = CGPoint.zero, size = CGSize.zero
            if AXValueGetValue(positionValue as! AXValue, .cgPoint, &point), AXValueGetValue(sizeValue as! AXValue, .cgSize, &size) {
                state["windowFrame"] = ["x": point.x, "y": point.y, "width": size.width, "height": size.height]
            }
        }
        state["durationMs"] = now() - started
        return state
    }
    func snapshot(force: Bool = false) -> [String: Any] {
        let started = now()
        let trusted = AXIsProcessTrusted()
        let app = running()
        var state: [String: Any] = ["timestamp": started, "running": app != nil, "trusted": trusted,
            "pid": app.map { Int($0.processIdentifier) } as Any? ?? null, "frontmost": app.map { frontmost($0) } ?? false,
            "appHidden": app?.isHidden as Any? ?? null, "appActive": app?.isActive as Any? ?? null,
            "appActivationPolicy": app?.activationPolicy.rawValue as Any? ?? null, "appFinishedLaunching": app?.isFinishedLaunching as Any? ?? null,
            "canPostEvents": CGPreflightPostEventAccess(), "fullDiskAccess": fullDiskAccessGranted() as Any? ?? null,
            "modal": null, "dialogs": null, "textFocus": null, "sessionOpen": null, "sessionToken": null, "windowKind": null, "appVersion": null,
            "transport": ["playing": null, "recording": null], "backend": "macos-accessibility",
            "menuScanComplete": false, "controls": [:], "selectedTrackToken": null, "selectedTrackName": null, "mixGroups": null]
        var commandStates: [String: Any] = [:]
        guard trusted, let app else {
            let reason = trusted ? "pro_tools_not_running" : "accessibility_permission_required"
            for spec in specs { commandStates[spec.id] = ["available": false, "state": null, "reason": reason] }
            state["commands"] = commandStates
            state["controls"] = Dictionary(uniqueKeysWithValues: ["selected_fader", "selected_pan", "horizontal_zoom", "waveform_zoom", "clip_gain"].map { ($0, adjustmentState($0, track: nil, ready: false, reason: reason)) })
            if app == nil {
                cachedPid = 0; cachedAppVersion = nil; application = nil
                menuEntries = []; specTargets = [:]; closeSessionEntry = nil; windowMixEntry = nil
                scanAt = 0; scanComplete = false; controls = [:]; controlsAt = 0
                trackHeaderCache = []; trackHeaderCacheAt = 0; trackHeaderCacheWindow = nil; trackHeaderCacheCount = 0
                mixGroupsCache = nil; mixGroupsCacheAt = 0; mixGroupsCacheToken = nil
            }
            return state
        }
        let ax = updateApplication(app)
        let frontChanged = lastFrontmost != frontmost(app); lastFrontmost = frontmost(app)
        let cache = SnapshotCache(windows: attr(ax, kAXWindowsAttribute) as? [AXUIElement])
        scanMenus(ax, force: force || frontChanged)
        scanControls(ax, force: force || frontChanged, cache: cache)
        let isModal = modal(ax, cache: cache), typing = textFocus(ax), session = sessionOpen()
        let token = sessionToken(ax, session: session, cache: cache)
        state["modal"] = isModal as Any? ?? null; state["textFocus"] = typing as Any? ?? null
        state["dialogs"] = isModal == true ? (dialogs(ax, cache: cache) as Any? ?? null) : (isModal == false ? [] : null)
        state["mixGroups"] = isModal == false ? (mixGroups(ax, token: token, cache: cache, force: force) as Any? ?? null) : null
        state["sessionOpen"] = session as Any? ?? null; state["menuScanComplete"] = scanComplete
        state["sessionToken"] = token as Any? ?? null
        state["sessionGeneration"] = sessionGeneration
        state["sessionWindowIds"] = sessionWindowIDs.sorted()
        state["sessionIdentitySource"] = sessionIdentity?.hasPrefix("document:") == true ? "document" : (sessionIdentity == nil ? "none" : "window-generation")
        state["windowKind"] = windowKind(ax) as Any? ?? null
        state["appVersion"] = cachedAppVersion as Any? ?? null
        // Snapshot-local evidence only: all AudioSuite command states describe
        // the same single live window/title/selector read. Repeating that AX
        // traversal for every plugin added dozens of timeouts during close.
        // Invocations still obtain and recheck their own fresh observations.
        let suiteObservation = audioSuiteWindowObservation(ax, cache: cache)
        for spec in specs {
            if spec.id == "window_mix" {
                var entry: [String: Any] = ["available": false, "state": null]
                let observed = mixObservation(ax, cache: cache)
                entry["state"] = observed.visible as Any? ?? null
                entry["targetWindowId"] = observed.id as Any? ?? null
                if isModal != false { entry["reason"] = "dialog_open" }
                else if typing == true { entry["reason"] = "text_field_focused" }
                else if session != true || token == nil { entry["reason"] = "session_identity_unavailable" }
                else if let reason = observed.reason { entry["reason"] = reason }
                else if observed.visible == true {
                    if let w = observed.window, mixCloseTarget(ax, window: w) != nil { entry["available"] = true }
                    else { entry["reason"] = "mix_close_unavailable" }
                } else if let menu = windowMixEntry ?? directTarget(ax, paths: windowMixPaths), enabled(menu, cache: cache), pressAvailable(menu.element) {
                    entry["available"] = true
                } else {
                    entry["reason"] = "menu_disabled"
                }
                commandStates[spec.id] = entry
                continue
            }
            var entry: [String: Any] = ["available": false, "state": null]
            var audioSuiteResult: (state: Bool?, window: AXUIElement?, reason: String?)?
            // Visibility is independent of whether interaction is currently safe.
            if spec.paths.first?.first == "AudioSuite" {
                let observed = audioSuiteObservation(ax, spec: spec, observation: suiteObservation)
                audioSuiteResult = observed
                entry["state"] = observed.state as Any? ?? null
                let matches = spec.paths.first?.last == suiteObservation.plugin
                entry["onscreenVisible"] = suiteObservation.onscreenVisible.map { matches ? $0 : false } as Any? ?? null
                entry["targetWindowId"] = matches ? (suiteObservation.windowID as Any? ?? null) : null
                entry["visibilityObservedAt"] = suiteObservation.observedAt as Any? ?? null
            }
            if spec.id == "track_suspend_groups" {
                // Shortcut command: available only where Pro Tools would receive it as Suspend All Groups.
                // The suspended state has no readback, so no ON state is ever shown.
                let kind = windowKind(ax)
                if now() - started > 1500 { entry["reason"] = "observation_timeout" }
                else if isModal != false { entry["reason"] = isModal == true ? "dialog_open" : "ui_state_unavailable" }
                else if typing != false { entry["reason"] = typing == true ? "text_field_focused" : "focus_state_unavailable" }
                else if session != true { entry["reason"] = session == false ? "no_session" : "session_state_unavailable" }
                else if token == nil { entry["reason"] = "session_identity_unavailable" }
                else if kind != "edit" && kind != "mix" { entry["reason"] = "focus_state_unavailable" }
                else { entry["available"] = true }
                commandStates[spec.id] = entry
                continue
            }
            if let buttonID = audioSuiteButtonIDs[spec.id] {
                if now() - started > 1500 { entry["reason"] = "observation_timeout" }
                else if isModal != false { entry["reason"] = isModal == true ? "dialog_open" : "ui_state_unavailable" }
                else if typing == true { entry["reason"] = "text_field_focused" }
                else if session != true { entry["reason"] = session == false ? "no_session" : "session_state_unavailable" }
                else if token == nil { entry["reason"] = "session_identity_unavailable" }
                else if let reason = suiteObservation.reason { entry["reason"] = reason }
                else if let window = suiteObservation.window {
                    if let button = audioSuiteButton(window, buttonID), pressAvailable(button) { entry["available"] = true }
                    else { entry["reason"] = "audio_suite_button_unavailable" }
                } else { entry["reason"] = "no_audio_suite_window" }
                commandStates[spec.id] = entry
                continue
            }
            if spec.id == "audiosuite_close" {
                let isOpen = suiteObservation.reason == nil ? (suiteObservation.window != nil) : nil
                entry["state"] = isOpen as Any? ?? null
                if now() - started > 1500 { entry["reason"] = "observation_timeout" }
                else if isModal != false { entry["reason"] = isModal == true ? "dialog_open" : "ui_state_unavailable" }
                else if typing == true { entry["reason"] = "text_field_focused" }
                else if typing == nil && isOpen != true { entry["reason"] = "focus_state_unavailable" }
                else if session != true { entry["reason"] = session == false ? "no_session" : "session_state_unavailable" }
                else if token == nil { entry["reason"] = "session_identity_unavailable" }
                else if let reason = suiteObservation.reason { entry["reason"] = reason }
                else if let window = suiteObservation.window,
                        let close = element(attr(window, kAXCloseButtonAttribute)), pressAvailable(close) {
                    entry["available"] = true
                } else if suiteObservation.window != nil { entry["reason"] = "audio_suite_close_unavailable" }
                else { entry["reason"] = "no_audio_suite_window" }
                commandStates[spec.id] = entry
                continue
            }
            if now() - started > 1500 { entry["reason"] = "observation_timeout" }
            else if spec.paths.isEmpty && controlSpecs[spec.id] == nil { entry["reason"] = "not_verified_in_this_version" }
            else if isModal != false { entry["reason"] = isModal == true ? "dialog_open" : "ui_state_unavailable" }
            else if typing != false && !(typing == nil && focusUnknownEditorNavigation.contains(spec.id)) && !(typing == nil && !spec.needsSession && session == false) && !(typing == nil && entry["state"] as? Bool == true && spec.paths.first?.first == "AudioSuite") { entry["reason"] = typing == true ? "text_field_focused" : "focus_state_unavailable" }
            else if spec.needsSession && session != true { entry["reason"] = session == false ? "no_session" : "session_state_unavailable" }
            else if token == nil { entry["reason"] = "session_identity_unavailable" }
            else if let control = controls[spec.id] {
                let available = pressAvailable(control)
                if !available && attr(control, kAXEnabledAttribute) == nil { controlsAt = 0 }
                entry["available"] = available
                entry["state"] = controlState(control) as Any? ?? null
                if !available { entry["reason"] = "control_disabled" }
            } else if controlSpecs[spec.id] != nil { entry["reason"] = "control_not_found_or_ambiguous" }
            else if let observed = audioSuiteResult {
                entry["state"] = observed.state as Any? ?? null
                if let reason = observed.reason { entry["reason"] = reason }
                else if observed.state == true, let window = observed.window,
                        let close = element(attr(window, kAXCloseButtonAttribute)), pressAvailable(close) {
                    entry["available"] = true
                } else if observed.state == true { entry["reason"] = "audio_suite_close_unavailable" }
                else if let target = target(spec) {
                    let isEnabled = enabled(target, cache: cache)
                    entry["available"] = isEnabled
                    if !isEnabled { entry["reason"] = "menu_disabled" }
                }
                else { entry["reason"] = scanComplete ? "menu_not_found_or_ambiguous" : "ui_state_unavailable" }
            }
            else if let target = target(spec) {
                // A missing focus attribute is allowed only for these two
                // navigation items, and only with one enabled, app-owned menu
                // target. Other commands retain the normal focus guard.
                let unknownFocusNavigation = typing == nil && focusUnknownEditorNavigation.contains(spec.id)
                var targetOwner: pid_t = 0
                let owned = !unknownFocusNavigation || (AXUIElementGetPid(target.element, &targetOwner) == .success && targetOwner == app.processIdentifier)
                let isEnabled = enabled(target, cache: cache)
                entry["available"] = isEnabled && owned
                entry["state"] = menuState(target, spec: spec) as Any? ?? null
                if entry["available"] as? Bool == false { entry["reason"] = owned ? "menu_disabled" : "ui_state_unavailable" }
            } else { entry["reason"] = scanComplete ? "menu_not_found_or_ambiguous" : "ui_state_unavailable" }
            commandStates[spec.id] = entry
        }
        state["commands"] = commandStates
        let selected = selectedTrack(ax, token: token, cache: cache)
        state["selectedTrackToken"] = selected?.token as Any? ?? null
        #if PT_EXPERIMENTAL_WORKFLOWS
        state["selectedTracksToken"] = workflowMultiSelectionToken(selected == nil ? workflowSelectedRows(cache.windows) : nil, session: token) as Any? ?? null
        #endif
        state["selectedTrackName"] = selected?.name as Any? ?? null
        let counterToken = editCounterToken(ax, sessionToken: token, track: selected, cache: cache)
        state["editCounterToken"] = counterToken as Any? ?? null
        let ready = isModal == false && typing == false && session == true && token != nil && now() - started <= 1500
        let controlReason = isModal == true ? "dialog_open" : typing == true ? "text_field_focused" : selected == nil ? "select_one_visible_track" : "ui_state_unavailable"
        state["controls"] = Dictionary(uniqueKeysWithValues: ["selected_fader", "selected_pan", "horizontal_zoom", "waveform_zoom", "clip_gain"].map { ($0, adjustmentState($0, track: selected, ready: ready, reason: controlReason)) })
        if ready && counterToken != nil && CGPreflightPostEventAccess() {
            var controlStates = state["controls"] as? [String: [String: Any]] ?? [:]
            controlStates["clip_gain"] = ["available": true, "value": "Clip Gain", "label": "Clip Gain", "unit": "steps", "requiresStandardShortcuts": true]
            state["controls"] = controlStates
        }
        if let selected, let (popup, _) = automationTarget(ax, track: selected, cache: cache) {
            let value = automationValue(popup)
            for (id, desired) in automationModes {
                let active = value.map { desired == "trim" ? automationContainsTrim($0) : automationBaseMode($0) == desired }
                commandStates[id] = ["available": ready && value != nil, "state": active as Any? ?? null]
            }
            state["selectedAutomationMode"] = value as Any? ?? null
        }
        state["commands"] = commandStates
        state["durationMs"] = now() - started
        return state
    }
    private func frame(_ node: AXUIElement) -> CGRect? {
        guard let position = attr(node, kAXPositionAttribute), let sizeValue = attr(node, kAXSizeAttribute),
              CFGetTypeID(position as CFTypeRef) == AXValueGetTypeID(), CFGetTypeID(sizeValue as CFTypeRef) == AXValueGetTypeID() else { return nil }
        var point = CGPoint.zero, size = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &point), AXValueGetValue(sizeValue as! AXValue, .cgSize, &size),
              point.x.isFinite, point.y.isFinite, size.width.isFinite, size.height.isFinite, size.width >= 8, size.height >= 8 else { return nil }
        return CGRect(origin: point, size: size)
    }
    private func raiseEditWindow(_ ax: AXUIElement, deadline: Double) -> Bool {
        guard let windows = attr(ax, kAXWindowsAttribute) as? [AXUIElement] else { return false }
        let edit = windows.filter { isEditWindow(text($0, kAXTitleAttribute)) }
        guard edit.count == 1 else { return false }
        if windowKind(ax) == "edit" { return true }
        guard AXUIElementPerformAction(edit[0], kAXRaiseAction as CFString) == .success else { return false }
        let until = min(deadline, now() + 500)
        while windowKind(ax) != "edit" && now() < until { RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.02)) }
        return windowKind(ax) == "edit"
    }
    private func click(_ node: AXUIElement, verticalFraction: Double) -> String? {
        lastPointerCheck = [:]
        guard CGPreflightPostEventAccess() else { return "post_event_permission_required" }
        guard let bounds = frame(node), (0.2...0.8).contains(verticalFraction) else { return "target_frame_unavailable" }
        let point = CGPoint(x: bounds.midX, y: bounds.minY + bounds.height * verticalFraction)
        let system = AXUIElementCreateSystemWide()
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &hit) == .success, let hit else { return "target_hit_test_unavailable" }
        lastPointerCheck = ["targetId": text(node, kAXIdentifierAttribute), "hitId": text(hit, kAXIdentifierAttribute), "targetRole": text(node, kAXRoleAttribute), "hitRole": text(hit, kAXRoleAttribute), "point": ["x": point.x, "y": point.y], "targetFrame": ["x": bounds.minX, "y": bounds.minY, "width": bounds.width, "height": bounds.height]]
        var owner: pid_t = 0, expectedOwner: pid_t = 0
        guard AXUIElementGetPid(hit, &owner) == .success, AXUIElementGetPid(node, &expectedOwner) == .success, owner == expectedOwner else { return "target_occluded_or_changed" }
        var current: AXUIElement? = hit, proven = false
        for _ in 0..<9 {
            guard let item = current else { break }
            if CFEqual(item, node) { proven = true; break }
            current = element(attr(item, kAXParentAttribute))
        }
        guard proven else { return "target_occluded_or_changed" }
        let prior = CGEvent(source: nil)?.location
        guard let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
              let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left) else { return "event_creation_failed" }
        down.post(tap: .cghidEventTap)
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.06))
        up.post(tap: .cghidEventTap)
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.04))
        if let prior, let current = CGEvent(source: nil)?.location,
           abs(current.x - point.x) <= 1, abs(current.y - point.y) <= 1,
           let restore = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: prior, mouseButton: .left) {
            restore.post(tap: .cghidEventTap)
        }
        return nil
    }
    private func transportEvidenceAllowsAdjustment(_ request: [String: Any], maxAge: Double = 1000) -> Bool {
        if request["transportState"] != nil || request["recordArmed"] != nil || request["transportObservedAt"] != nil {
            guard let state = request["transportState"] as? String, ["TransportStopped", "TransportPlaying"].contains(state),
                  let armed = request["recordArmed"] as? NSNumber, CFGetTypeID(armed) == CFBooleanGetTypeID(), !armed.boolValue,
                  let observed = request["transportObservedAt"] as? NSNumber, CFGetTypeID(observed) != CFBooleanGetTypeID(), observed.doubleValue.isFinite,
                  observed.doubleValue <= now() + 250, now() - observed.doubleValue <= maxAge else { return false }
            return true
        }
        guard let stopped = request["transportStopped"] as? NSNumber, CFGetTypeID(stopped) == CFBooleanGetTypeID() else { return false }
        return stopped.boolValue
    }
    private func adjustClipGain(_ request: [String: Any], id: Any, ticks: Int, app: NSRunningApplication, token: String, trackToken: String, deadline: Double) -> [String: Any] {
        var completed = 0
        func result(_ ok: Bool, _ reason: String) -> [String: Any] {
            var out: [String: Any] = ["id": id, "ok": ok, "delivered": completed > 0, "verified": false, "stepsCompleted": completed, "outcome": reason, "state": snapshot()]
            if !ok { out["error"] = reason }
            return out
        }
        guard let expectedCounter = request["expectedEditCounterToken"] as? String, let ax = application,
              CGPreflightPostEventAccess(), raiseEditWindow(ax, deadline: deadline) else { return result(false, "clip_gain_context_unavailable") }
        for _ in 0..<abs(ticks) {
            let stopped = request["transportState"] as? String == "TransportStopped" || (request["transportState"] == nil && request["transportStopped"] as? Bool == true)
            guard now() < deadline, running()?.processIdentifier == app.processIdentifier, stopped,
                  transportEvidenceAllowsAdjustment(request, maxAge: 1500), frontmost(app), windowKind(ax) == "edit", modal(ax) == false, textFocus(ax) == false,
                  sessionToken(ax, session: sessionOpen()) == token, let track = selectedTrack(ax, token: token), track.token == trackToken,
                  editCounterToken(ax, sessionToken: token, track: track) == expectedCounter else { return result(false, "clip_gain_selection_changed") }
            // Fixed Avid default shortcut only. No caller-provided keys, flags or
            // scripts are accepted. Runtime values are not claimed to be read.
            let key: CGKeyCode = ticks > 0 ? 126 : 125
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: true), let up = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: false) else { return result(false, "event_creation_failed") }
            down.flags = [.maskControl, .maskShift]; up.flags = [.maskControl, .maskShift]
            down.postToPid(app.processIdentifier); up.postToPid(app.processIdentifier)
            completed += 1
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.035))
        }
        return result(true, "clip_gain_shortcut_delivered")
    }
    private func adjustZoom(id: Any, control: String, ticks: Int, app: NSRunningApplication, expectedToken: String, deadline: Double) -> [String: Any] {
        var completed = 0
        func result(_ ok: Bool, _ code: String, delivered: Any, unknown: Bool = false) -> [String: Any] {
            var value: [String: Any] = ["id": id, "ok": ok, "delivered": delivered, "verified": false, "stepsCompleted": completed, "outcome": unknown ? "unknown" : code, "state": snapshot()]
            if !ok { value["error"] = code }
            return value
        }
        let idKey = control == "horizontal_zoom" ? (ticks > 0 ? "zoom_in" : "zoom_out") : "_waveform_zoom"
        guard let node = controls[idKey], let ax = application, pressAvailable(node) else { return result(false, "show_zoom_controls", delivered: false) }
        guard raiseEditWindow(ax, deadline: deadline) else { return result(false, "edit_window_not_frontmost", delivered: false) }
        for _ in 0..<abs(ticks) {
            guard now() < deadline, frontmost(app), windowKind(ax) == "edit", modal(ax) == false, textFocus(ax) == false,
                  sessionToken(ax, session: sessionOpen()) == expectedToken, pressAvailable(node),
                  controls[idKey].map({ CFEqual($0, node) }) == true else { return result(false, "adjustment_context_changed", delivered: completed > 0) }
            var owner: pid_t = 0
            guard AXUIElementGetPid(node, &owner) == .success, owner == app.processIdentifier else { return result(false, "target_changed", delivered: completed > 0) }
            let fraction = control == "horizontal_zoom" ? 0.5 : (ticks > 0 ? 0.25 : 0.75)
            if let error = click(node, verticalFraction: fraction) { return result(false, error, delivered: completed > 0) }
            completed += 1
        }
        // Zoom has no host-exposed absolute level here. Report delivery only,
        // never a fabricated zoom value or a verified numeric change.
        return result(true, "view_adjustment_delivered", delivered: completed > 0)
    }
    private func adjust(_ request: [String: Any], id: Any, control: String, ticks: Int, app: NSRunningApplication, expectedToken: String, expectedTrackToken: String, deadline: Double, before: [String: Any]) -> [String: Any] {
        if control == "clip_gain" { return adjustClipGain(request, id: id, ticks: ticks, app: app, token: expectedToken, trackToken: expectedTrackToken, deadline: deadline) }
        if ["horizontal_zoom", "waveform_zoom"].contains(control) { return adjustZoom(id: id, control: control, ticks: ticks, app: app, expectedToken: expectedToken, deadline: deadline) }

        func result(_ ok: Bool, _ code: String, delivered: Any, steps: Int, verified: Bool, unknown: Bool = false) -> [String: Any] {
            var value: [String: Any] = ["id": id, "ok": ok, "delivered": delivered, "verified": verified, "stepsCompleted": steps, "outcome": unknown ? "unknown" : code, "state": snapshot()]
            if !ok { value["error"] = code }
            return value
        }
        guard before["selectedTrackToken"] as? String == expectedTrackToken,
              let ax = application, let original = selectedTrack(ax, token: expectedToken), original.token == expectedTrackToken,
              let target = adjustmentTarget(control, track: original),
              let beforeValue = attr(target, kAXValueAttribute) as? NSNumber else {
            return result(false, "selected_track_changed_or_unavailable", delivered: false, steps: 0, verified: false)
        }
        let action = ticks > 0 ? kAXIncrementAction : kAXDecrementAction
        guard adjustmentActions(target).contains(action) else { return result(false, "control_not_adjustable", delivered: false, steps: 0, verified: false) }
        var completed = 0
        var lastValue = beforeValue.doubleValue
        for _ in 0..<abs(ticks) {
            guard now() < deadline, transportEvidenceAllowsAdjustment(request, maxAge: 1500), frontmost(app), modal(ax) == false, textFocus(ax) == false,
                  sessionToken(ax, session: sessionOpen()) == expectedToken,
                  let track = selectedTrack(ax, token: expectedToken), track.token == expectedTrackToken,
                  let current = adjustmentTarget(control, track: track), CFEqual(current, target) else {
                return result(false, "adjustment_context_changed", delivered: completed > 0, steps: completed, verified: false)
            }
            let status = AXUIElementPerformAction(target, action as CFString)
            if status != .success { return result(false, "ax_adjustment_outcome_unknown", delivered: null, steps: completed, verified: false, unknown: true) }
            completed += 1
            guard let next = attr(target, kAXValueAttribute) as? NSNumber, next.doubleValue.isFinite else {
                return result(false, "adjustment_readback_unknown", delivered: true, steps: completed, verified: false, unknown: true)
            }
            if next.doubleValue == lastValue {
                // Boundaries and a host no-op are not a reason to repeat a tick.
                let identityMatches = sessionToken(ax, session: sessionOpen()) == expectedToken && selectedTrack(ax, token: expectedToken)?.token == expectedTrackToken
                return result(true, "at_limit_or_unchanged", delivered: true, steps: completed, verified: identityMatches && completed > 1)
            }
            lastValue = next.doubleValue
        }
        let identityMatches = sessionToken(ax, session: sessionOpen()) == expectedToken && selectedTrack(ax, token: expectedToken)?.token == expectedTrackToken
        return result(true, "value_changed", delivered: true, steps: completed, verified: identityMatches && lastValue != beforeValue.doubleValue)
    }
    func handle(_ request: [String: Any]) -> [String: Any] {
        let id = request["id"] ?? null
        func failure(_ code: String, state: [String: Any]? = nil) -> [String: Any] {
            var out: [String: Any] = ["id": id, "ok": false, "error": code, "delivered": false, "verified": false]
            if let state { out["state"] = state }
            return out
        }
        guard let op = request["op"] as? String else { return failure("invalid_request") }
        #if PT_EXPERIMENTAL_WORKFLOWS
        if op == "workflow" { return handleExperimentalWorkflow(request) }
        #endif
        if op == "snapshot" { return ["id": id, "ok": true, "state": snapshot()] }
        if op == "guard" {
            let state = guardState()
            if let expected = request["expectedPid"] {
                guard let pid = expected as? NSNumber, CFGetTypeID(pid) != CFBooleanGetTypeID(), pid.doubleValue.isFinite,
                      pid.doubleValue.rounded() == pid.doubleValue, pid.intValue > 0,
                      state["pid"] as? Int == pid.intValue else { return failure("target_changed", state: state) }
            }
            if let expected = request["expectedSessionToken"] {
                guard let token = expected as? String, state["sessionToken"] as? String == token else { return failure("session_changed_or_unknown", state: state) }
            }
            return ["id": id, "ok": true, "state": state]
        }
        if op == "activate" {
            guard let app = running() else { return failure("pro_tools_not_running", state: guardState()) }
            if let expected = request["expectedPid"] {
                guard let value = expected as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(), value.doubleValue.isFinite,
                      value.doubleValue.rounded() == value.doubleValue, value.intValue == Int(app.processIdentifier) else { return failure("target_changed", state: guardState()) }
            }
            let unhidden = app.unhide()
            let accepted = app.activate(options: [.activateAllWindows, .activateIgnoringOtherApps])
            let until = now() + 700
            while !frontmost(app) && now() < until { RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.02)) }
            let state = guardState()
            return ["id": id, "ok": frontmost(app), "delivered": false, "verified": frontmost(app), "activationAccepted": accepted, "unhideAccepted": unhidden, "outcome": frontmost(app) ? "activated" : "activation_not_granted", "state": state]
        }
        if op == "requestPermission" {
            let automatic = request["automatic"] as? Bool == true
            var result = requestPermissions(automatic: automatic)
            result["id"] = id; result["ok"] = true
            if !automatic { result["state"] = snapshot() }
            return result
        }

        if op == "inspect" {
            // Read-only diagnostic (2026-11-25): dump the accessibility tree of open AudioSuite windows so a
            // button such as Render can be identified by role/identifier/title before any action uses it.
            // Never presses, focuses or changes anything; bounded depth and node count.
            guard AXIsProcessTrusted() else { return failure("accessibility_permission_required") }
            guard let app = running() else { return failure("pro_tools_not_running") }
            let ax = updateApplication(app)
            let maxDepth = min(max((request["maxDepth"] as? NSNumber)?.intValue ?? 12, 1), 20)
            let maxNodes = min(max((request["maxNodes"] as? NSNumber)?.intValue ?? 800, 10), 3000)
            var nodes: [[String: Any]] = []
            func describe(_ node: AXUIElement, depth: Int, path: String) {
                guard nodes.count < maxNodes else { return }
                var row: [String: Any] = ["depth": depth, "path": path, "role": text(node, kAXRoleAttribute)]
                for (key, name) in [("subrole", kAXSubroleAttribute), ("identifier", kAXIdentifierAttribute), ("title", kAXTitleAttribute),
                                    ("description", kAXDescriptionAttribute), ("help", kAXHelpAttribute)] {
                    let value = text(node, name); if !value.isEmpty { row[key] = String(value.prefix(120)) }
                }
                if let value = attr(node, kAXValueAttribute) {
                    if let string = value as? String, !string.isEmpty { row["value"] = String(string.prefix(60)) }
                    else if let number = value as? NSNumber { row["value"] = number }
                }
                if let enabled = boolean(attr(node, kAXEnabledAttribute)) { row["enabled"] = enabled }
                var actions: CFArray?
                if AXUIElementCopyActionNames(node, &actions) == .success, let names = actions as? [String], !names.isEmpty { row["actions"] = names }
                nodes.append(row)
                guard depth < maxDepth else { return }
                for (index, child) in children(node).enumerated() { describe(child, depth: depth + 1, path: path + "/" + String(index)) }
            }
            var windows: [[String: Any]] = []
            for (index, window) in (attr(ax, kAXWindowsAttribute) as? [AXUIElement] ?? []).enumerated() {
                let title = text(window, kAXTitleAttribute)
                guard isAudioSuiteWindow(title) || request["allWindows"] as? Bool == true else { continue }
                windows.append(["index": index, "title": title, "plugin": audioSuiteWindowPlugin(title) as Any? ?? null])
                describe(window, depth: 0, path: String(index))
            }
            return ["id": id, "ok": true, "delivered": false, "verified": false, "windows": windows, "nodes": nodes, "truncated": nodes.count >= maxNodes]
        }
        let isAdjustment = op == "adjust"
        let command: String
        let spec: Spec
        var adjustmentTicks = 0
        var expectedTrackToken = ""
        if isAdjustment {
            guard let control = request["control"] as? String, ["selected_fader", "selected_pan", "horizontal_zoom", "waveform_zoom", "clip_gain"].contains(control) else { return failure("unknown_control") }
            guard let ticks = request["ticks"] as? NSNumber, CFGetTypeID(ticks) != CFBooleanGetTypeID(),
                  ticks.doubleValue.isFinite, ticks.doubleValue.rounded() == ticks.doubleValue, ticks.intValue != 0, abs(ticks.doubleValue) <= 10 else { return failure("invalid_adjustment_ticks") }
            if ["selected_fader", "selected_pan", "clip_gain"].contains(control) {
                guard let token = request["expectedSelectedTrackToken"] as? String,
                      token.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else { return failure("expected_selected_track_token_required") }
                guard transportEvidenceAllowsAdjustment(request) else { return failure("stopped_unarmed_transport_required") }
                expectedTrackToken = token
                if control == "clip_gain" {
                    guard let counter = request["expectedEditCounterToken"] as? String, counter.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else { return failure("expected_edit_counter_token_required") }
                    guard request["transportState"] as? String == "TransportStopped" || (request["transportState"] == nil && request["transportStopped"] as? Bool == true) else { return failure("stopped_unarmed_transport_required") }
                }
            }
            command = control; spec = Spec(control); adjustmentTicks = ticks.intValue
        } else {
            guard op == "invoke", let value = request["command"] as? String,
                  let found = specs.first(where: { $0.id == value }) else { return failure("unknown_command") }
            command = value; spec = found
        }
        guard let deadline = request["deadline"] as? NSNumber,
              CFGetTypeID(deadline) != CFBooleanGetTypeID(), deadline.doubleValue.isFinite,
              deadline.doubleValue > now(), deadline.doubleValue <= now() + 10000 else { return failure("expired_or_invalid_deadline") }
        guard let expectedPid = request["expectedPid"] as? NSNumber,
              CFGetTypeID(expectedPid) != CFBooleanGetTypeID(),
              expectedPid.doubleValue.rounded() == expectedPid.doubleValue,
              expectedPid.doubleValue >= 1, expectedPid.doubleValue <= Double(Int32.max) else { return failure("expected_pid_required") }
        guard let expectedSessionToken = request["expectedSessionToken"] as? String,
              expectedSessionToken == "no-session" || expectedSessionToken.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else {
            return failure("expected_session_token_required")
        }
        var expectedWindowVisible = false
        if !isAdjustment && (spec.paths.first?.first == "AudioSuite" || command == "window_mix") {
            guard let value = request["expectedWindowVisible"] as? NSNumber,
                  CFGetTypeID(value) == CFBooleanGetTypeID() else { return failure("expected_window_visible_required") }
            expectedWindowVisible = value.boolValue
        }
        guard AXIsProcessTrusted() else { return failure("accessibility_permission_required", state: snapshot()) }
        guard let app = running(), app.processIdentifier == expectedPid.int32Value else { return failure("target_changed", state: snapshot()) }
        if !isAdjustment && command == "window_mix" {
            let expectedID = (request["expectedWindowId"] as? NSNumber).flatMap { value -> Int? in
                guard CFGetTypeID(value) != CFBooleanGetTypeID(), value.doubleValue.rounded() == value.doubleValue, value.intValue > 0 else { return nil }; return value.intValue
            }
            if expectedWindowVisible && expectedID == nil { return failure("expected_mix_window_id_required") }
            return invokeMix(id:id,app:app,token:expectedSessionToken,expectedVisible:expectedWindowVisible,expectedID:expectedID,deadline:deadline.doubleValue,sentAt:(request["requestSentAt"] as? NSNumber)?.doubleValue)
        }
        if !isAdjustment && spec.paths.first?.first == "AudioSuite" {
            return invokeAudioSuite(spec, id: id, app: app, expectedToken: expectedSessionToken, expectedVisible: expectedWindowVisible, deadline: deadline.doubleValue)
        }
        // Menu operations are explicit user invocations. Activation is never
        // performed by passive snapshot polling, installation or startup.
        if !frontmost(app) {
            if app.isHidden { _ = app.unhide() }
            _ = app.activate(options: [.activateAllWindows, .activateIgnoringOtherApps])
            let until = min(deadline.doubleValue, now() + 500)
            while !frontmost(app) && now() < until { RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.015)) }
        }
        // A Pro Tools process with no windows can refuse activation. Exact
        // non-session menu commands may open its setup/new-session UI from that
        // empty state; commands affecting a session still require the foreground.
        let canOpenFromEmptyBackground = !spec.needsSession && expectedSessionToken == "no-session"
        guard frontmost(app) || canOpenFromEmptyBackground else { return failure("pro_tools_not_frontmost", state: snapshot()) }
        let needsMenuRefresh = !isAdjustment && automationModes[command] == nil
        let isAutomation = automationModes[command] != nil
        var before = isAutomation ? guardState() : snapshot(force: needsMenuRefresh)
        // Pro Tools can briefly withdraw its AX window tree while activating.
        // Only refresh observations here; no action has been sent and no action
        // is ever retried. A changed non-null identity is never waited away.
        let observationDeadline = min(deadline.doubleValue, now() + 800)
        while before["sessionToken"] is NSNull && frontmost(app) && now() < observationDeadline {
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.025))
            before = isAutomation ? guardState() : snapshot(force: needsMenuRefresh)
        }
        guard now() < deadline.doubleValue else { return failure("expired_deadline", state: before) }
        guard running()?.processIdentifier == expectedPid.int32Value else { return failure("target_changed", state: before) }
        guard before["sessionToken"] as? String == expectedSessionToken else { return failure("session_changed_or_unknown", state: before) }
        if isAdjustment {
            guard let controls = before["controls"] as? [String: [String: Any]], controls[command]?["available"] as? Bool == true else {
                return failure((before["controls"] as? [String: [String: Any]])?[command]?["reason"] as? String ?? "control_unavailable", state: before)
            }
            return adjust(request, id: id, control: command, ticks: adjustmentTicks, app: app, expectedToken: expectedSessionToken, expectedTrackToken: expectedTrackToken, deadline: deadline.doubleValue, before: before)
        }
        if let desired = automationModes[command] {
            guard before["sessionOpen"] as? Bool == true, before["modal"] as? Bool == false, before["textFocus"] as? Bool == false else { return failure("context_changed", state: before) }
            return setAutomationMode(request, id: id, desired: desired, app: app, token: expectedSessionToken, deadline: deadline.doubleValue, before: before)
        }
        guard let commands = before["commands"] as? [String: [String: Any]], let commandState = commands[command],
              commandState["available"] as? Bool == true else {
            let reason = (before["commands"] as? [String: [String: Any]])?[command]?["reason"] as? String ?? "command_unavailable"
            return failure(reason, state: before)
        }
        if command == "track_suspend_groups", let ax = application {
            // Fixed Avid shortcut Command+Shift+G only; posted once to Pro Tools. Toggles Suspend All Groups;
            // the resulting state is not readable, so the result is delivered, never verified.
            let kind = windowKind(ax)
            guard CGPreflightPostEventAccess(), frontmost(app), modal(ax) == false, textFocus(ax) == false, kind == "edit" || kind == "mix",
                  sessionToken(ax, session: sessionOpen()) == expectedSessionToken, now() < deadline.doubleValue else {
                return failure("suspend_groups_context_unavailable", state: snapshot())
            }
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 5, keyDown: true),
                  let up = CGEvent(keyboardEventSource: nil, virtualKey: 5, keyDown: false) else { return failure("event_creation_failed", state: snapshot()) }
            down.flags = [.maskCommand, .maskShift]; up.flags = [.maskCommand, .maskShift]
            down.postToPid(app.processIdentifier); up.postToPid(app.processIdentifier)
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
            return ["id": id, "ok": true, "delivered": true, "verified": false, "outcome": "suspend_groups_shortcut_delivered", "state": snapshot(force: true)]
        }
        if let buttonID = audioSuiteButtonIDs[command], let ax = application {
            // Analyze/Render press once on the single observed AudioSuite window; the result (audio sent to RX or
            // rendered) is never claimed as verified and a failed press is never retried.
            let observed = audioSuiteWindowObservation(ax)
            guard observed.reason == nil, let window = observed.window, let windowID = observed.windowID ?? serverWindowID(window),
                  let button = audioSuiteButton(window, buttonID), pressAvailable(button),
                  frontmost(app), modal(ax) == false, textFocus(ax) != true,
                  sessionToken(ax, session: sessionOpen()) == expectedSessionToken, now() < deadline.doubleValue else {
                let reason = observed.reason ?? (observed.window == nil ? "no_audio_suite_window" :
                    now() >= deadline.doubleValue ? "expired_deadline" : !frontmost(app) ? "pro_tools_not_frontmost" : "audio_suite_button_unavailable")
                return failure(reason, state: snapshot())
            }
            let fresh = audioSuiteWindowObservation(ax)
            var owner: pid_t = 0
            guard fresh.reason == nil, let freshWindow = fresh.window, serverWindowID(freshWindow) == windowID, CFEqual(window, freshWindow),
                  let freshButton = audioSuiteButton(freshWindow, buttonID), CFEqual(button, freshButton),
                  AXUIElementGetPid(button, &owner) == .success, owner == app.processIdentifier,
                  pressAvailable(button), now() < deadline.doubleValue else { return failure("audio_suite_identity_changed", state: snapshot()) }
            // Analyze and Render make Pro Tools process audio inside the button's press handler (RX Connect hands the
            // selection to RX; Render writes files), so the press outlasts the 0.05 s timeout that attr() leaves on every
            // element. The AX reply then times out (kAXErrorCannotComplete) although Pro Tools has the press and is working
            // on it: it answered the fresh check above milliseconds earlier, and a timed-out AX message is not withdrawn.
            // Seen 2026-12-06 as a warning on Stream Deck presses. Wait a little longer for the reply, and report a
            // timed-out reply as delivered and still processing (never verified, never retried).
            AXUIElementSetMessagingTimeout(button, 0.5)
            let result = AXUIElementPerformAction(button, kAXPressAction as CFString)
            let processing = result == .cannotComplete
            let refused = result == .actionUnsupported || result == .invalidUIElement || result == .apiDisabled
            let accepted = result == .success || processing
            let delivered: Any = accepted ? true as Any : refused ? false as Any : null as Any
            let errorCode: Any = accepted ? null as Any : (refused ? "audio_suite_button_press_refused" : "audio_suite_button_press_unknown") as Any
            // While Pro Tools is busy processing, a forced menu rescan would only queue more timed-out AX calls.
            let after = snapshot(force: !processing)
            return ["id": id, "ok": accepted, "delivered": delivered, "verified": false,
                    "outcome": result == .success ? "action_delivered" : processing ? "action_delivered_processing" : "audio_suite_button_press_unknown",
                    "error": errorCode, "plugin": observed.plugin as Any? ?? null, "state": after]
        }
        if command == "audiosuite_close", let ax = application {
            let observed = audioSuiteWindowObservation(ax)
            guard observed.reason == nil, let window = observed.window, let windowID = observed.windowID ?? serverWindowID(window),
                  let close = element(attr(window, kAXCloseButtonAttribute)), pressAvailable(close),
                  frontmost(app), modal(ax) == false,
                  (textFocus(ax) == false || (textFocus(ax) == nil && element(attr(ax, kAXFocusedWindowAttribute)).map { CFEqual($0, window) } == true)),
                  sessionToken(ax, session: sessionOpen()) == expectedSessionToken, now() < deadline.doubleValue else {
                return failure(observed.reason ?? (observed.window == nil ? "no_audio_suite_window" : "audio_suite_close_context_unavailable"), state: snapshot())
            }
            let fresh = audioSuiteWindowObservation(ax)
            var owner: pid_t = 0
            guard fresh.reason == nil, let freshWindow = fresh.window,
                  serverWindowID(freshWindow) == windowID, CFEqual(window, freshWindow),
                  let freshClose = element(attr(freshWindow, kAXCloseButtonAttribute)), CFEqual(close, freshClose),
                  AXUIElementGetPid(close, &owner) == .success, owner == app.processIdentifier,
                  pressAvailable(close), now() < deadline.doubleValue else { return failure("audio_suite_identity_changed", state: snapshot()) }
            let result = AXUIElementPerformAction(close, kAXPressAction as CFString)
            scanAt = 0; controlsAt = 0
            let until = min(deadline.doubleValue + 1000, now() + 1200)
            var closed = false
            repeat {
                let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
                if let vis = OwnedWindowVisibility.parse(rows, pid: app.processIdentifier, onscreenOnly: true),
                   !vis.onscreenIDs.contains(windowID) {
                    if closedSuiteWindowIDs.count >= 32 { closedSuiteWindowIDs.removeAll() }
                    closedSuiteWindowIDs.insert(windowID); closed = true; break
                }
                if now() >= until { break }
                RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.03))
            } while now() < until
            let after = snapshot(force: true)
            let verified = closed && after["sessionToken"] as? String == expectedSessionToken
            if result != .success && !verified {
                return ["id": id, "ok": true, "accepted": true, "axError": result.rawValue, "delivered": null, "verified": false, "outcome": "audio_suite_close_requested", "state": after]
            }
            return ["id": id, "ok": true, "delivered": result == .success ? true : null, "verified": verified, "outcome": verified ? "state_changed" : "action_delivered", "state": after]
        }
        if spec.paths.first?.first == "AudioSuite", let ax = application {
            let observed = audioSuiteObservation(ax, spec: spec)
            guard observed.reason == nil, let isOpen = observed.state else { return failure(observed.reason ?? "audio_suite_state_unavailable", state: before) }
            if isOpen {
                guard let window = observed.window, let windowID = serverWindowID(window),
                      let close = element(attr(window, kAXCloseButtonAttribute)), pressAvailable(close),
                      frontmost(app), modal(ax) == false,
                      (textFocus(ax) == false || (textFocus(ax) == nil && element(attr(ax, kAXFocusedWindowAttribute)).map { CFEqual($0, window) } == true)),
                      sessionToken(ax, session: sessionOpen()) == expectedSessionToken, now() < deadline.doubleValue else {
                    return failure("audio_suite_close_context_unavailable", state: snapshot())
                }
                let fresh = audioSuiteObservation(ax, spec: spec)
                var owner: pid_t = 0
                guard fresh.state == true, let freshWindow = fresh.window,
                      serverWindowID(freshWindow) == windowID, CFEqual(window, freshWindow),
                      let freshClose = element(attr(freshWindow, kAXCloseButtonAttribute)), CFEqual(close, freshClose),
                      AXUIElementGetPid(close, &owner) == .success, owner == app.processIdentifier,
                      pressAvailable(close), now() < deadline.doubleValue else { return failure("audio_suite_identity_changed", state: snapshot()) }
                let result = AXUIElementPerformAction(close, kAXPressAction as CFString)
                // AX can return an error after Pro Tools has closed the window.
                // Observe, never replay; allow the host's transient AX tree to settle.
                let until = now() + 800
                var after = snapshot(force: true)
                while now() < until && (after["sessionToken"] as? String != expectedSessionToken || (after["commands"] as? [String: [String: Any]])?[command]?["state"] as? Bool != false) {
                    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05)); after = snapshot(force: true)
                }
                let verified = after["sessionToken"] as? String == expectedSessionToken && (after["commands"] as? [String: [String: Any]])?[command]?["state"] as? Bool == false
                if result != .success && !verified { return ["id": id, "ok": true, "accepted": true, "axError": result.rawValue, "delivered": null, "verified": false, "outcome": "audio_suite_close_requested", "state": after] }
                return ["id": id, "ok": true, "delivered": result == .success ? true : null, "verified": verified, "outcome": verified ? "state_changed" : "action_delivered", "state": after]
            }
        }
        let menuItem = target(spec)
        let control = controls[command]
        guard let targetElement = control ?? menuItem?.element,
              control.map({ pressAvailable($0) }) ?? menuItem.map({ enabled($0) }) ?? false, let ax = application,
              (frontmost(app) || (canOpenFromEmptyBackground && fastSessionOpen(ax) == false)), modal(ax) == false else { return failure("context_changed", state: snapshot()) }
        let focusedTyping = textFocus(ax)
        let freshUnknownFocusNavigation = focusedTyping == nil && focusUnknownEditorNavigation.contains(command) &&
            before["textFocus"] is NSNull && before["sessionOpen"] as? Bool == true &&
            (before["commands"] as? [String: [String: Any]])?[command]?["available"] as? Bool == true
        guard focusedTyping == false || (focusedTyping == nil && !spec.needsSession && fastSessionOpen(ax) == false) ||
              freshUnknownFocusNavigation else { return failure("context_changed", state: snapshot()) }
        guard sessionToken(ax, session: sessionOpen()) == expectedSessionToken else { return failure("session_changed_or_unknown", state: snapshot()) }
        var owner: pid_t = 0
        guard AXUIElementGetPid(targetElement, &owner) == .success, owner == app.processIdentifier,
              now() < deadline.doubleValue else { return failure("target_changed_or_expired", state: snapshot()) }
        let smartActive = controls["tool_smart"].flatMap { controlState($0) }
        let selectedToolIsExact = command == "tool_smart" || (command.hasPrefix("tool_") && smartActive == false)
        if (command.hasPrefix("mode_") || selectedToolIsExact), let control, controlState(control) == true {
            return ["id": id, "ok": true, "delivered": false, "verified": true, "outcome": "already_selected", "state": before]
        }
        if ["zoom_in", "zoom_out"].contains(command) {
            guard raiseEditWindow(ax, deadline: deadline.doubleValue), sessionToken(ax, session: sessionOpen()) == expectedSessionToken else { return failure("edit_window_not_frontmost", state: snapshot()) }
            if let error = click(targetElement, verticalFraction: 0.5) { return failure(error, state: snapshot()) }
            return ["id": id, "ok": true, "delivered": true, "verified": false, "outcome": "view_adjustment_delivered", "state": snapshot()]
        }
        let result = AXUIElementPerformAction(targetElement, kAXPressAction as CFString)
        // Even an AX error can occur after the host accepted an action. Never
        // try a fallback shortcut or replay a mutation after this point.
        scanAt = 0; controlsAt = 0
        var after = snapshot(force: true)
        if result == .success && spec.paths.first?.first == "AudioSuite" {
            let until = min(deadline.doubleValue, now() + 700)
            while now() < until && (after["commands"] as? [String: [String: Any]])?[command]?["state"] as? Bool != true {
                RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.03)); after = snapshot(force: true)
            }
        }
        if result != .success {
            return ["id": id, "ok": false, "error": "ax_action_outcome_unknown", "axError": result.rawValue,
                    "delivered": null, "verified": false, "outcome": "unknown", "state": after]
        }
        let beforeValue = (before["commands"] as? [String: [String: Any]])?[command]?["state"] as? Bool
        let afterValue = (after["commands"] as? [String: [String: Any]])?[command]?["state"] as? Bool
        let windowVerified = (command == "window_edit" && after["windowKind"] as? String == "edit") ||
            (command == "window_mix" && after["windowKind"] as? String == "mix")
        let identityVerified = after["sessionToken"] as? String == expectedSessionToken
        let verified = identityVerified && (windowVerified || ((spec.toggle || control != nil || spec.paths.first?.first == "AudioSuite") && beforeValue != nil && afterValue != nil && beforeValue != afterValue))
        return ["id": id, "ok": true, "delivered": true, "verified": verified,
                "outcome": verified ? "state_changed" : "action_delivered", "state": after]
    }
}

private func output(_ object: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(object), let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else {
        FileHandle.standardOutput.write(Data("{\"id\":null,\"ok\":false,\"error\":\"encoding_error\"}\n".utf8)); return
    }
    FileHandle.standardOutput.write(data); FileHandle.standardOutput.write(Data([10]))
}

private final class AutomaticPermissionMarkerTestState: @unchecked Sendable {
    private let lock = NSLock()
    private var attempts: [AutomaticFullDiskAccessAttempt] = []

    func record(_ attempt: AutomaticFullDiskAccessAttempt) {
        lock.lock()
        attempts.append(attempt)
        lock.unlock()
    }

    func snapshot() -> [AutomaticFullDiskAccessAttempt] {
        lock.lock()
        defer { lock.unlock() }
        return attempts
    }
}

private func automaticPermissionMarkerSelfTest() -> Bool {
    let fileManager = FileManager.default
    let temporaryDirectory = fileManager.temporaryDirectory
        .appendingPathComponent("PTDirectBridge-PermissionMarker-\(UUID().uuidString)", isDirectory: true)
    do {
        try fileManager.createDirectory(at: temporaryDirectory, withIntermediateDirectories: true)
    } catch {
        return false
    }
    defer { try? fileManager.removeItem(at: temporaryDirectory) }

    let state = AutomaticPermissionMarkerTestState()
    DispatchQueue.concurrentPerform(iterations: 16) { _ in
        guard let attempt = reserveAutomaticFullDiskAccessAttempt(in: temporaryDirectory) else { return }
        state.record(attempt)
    }
    let winners = state.snapshot()
    guard winners.count == 1,
          reserveAutomaticFullDiskAccessAttempt(in: temporaryDirectory) == nil else { return false }

    releaseAutomaticFullDiskAccessAttemptAfterOpenFailure(winners[0])
    guard reserveAutomaticFullDiskAccessAttempt(in: temporaryDirectory) != nil else { return false }
    return reserveAutomaticFullDiskAccessAttempt(in: temporaryDirectory) == nil
}

private func runL10nSelfTest() -> Int32 {
    let checks: [(String, Bool)] = [
        ("edit_en", editWindowName("Edit: Main_261031") == "Main_261031"),
        ("automatic_permission_marker_atomic_and_repeat", automaticPermissionMarkerSelfTest()),
        ("edit_zh_fullwidth", editWindowName("编辑：Main_261031") == "Main_261031"),
        ("edit_zh_halfwidth", editWindowName("编辑: Main_261031") == "Main_261031"),
        ("mix_en", mixWindowName("Mix: Main_261031") == "Main_261031"),
        ("mix_zh_fullwidth", mixWindowName("混音：Main_261031") == "Main_261031"),
        ("mix_zh_halfwidth", mixWindowName("混音: Main_261031") == "Main_261031"),
        ("session_name_zh", editorSessionName("编辑：Main_261031") == "Main_261031" && editorSessionName("混音：Main_261031") == "Main_261031"),
        ("audiosuite_en", audioSuiteWindowPlugin("Audio Suite: RX 12 Connect") == "RX 12 Connect"),
        ("audiosuite_zh_colon", audioSuiteWindowPlugin("Audio Suite：RX 12 Connect") == "RX 12 Connect"),
        ("disabled_en", isDisabledMenuLabel("Can't Undo") && isDisabledMenuLabel("Can't Redo")),
        ("disabled_zh", isDisabledMenuLabel("不能撤销") && isDisabledMenuLabel("不能重做")),
        ("enabled_zh", !isDisabledMenuLabel("撤销 剪切") && titleMatches("撤销 剪切", "撤销*")),
        ("ellipsis_zh", titleMatches("将工程另存为…", "将工程另存为...") && titleMatches("建立组…", "建立组...")),
        ("control_selected", isSelectedControlValue("selected") && isSelectedControlValue("已选项") && isSelectedControlValue("选择的")),
        ("auto_read_zh", canonicalAutomationBaseMode("自动 读取") == "read" && canonicalAutomationToken("读取") == "read"),
        ("auto_touch_zh", canonicalAutomationBaseMode("自动 触摸") == "touch" && canonicalAutomationToken("触摸") == "touch"),
        ("auto_latch_zh", canonicalAutomationBaseMode("自动 拴连") == "latch" && canonicalAutomationToken("拴连") == "latch"),
        ("auto_tl_zh", canonicalAutomationBaseMode("自动 触摸/拴连") == "touch/latch" && canonicalAutomationToken("触摸/拴连") == "touch/latch"),
        ("auto_trim_zh", automationContainsTrim("自动 修整 读取") && canonicalAutomationBaseMode("自动 修整 读取") == "read" && canonicalAutomationToken("修整") == "trim"),
        ("auto_off_zh", canonicalAutomationBaseMode("自动 关") == "off" && canonicalAutomationToken("关") == "off" && canonicalAutomationToken("关闭") == "off"),
        ("auto_en", canonicalAutomationBaseMode("auto trim t/ltch") == "touch/latch" && automationContainsTrim("auto trim t/ltch")),
        ("specs_bilingual_core", specs.first(where: { $0.id == "save" })?.paths.contains(["文件", "保存工程"]) == true
            && specs.first(where: { $0.id == "window_mix" })?.paths.contains(["窗口", "混音"]) == true
            && specs.first(where: { $0.id == "copy" })?.paths.contains(["编辑", "拷贝"]) == true
            && specs.first(where: { $0.id == "duplicate" })?.paths.contains(["编辑", "复制"]) == true
            && specs.first(where: { $0.id == "clip_effects" })?.paths.contains(["查看", "其他显示", "片段特效"]) == true
            && specs.first(where: { $0.id == "track_suspend_groups" })?.paths.isEmpty == true
            && specs.contains(where: { $0.id == "audiosuite_close" })),
        ("menu_prefix_pruning", allowedTopMenus.contains("file")
            && allowedTopMenus.contains("文件")
            && allowedTopMenus.contains("audiosuite")
            && !allowedTopMenus.contains("help")
            && !allowedTopMenus.contains("帮助")
            && allowedBranchPrefixes.contains(["edit", "separate"])
            && allowedBranchPrefixes.contains(["编辑", "分割"])
            && allowedBranchPrefixes.contains(["查看", "其他显示"])
            && allowedBranchPrefixes.contains(["audiosuite", "noise reduction"])
            && !allowedBranchPrefixes.contains(["edit", "copy"])
            && !allowedBranchPrefixes.contains(["file", "open recent"])),
        ("mix_group_label_zh_all", {
            let g = parseMixGroupButtonLabel("Active ! - <全部>")
            return g?["name"] as? String == "<全部>" && g?["symbol"] as? String == "!" && g?["active"] as? Bool == true && g?["allGroup"] as? Bool == true
        }()),
        ("mix_group_label_en_inactive", {
            let g = parseMixGroupButtonLabel("! - <ALL>")
            return g?["name"] as? String == "<ALL>" && g?["active"] as? Bool == false && g?["allGroup"] as? Bool == true
        }()),
        ("mix_group_label_custom_zh", {
            let g = parseMixGroupButtonLabel("已激活。 a - 对白")
            return g?["name"] as? String == "对白" && g?["symbol"] as? String == "a" && g?["active"] as? Bool == true && g?["allGroup"] as? Bool == false
        }()),
        ("mix_group_label_observed_name_button", {
            let g = parseMixGroupButtonLabel("Active a - BGM")
            return g?["name"] as? String == "BGM" && g?["symbol"] as? String == "a" && g?["active"] as? Bool == true
        }()),
        // Selection-indicator buttons in the same rows (observed on Pro Tools 26.11, Chinese UI) are not groups.
        ("mix_group_label_selection_indicator", parseMixGroupButtonLabel("Track selection partially contains group") == nil
            && parseMixGroupButtonLabel("所选项, Track selection matches group contents exactly") == nil
            && parseMixGroupButtonLabel("Active BGM") == nil),
    ]
    let failed = checks.filter { !$0.1 }.map { $0.0 }
    output(["passed": failed.isEmpty, "total": checks.count, "failed": failed])
    return failed.isEmpty ? 0 : 1
}

if CommandLine.arguments.contains("--self-test-l10n") {
    exit(runL10nSelfTest())
}

// 手动申请权限，输出一行结果后退出；服务不会用这个参数启动界面桥。
if CommandLine.arguments.contains("--request-permissions") {
    output(requestPermissions())
    exit(0)
}

private let bridge = Bridge()
while let line = readLine() {
    autoreleasepool {
        guard line.utf8.count <= 16384, let data = line.data(using: .utf8),
              let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            output(["id": null, "ok": false, "error": "invalid_json_request"]); return
        }
        output(bridge.handle(request))
    }
}
