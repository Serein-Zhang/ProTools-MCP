import Foundation

func runSendWorkflow(_ run: WorkflowRun) throws -> WorkflowRecord {
    let args = run.request.arguments, action = args["action"] as! String, slot = args["slot"] as! String
    run.details = ["track_id": args["track_id"]!, "slot": slot, "destination": args["destination"] ?? NSNull(),
                   "level_before": NSNull(), "level_after": NSNull()]
    let selector = try run.locate(WorkflowQuery("track", ["AXPopUpButton", "AXButton"], ["Send \(slot)", "发送 \(slot)"]))
    guard let original = try run.observe(selector) as? String else { throw WorkflowIssue("unsupported_ui_structure") }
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
            guard let existingKind = try currentKind() else { throw WorkflowIssue("unsupported_ui_structure") }
            if existingKind == kind { run.mark("slot_assignment", "matched", ["name": name, "kind": kind]); run.mark("level", "not_applicable"); return run.finish(already: true, required: ["slot_assignment"]) }
        }
        try run.press(selector, phase: "open_window", effect: "navigation", key: "open-send-selector")
        if kind == "new_aux" {
            let item = try run.locate(WorkflowQuery("popup", ["AXMenuItem"], ["New Track…", "New Track...", "新轨道…", "新轨道..."], parent: selector.id))
            try run.press(item, phase: "open_dialog", effect: "navigation", key: "open-new-aux-dialog")
            let dialog = try run.claimDialog(["New Track", "新轨道"])
            let nameField = try run.locate(WorkflowQuery("dialog", ["AXTextField"], ["Name", "名称"], parent: dialog.id))
            let format = try run.locate(WorkflowQuery("dialog", ["AXPopUpButton"], ["Format", "格式"], parent: dialog.id))
            let create = try run.locate(WorkflowQuery("dialog", ["AXButton"], ["Create", "创建"], parent: dialog.id))
            try run.set(nameField, value: name, phase: "set_fields", effect: "navigation", key: "aux-name")
            let formats = destination["format"] as? String == "mono" ? ["Mono", "单声道"] : ["Stereo", "立体声"]
            try workflowChoose(run, format, labels: formats, phase: "set_fields", effect: "navigation", key: "aux-format")
            try run.press(create, phase: "apply", effect: "target", key: "create-aux")
        } else {
            let group = try run.locate(WorkflowQuery("popup", ["AXMenuItem", "AXMenu"], kind == "bus" ? ["bus", "Bus", "总线"] : ["output", "Output", "输出"], parent: selector.id))
            let item = try run.locate(WorkflowQuery("popup", ["AXMenuItem"], [name], parent: group.id))
            try run.press(item, phase: "apply", effect: "target", key: "assign-send")
        }
        if kind == "new_aux" {
            // An Aux name alone does not prove which Send destination was created.
            run.mark("slot_assignment", "unavailable")
        } else {
            guard let actual = try run.observe(selector) as? String else { run.mark("slot_assignment", "unavailable"); return run.finish(required: ["slot_assignment"]) }
            guard actual == name else { run.mark("slot_assignment", "mismatch"); throw WorkflowIssue("readback_mismatch") }
            if let actualKind = try currentKind() {
                guard actualKind == kind else { run.mark("slot_assignment", "mismatch"); throw WorkflowIssue("readback_mismatch") }
                run.mark("slot_assignment", "matched", ["name": name, "kind": kind])
            } else { run.mark("slot_assignment", "unavailable") }
        }
        run.mark("level", "not_applicable"); return run.finish(required: ["slot_assignment"])
    }
    // This control is accepted only in a window explicitly bound to this track and slot.
    let levelQuery = WorkflowQuery("send_level", ["AXSlider", "AXTextField", "AXValueIndicator"], ["Send Level", "发送电平"])
    var currentLevel = try run.optional(levelQuery)
    if currentLevel == nil {
        let opener = try run.locate(WorkflowQuery("track", ["AXButton"], ["Open Send \(slot)", "打开发送 \(slot)"]))
        try run.press(opener, phase: "open_window", effect: "navigation", key: "open-send-window")
        currentLevel = try run.optional(levelQuery)
    }
    guard let level = currentLevel else { throw WorkflowIssue("unsupported_ui_structure") }
    guard let before = try run.observe(level) as? NSNumber else { throw WorkflowIssue("unsupported_ui_structure") }
    let unit = level.unit == "db" ? "db" : "ax_value"
    run.details["level_before"] = ["value": before, "unit": unit, "raw": before]
    run.mark("slot_assignment", "matched", ["value": original])
    if action == "read_level" {
        run.details["level_after"] = run.details["level_before"]
        run.mark("level", "matched", ["value": before, "unit": unit]); return run.finish(read: true, required: ["slot_assignment", "level"])
    }
    guard args["value_unit"] as? String == unit else { throw WorkflowIssue("unsupported_ui_structure") }
    let wanted = args["value"]!
    if workflowMatches(before, wanted) { run.details["level_after"] = run.details["level_before"]; run.mark("level", "matched", ["value": before, "unit": unit]); return run.finish(already: true, required: ["slot_assignment", "level"]) }
    try run.set(level, value: wanted, phase: "apply", effect: "target", key: "send-level")
    try workflowVerify(run, "level", level, expected: wanted)
    if let after = try run.observe(level) { run.details["level_after"] = ["value": after, "unit": unit, "raw": after] }
    return run.finish(required: ["slot_assignment", "level"])
}
