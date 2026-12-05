import Foundation

// 文件夹格式弹出按钮的标题就是当前值，这里列出它可能显示的所有写法，用来在对话框里认出这个按钮。
let workflowFolderFormatLabels: [String] = {
    let raw = ["Mono", "Stereo", "LCR", "LCRS", "Quad", "5.0", "5.1", "5.0.2", "5.1.2", "5.0.4", "5.1.4", "6.0", "6.1", "7.0", "7.1",
               "7.0 SDDS", "7.1 SDDS", "7.0.2", "7.1.2", "7.0.4", "7.1.4", "7.0.6", "7.1.6", "9.0.4", "9.1.4", "9.0.6", "9.1.6", "2.1"]
    return raw + ["单声道", "立体声"]
}()

func runTrackStructureWorkflow(_ run: WorkflowRun) throws -> WorkflowRecord {
    let args = run.request.arguments, action = args["action"] as! String, ids = args["track_ids"] as! [String]
    run.details = ["track_ids": ids, "folder_id": args["folder_id"] ?? NSNull(), "anchor_track_id": args["anchor_track_id"] ?? NSNull(),
                   "order_before": NSNull(), "order_after": NSNull()]
    if action == "move_to_new_folder" {
        let command = try run.locate(WorkflowQuery("menu", ["AXMenuItem"], ["move_to_new_folder"]))
        try run.press(command, phase: "open_dialog", effect: "navigation", key: "open-folder-dialog")
        let dialog = try run.claimDialog(["Move to New Folder", "移动至新文件夹", "移动到新文件夹"])
        // 26.11.2 中文界面实机：名称框的标题是“轨道名称”；类型和格式两个弹出按钮没有固定标签，标题就是当前选中的值；
        // 格式弹出按钮只在选了路由文件夹之后才出现，所以要先选类型再去找它。
        let basicLabels = ["Basic Folder", "基本文件夹"], routingLabels = ["Routing Folder", "路由文件夹"]
        do {
            let name = try run.locate(WorkflowQuery("dialog", ["AXTextField"], ["Name", "名称", "Track Name", "轨道名称"], parent: dialog.id))
            let kind = try run.locate(WorkflowQuery("dialog", ["AXPopUpButton"], ["Folder Type", "文件夹类型"] + basicLabels + routingLabels, parent: dialog.id))
            _ = try run.locate(WorkflowQuery("dialog", ["AXButton"], ["Create", "创建"], parent: dialog.id))
            try run.set(name, value: args["folder_name"]!, phase: "set_fields", effect: "navigation", key: "folder-name")
            guard workflowMatches(try run.observe(name), args["folder_name"]!) else { throw WorkflowIssue("readback_mismatch") }
            let routing = args["folder_type"] as? String == "routing"
            try workflowChoose(run, kind, labels: routing ? routingLabels : basicLabels, phase: "set_fields", effect: "navigation", key: "folder-type")
            if routing {
                let native = args["folder_format"] as! String
                let suffix = String(native.dropFirst("TFormat_".count))
                var labels = [suffix, suffix.replacingOccurrences(of: "_", with: ".")]
                if suffix == "Mono" { labels.append("单声道") }
                if suffix == "Stereo" { labels.append("立体声") }
                let format = try run.locate(WorkflowQuery("dialog", ["AXPopUpButton"], ["Format", "格式"] + workflowFolderFormatLabels, parent: dialog.id))
                let assign = try run.locate(WorkflowQuery("dialog", ["AXCheckBox"], ["Assign Tracks to New Folder", "将轨道分配至新文件夹"], parent: dialog.id))
                try workflowChoose(run, format, labels: labels, phase: "set_fields", effect: "navigation", key: "folder-format")
                // 26.11.2 实机：这个勾选框的 AXValue 不可写，只能按一下来切换，然后读回确认。
                if !workflowMatches(try run.observe(assign), args["assign_tracks_to_folder"]!) {
                    try run.press(assign, phase: "set_fields", effect: "navigation", key: "folder-routing")
                    guard workflowMatches(try run.observe(assign), args["assign_tracks_to_folder"]!) else { throw WorkflowIssue("readback_mismatch") }
                }
            }
        } catch {
            // 还没按“创建”，对话框是本工作流自己打开的：尽力按一次“取消”收尾，不把模态对话框留给用户。
            if let cancel = try? run.optional(WorkflowQuery("dialog", ["AXButton"], ["Cancel", "取消"], parent: dialog.id)) {
                try? run.press(cancel, phase: "cancel_dialog", effect: "navigation", key: "cancel-folder-dialog")
            }
            throw error
        }
        let create = try run.locate(WorkflowQuery("dialog", ["AXButton"], ["Create", "创建"], parent: dialog.id))
        try run.press(create, phase: "apply", effect: "target", key: "create-folder")
        // Parent and ordering are independently checked from the fresh PTSL track list.
        run.mark("track_parent", "unavailable"); run.mark("track_order", "not_applicable")
        return run.finish(required: ["track_parent"])
    }
    if action == "move_to_folder" || action == "move_to_top_level" {
        // 26.11.2 实机：轨道右键菜单的“移动...”子菜单列出“新文件夹...”“顶级”和全部文件夹，选中后对当前选中的所有轨道生效。
        // 这条路不用鼠标拖拽，也不要求轨道行滚在可见区域内。父文件夹由调用方事后用 PTSL 轨道列表独立核对。
        let target = (run.request.evidence["selectedTracks"] as! [WorkflowRecord])[0]
        let opener = try run.locate(WorkflowQuery("track_menu_opener", ["AXButton"], [target["name"] as! String]))
        try run.press(opener, phase: "open_window", effect: "navigation", key: "open-track-menu")
        do {
            let move = try run.locate(WorkflowQuery("popup_submenu", ["AXMenuItem"], ["Move to...", "Move To...", "Move to…", "移动...", "移动…"], parent: opener.id))
            try run.press(move, phase: "open_window", effect: "navigation", key: "open-move-submenu")
            let destination: WorkflowNode
            if action == "move_to_top_level" {
                destination = try run.locate(WorkflowQuery("popup_leaf", ["AXMenuItem"], ["Top Level", "Top level", "顶级"], parent: move.id))
            } else {
                let anchor = run.request.evidence["anchor"] as! WorkflowRecord
                destination = try run.locate(WorkflowQuery("folder_menu_item", ["AXMenuItem"], [anchor["name"] as! String], parent: move.id))
            }
            try run.press(destination, phase: "apply", effect: "target", key: action == "move_to_top_level" ? "move-to-top-level" : "move-to-folder")
        } catch {
            run.dismissMenus()
            throw error
        }
        run.mark("track_parent", "unavailable"); run.mark("track_order", "not_applicable")
        return run.finish(required: ["track_parent"])
    }
    // No single drag is issued when preservation of a multi-row selection cannot be proven.
    guard ids.count == 1 else { throw WorkflowIssue("unsupported_ui_structure") }
    let target = (run.request.evidence["selectedTracks"] as! [WorkflowRecord])[0]
    let anchor = run.request.evidence["anchor"] as! WorkflowRecord
    // 26.11.2 实机：对“行”做命中测试不过，行里的名称按钮坐标与画面一致，所以拖拽两端都落在名称按钮上。
    let source = try run.locate(WorkflowQuery("track_menu_opener", ["AXButton"], [target["name"] as! String]))
    let destination = try run.locate(WorkflowQuery("track_menu_opener", ["AXButton"], [anchor["name"] as! String]))
    try run.drag(source, destination, position: action == "move_to_folder" ? "inside" : args["position"] as! String)
    run.mark("track_parent", "unavailable"); run.mark("track_order", action == "reorder" ? "unavailable" : "not_applicable")
    return run.finish(required: action == "reorder" ? ["track_parent", "track_order"] : ["track_parent"])
}
