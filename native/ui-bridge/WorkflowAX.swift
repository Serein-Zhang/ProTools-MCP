#if PT_EXPERIMENTAL_WORKFLOWS
import AppKit
import ApplicationServices
import Foundation

private func workflowChildren(_ target: AXUIElement) -> [AXUIElement]? {
    AXUIElementSetMessagingTimeout(target, 0.05)
    var value: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(target, kAXChildrenAttribute as CFString, &value)
    if status == .attributeUnsupported || status == .noValue { return [] }
    guard status == .success else { return nil }
    return value as? [AXUIElement]
}

private final class WorkflowAXHost: WorkflowHost {
    private let bridge: Bridge
    private var nodes: [String: AXUIElement] = [:]
    private var queries: [String: WorkflowQuery] = [:]
    private var ownedDialogs: [AXUIElement] = []
    private var serial = 0
    init(_ bridge: Bridge) { self.bridge = bridge }
    private func register(_ element: AXUIElement, query: WorkflowQuery) -> WorkflowNode {
        serial += 1; let id = String(serial); nodes[id] = element; queries[id] = query
        let description = text(element, kAXValueDescriptionAttribute)
        let unit = description.range(of: "(^|[^A-Za-z])dB([^A-Za-z]|$)", options: [.regularExpression, .caseInsensitive]) != nil ? "db" : nil
        return WorkflowNode(id: id, role: text(element, kAXRoleAttribute), value: attr(element, kAXValueAttribute), unit: unit)
    }
    private func node(_ ref: String?) -> AXUIElement? { ref.flatMap { nodes[$0] } }
    private func contains(_ ancestor: AXUIElement, _ descendant: AXUIElement) -> Bool {
        var current: AXUIElement? = descendant
        for _ in 0..<20 {
            guard let value = current else { return false }
            if CFEqual(value, ancestor) { return true }
            current = element(attr(value, kAXParentAttribute))
        }
        return false
    }
    private func descendants(_ root: AXUIElement, maximum: Int = 1800) -> [AXUIElement] {
        var result: [AXUIElement] = [], queue: [(AXUIElement, Int)] = [(root, 0)], index = 0
        while index < queue.count && index < maximum {
            let (item, depth) = queue[index]; index += 1; result.append(item)
            guard let next = workflowChildren(item) else { return [] }
            if depth >= 10 && !next.isEmpty { return [] }
            if depth < 10 { queue.append(contentsOf: next.map { ($0, depth + 1) }) }
        }
        return index == queue.count ? result : []
    }
    private func unique(_ root: AXUIElement, _ query: WorkflowQuery) throws -> AXUIElement? {
        let all = descendants(root)
        guard !all.isEmpty else { throw WorkflowIssue("unsupported_ui_structure") }
        let found = all.filter { item in
            let role = text(item, kAXRoleAttribute)
            let names = [text(item, kAXTitleAttribute), text(item, kAXDescriptionAttribute), text(item, kAXIdentifierAttribute)]
            return query.roles.contains(role) && query.labels.contains(where: { names.contains($0) }) &&
                (query.uniqueIncludingDisabled || boolean(attr(item, kAXEnabledAttribute)) != false)
        }
        if found.count > 1 { throw WorkflowIssue("target_ambiguous") }
        return found.first
    }
    private func windows(_ app: AXUIElement) -> [AXUIElement]? { attr(app, kAXWindowsAttribute) as? [AXUIElement] }
    // 26.11.2 实机：Pro Tools 的弹出按钮展开后不是按钮的子节点，而是一个没有标题、非模态、
    // 子项全是 AXMenuItem 的独立窗口（子角色还是 AXDialog）。它是菜单，不是需要认领的对话框。
    private func isPopupMenuWindow(_ window: AXUIElement) -> Bool {
        guard text(window, kAXRoleAttribute) == kAXWindowRole, text(window, kAXTitleAttribute).isEmpty,
              boolean(attr(window, kAXModalAttribute)) != true, let items = workflowChildren(window), !items.isEmpty else { return false }
        return items.allSatisfy { text($0, kAXRoleAttribute) == kAXMenuItemRole }
    }
    private func popupMenuWindows(_ app: AXUIElement) -> [AXUIElement] { (windows(app) ?? []).filter(isPopupMenuWindow) }
    private func dialogs(_ app: AXUIElement) -> [AXUIElement]? {
        guard let windows = windows(app) else { return nil }
        var result: [AXUIElement] = []
        for window in windows where !isPopupMenuWindow(window) {
            if boolean(attr(window, kAXModalAttribute)) == true || [kAXSystemDialogSubrole, "AXDialog"].contains(text(window, kAXSubroleAttribute)) { result.append(window) }
            result.append(contentsOf: (attr(window, "AXSheets") as? [AXUIElement]) ?? [])
        }
        return result
    }
    private func liveDialogs(_ app: AXUIElement) -> [AXUIElement]? {
        guard let all = dialogs(app) else { return nil }
        ownedDialogs = ownedDialogs.filter { known in all.contains { CFEqual(known, $0) } }
        return all
    }
    func check(_ request: WorkflowRequest, frontmost: Bool, owned: String?) throws {
        try bridge.workflowCheck(request, requireFrontmost: frontmost)
        guard let app = bridge.workflowApplication(), let all = liveDialogs(app),
              all.allSatisfy({ dialog in ownedDialogs.contains { CFEqual($0, dialog) } }) else { throw WorkflowIssue("context_not_safe") }
        if let focused = element(attr(app, kAXFocusedUIElementAttribute)),
           [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole, "AXSearchField"].contains(text(focused, kAXRoleAttribute)) {
            guard let owner = node(owned), contains(owner, focused) else { throw WorkflowIssue("context_not_safe") }
        } else if element(attr(app, kAXFocusedUIElementAttribute)) == nil, popupMenuWindows(app).count != 1,
                  !bridge.workflowFloatingWindowWithoutTextFocus(app) { throw WorkflowIssue("context_not_safe") }
        try bridge.workflowSelection(request)
    }
    func requireStoppedUnarmed(_ request: WorkflowRequest) throws {
        // 读不到走带控件和走带确实在动分开报码；前者是界面结构问题，后者才是真的不能操作。
        let unavailable = WorkflowIssue("transport_state_unreadable")
        guard let app = bridge.workflowApplication(), let openWindows = windows(app) else { throw unavailable }
        func named(_ item: AXUIElement, _ names: [String]) -> Bool {
            [kAXTitleAttribute, kAXDescriptionAttribute, kAXIdentifierAttribute]
                .contains { names.contains(normalized(text(item, $0))) }
        }
        let standalone = openWindows.filter { ["transport", "走带控制"].contains(normalized(text($0, kAXTitleAttribute))) }
        let surface: AXUIElement
        if standalone.count == 1 {
            surface = standalone[0]
        } else {
            let edits = openWindows.filter { bridge.workflowIsEditWindow($0) }
            guard standalone.isEmpty, edits.count == 1, let direct = workflowChildren(edits[0]) else { throw unavailable }
            func isTransport(_ item: AXUIElement) -> Bool {
                [kAXGroupRole, kAXToolbarRole].contains(text(item, kAXRoleAttribute)) &&
                    named(item, ["transport", "transport controls", "transport view cluster", "走带控制", "走带控制栏"])
            }
            var candidates: [AXUIElement] = []
            for item in direct {
                if isTransport(item) { candidates.append(item) }
                else if text(item, kAXRoleAttribute) == kAXToolbarRole {
                    guard let inner = workflowChildren(item) else { throw unavailable }
                    candidates.append(contentsOf: inner.filter(isTransport))
                }
            }
            guard candidates.count == 1 else { throw WorkflowIssue(candidates.isEmpty ? "transport_surface_not_found" : "transport_surface_ambiguous") }
            surface = candidates[0]
        }
        let buttons = descendants(surface, maximum: 128).filter {
            [kAXButtonRole, kAXRadioButtonRole, kAXCheckBoxRole].contains(text($0, kAXRoleAttribute))
        }
        func control(_ names: [String]) -> AXUIElement? {
            let matches = buttons.filter { named($0, names) }
            guard matches.count == 1 else { return nil }
            var pid: pid_t = 0
            guard AXUIElementGetPid(matches[0], &pid) == .success, pid == request.pid else { return nil }
            return matches[0]
        }
        guard let stop = control(["stop", "停止"]),
              let play = control(["play", "播放"]),
              let record = control(["rec", "record", "record enable", "录音", "启用录音", "录音启用", "录音准备"]),
              !CFEqual(stop, play), !CFEqual(stop, record), !CFEqual(play, record) else { throw WorkflowIssue("transport_controls_not_found") }
        try bridge.workflowSelection(request)
        // Pro Tools 26.11.2 实机：这三个按钮的 AXValue 是字符串而不是布尔值。停止键恒为空串，不携带状态；
        // 播放键停止时是 "loop" 之类的模式词，播放时多一个 "selected"。所以只看播放键和录音键是否点亮。
        guard workflowTransportToggleOn(attr(play, kAXValueAttribute)) == false,
              workflowTransportToggleOn(attr(record, kAXValueAttribute)) == false else { throw WorkflowIssue("stopped_unarmed_transport_required") }
        guard bridge.workflowHasUniqueProcess(request.pid) else { throw WorkflowIssue("target_changed") }
        guard Int64(Date().timeIntervalSince1970 * 1000) < request.deadline else { throw WorkflowIssue("expired_deadline") }
    }
    func activate(_ request: WorkflowRequest) throws -> Bool {
        try bridge.workflowCheck(request, requireFrontmost: false)
        return try bridge.workflowActivate(request) { try requireStoppedUnarmed(request) }
    }
    private func boundWindow(_ app: AXUIElement, request: WorkflowRequest, plugin: Bool) throws -> AXUIElement? {
        guard let windows = windows(app), let selected = (request.evidence["selectedTracks"] as? [WorkflowRecord])?.first,
              let trackName = selected["name"] as? String, let slot = request.arguments["slot"] as? String else { return nil }
        let title = plugin ? request.arguments["plugin_name"] as? String : "Send \(slot)"
        guard let title else { return nil }
        if plugin {
            // 26.11.2 中文界面实测：插件窗口标题是“Plug-in: 插件名”，窗口里“轨道选择器”（Trck）的值是轨道名，
            // “插入位置选择”（Numb）的值是小写槽号，“插件选择器”（Type）的值是插件名（不带格式后缀）。三者都对上才认。
            let lower = slot.lowercased()
            func samePlugin(_ shown: String) -> Bool { shown == title || title.hasPrefix(shown + " (") || shown.hasPrefix(title + " (") }
            let pluginMatches = windows.filter { window in
                let windowTitle = text(window, kAXTitleAttribute)
                guard windowTitle.hasPrefix("Plug-in: ") || windowTitle.hasPrefix("插件: ") || windowTitle == title, let items = workflowChildren(window) else { return false }
                let track = items.filter { text($0, kAXIdentifierAttribute) == "Trck" && text($0, kAXValueAttribute) == trackName }.count == 1
                let slotProof = items.filter { text($0, kAXIdentifierAttribute) == "Numb" && text($0, kAXValueAttribute).lowercased() == lower }.count == 1
                let type = items.filter { text($0, kAXIdentifierAttribute) == "Type" && samePlugin(text($0, kAXValueAttribute)) }.count == 1
                return track && slotProof && type
            }
            if pluginMatches.count > 1 { throw WorkflowIssue("target_ambiguous") }
            if let window = pluginMatches.first { return window }
        }
        if !plugin {
            // 26.11.2 中文界面实测：发送窗口标题是“轨道名: 发送 d”（槽号小写），窗口里“轨道选择”按钮（trck）的值是轨道名，
            // “输出视图选择器”（sctn）的值是“发送 d”。两者都对上才认这个窗口。
            let lower = slot.lowercased()
            let sendMatches = windows.filter { window in
                let windowTitle = text(window, kAXTitleAttribute)
                // 实测发送窗口有时没有标题，此时只凭窗口里的轨道与槽位两个值认。
                guard ["\(trackName): 发送 \(lower)", "\(trackName): Send \(lower)", ""].contains(windowTitle), let items = workflowChildren(window) else { return false }
                let track = items.filter { text($0, kAXIdentifierAttribute) == "trck" && text($0, kAXValueAttribute) == trackName }.count == 1
                let section = items.filter { text($0, kAXIdentifierAttribute) == "sctn" && ["发送 \(lower)", "Send \(lower)"].contains(text($0, kAXValueAttribute)) }.count == 1
                return track && section
            }
            if sendMatches.count > 1 { throw WorkflowIssue("target_ambiguous") }
            if let window = sendMatches.first { return window }
        }
        let matches = try windows.filter { window in
            let windowTitle = text(window, kAXTitleAttribute)
            guard windowTitle == title || (!plugin && windowTitle == "发送 \(slot)") else { return false }
            let list = descendants(window)
            if list.isEmpty { throw WorkflowIssue("unsupported_ui_structure") }
            let labels = list.map { text($0, kAXTitleAttribute) }
            let trackProof = labels.filter { ["Track: \(trackName)", "轨道：\(trackName)"].contains($0) }.count == 1
            let slotProof = labels.filter { plugin ? ["Insert: \(slot)", "插入：\(slot)"].contains($0) : ["Send: \(slot)", "发送：\(slot)"].contains($0) }.count == 1
            return trackProof && slotProof
        }
        if matches.count > 1 { throw WorkflowIssue("target_ambiguous") }
        return matches.first
    }
    func find(_ request: WorkflowRequest, _ query: WorkflowQuery) throws -> WorkflowNode? {
        guard let app = bridge.workflowApplication() else { throw WorkflowIssue("target_changed") }
        if query.scope == "new_dialog" {
            try bridge.workflowCheck(request, requireFrontmost: true)
            guard let all = liveDialogs(app) else { throw WorkflowIssue("context_not_safe") }
            let candidates = all.filter { query.labels.contains(text($0, kAXTitleAttribute)) }
            guard candidates.count == 1, all.allSatisfy({ dialog in CFEqual(dialog, candidates[0]) || ownedDialogs.contains { CFEqual($0, dialog) } }) else { return nil }
            if !ownedDialogs.contains(where: { CFEqual($0, candidates[0]) }) { ownedDialogs.append(candidates[0]) }
            return register(candidates[0], query: query)
        }
        var target: AXUIElement?
        switch query.scope {
        case "menu": target = bridge.workflowMenu(query.labels.first ?? "")
        case "track", "track_popup":
            if let header = bridge.workflowSelectedHeader(request) { target = try unique(header, query) }
        case "plugin_menu_item":
            // 26.11.2 中文界面实测：插入菜单是“插件” ▸ 类别（EQ、Dynamics…）▸ 插件名，插件名带格式后缀，如“EQ3 7-Band (单声道)”。
            // 子菜单要用 AXShowMenu 展开（AXPress 会把整个菜单收起）。逐个类别展开查找，完全同名优先，否则要求“名字 (”前缀唯一。
            guard let name = query.labels.first else { break }
            let menus = popupMenuWindows(app)
            let plugRoots = menus.flatMap { (workflowChildren($0) ?? []).filter { ["插件", "Plug-In", "plug-in", "Plug-in"].contains(text($0, kAXTitleAttribute)) } }
            guard plugRoots.count == 1 else { break }
            _ = AXUIElementPerformAction(plugRoots[0], kAXShowMenuAction as CFString)
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.3))
            let categories = (workflowChildren(plugRoots[0]) ?? []).flatMap { workflowChildren($0) ?? [] }
                .filter { text($0, kAXRoleAttribute) == kAXMenuItemRole && !text($0, kAXTitleAttribute).isEmpty }
            for category in categories {
                guard Int64(Date().timeIntervalSince1970 * 1000) < request.deadline - 1500 else { break }
                _ = AXUIElementPerformAction(category, kAXShowMenuAction as CFString)
                RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.2))
                let items = descendants(category).filter { text($0, kAXRoleAttribute) == kAXMenuItemRole && boolean(attr($0, kAXEnabledAttribute)) != false && !CFEqual($0, category) }
                let titles = items.map { text($0, kAXTitleAttribute).trimmingCharacters(in: .whitespaces) }
                let exact = items.indices.filter { titles[$0] == name }
                let prefixed = items.indices.filter { titles[$0].hasPrefix(name + " (") }
                if exact.count == 1 { target = items[exact[0]]; break }
                if exact.count > 1 || (exact.isEmpty && prefixed.count > 1) { throw WorkflowIssue("target_ambiguous") }
                if prefixed.count == 1 { target = items[prefixed[0]]; break }
            }
        case "destination_item":
            // 发送/输出菜单里的目标项带格式后缀，如“FX_VERB (立体声)”“Bridge_LTC (单声道) -> Bridge_LTC”，子路径前有缩进。
            // 名字完全相同，或以“名字 (”开头才算命中；多于一项则拒绝。
            var roots: [AXUIElement] = []
            if let root = node(query.parent) { roots.append(root) }
            if let app = bridge.workflowApplication() { roots.append(contentsOf: popupMenuWindows(app)) }
            if let name = query.labels.first {
                var hits: [AXUIElement] = []
                for root in roots {
                    for item in descendants(root) where text(item, kAXRoleAttribute) == kAXMenuItemRole && boolean(attr(item, kAXEnabledAttribute)) != false {
                        let title = text(item, kAXTitleAttribute).trimmingCharacters(in: .whitespaces)
                        if (title == name || title.hasPrefix(name + " (")) && !hits.contains(where: { CFEqual($0, item) }) { hits.append(item) }
                    }
                    if !hits.isEmpty { break }
                }
                let exact = hits.filter { text($0, kAXTitleAttribute).trimmingCharacters(in: .whitespaces) == name }
                if exact.count == 1 { target = exact[0] }
                else {
                    if hits.count > 1 { throw WorkflowIssue("target_ambiguous") }
                    target = hits.first
                }
            }
        case "track_row": target = bridge.workflowTrackRow(request, name: query.labels.first ?? "")
        case "track_menu_opener":
            // 轨道列表里这条轨道的名称按钮；对它做 AXShowMenu 就是轨道的右键菜单，不依赖这一行是否滚在可见区域。
            if let row = bridge.workflowTrackRow(request, name: query.labels.first ?? "") { target = bridge.workflowTrackRowButton(row) }
        case "folder_menu_item":
            // “移动...”子菜单里按文件夹名列出所有文件夹，嵌套的文件夹前面带“ -”“ --”这样的层级前缀。
            if let root = node(query.parent), let name = query.labels.first {
                let all = descendants(root)
                guard !all.isEmpty else { throw WorkflowIssue("unsupported_ui_structure") }
                let hits = all.filter { item in
                    guard text(item, kAXRoleAttribute) == kAXMenuItemRole, boolean(attr(item, kAXEnabledAttribute)) != false else { return false }
                    let title = text(item, kAXTitleAttribute)
                    if title == name { return true }
                    guard title.hasPrefix(" -") else { return false }
                    return String(title.dropFirst().drop(while: { $0 == "-" })) == name
                }
                if hits.count > 1 { throw WorkflowIssue("target_ambiguous") }
                target = hits.first
            }
        case "clip": target = bridge.workflowSelectedClip(request)
        case "child", "dialog", "popup", "popup_leaf", "popup_submenu":
            if let root = node(query.parent) {
                target = try unique(root, query)
                if target == nil, query.scope == "popup" || query.scope == "popup_leaf" || query.scope == "popup_submenu" {
                    let menus = popupMenuWindows(app)
                    if menus.count == 1 { target = try unique(menus[0], query) }
                }
                if query.scope == "popup_leaf", let candidate = target {
                    let descendants = descendants(candidate)
                    if descendants.isEmpty || descendants.contains(where: { text($0, kAXRoleAttribute) == kAXMenuItemRole && !CFEqual($0, candidate) }) { target = nil }
                }
            }
        case "plugin_window": target = try boundWindow(app, request: request, plugin: true)
        case "send_level":
            if let window = try boundWindow(app, request: request, plugin: false) { target = try unique(window, query) }
        default: target = nil
        }
        guard let target else { return nil }
        var owner: pid_t = 0
        guard AXUIElementGetPid(target, &owner) == .success, owner == request.pid else { throw WorkflowIssue("target_changed") }
        return register(target, query: query)
    }
    private func current(_ request: WorkflowRequest, _ item: WorkflowNode) throws -> AXUIElement {
        guard let original = node(item.id), let query = queries[item.id] else { throw WorkflowIssue("target_changed") }
        if let parentId = query.parent, let parent = node(parentId), let parentQuery = queries[parentId] {
            let parentNode = WorkflowNode(id: parentId, role: text(parent, kAXRoleAttribute), value: nil, unit: nil)
            _ = try current(request, parentNode)
            guard parentQuery.scope != "new_dialog" || ownedDialogs.contains(where: { CFEqual($0, parent) }) else { throw WorkflowIssue("context_not_safe") }
        }
        guard let fresh = try find(request, query), let target = node(fresh.id), CFEqual(original, target),
              text(target, kAXRoleAttribute) == item.role else { throw WorkflowIssue("target_changed") }
        return target
    }
    private func tableSnapshot(_ target: AXUIElement, labels: [String]) -> [WorkflowRecord]? {
        guard let rowCount = attr(target, "AXRowCount") as? NSNumber, CFGetTypeID(rowCount) != CFBooleanGetTypeID(),
              rowCount.doubleValue.isFinite, rowCount.doubleValue.rounded() == rowCount.doubleValue, rowCount.doubleValue >= 0, rowCount.doubleValue <= 4096,
              let rows = attr(target, "AXRows") as? [AXUIElement], rows.count == rowCount.intValue else { return nil }
        let output = labels.contains("Output Paths") || labels.contains("输出路径")
        let objects = labels.contains("Renderer Objects") || labels.contains("渲染器对象")
        let channels = labels.contains("Renderer Channels") || labels.contains("渲染器声道")
        guard output || objects || channels else { return nil }
        var result: [WorkflowRecord] = []
        for row in rows {
            let all = descendants(row)
            guard !all.isEmpty else { return nil }
            func field(_ names: [String]) -> Any? {
                let hits = all.filter { names.contains(text($0, kAXTitleAttribute)) }
                guard hits.count == 1 else { return nil }
                return attr(hits[0], kAXValueAttribute)
            }
            func integer(_ value: Any?) -> Int? {
                if let value = value as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(), value.doubleValue.rounded() == value.doubleValue { return value.intValue }
                if let value = value as? String, value.range(of: "^[0-9]+$", options: .regularExpression) != nil { return Int(value) }
                return nil
            }
            if output {
                guard let name = field(["Name", "名称"]) as? String, let format = field(["Format", "格式"]) as? String,
                      let raw = field(["Channels", "声道"]) else { return nil }
                let values: [Int]
                if let numbers = raw as? [NSNumber] { values = numbers.compactMap { integer($0) }; if values.count != numbers.count { return nil } }
                else if let text = raw as? String, text.range(of: "^[0-9]+(,[0-9]+)*$", options: .regularExpression) != nil {
                    values = text.split(separator: ",").compactMap { Int($0) }
                } else { return nil }
                guard !values.isEmpty else { return nil }
                result.append(["name": name, "format": format == "单声道" ? "Mono" : format, "channels": values])
            } else if objects {
                guard let name = field(["Name", "名称"]) as? String, let rendererID = integer(field(["Renderer ID", "渲染器 ID"])),
                      let mapped = boolean(field(["Map to Output", "映射到输出"])), let outputName = field(["Output", "输出"]) as? String else { return nil }
                var entry: WorkflowRecord = ["name": name, "renderer_id": rendererID, "mapped": mapped, "output_name": outputName]
                if let group = field(["Group", "组"]) as? String { entry["group"] = group }
                result.append(entry)
            } else {
                guard let rendererID = integer(field(["Renderer ID", "渲染器 ID"])), let kind = field(["Type", "类型"]) as? String,
                      let available = boolean(field(["Available", "可用"])) else { return nil }
                var entry: WorkflowRecord = ["renderer_id": rendererID, "kind": kind, "available": available]
                if let name = field(["Object", "对象"]) as? String { entry["object_name"] = name }
                result.append(entry)
            }
        }
        return result
    }
    func readRegistered(_ request: WorkflowRequest, _ item: WorkflowNode) throws -> Any? {
        var target = node(item.id)
        if target.map({ text($0, kAXRoleAttribute) != item.role }) ?? true {
            // 26.11.2 实机：新建轨道后 Pro Tools 重建轨道头，原来登记的元素失效。按源轨名找回它的轨道头（LHdr，
            // 其中 name 元素的值等于轨道名），再按原来的条件找同一个控件；找不到或不唯一都算目标变了。
            guard let query = queries[item.id], query.scope == "track" || query.scope == "track_popup",
                  let name = (request.evidence["selectedTracks"] as? [WorkflowRecord])?.first?["name"] as? String else { throw WorkflowIssue("target_changed") }
            // 建轨期间 Pro Tools 暂时不应答，窗口列表、轨道头读不到时返回 nil，由调用方限时重读。
            guard let app = bridge.workflowApplication(), let all = windows(app) else { return nil }
            let edits = all.filter { bridge.workflowIsEditWindow($0) }
            guard edits.count == 1, let kids = workflowChildren(edits[0]) else { return nil }
            let headers = kids.filter { header in
                text(header, kAXIdentifierAttribute) == "LHdr" &&
                    (workflowChildren(header) ?? []).contains { text($0, kAXIdentifierAttribute) == "name" && text($0, kAXValueAttribute) == name }
            }
            if headers.isEmpty { return nil }
            guard headers.count == 1 else { throw WorkflowIssue("target_ambiguous") }
            guard let found = try? unique(headers[0], query), text(found, kAXRoleAttribute) == item.role else { return nil }
            target = found
        }
        guard let target else { return nil }
        var owner: pid_t = 0
        guard AXUIElementGetPid(target, &owner) == .success, owner == request.pid else { throw WorkflowIssue("target_changed") }
        return attr(target, kAXValueAttribute)
    }
    func read(_ request: WorkflowRequest, _ item: WorkflowNode) throws -> Any? {
        let target = try current(request, item)
        if item.role == kAXMenuItemRole {
            guard let mark = attr(target, "AXMenuItemMarkChar") as? String else { return nil }
            return !mark.isEmpty
        }
        let raw = attr(target, kAXValueAttribute)
        if [kAXTableRole, kAXListRole].contains(item.role), let query = queries[item.id],
           query.labels.contains(where: { ["Output Paths", "输出路径", "Renderer Objects", "渲染器对象", "Renderer Channels", "渲染器声道"].contains($0) }) {
            return tableSnapshot(target, labels: query.labels)
        }
        let isToggle = item.role == kAXCheckBoxRole || (item.role == kAXButtonRole &&
            (queries[item.id]?.labels.contains("Bus/Object") == true || queries[item.id]?.labels.contains("总线/对象切换") == true))
        if isToggle { return boolean(raw) }
        return raw
    }
    func preparePress(_ request: WorkflowRequest, _ item: WorkflowNode) throws -> () throws -> Void {
        let target = try current(request, item)
        guard boolean(attr(target, kAXEnabledAttribute)) == true, bridge.workflowPressAvailable(target) else { throw WorkflowIssue("unsupported_ui_structure") }
        // 26.11.2 实机：按弹出按钮、按弹出菜单里的项时，Pro Tools 进入菜单跟踪，AXPress 会以 cannotComplete 返回，
        // 但菜单确实展开、选项确实生效。这两种目标容忍这个返回值，结果由调用方随后的定位和读回来确认。
        let scope = queries[item.id]?.scope ?? ""
        let showsMenu = scope == "track_menu_opener" || scope == "popup_submenu"
        // 26.11.2 实机：发送分配按钮是 AXButton，按下后菜单确实展开，但 AXPress 同样以 cannotComplete 返回。
        let menuTracking = showsMenu || item.role == kAXPopUpButtonRole || scope == "track_popup" ||
            (item.role == kAXMenuItemRole && (scope == "popup" || scope == "popup_leaf" || scope == "folder_menu_item" || scope == "destination_item" || scope == "plugin_menu_item"))
        return {
            // 26.11.2 实机：按下会弹出模态对话框的菜单项（如发送菜单的“新轨道...”）时，Pro Tools 在处理这次按下的过程中
            // 同步进入对话框的模态循环，这次调用要等对话框关掉才返回；默认约 6 秒超时期间界面桥完全卡住。
            // 菜单项只等 1 秒：超时（cannotComplete）按“已按下”处理，随后照常等待并认领对话框。
            // 弹出按钮在菜单打开期间同样挂着不返回，也只等 1 秒。
            if menuTracking && (item.role == kAXMenuItemRole || scope == "track_popup") { AXUIElementSetMessagingTimeout(target, 1.0) }
            let status = AXUIElementPerformAction(target, (showsMenu ? kAXShowMenuAction : kAXPressAction) as CFString)
            guard status == .success || (menuTracking && status == .cannotComplete) else { throw WorkflowIssue("outcome_unknown", uncertain: true) }
        }
    }
    func prepareSet(_ request: WorkflowRequest, _ item: WorkflowNode, _ value: Any) throws -> () throws -> Void {
        let target = try current(request, item)
        guard boolean(attr(target, kAXEnabledAttribute)) == true else { throw WorkflowIssue("unsupported_ui_structure") }
        var settable = DarwinBoolean(false)
        guard AXUIElementIsAttributeSettable(target, kAXValueAttribute as CFString, &settable) == .success else { throw WorkflowIssue("unsupported_ui_structure") }
        // 26.11.2 实机：发送窗口的电平滑块不可写 AXValue（写了返回成功但不生效），只支持 AXIncrement/AXDecrement，
        // 步长随位置变化（低电平段约 5 dB，-40 到 -13 dB 段 0.5 dB）。这里逐步逼近：每步读回，越过目标时退回更近的一格，
        // 读数不再变化或到期就停。是否正好等于目标由调用方读回核对，不在这里假装成功。
        if !settable.boolValue, item.role == kAXSliderRole, let goal = (value as? NSNumber)?.doubleValue, goal.isFinite {
            var names: CFArray?
            guard AXUIElementCopyActionNames(target, &names) == .success,
                  Set(names as? [String] ?? []).isSuperset(of: [kAXIncrementAction, kAXDecrementAction]),
                  let start = (attr(target, kAXValueAttribute) as? NSNumber)?.doubleValue else { throw WorkflowIssue("unsupported_ui_structure") }
            let deadline = request.deadline
            return {
                func current() throws -> Double {
                    guard let number = attr(target, kAXValueAttribute) as? NSNumber else { throw WorkflowIssue("outcome_unknown", uncertain: true) }
                    return number.doubleValue
                }
                func step(_ action: String) throws -> Double {
                    // 26.11.2 实测：动作后读数不到 1 ms 就更新；动作前先记下读数，变了就立即返回，最多等 0.3 秒。
                    let before = try current()
                    guard AXUIElementPerformAction(target, action as CFString) == .success else { throw WorkflowIssue("outcome_unknown", uncertain: true) }
                    let until = Date().addingTimeInterval(0.3)
                    while try current() == before && Date() < until { usleep(2000) }
                    return try current()
                }
                var now = start
                for _ in 0..<600 where now != goal {
                    guard Int64(Date().timeIntervalSince1970 * 1000) < deadline else { throw WorkflowIssue("expired_deadline", uncertain: true) }
                    let up = now < goal
                    let next = try step(up ? kAXIncrementAction : kAXDecrementAction)
                    if next == now { break }
                    if up ? next > goal : next < goal {
                        if abs(next - goal) > abs(now - goal) { _ = try step(up ? kAXDecrementAction : kAXIncrementAction) }
                        break
                    }
                    now = next
                }
            }
        }
        // 26.11.2 实机：Pro Tools 对话框里的文本框不允许直接写 AXValue。只有当这个文本框本身持有键盘焦点时，
        // 才只向 Pro Tools 进程发“全选 + 逐字输入”，并等到读回的内容与目标一致；否则照旧拒绝。
        if !settable.boolValue, item.role == kAXTextFieldRole, let string = value as? String {
            guard attr(target, kAXValueAttribute) is String, boolean(attr(target, kAXFocusedAttribute)) == true,
                  !string.isEmpty, string.count <= 128, !string.contains(where: { $0.isNewline }) else { throw WorkflowIssue("unsupported_ui_structure") }
            let pid = request.pid, deadline = request.deadline
            return {
                func post(_ code: CGKeyCode, flags: CGEventFlags = [], text: [UniChar]? = nil) throws {
                    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
                          let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { throw WorkflowIssue("unsupported_ui_structure") }
                    down.flags = flags; up.flags = flags
                    if let text { down.keyboardSetUnicodeString(stringLength: text.count, unicodeString: text); up.keyboardSetUnicodeString(stringLength: text.count, unicodeString: text) }
                    down.postToPid(pid); up.postToPid(pid)
                }
                guard boolean(attr(target, kAXFocusedAttribute)) == true else { throw WorkflowIssue("context_not_safe") }
                try post(0, flags: .maskCommand)
                for character in string { try post(0, text: Array(String(character).utf16)) }
                let until = min(Double(deadline) / 1000, Date().timeIntervalSince1970 + 1.5)
                while attr(target, kAXValueAttribute) as? String != string && Date().timeIntervalSince1970 < until {
                    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.03))
                }
                guard attr(target, kAXValueAttribute) as? String == string else { throw WorkflowIssue("outcome_unknown", uncertain: true) }
            }
        }
        guard settable.boolValue, let before = attr(target, kAXValueAttribute) else { throw WorkflowIssue("unsupported_ui_structure") }
        var actualValue = value
        if item.role == kAXCheckBoxRole, let old = before as? NSNumber, let desired = value as? NSNumber,
           CFGetTypeID(desired) == CFBooleanGetTypeID(), (old.doubleValue == 0 || old.doubleValue == 1) {
            if CFGetTypeID(old) != CFBooleanGetTypeID() { actualValue = NSNumber(value: desired.boolValue ? 1 : 0) }
        } else if let a = before as? NSNumber, let b = value as? NSNumber {
            guard (CFGetTypeID(a) == CFBooleanGetTypeID()) == (CFGetTypeID(b) == CFBooleanGetTypeID()) else { throw WorkflowIssue("unsupported_ui_structure") }
        } else if !(before is String && value is String) { throw WorkflowIssue("unsupported_ui_structure") }
        let preparedValue = actualValue as CFTypeRef
        return {
            guard AXUIElementSetAttributeValue(target, kAXValueAttribute as CFString, preparedValue) == .success else { throw WorkflowIssue("outcome_unknown", uncertain: true) }
        }
    }
    func dismissMenus(_ request: WorkflowRequest) {
        // 只在确实有展开的弹出菜单、且没有任何对话框时，向 Pro Tools 进程发一次 Esc 把菜单收起。
        // 有对话框时绝不发：在 I/O 设置里 Esc 等于取消，会丢掉里面的全部改动。
        guard let app = bridge.workflowApplication(), !popupMenuWindows(app).isEmpty, dialogs(app)?.isEmpty == true,
              let down = CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: false) else { return }
        down.postToPid(request.pid); up.postToPid(request.pid)
    }
    func prepareDrag(_ request: WorkflowRequest, _ source: WorkflowNode, _ destination: WorkflowNode, _ position: String) throws -> () throws -> Void {
        let from = try current(request, source), to = try current(request, destination)
        return try bridge.workflowPrepareDrag(request, source: from, destination: to, position: position)
    }
    func checkPoint(_ request: WorkflowRequest, _ clip: WorkflowNode, _ point: WorkflowNode, _ sample: String) throws {
        let clipElement = try current(request, clip), pointElement = try current(request, point)
        try bridge.workflowPointCheck(request, clip: clipElement, point: pointElement, sample: sample)
    }
}

