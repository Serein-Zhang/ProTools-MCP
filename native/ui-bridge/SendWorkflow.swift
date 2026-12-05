import Foundation

func runSendWorkflow(_ run: WorkflowRun) throws -> WorkflowRecord {
    let args = run.request.arguments, action = args["action"] as! String, slot = args["slot"] as! String
    run.details = ["track_id": args["track_id"]!, "slot": slot, "destination": args["destination"] ?? NSNull(),
                   "level_before": NSNull(), "level_after": NSNull()]
    // 26.11.2 中文界面实测：发送栏组名“发送端A-E”（ETSN），每槽是“发送选项A”（snum）和“分配发送端A”（snam）两个按钮；
    // 分配按钮的值已分配时是“> 目标名”，未分配是“unassigned”。界面上没有单独的“目标类型”元素。
    // 轨道太矮时靠后的槽（如 E）不在辅助功能树里；明确报出，调用方用 set_track_properties 调高轨道后重试。
    guard let selector = try run.optional(WorkflowQuery("track_popup", ["AXPopUpButton", "AXButton"], ["Send \(slot)", "发送 \(slot)", "分配发送端\(slot)", "Assign Send \(slot)"])) else { throw WorkflowIssue("send_slot_not_visible") }
    func destinationName(_ value: Any?) -> String? {
        guard var text = value as? String else { return nil }
        if text == "unassigned" { return "" }
        if text.hasPrefix(">") { text = String(text.dropFirst()).trimmingCharacters(in: .whitespaces) }
        return text
    }
    guard let original = destinationName(try run.observe(selector)) else { throw WorkflowIssue("unsupported_ui_structure") }
    // 26.11.2 实机：“发送选项A”按下弹出目标菜单；“分配发送端A”在槽已分配时按下打开发送窗口，空槽时才弹菜单。
    let menuOpener = try run.optional(WorkflowQuery("track_popup", ["AXButton"], ["发送选项\(slot)", "Send Options \(slot)"])) ?? selector
        func currentKind() throws -> String? {
            let query = WorkflowQuery("track", ["AXStaticText", "AXTextField"], ["Send \(slot) Destination Type", "发送 \(slot) 目标类型"])
            guard let node = try run.optional(query), let value = try run.observe(node) as? String else { return nil }
            if ["Bus", "bus", "总线"].contains(value) { return "bus" }
            if ["Output", "output", "输出"].contains(value) { return "output" }
            return nil
        }
    if action == "assign" {
        let destination = args["destination"] as! WorkflowRecord, name = destination["name"] as! String, kind = destination["kind"] as! String
        if kind != "new_aux" && original == name {
            // 读不到目标类型时只按名字判断（总线与输出同名的工程极少见，读回证据里注明类型未读到）。
            let existingKind = try currentKind()
            if existingKind == nil { run.mark("slot_assignment", "matched", ["name": name, "kind": NSNull()]); run.mark("level", "not_applicable"); return run.finish(already: true, required: ["slot_assignment"]) }
            if existingKind == kind { run.mark("slot_assignment", "matched", ["name": name, "kind": kind]); run.mark("level", "not_applicable"); return run.finish(already: true, required: ["slot_assignment"]) }
        }
        try run.press(menuOpener, phase: "open_window", effect: "navigation", key: "open-send-selector")
        if kind == "new_aux" {
            let item = try run.locate(WorkflowQuery("popup", ["AXMenuItem"], ["New Track…", "New Track...", "新轨道…", "新轨道..."], parent: selector.id))
            try run.press(item, phase: "open_dialog", effect: "navigation", key: "open-new-aux-dialog")
            let dialog = try run.claimDialog(["New Track", "新轨道"])
            // 26.11.2 中文界面实测：名称框“轨道名称”（ndnm）、格式弹出按钮描述“轨道格式”（ndfv，标题是当前值）、“创建”（"ok  "）、“取消”（cncl）。
            // 对话框打开后任何一步失败都按“取消”关掉，不把模态对话框留在屏幕上。
            do {
                let nameField = try run.locate(WorkflowQuery("dialog", ["AXTextField"], ["Name", "名称", "轨道名称", "Track Name", "ndnm"], parent: dialog.id))
                let format = try run.locate(WorkflowQuery("dialog", ["AXPopUpButton"], ["Format", "格式", "轨道格式", "Track Format", "ndfv"], parent: dialog.id))
                let create = try run.locate(WorkflowQuery("dialog", ["AXButton"], ["Create", "创建"], parent: dialog.id))
                try run.set(nameField, value: name, phase: "set_fields", effect: "navigation", key: "aux-name")
                let formats = destination["format"] as? String == "mono" ? ["Mono", "单声道"] : ["Stereo", "立体声"]
                try workflowChoose(run, format, labels: formats, phase: "set_fields", effect: "navigation", key: "aux-format")
                try run.press(create, phase: "apply", effect: "target", key: "create-aux")
            } catch {
                if let cancel = try? run.optional(WorkflowQuery("dialog", ["AXButton"], ["Cancel", "取消"], parent: dialog.id)) {
                    try? run.press(cancel, phase: "close_dialog", effect: "navigation", key: "cancel-new-aux")
                }
                throw error
            }
        } else {
            do {
                let group = try run.locate(WorkflowQuery("popup", ["AXMenuItem", "AXMenu"], kind == "bus" ? ["bus", "Bus", "总线"] : ["output", "Output", "输出"], parent: selector.id))
                var item = try run.optional(WorkflowQuery("destination_item", ["AXMenuItem"], [name], parent: group.id))
                if item == nil && kind == "bus" {
                    // 26.11.2 实机：总线再分一层“总线菜单 1-128”“总线菜单 129-256”，展开后才有具体总线。
                    for bank in ["总线菜单 1-128", "Bus Menu 1-128", "总线菜单 129-256", "Bus Menu 129-256"] {
                        guard let submenu = try run.optional(WorkflowQuery("popup", ["AXMenuItem"], [bank], parent: group.id)) else { continue }
                        try run.press(submenu, phase: "open_window", effect: "navigation", key: "open-bus-bank:" + bank)
                        if let found = try run.optional(WorkflowQuery("destination_item", ["AXMenuItem"], [name], parent: submenu.id)) { item = found; break }
                    }
                }
                guard let item else { throw WorkflowIssue("target_not_found") }
                try run.press(item, phase: "apply", effect: "target", key: "assign-send")
            } catch {
                run.dismissMenus()
                throw error
            }
        }
        if kind == "new_aux" {
            // 槽的值等于新轨名才算分配上；这条辅助轨是不是本次新建的，由服务端对照前后轨道列表另行核对（new_aux_track）。
            let until = Date().addingTimeInterval(4.0)
            // 新建的辅助轨会被 Pro Tools 一并选中，这里读原来定位到的那个按钮，不按选中重新定位。
            var actual = destinationName(try run.observeAfterSelectionChange(selector))
            while actual != name && Date() < until { RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05)); actual = destinationName(try run.observeAfterSelectionChange(selector)) }
            if actual == name { run.mark("slot_assignment", "matched", ["name": name, "kind": "new_aux"]) }
            else if actual == nil { run.mark("slot_assignment", "unavailable") }
            else { run.mark("slot_assignment", "mismatch"); throw WorkflowIssue("readback_mismatch") }
        } else {
            guard let actual = destinationName(try run.observe(selector)) else { run.mark("slot_assignment", "unavailable"); return run.finish(required: ["slot_assignment"]) }
            guard actual == name else { run.mark("slot_assignment", "mismatch"); throw WorkflowIssue("readback_mismatch") }
            if let actualKind = try currentKind() {
                guard actualKind == kind else { run.mark("slot_assignment", "mismatch"); throw WorkflowIssue("readback_mismatch") }
                run.mark("slot_assignment", "matched", ["name": name, "kind": kind])
            } else { run.mark("slot_assignment", "matched", ["name": name, "kind": NSNull()]) }
        }
        run.mark("level", "not_applicable"); return run.finish(required: ["slot_assignment"])
    }
    // This control is accepted only in a window explicitly bound to this track and slot.
    // 26.11.2 中文界面实测：发送窗口里电平是滑块“音量”（标识 "Vol "），原始值以 0.1 dB 为单位，范围 -1440…120。
    let levelQuery = WorkflowQuery("send_level", ["AXSlider"], ["Send Level", "发送电平", "音量", "Volume"])
    var currentLevel = try run.optional(levelQuery)
    if currentLevel == nil {
        // 空槽没有发送窗口可开。
        guard !original.isEmpty else { throw WorkflowIssue("target_not_found") }
        try run.press(selector, phase: "open_window", effect: "navigation", key: "open-send-window")
        let until = Date().addingTimeInterval(1.0)
        while try run.optional(levelQuery) == nil && Date() < until { RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05)) }
        currentLevel = try run.optional(levelQuery)
    }
    guard let level = currentLevel else { throw WorkflowIssue("unsupported_ui_structure") }
    guard let before = try run.observe(level) as? NSNumber else { throw WorkflowIssue("unsupported_ui_structure") }
    let unit = level.unit == "db" ? "db" : "ax_value"
    // 值描述带 dB 时，原始值是 0.1 dB 一格；对外以 dB 报告，写入时换算回原始值。
    func shown(_ raw: NSNumber) -> NSNumber { unit == "db" ? NSNumber(value: raw.doubleValue / 10) : raw }
    run.details["level_before"] = ["value": shown(before), "unit": unit, "raw": before]
    run.mark("slot_assignment", "matched", ["value": original])
    if action == "read_level" {
        run.details["level_after"] = run.details["level_before"]
        run.mark("level", "matched", ["value": shown(before), "unit": unit]); return run.finish(read: true, required: ["slot_assignment", "level"])
    }
    guard args["value_unit"] as? String == unit else { throw WorkflowIssue("unsupported_ui_structure") }
    guard let requested = (args["value"] as? NSNumber)?.doubleValue else { throw WorkflowIssue("invalid_request") }
    let wanted = NSNumber(value: unit == "db" ? (requested * 10).rounded() : requested)
    if workflowMatches(before, wanted) { run.details["level_after"] = run.details["level_before"]; run.mark("level", "matched", ["value": shown(before), "unit": unit]); return run.finish(already: true, required: ["slot_assignment", "level"]) }
    try run.set(level, value: wanted, phase: "apply", effect: "target", key: "send-level")
    let after = try run.observe(level) as? NSNumber
    if let after { run.details["level_after"] = ["value": shown(after), "unit": unit, "raw": after] }
    guard let after else { run.mark("level", "unavailable"); return run.finish(required: ["slot_assignment", "level"]) }
    guard workflowMatches(after, wanted) else { run.mark("level", "mismatch", ["value": shown(after), "unit": unit]); throw WorkflowIssue("readback_mismatch") }
    run.mark("level", "matched", ["value": shown(after), "unit": unit])
    return run.finish(required: ["slot_assignment", "level"])
}
