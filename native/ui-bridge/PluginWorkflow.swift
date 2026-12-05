import Foundation
import CoreFoundation

func runPluginWorkflow(_ run: WorkflowRun) throws -> WorkflowRecord {
    let args = run.request.arguments, action = args["action"] as! String, slot = args["slot"] as! String, name = args["plugin_name"] as! String
    run.details = ["track_id": args["track_id"]!, "slot": slot, "plugin_name": name, "parameter_label": args["parameter_label"] ?? NSNull(),
                   "value_before": NSNull(), "value_after": NSNull()]
    // 26.11.2 中文界面实测：插入栏每槽是“插入选项A”（enu1）和“插入分配 A”（ena1），后者的值是插件名或 "unassigned"。
    // 轨道太矮时靠后的槽不在辅助功能树里。
    guard let selector = try run.optional(WorkflowQuery("track_popup", ["AXPopUpButton", "AXButton"], ["Insert \(slot)", "插入 \(slot)", "插入分配 \(slot)", "Insert Assignment \(slot)"])) else { throw WorkflowIssue("insert_slot_not_visible") }
    guard let original = try run.observe(selector) as? String else { throw WorkflowIssue("unsupported_ui_structure") }
    // 26.11.2 实机：已插入插件的槽按“插入分配 A”会打开插件窗口；弹出插入菜单要按“插入选项A”（与发送相同）。
    let menuOpener = try run.optional(WorkflowQuery("track_popup", ["AXButton"], ["插入选项\(slot)", "Insert Options \(slot)"])) ?? selector
    // 菜单里的插件名带格式后缀；槽上显示的名字可能不带。两种写法都认。
    func sameName(_ shown: String?) -> Bool {
        guard let shown else { return false }
        return shown == name || name.hasPrefix(shown + " (") || shown.hasPrefix(name + " (")
    }
    let empty = workflowEmptyPluginLabels.contains(original)
    let populated = !workflowReservedPluginName(original)
    if action == "insert" {
        if populated && sameName(original) { run.mark("insert_slot", "matched", ["plugin_name": original]); return run.finish(already: true, required: ["insert_slot"]) }
        guard empty else { throw WorkflowIssue("target_changed") }
        try run.press(selector, phase: "open_window", effect: "navigation", key: "open-insert-selector")
        do {
            guard let item = try run.optional(WorkflowQuery("plugin_menu_item", ["AXMenuItem"], [name], parent: selector.id)) else { throw WorkflowIssue("target_not_found") }
            try run.press(item, phase: "apply", effect: "target", key: "insert-plugin")
        } catch { run.dismissMenus(); throw error }
        // 插入插件后 Pro Tools 会打开插件窗口，槽上的名字稍后才更新。
        let until = Date().addingTimeInterval(3.0)
        // 插件窗口打开、关闭会让焦点短暂切换，读回不做选中检查，按源轨名找回槽位按钮。
        var after = try run.observeAfterSelectionChange(selector) as? String
        while !sameName(after) && Date() < until { RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.1)); after = try run.observeAfterSelectionChange(selector) as? String }
        guard let shown = after else { run.mark("insert_slot", "unavailable"); return run.finish(required: ["insert_slot"]) }
        guard sameName(shown) else { run.mark("insert_slot", "mismatch", ["value": shown]); throw WorkflowIssue("readback_mismatch") }
        run.mark("insert_slot", "matched", ["plugin_name": shown])
        return run.finish(required: ["insert_slot"])
    }
    guard populated, sameName(original) else { throw WorkflowIssue("target_changed") }
    run.mark("insert_slot", "matched", ["plugin_name": name])
    if action == "remove" {
        try run.press(menuOpener, phase: "open_window", effect: "navigation", key: "open-insert-selector")
        do {
            let remove = try run.locate(WorkflowQuery("popup", ["AXMenuItem"], workflowEmptyPluginLabels, parent: menuOpener.id))
            try run.press(remove, phase: "apply", effect: "target", key: "remove-plugin")
        } catch { run.dismissMenus(); throw error }
        let until = Date().addingTimeInterval(2.0)
        while !(workflowEmptyPluginLabels.contains((try run.observeAfterSelectionChange(selector) as? String) ?? "")) && Date() < until { RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.1)) }
        guard let after = try run.observeAfterSelectionChange(selector) as? String else { run.mark("insert_slot", "unavailable"); return run.finish(required: ["insert_slot"]) }
        guard workflowEmptyPluginLabels.contains(after) else { run.mark("insert_slot", "mismatch"); throw WorkflowIssue("readback_mismatch") }
        run.mark("insert_slot", "matched", ["value": after]); return run.finish(required: ["insert_slot"])
    }
    let windowQuery = WorkflowQuery("plugin_window", ["AXWindow"], [name])
    var currentWindow = try run.optional(windowQuery)
    if currentWindow == nil {
        // 26.11.2 实机：已插入插件的槽，按“插入分配 A”按钮打开插件窗口（与发送相同）。
        try run.press(selector, phase: "open_window", effect: "navigation", key: "open-plugin-window")
        let until = Date().addingTimeInterval(1.5)
        currentWindow = try run.optional(windowQuery)
        while currentWindow == nil && Date() < until { RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05)); currentWindow = try run.optional(windowQuery) }
    }
    guard let window = currentWindow else { throw WorkflowIssue("unsupported_ui_structure") }
    run.mark("plugin_window", "matched", ["plugin_name": name])
    if action == "open" { return run.finish(read: true, required: ["insert_slot", "plugin_window"]) }
    let label = args["parameter_label"] as! String
    let parameter = try run.locate(WorkflowQuery("child", ["AXSlider", "AXTextField", "AXCheckBox", "AXPopUpButton"], [label], parent: window.id))
    guard let before = try run.observe(parameter) else { throw WorkflowIssue("unsupported_ui_structure") }
    run.details["value_before"] = before
    if action == "read_parameter" { run.details["value_after"] = before; run.mark("parameter", "matched", ["value": before]); return run.finish(read: true, required: ["insert_slot", "plugin_window", "parameter"]) }
    let wanted = args["value"]!
    if let previous = before as? NSNumber, let target = wanted as? NSNumber {
        guard (CFGetTypeID(previous) == CFBooleanGetTypeID()) == (CFGetTypeID(target) == CFBooleanGetTypeID()) else { throw WorkflowIssue("unsupported_ui_structure") }
    } else if !(before is String && wanted is String) { throw WorkflowIssue("unsupported_ui_structure") }
    if workflowMatches(before, wanted) { run.details["value_after"] = before; run.mark("parameter", "matched", ["value": before]); return run.finish(already: true, required: ["insert_slot", "plugin_window", "parameter"]) }
    if parameter.role == "AXPopUpButton", let value = wanted as? String {
        try workflowChoose(run, parameter, labels: [value], phase: "apply", effect: "target", key: "plugin-parameter")
    } else {
        try run.set(parameter, value: wanted, phase: "apply", effect: "target", key: "plugin-parameter")
    }
    try workflowVerify(run, "parameter", parameter, expected: wanted)
    run.details["value_after"] = try run.observe(parameter) ?? NSNull()
    return run.finish(required: ["insert_slot", "plugin_window", "parameter"])
}