extension Bridge {
    fileprivate func workflowApplication() -> AXUIElement? { application }
    fileprivate func workflowPressAvailable(_ target: AXUIElement) -> Bool { pressAvailable(target) }
    fileprivate func workflowIsEditWindow(_ target: AXUIElement) -> Bool { isEditWindow(text(target, kAXTitleAttribute)) }
    fileprivate func workflowFloatingWindowWithoutTextFocus(_ app: AXUIElement) -> Bool { floatingWindowWithoutTextFocus(app) }
    fileprivate func workflowCheck(_ request: WorkflowRequest, requireFrontmost: Bool) throws {
        guard Int64(Date().timeIntervalSince1970 * 1000) < request.deadline else { throw WorkflowIssue("expired_deadline") }
        guard AXIsProcessTrusted() else { throw WorkflowIssue("accessibility_permission_required") }
        guard let app = running(), app.processIdentifier == request.pid else { throw WorkflowIssue("target_changed") }
        let ax = updateApplication(app)
        // 26.11.2 实机：模态对话框（如“移动到新文件夹”）打开期间 Pro Tools 会禁用“关闭工程”菜单项，
        // 这不代表工程关了。此时改按编辑/混音窗口的文档与窗口编号核对身份；没有这些窗口时仍然得不到令牌。
        // 26.11.2 实机：模态对话框（如“移动到新文件夹”）打开期间 Pro Tools 会禁用“关闭工程”菜单项，这不代表工程关了，
        // 此时改按编辑/混音窗口的文档与窗口编号核对身份。另有几段时间身份暂时判断不了：菜单收起到对话框出现之间；
        // 按下“新轨道...”等菜单项后 Pro Tools 同步进入对话框模态循环的头几秒（窗口列表、菜单栏都读不到）；
        // 新建轨道后菜单重建、缓存的菜单项失效。最多等 3 秒、每次重新查找菜单项并重算，算得出令牌才继续。
        var open = fastSessionOpen(ax)
        if open != true, modal(ax) == true { open = true }
        var token = sessionToken(ax, session: open)
        let until = Date().addingTimeInterval(3.0)
        while token == nil && Date() < until {
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
            open = fastSessionOpen(ax, fresh: true)
            if open != true, modal(ax) == true { open = true }
            token = sessionToken(ax, session: open)
        }
        // 令牌算不出来（工程是否打开判断不了）与令牌不同（真的换了工程）分开报，便于实机排查。
        guard let current = token else {
            let wins = attr(ax, kAXWindowsAttribute) as? [AXUIElement]
            let diag = "windows=\(wins.map { String($0.count) } ?? "nil"),bar=\(element(attr(ax, kAXMenuBarAttribute)) != nil),modal=\(modal(ax).map { String($0) } ?? "nil")"
            throw WorkflowIssue((open == true ? "session_token_unavailable" : open == false ? "session_reports_closed" : "session_open_state_unknown") + ":" + diag)
        }
        guard current == request.token else { throw WorkflowIssue("session_changed") }
        if requireFrontmost && !frontmost(app) { throw WorkflowIssue("context_not_safe") }
    }
    fileprivate func workflowActivate(_ request: WorkflowRequest, checkTransport: () throws -> Void) throws -> Bool {
        guard let app = running(), app.processIdentifier == request.pid else { throw WorkflowIssue("target_changed") }
        if frontmost(app) { return false }
        if app.isHidden {
            try checkTransport()
            guard app.unhide() || !app.isHidden else { throw WorkflowIssue("context_not_safe", uncertain: true) }
        }
        try checkTransport()
        guard app.activate(options: [.activateAllWindows, .activateIgnoringOtherApps]) else { throw WorkflowIssue("context_not_safe", uncertain: true) }
        let until = min(Double(request.deadline), now() + 700)
        while !frontmost(app) && now() < until { RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.02)) }
        guard frontmost(app) else { throw WorkflowIssue("context_not_safe", uncertain: true) }
        // 26.11.2 实机：切到前台后 Pro Tools 会重绘编辑窗口（有视频轨时更久），几秒内窗口列表和菜单栏都读不到，
        // 紧接着的身份检查就会误判。等它重新应答辅助功能请求再继续，到期仍不应答才报出。
        let ax = updateApplication(app)
        let readyBy = Double(request.deadline) - 1500
        while now() < readyBy && (attr(ax, kAXWindowsAttribute) as? [AXUIElement] == nil || element(attr(ax, kAXMenuBarAttribute)) == nil) {
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
        }
        guard attr(ax, kAXWindowsAttribute) as? [AXUIElement] != nil else { throw WorkflowIssue("host_not_responding", uncertain: true) }
        return true
    }
    fileprivate func workflowHasUniqueProcess(_ pid: pid_t) -> Bool { running()?.processIdentifier == pid }
    fileprivate func workflowSelectedRows(_ windows: [AXUIElement]?) -> [AXUIElement]? {
        guard let windows else { return nil }
        let edits = windows.filter { isEditWindow(text($0, kAXTitleAttribute)) }
        guard edits.count == 1, let nodes = workflowChildren(edits[0]) else { return nil }
        let tables = nodes.filter { text($0, kAXIdentifierAttribute) == "ShHd" && text($0, kAXRoleAttribute) == kAXTableRole }
        guard tables.count == 1 else { return nil }
        if let selected = attr(tables[0], kAXSelectedRowsAttribute) as? [AXUIElement] { return selected }
        guard let rows = workflowChildren(tables[0]) else { return nil }
        var selected: [AXUIElement] = []
        for row in rows where text(row, kAXRoleAttribute) == kAXRowRole {
            guard let isSelected = boolean(attr(row, kAXSelectedAttribute)) else { return nil }
            if isSelected { selected.append(row) }
        }
        return selected
    }
    fileprivate func workflowMultiSelectionToken(_ rows: [AXUIElement]?, session: String?) -> String? {
        guard let session, session != "no-session", let rows, (2...16).contains(rows.count),
              rows.indices.allSatisfy({ index in
                  text(rows[index], kAXRoleAttribute) == kAXRowRole &&
                      !rows[..<index].contains { CFEqual($0, rows[index]) }
              }) else {
            workflowPreviousRows.removeAll()
            return nil
        }
        if rows.count != workflowPreviousRows.count || !rows.allSatisfy({ row in workflowPreviousRows.contains { CFEqual(row, $0) } }) {
            workflowPreviousRows = rows
            workflowSelectionGeneration += 1
        }
        let digest = SHA256.hash(data: Data("\(sessionSalt):\(session):selected-rows:\(workflowSelectionGeneration)".utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }
    fileprivate func workflowSelectedHeader(_ request: WorkflowRequest) -> AXUIElement? {
        guard let ax = application, let selected = selectedTrack(ax, token: request.token),
              let expected = (request.evidence["selectedTracks"] as? [WorkflowRecord])?.first?["name"] as? String,
              selected.name == expected, selected.token == request.evidence["expectedSelectedTrackToken"] as? String else { return nil }
        if request.workflow == "clip_gain" {
            guard editCounterToken(ax, sessionToken: request.token, track: selected) == request.evidence["expectedEditCounterToken"] as? String else { return nil }
        }
        return selected.header
    }
    private func workflowTrackLabel(_ row: AXUIElement) -> String? {
        guard text(row, kAXRoleAttribute) == kAXRowRole else { return nil }
        let cells = children(row).filter { text($0, kAXIdentifierAttribute).contains(":CELL:1:") }
        guard cells.count == 1 else { return nil }
        let buttons = children(cells[0]).filter { text($0, kAXRoleAttribute) == kAXButtonRole }
        guard buttons.count == 1 else { return nil }
        let label = withoutTrackStatePrefix(self.label(buttons[0]))
        return label.isEmpty ? nil : label
    }
    private func workflowTrackLabelMatches(_ label: String, name: String) -> Bool {
        label == name || [" - Audio Track", " - Aux Track", " - Aux Input Track", " - Routing Folder Track", " - Basic Folder Track", " - Instrument Track", " - MIDI Track", " - 音频 轨道", " - 辅助 轨道", " - 基本文件夹 轨道", " - 路由文件夹 轨道", " - 主控 轨道", " - 视频 轨道", " - 乐器 轨道", " - MIDI 轨道", " - 音频轨", " - 辅助轨", " - 辅助输入", " - 路由文件夹", " - 基本文件夹", " - 乐器轨", " - MIDI轨"].contains { label == name + $0 }
    }
    fileprivate func workflowTrackRowButton(_ row: AXUIElement) -> AXUIElement? {
        let cells = children(row).filter { text($0, kAXIdentifierAttribute).contains(":CELL:1:") }
        guard cells.count == 1 else { return nil }
        let buttons = children(cells[0]).filter { text($0, kAXRoleAttribute) == kAXButtonRole }
        return buttons.count == 1 ? buttons[0] : nil
    }
    fileprivate func workflowTrackRow(_ request: WorkflowRequest, name: String) -> AXUIElement? {
        guard let ax = application, let windows = attr(ax, kAXWindowsAttribute) as? [AXUIElement] else { return nil }
        let edit = windows.filter { isEditWindow(text($0, kAXTitleAttribute)) }
        guard edit.count == 1 else { return nil }
        let tables = children(edit[0]).filter { text($0, kAXIdentifierAttribute) == "ShHd" && text($0, kAXRoleAttribute) == kAXTableRole }
        guard tables.count == 1 else { return nil }
        let rows = children(tables[0]).filter { row in
            guard let label = workflowTrackLabel(row) else { return false }
            return workflowTrackLabelMatches(label, name: name)
        }
        return rows.count == 1 ? rows[0] : nil
    }
    fileprivate func workflowSelection(_ request: WorkflowRequest) throws {
        let changed = WorkflowIssue("selection_changed")
        guard let ax = application, let expected = request.evidence["selectedTracks"] as? [WorkflowRecord],
              let token = request.evidence["expectedSelectedTrackToken"] as? String else { throw changed }
        if expected.count == 1 {
            guard workflowSelectedHeader(request) != nil else { throw changed }
            return
        }
        let rows = workflowSelectedRows(attr(ax, kAXWindowsAttribute) as? [AXUIElement])
        guard let rows, rows.count == expected.count,
              workflowMultiSelectionToken(rows, session: request.token) == token else { throw changed }
        let labels = rows.compactMap(workflowTrackLabel)
        guard labels.count == expected.count else { throw changed }
        var used = Set<Int>()
        for item in expected {
            guard let name = item["name"] as? String else { throw changed }
            let matches = labels.indices.filter { workflowTrackLabelMatches(labels[$0], name: name) }
            guard matches.count == 1, used.insert(matches[0]).inserted else { throw changed }
        }
    }
    fileprivate func workflowMenu(_ key: String) -> AXUIElement? {
        guard let ax = application else { return nil }
        let paths: [[String]]
        switch key {
        case "clip_gain_line": paths = [["View", "Clip", "Clip Gain Line"], ["查看", "片段", "片段增益线"]]
        case "clip_gain_info": paths = [["View", "Clip", "Clip Gain Info"], ["查看", "片段", "片段增益信息"]]
        case "clip_gain_bypass": paths = [["Clip", "Clip Gain", "Bypass"], ["片段", "片段增益", "旁通"], ["片段", "片段增益", "忽略"]]
        case "clip_gain_clear_envelope": paths = [["Clip", "Clip Gain", "Clear Clip Gain Envelope"], ["片段", "片段增益", "清除片段增益包络"]]
        case "move_to_new_folder": paths = [["Track", "Move to New Folder..."], ["轨道", "移动至新文件夹..."], ["轨道", "移动到新文件夹..."]]
        case "setup_io": paths = [["Setup", "I/O..."], ["设置", "I/O..."]]
        default: return nil
        }
        guard let target = directTarget(ax, paths: paths), enabled(target), pressAvailable(target.element) else { return nil }
        return target.element
    }
    fileprivate func workflowSelectedClip(_ request: WorkflowRequest) -> AXUIElement? {
        guard let ax = application, workflowSelectedHeader(request) != nil,
              let windows = attr(ax, kAXWindowsAttribute) as? [AXUIElement],
              let expected = request.arguments["expected_clip"] as? WorkflowRecord,
              let track = (request.evidence["selectedTracks"] as? [WorkflowRecord])?.first?["name"] as? String else { return nil }
        let edit = windows.filter { isEditWindow(text($0, kAXTitleAttribute)) }
        guard edit.count == 1 else { return nil }
        var queue: [(AXUIElement, Int)] = [(edit[0], 0)], index = 0, matches: [AXUIElement] = []
        while index < queue.count && index < 2500 {
            let (candidate, depth) = queue[index]; index += 1
            if ["AXGroup", "AXRow"].contains(text(candidate, kAXRoleAttribute)), boolean(attr(candidate, kAXSelectedAttribute)) == true,
               text(candidate, kAXTitleAttribute) == expected["name"] as? String {
                let items = children(candidate)
                func field(_ labels: [String], _ value: String) -> Bool {
                    let found = items.filter { labels.contains(text($0, kAXTitleAttribute)) && text($0, kAXValueAttribute) == value }
                    return found.count == 1
                }
                if field(["Track", "轨道"], track), field(["Start Sample", "起始采样"], expected["start_sample"] as? String ?? ""),
                   field(["End Sample", "结束采样"], expected["end_sample"] as? String ?? "") { matches.append(candidate) }
            }
            guard let next = workflowChildren(candidate) else { return nil }
            if depth >= 10 && !next.isEmpty { return nil }
            if depth < 10 { queue.append(contentsOf: next.map { ($0, depth + 1) }) }
        }
        return index == queue.count && matches.count == 1 ? matches[0] : nil
    }
    fileprivate func workflowPointCheck(_ request: WorkflowRequest, clip: AXUIElement, point: AXUIElement, sample: String) throws {
        guard let sampleValue = Int64(sample), sampleValue >= 0, sampleValue <= 9_007_199_254_740_991,
              let ax = application, let windows = attr(ax, kAXWindowsAttribute) as? [AXUIElement],
              let clipFrame = frame(clip), let pointFrame = frame(point) else { throw WorkflowIssue("unsupported_ui_structure") }
        let edits = windows.filter { isEditWindow(text($0, kAXTitleAttribute)) }
        guard edits.count == 1, let windowFrame = frame(edits[0]), windowFrame.contains(clipFrame),
              clipFrame.contains(pointFrame), windowFrame.contains(pointFrame) else { throw WorkflowIssue("unsupported_ui_structure") }
        var queue: [(AXUIElement, Int)] = [(edits[0], 0)], index = 0, anchors: [(Int64, CGFloat)] = []
        while index < queue.count && index < 2500 {
            let (item, depth) = queue[index]; index += 1
            let label = text(item, kAXTitleAttribute)
            if text(item, kAXRoleAttribute) == kAXStaticTextRole, ["Timeline Sample", "时间线采样"].contains(label),
               let textValue = attr(item, kAXValueAttribute) as? String, let value = Int64(textValue),
               value >= 0, value <= 9_007_199_254_740_991, let bounds = frame(item), windowFrame.contains(bounds) {
                anchors.append((value, bounds.midX))
            }
            guard let next = workflowChildren(item) else { throw WorkflowIssue("unsupported_ui_structure") }
            if depth >= 10 && !next.isEmpty { throw WorkflowIssue("unsupported_ui_structure") }
            if depth < 10 { queue.append(contentsOf: next.map { ($0, depth + 1) }) }
        }
        guard index == queue.count else { throw WorkflowIssue("unsupported_ui_structure") }
        anchors.sort { $0.0 < $1.0 }
        guard anchors.count == 2, anchors[0].0 < anchors[1].0, anchors[0].1 != anchors[1].1,
              sampleValue >= anchors[0].0, sampleValue <= anchors[1].0 else { throw WorkflowIssue("unsupported_ui_structure") }
        let fraction = Double(sampleValue - anchors[0].0) / Double(anchors[1].0 - anchors[0].0)
        let expectedX = anchors[0].1 + (anchors[1].1 - anchors[0].1) * CGFloat(fraction)
        guard abs(pointFrame.midX - expectedX) <= 0.75 else { throw WorkflowIssue("unsupported_ui_structure") }
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(pointFrame.midX), Float(pointFrame.midY), &hit) == .success else { throw WorkflowIssue("unsupported_ui_structure") }
        var current = hit, matched = false
        for _ in 0..<12 {
            guard let item = current else { break }
            if CFEqual(item, point) { matched = true; break }
            current = element(attr(item, kAXParentAttribute))
        }
        guard matched else { throw WorkflowIssue("unsupported_ui_structure") }
    }
    fileprivate func workflowPrepareDrag(_ request: WorkflowRequest, source: AXUIElement, destination: AXUIElement, position: String) throws -> () -> Void {
        // 各道检查分开报码，实机排查时能看出是哪一道没过。
        guard CGPreflightPostEventAccess() else { throw WorkflowIssue("drag_event_access_denied") }
        // 26.11.2 实机：轨道列表滚动后，行的坐标仍落在窗口内但被表格裁掉，命中测试不过。
        // 先请两行滚到可见位置（目标在后，确保它可见；相邻两行通常能同时可见），再算坐标。
        for row in [source, destination] {
            var names: CFArray?
            if AXUIElementCopyActionNames(row, &names) == .success, (names as? [String] ?? []).contains("AXScrollToVisible") {
                _ = AXUIElementPerformAction(row, "AXScrollToVisible" as CFString)
                RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.15))
            }
        }
        guard let a = frame(source), let b = frame(destination) else { throw WorkflowIssue("drag_row_frame_unavailable") }
        guard let ax = application, let window = element(attr(ax, kAXFocusedWindowAttribute)), let windowFrame = frame(window),
              windowFrame.contains(a), windowFrame.contains(b) else { throw WorkflowIssue("drag_row_outside_window") }
        let start = CGPoint(x: a.midX, y: a.midY)
        let fraction: CGFloat = position == "before" ? 0.25 : position == "after" ? 0.75 : 0.5
        let end = CGPoint(x: b.midX, y: b.minY + b.height * fraction)
        func hit(_ point: CGPoint, _ target: AXUIElement) -> Bool {
            var found: AXUIElement?
            guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &found) == .success,
                  let found, let own = frame(target), own.contains(point) else { return false }
            var current = found
            for _ in 0..<12 {
                if CFEqual(current, target) { return true }
                guard let next = element(attr(current, kAXParentAttribute)) else { break }
                current = next
            }
            // 26.11.2 实机：Pro Tools 的命中测试只返回到一个滚动区域（AXScrollArea）为止。按父链往上走，
            // 目标是 按钮 → 单元格 → 行 → 表格(ShHd) → 窗口，并没有这个滚动区域；它是同一窗口下与表格框重合的另一个节点。
            // 所以要求：命中的是滚动区域，它与目标最近的表格属于同一窗口、框重合（误差 2pt 内），
            // 且点同时落在目标、表格和滚动区域的框里——点上没有别的窗口遮挡，目标也没有被滚动裁掉。
            guard text(found, kAXRoleAttribute) == kAXScrollAreaRole, let visible = frame(found), visible.contains(point),
                  let foundWindow = element(attr(found, kAXParentAttribute)) else { return false }
            var ancestor = element(attr(target, kAXParentAttribute))
            for _ in 0..<12 {
                guard let item = ancestor else { return false }
                let role = text(item, kAXRoleAttribute)
                if role == kAXTableRole || role == kAXScrollAreaRole {
                    if CFEqual(item, found) { return true }
                    guard let container = frame(item), container.contains(point),
                          abs(container.minX - visible.minX) <= 2, abs(container.minY - visible.minY) <= 2,
                          abs(container.maxX - visible.maxX) <= 2, abs(container.maxY - visible.maxY) <= 2 else { return false }
                    var window = element(attr(item, kAXParentAttribute))
                    for _ in 0..<6 {
                        guard let candidate = window else { return false }
                        if text(candidate, kAXRoleAttribute) == kAXWindowRole { return CFEqual(candidate, foundWindow) }
                        window = element(attr(candidate, kAXParentAttribute))
                    }
                    return false
                }
                ancestor = element(attr(item, kAXParentAttribute))
            }
            return false
        }
        guard hit(start, source) else { throw WorkflowIssue("drag_source_not_hit") }
        guard hit(end, destination) else { throw WorkflowIssue("drag_destination_not_hit") }
        // 26.11.2 实机：按下、瞬移、松开三个事件 Pro Tools 不当作拖拽。这里先在原地轻移越过拖拽阈值，
        // 再分步移到终点、在终点停一下，最后松开。整个手势一次准备好、一次发完，不留按下未松开的状态。
        var path: [CGPoint] = [CGPoint(x: start.x + 3, y: start.y), CGPoint(x: start.x + 6, y: start.y)]
        let steps = 16
        for index in 1...steps {
            let t = CGFloat(index) / CGFloat(steps)
            path.append(CGPoint(x: start.x + 6 + (end.x - start.x - 6) * t, y: start.y + (end.y - start.y) * t))
        }
        path.append(end)
        guard let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left),
              let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: end, mouseButton: .left) else { throw WorkflowIssue("unsupported_ui_structure") }
        let moves = path.compactMap { CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: $0, mouseButton: .left) }
        guard moves.count == path.count else { throw WorkflowIssue("unsupported_ui_structure") }
        return {
            down.postToPid(request.pid)
            Thread.sleep(forTimeInterval: 0.08)
            for move in moves { move.postToPid(request.pid); Thread.sleep(forTimeInterval: 0.02) }
            Thread.sleep(forTimeInterval: 0.12)
            up.postToPid(request.pid)
        }
    }
    fileprivate func handleExperimentalWorkflow(_ raw: WorkflowRecord) -> WorkflowRecord {
        let id = raw["id"] ?? NSNull()
        do {
            let request = try WorkflowRequest(raw, now: Int64(Date().timeIntervalSince1970 * 1000))
            let run = WorkflowRun(request, WorkflowAXHost(self))
            do {
                try run.activate()
                switch request.workflow {
                case "clip_gain": return try runClipGainWorkflow(run)
                case "send": return try runSendWorkflow(run)
                case "plugin": return try runPluginWorkflow(run)
                case "track_structure": return try runTrackStructureWorkflow(run)
                case "atmos_object": return try runAtmosWorkflow(run)
                default: throw WorkflowIssue("invalid_request")
                }
            } catch { return run.fail(error) }
        } catch {
            let code = (error as? WorkflowIssue)?.code ?? "invalid_request"
            return ["id": id, "ok": false, "delivered": false, "verified": false, "outcome": "not_sent", "error": code,
                    "stages": [], "foregroundEffect": false, "readback": [:], "details": [:]]
        }
    }
}
#endif
