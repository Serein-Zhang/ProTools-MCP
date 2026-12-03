import Foundation

func runTrackStructureWorkflow(_ run: WorkflowRun) throws -> WorkflowRecord {
    let args = run.request.arguments, action = args["action"] as! String, ids = args["track_ids"] as! [String]
    run.details = ["track_ids": ids, "folder_id": args["folder_id"] ?? NSNull(), "anchor_track_id": args["anchor_track_id"] ?? NSNull(),
                   "order_before": NSNull(), "order_after": NSNull()]
    if action == "move_to_new_folder" {
        let command = try run.locate(WorkflowQuery("menu", ["AXMenuItem"], ["move_to_new_folder"]))
        try run.press(command, phase: "open_dialog", effect: "navigation", key: "open-folder-dialog")
        let dialog = try run.claimDialog(["Move to New Folder", "移动至新文件夹", "移动到新文件夹"])
        let name = try run.locate(WorkflowQuery("dialog", ["AXTextField"], ["Name", "名称"], parent: dialog.id))
        let kind = try run.locate(WorkflowQuery("dialog", ["AXPopUpButton"], ["Folder Type", "文件夹类型"], parent: dialog.id))
        let create = try run.locate(WorkflowQuery("dialog", ["AXButton"], ["Create", "创建"], parent: dialog.id))
        var format: WorkflowNode?; var assign: WorkflowNode?
        if args["folder_type"] as? String == "routing" {
            format = try run.locate(WorkflowQuery("dialog", ["AXPopUpButton"], ["Format", "格式"], parent: dialog.id))
            assign = try run.locate(WorkflowQuery("dialog", ["AXCheckBox"], ["Assign Tracks to New Folder", "将轨道分配至新文件夹"], parent: dialog.id))
        }
        try run.set(name, value: args["folder_name"]!, phase: "set_fields", effect: "navigation", key: "folder-name")
        let folderKinds = args["folder_type"] as? String == "basic" ? ["Basic Folder", "基本文件夹"] : ["Routing Folder", "路由文件夹"]
        try workflowChoose(run, kind, labels: folderKinds, phase: "set_fields", effect: "navigation", key: "folder-type")
        if let format, let assign {
            let native = args["folder_format"] as! String
            let suffix = String(native.dropFirst("TFormat_".count))
            var labels = [suffix, suffix.replacingOccurrences(of: "_", with: ".")]
            if suffix == "Mono" { labels.append("单声道") }
            if suffix == "Stereo" { labels.append("立体声") }
            try workflowChoose(run, format, labels: labels, phase: "set_fields", effect: "navigation", key: "folder-format")
            try run.set(assign, value: args["assign_tracks_to_folder"]!, phase: "set_fields", effect: "navigation", key: "folder-routing")
        }
        try run.press(create, phase: "apply", effect: "target", key: "create-folder")
        // Parent and ordering are independently checked from the fresh PTSL track list.
        run.mark("track_parent", "unavailable"); run.mark("track_order", "not_applicable")
        return run.finish(required: ["track_parent"])
    }
    // No single drag is issued when preservation of a multi-row selection cannot be proven.
    guard ids.count == 1 else { throw WorkflowIssue("unsupported_ui_structure") }
    let target = (run.request.evidence["selectedTracks"] as! [WorkflowRecord])[0]
    let anchor = run.request.evidence["anchor"] as! WorkflowRecord
    let source = try run.locate(WorkflowQuery("track_row", ["AXRow"], [target["name"] as! String]))
    let destination = try run.locate(WorkflowQuery("track_row", ["AXRow"], [anchor["name"] as! String]))
    try run.drag(source, destination, position: action == "move_to_folder" ? "inside" : args["position"] as! String)
    run.mark("track_parent", "unavailable"); run.mark("track_order", action == "reorder" ? "unavailable" : "not_applicable")
    return run.finish(required: action == "reorder" ? ["track_parent", "track_order"] : ["track_parent"])
}
