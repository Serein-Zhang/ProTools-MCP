import Foundation
import CoreFoundation

func runPluginWorkflow(_ run: WorkflowRun) throws -> WorkflowRecord {
    let args = run.request.arguments, action = args["action"] as! String, slot = args["slot"] as! String, name = args["plugin_name"] as! String
    run.details = ["track_id": args["track_id"]!, "slot": slot, "plugin_name": name, "parameter_label": args["parameter_label"] ?? NSNull(),
                   "value_before": NSNull(), "value_after": NSNull()]
    let selector = try run.locate(WorkflowQuery("track", ["AXPopUpButton", "AXButton"], ["Insert \(slot)", "插入 \(slot)"]))
    guard let original = try run.observe(selector) as? String else { throw WorkflowIssue("unsupported_ui_structure") }
    let empty = workflowEmptyPluginLabels.contains(original)
    let populated = !workflowReservedPluginName(original)
    if action == "insert" {
        if populated && original == name { run.mark("insert_slot", "matched", ["plugin_name": name]); return run.finish(already: true, required: ["insert_slot"]) }
        guard empty else { throw WorkflowIssue("target_changed") }
        try run.press(selector, phase: "open_window", effect: "navigation", key: "open-insert-selector")
        let item = try run.locate(WorkflowQuery("popup_leaf", ["AXMenuItem"], [name], parent: selector.id))
        try run.press(item, phase: "apply", effect: "target", key: "insert-plugin")
        try workflowVerify(run, "insert_slot", selector, expected: name)
        return run.finish(required: ["insert_slot"])
    }
    guard populated, original == name else { throw WorkflowIssue("target_changed") }
    run.mark("insert_slot", "matched", ["plugin_name": name])
    if action == "remove" {
        try run.press(selector, phase: "open_window", effect: "navigation", key: "open-insert-selector")
        let remove = try run.locate(WorkflowQuery("popup", ["AXMenuItem"], workflowEmptyPluginLabels, parent: selector.id))
        try run.press(remove, phase: "apply", effect: "target", key: "remove-plugin")
        guard let after = try run.observe(selector) as? String else { run.mark("insert_slot", "unavailable"); return run.finish(required: ["insert_slot"]) }
        guard workflowEmptyPluginLabels.contains(after) else { run.mark("insert_slot", "mismatch"); throw WorkflowIssue("readback_mismatch") }
        run.mark("insert_slot", "matched", ["value": after]); return run.finish(required: ["insert_slot"])
    }
    let windowQuery = WorkflowQuery("plugin_window", ["AXWindow"], [name])
    var currentWindow = try run.optional(windowQuery)
    if currentWindow == nil {
        let opener = try run.locate(WorkflowQuery("track", ["AXButton"], ["Open Insert \(slot)", "打开插入 \(slot)"]))
        try run.press(opener, phase: "open_window", effect: "navigation", key: "open-plugin-window")
        currentWindow = try run.optional(windowQuery)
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
