import Foundation

func runAtmosWorkflow(_ run: WorkflowRun) throws -> WorkflowRecord {
    func channels(_ row: WorkflowRecord) -> [NSNumber]? {
        guard let values = row["channels"] as? [NSNumber], !values.isEmpty,
              values.allSatisfy({ $0.doubleValue.isFinite && $0.doubleValue.rounded() == $0.doubleValue && $0.intValue >= 1 && $0.intValue <= 128 }) else { return nil }
        return values
    }
    let args = run.request.arguments, outputName = args["output_name"] as! String, objectName = args["object_name"] as! String
    let rendererID = args["renderer_id"]!
    run.details = ["track_id": args["track_id"]!, "output_name": outputName, "object_name": objectName, "renderer_id": rendererID]
    // The selected track must expose its mono format; its name is never used to infer LFE.
    let format = try run.locate(WorkflowQuery("track", ["AXStaticText", "AXTextField"], ["Track Format", "轨道格式"]))
    guard let trackFormat = try run.observe(format) as? String, ["Mono", "单声道"].contains(trackFormat) else { throw WorkflowIssue("unsupported_ui_structure") }
    let setup = try run.locate(WorkflowQuery("menu", ["AXMenuItem"], ["setup_io"]))
    try run.press(setup, phase: "open_dialog", effect: "navigation", key: "open-io")
    var io = try run.claimDialog(["I/O Setup", "I/O 设置", "输入/输出设置"])
    let renderer = try run.locate(WorkflowQuery("dialog", ["AXStaticText", "AXTextField"], ["Renderer", "渲染器"], parent: io.id))
    guard let mode = try run.observe(renderer) as? String, ["External", "External Renderer", "外部", "外部渲染器"].contains(mode) else { throw WorkflowIssue("unsupported_ui_structure") }
    let outputs = try run.locate(WorkflowQuery("dialog", ["AXRadioButton", "AXButton"], ["Output", "输出"], parent: io.id))
    let objects = try run.locate(WorkflowQuery("dialog", ["AXRadioButton", "AXButton"], ["Renderer", "渲染器"], parent: io.id))
    try run.press(outputs, phase: "locate", effect: "navigation", key: "output-page")
    let outputTable = try run.locate(WorkflowQuery("dialog", ["AXTable", "AXList"], ["Output Paths", "输出路径"], parent: io.id))
    guard let outputRows = try run.observe(outputTable) as? [WorkflowRecord] else { throw WorkflowIssue("unsupported_ui_structure") }
    let matchingOutputs = outputRows.filter { $0["name"] as? String == outputName }
    guard matchingOutputs.count <= 1, outputRows.allSatisfy({ channels($0) != nil }) else { throw WorkflowIssue("unsupported_ui_structure") }
    if let existing = matchingOutputs.first {
        guard existing["format"] as? String == "Mono", let values = channels(existing), values.count == 1,
              workflowMatches(values[0], rendererID) else { throw WorkflowIssue("target_changed") }
    } else if outputRows.contains(where: { channels($0)!.contains { workflowMatches($0, rendererID) } }) {
        throw WorkflowIssue("target_changed")
    }
    try run.press(objects, phase: "locate", effect: "navigation", key: "renderer-page")
    let objectTable = try run.locate(WorkflowQuery("dialog", ["AXTable", "AXList"], ["Renderer Objects", "渲染器对象"], parent: io.id))
    guard let objectRows = try run.observe(objectTable) as? [WorkflowRecord] else { throw WorkflowIssue("unsupported_ui_structure") }
    let channelTable = try run.locate(WorkflowQuery("dialog", ["AXTable", "AXList"], ["Renderer Channels", "渲染器声道"], parent: io.id))
    guard let channelRows = try run.observe(channelTable) as? [WorkflowRecord] else { throw WorkflowIssue("unsupported_ui_structure") }
    let requestedChannels = channelRows.filter { workflowMatches($0["renderer_id"], rendererID) }
    guard requestedChannels.count == 1, let channel = requestedChannels.first,
          let kind = (channel["kind"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
          kind == "object" || kind == "对象",
          workflowMatches(channel["available"], true) || channel["object_name"] as? String == objectName else { throw WorkflowIssue("target_changed") }
    let conflicts = objectRows.filter { ($0["name"] as? String) == objectName || workflowMatches($0["renderer_id"], rendererID) }
    guard conflicts.count <= 1 else { throw WorkflowIssue("target_ambiguous") }
    if let existing = conflicts.first {
        guard existing["name"] as? String == objectName, workflowMatches(existing["renderer_id"], rendererID),
              args["object_group"] == nil || workflowMatches(existing["group"], args["object_group"]!) else { throw WorkflowIssue("target_changed") }
    }
    if matchingOutputs.isEmpty {
        try run.press(outputs, phase: "locate", effect: "navigation", key: "return-output-page")
        let create = try run.locate(WorkflowQuery("dialog", ["AXButton"], ["New Path", "新路径"], parent: io.id))
        try run.press(create, phase: "open_dialog", effect: "navigation", key: "open-output-create")
        let dialog = try run.claimDialog(["New Path", "新路径"])
        let name = try run.locate(WorkflowQuery("dialog", ["AXTextField"], ["Name", "名称"], parent: dialog.id))
        let width = try run.locate(WorkflowQuery("dialog", ["AXPopUpButton"], ["Format", "格式"], parent: dialog.id))
        let defaults = try run.locate(WorkflowQuery("dialog", ["AXCheckBox"], ["Add Default Channel Assignments", "添加默认声道分配"], parent: dialog.id))
        let buses = try run.locate(WorkflowQuery("dialog", ["AXCheckBox"], ["Automatically Create Associated Bus Paths", "自动创建相关总线路径"], parent: dialog.id))
        let commit = try run.locate(WorkflowQuery("dialog", ["AXButton"], ["Create", "创建"], parent: dialog.id))
        try run.set(name, value: outputName, phase: "set_fields", effect: "navigation", key: "output-name")
        try workflowChoose(run, width, labels: ["Mono", "单声道"], phase: "set_fields", effect: "navigation", key: "output-format")
        try run.set(defaults, value: false, phase: "set_fields", effect: "navigation", key: "output-defaults")
        guard workflowMatches(try run.observe(defaults), false) else { throw WorkflowIssue("readback_mismatch") }
        try run.set(buses, value: false, phase: "set_fields", effect: "navigation", key: "output-buses")
        let assignment = try run.locate(WorkflowQuery("dialog", ["AXPopUpButton"],
            ["Channel Assignment", "Channel Mapping", "Renderer Channel", "声道分配", "声道映射", "渲染器声道"],
            parent: dialog.id, uniqueIncludingDisabled: true))
        let channelLabel = String(describing: rendererID)
        try run.press(assignment, phase: "open_window", effect: "navigation", key: "output-channel:open")
        let channelItem = try run.locate(WorkflowQuery("popup_leaf", ["AXMenuItem"], [channelLabel],
            parent: assignment.id, uniqueIncludingDisabled: true))
        try run.press(channelItem, phase: "set_fields", effect: "navigation", key: "output-channel:select")
        let selectedChannel = try run.observe(assignment)
        guard workflowMatches(selectedChannel, channelLabel) || workflowMatches(selectedChannel, rendererID) else {
            throw WorkflowIssue("readback_mismatch")
        }
        try run.press(commit, phase: "create_output", effect: "target", key: "create-output")
        io = try run.claimDialog(["I/O Setup", "I/O 设置", "输入/输出设置"])
        let createdOutputTable = try run.locate(WorkflowQuery("dialog", ["AXTable", "AXList"], ["Output Paths", "输出路径"], parent: io.id))
        guard let createdRows = try run.observe(createdOutputTable) as? [WorkflowRecord] else { throw WorkflowIssue("unsupported_ui_structure") }
        let created = createdRows.filter { row in
            guard row["name"] as? String == outputName, row["format"] as? String == "Mono", let values = channels(row), values.count == 1 else { return false }
            return workflowMatches(values[0], rendererID)
        }
        guard created.count == 1 else { throw WorkflowIssue("readback_mismatch") }
        try run.press(objects, phase: "locate", effect: "navigation", key: "return-renderer-page")
    }
    if conflicts.isEmpty {
        let create = try run.locate(WorkflowQuery("dialog", ["AXButton"], ["New Object", "新对象"], parent: io.id))
        try run.press(create, phase: "open_dialog", effect: "navigation", key: "open-object-create")
        let dialog = try run.claimDialog(["New Object", "新对象"])
        let name = try run.locate(WorkflowQuery("dialog", ["AXTextField"], ["Name", "名称"], parent: dialog.id))
        let id = try run.locate(WorkflowQuery("dialog", ["AXTextField"], ["Renderer ID", "渲染器 ID"], parent: dialog.id))
        let commit = try run.locate(WorkflowQuery("dialog", ["AXButton"], ["Create", "创建"], parent: dialog.id))
        let group = args["object_group"] == nil ? nil : try run.locate(WorkflowQuery("dialog", ["AXPopUpButton"], ["Group", "组"], parent: dialog.id))
        try run.set(name, value: objectName, phase: "set_fields", effect: "navigation", key: "object-name")
        try run.set(id, value: String(describing: rendererID), phase: "set_fields", effect: "navigation", key: "renderer-id")
        if let group { try workflowChoose(run, group, labels: [args["object_group"] as! String], phase: "set_fields", effect: "navigation", key: "object-group") }
        try run.press(commit, phase: "create_object", effect: "target", key: "create-object")
        io = try run.claimDialog(["I/O Setup", "I/O 设置", "输入/输出设置"])
    }
    let object = try run.locate(WorkflowQuery("dialog", ["AXRow"], [objectName], parent: objectTable.id))
    let mapping = try run.locate(WorkflowQuery("child", ["AXCheckBox"], ["Map to Output", "映射到输出"], parent: object.id))
    let destination = try run.locate(WorkflowQuery("child", ["AXPopUpButton", "AXTextField"], ["Output", "输出"], parent: object.id))
    if destination.role == "AXPopUpButton" {
        try workflowChoose(run, destination, labels: [outputName], phase: "map_output", effect: "target", key: "object-output")
    } else if !workflowMatches(try run.observe(destination), outputName) {
        try run.set(destination, value: outputName, phase: "map_output", effect: "target", key: "object-output")
    }
    if !workflowMatches(try run.observe(mapping), true) { try run.set(mapping, value: true, phase: "map_output", effect: "target", key: "map-output") }
    guard let observedOutput = try run.observe(destination), let observedMap = try run.observe(mapping) else {
        run.mark("renderer_mapping", "unavailable")
        throw WorkflowIssue("readback_unavailable")
    }
    guard workflowMatches(observedOutput, outputName), workflowMatches(observedMap, true) else {
        run.mark("renderer_mapping", "mismatch")
        throw WorkflowIssue("readback_mismatch")
    }
    run.mark("renderer_mapping", "matched", ["output_name": outputName, "mapped": true])
    let ok = try run.locate(WorkflowQuery("dialog", ["AXButton"], ["OK", "确定"], parent: io.id))
    try run.press(ok, phase: "commit_io", effect: "target", key: "commit-io")
    run.releaseOwned(); try run.guardContext()
    let selector = try run.locate(WorkflowQuery("track", ["AXPopUpButton"], ["Object Output Path", "对象输出路径选择"]))
    let toggle = try run.locate(WorkflowQuery("track", ["AXButton", "AXCheckBox"], ["Bus/Object", "总线/对象切换"]))
    try workflowChoose(run, selector, labels: [objectName], phase: "assign_object", effect: "target", key: "object-path")
    if !workflowMatches(try run.observe(toggle), true) {
        if toggle.role == "AXButton" { try run.press(toggle, phase: "switch_object_mode", effect: "target", key: "object-mode") }
        else { try run.set(toggle, value: true, phase: "switch_object_mode", effect: "target", key: "object-mode") }
    }
    try workflowVerify(run, "track_object_path", selector, expected: objectName)
    try workflowVerify(run, "track_object_mode", toggle, expected: true)
    // Reopen I/O only for independent observation. Never cancel or silently roll it back.
    let setupAgain = try run.locate(WorkflowQuery("menu", ["AXMenuItem"], ["setup_io"]))
    try run.press(setupAgain, phase: "open_dialog", effect: "navigation", key: "readback-open-io")
    let readIo = try run.claimDialog(["I/O Setup", "I/O 设置", "输入/输出设置"])
    let readOutputs = try run.locate(WorkflowQuery("dialog", ["AXRadioButton", "AXButton"], ["Output", "输出"], parent: readIo.id))
    try run.press(readOutputs, phase: "readback", effect: "navigation", key: "readback-output-page")
    let readOutputTable = try run.locate(WorkflowQuery("dialog", ["AXTable", "AXList"], ["Output Paths", "输出路径"], parent: readIo.id))
    guard let finalOutputs = try run.observe(readOutputTable) as? [WorkflowRecord] else { throw WorkflowIssue("unsupported_ui_structure") }
    let finalOutput = finalOutputs.filter { row in
        guard row["name"] as? String == outputName, row["format"] as? String == "Mono", let values = channels(row), values.count == 1 else { return false }
        return workflowMatches(values[0], rendererID)
    }
    guard finalOutput.count == 1 else { run.mark("output_path", "mismatch"); throw WorkflowIssue("readback_mismatch") }
    run.mark("output_path", "matched", ["name": outputName, "format": "Mono"])
    let readRenderer = try run.locate(WorkflowQuery("dialog", ["AXRadioButton", "AXButton"], ["Renderer", "渲染器"], parent: readIo.id))
    try run.press(readRenderer, phase: "readback", effect: "navigation", key: "readback-renderer-page")
    let readObjects = try run.locate(WorkflowQuery("dialog", ["AXTable", "AXList"], ["Renderer Objects", "渲染器对象"], parent: readIo.id))
    guard let finalObjects = try run.observe(readObjects) as? [WorkflowRecord] else { throw WorkflowIssue("unsupported_ui_structure") }
    let finalObject = finalObjects.filter { $0["name"] as? String == objectName && workflowMatches($0["renderer_id"], rendererID) &&
        workflowMatches($0["mapped"], true) && $0["output_name"] as? String == outputName &&
        (args["object_group"] == nil || workflowMatches($0["group"], args["object_group"]!)) }
    guard finalObject.count == 1 else { run.mark("renderer_mapping", "mismatch"); throw WorkflowIssue("readback_mismatch") }
    run.mark("renderer_mapping", "matched", ["object_name": objectName, "renderer_id": rendererID, "output_name": outputName])
    run.mark("track_main_outputs", "unavailable")
    return run.finish(required: ["output_path", "renderer_mapping", "track_object_path", "track_object_mode"])
}
