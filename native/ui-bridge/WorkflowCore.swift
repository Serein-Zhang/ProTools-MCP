import Foundation
import CoreFoundation

typealias WorkflowRecord = [String: Any]

struct WorkflowIssue: Error {
    let code: String
    let uncertain: Bool
    init(_ code: String, uncertain: Bool = false) { self.code = code; self.uncertain = uncertain }
}

private func workflowObject(_ value: Any?) -> WorkflowRecord? { value as? WorkflowRecord }
private func workflowBool(_ value: Any?) -> Bool? {
    guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
    return number.boolValue
}
private func workflowInteger(_ value: Any?) -> Int64? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite,
          number.doubleValue.rounded() == number.doubleValue, number.doubleValue >= Double(Int64.min), number.doubleValue < Double(Int64.max) else { return nil }
    return number.int64Value
}
private func workflowNumber(_ value: Any?) -> Double? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite else { return nil }
    return number.doubleValue
}
private func workflowText(_ value: Any?) -> String? {
    guard let value = value as? String, !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          value.utf16.count <= 256, value.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }) else { return nil }
    return value
}
private func workflowSample(_ value: Any?) -> Int64? {
    guard let value = value as? String, value.range(of: "^(0|[1-9][0-9]*)$", options: .regularExpression) != nil,
          let number = Int64(value), number >= 0 else { return nil }
    return number
}
private func workflowKeys(_ object: WorkflowRecord, _ required: Set<String>, _ optional: Set<String> = []) -> Bool {
    let keys = Set(object.keys)
    return required.isSubset(of: keys) && keys.isSubset(of: required.union(optional))
}

// 26.11.2 中文界面实测：空插入槽按钮的值是 "unassigned"，菜单里的“无”项写作“无insert”。
let workflowEmptyPluginLabels = ["No Insert", "无插入", "无插件", "unassigned", "无insert", "No insert"]
func workflowReservedPluginName(_ name: String) -> Bool {
    let value = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return value.isEmpty || workflowEmptyPluginLabels.contains { $0.lowercased() == value } ||
        ["no plugin", "no plug-in", "none", "empty", "-", "–", "—", "无", "空槽", "无插入项"].contains(value)
}

struct WorkflowRequest {
    let id: Any
    let workflow: String
    let arguments: WorkflowRecord
    let evidence: WorkflowRecord
    let pid: Int32
    let token: String
    let observedAt: Int64
    let deadline: Int64

    init(_ raw: WorkflowRecord, now: Int64) throws {
        let required: Set<String> = ["id", "op", "workflowVersion", "workflow", "arguments", "targetEvidence", "expectedPid", "expectedSessionToken", "acknowledgeForegroundControl", "transportState", "recordArmed", "transportObservedAt", "deadline"]
        guard workflowKeys(raw, required), raw["op"] as? String == "workflow", workflowInteger(raw["workflowVersion"]) == 1,
              let workflow = raw["workflow"] as? String, ["clip_gain", "send", "plugin", "track_structure", "atmos_object"].contains(workflow),
              let arguments = workflowObject(raw["arguments"]), let evidence = workflowObject(raw["targetEvidence"]),
              let pidValue = workflowInteger(raw["expectedPid"]), pidValue > 0, pidValue <= Int64(Int32.max),
              let token = raw["expectedSessionToken"] as? String, token.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
              workflowBool(raw["acknowledgeForegroundControl"]) == true, let transport = raw["transportState"] as? String,
              let armed = workflowBool(raw["recordArmed"]), let observed = workflowInteger(raw["transportObservedAt"]),
              let deadline = workflowInteger(raw["deadline"]), observed > 0, deadline >= observed, deadline - observed <= 8000,
              raw["id"] is String || workflowInteger(raw["id"]) != nil else { throw WorkflowIssue("invalid_request") }
        guard transport == "TransportStopped", !armed else { throw WorkflowIssue("stopped_unarmed_transport_required") }
        guard deadline > now else { throw WorkflowIssue("expired_deadline") }
        guard observed <= now, now - observed <= 1000 else { throw WorkflowIssue("stopped_unarmed_transport_required") }
        self.id = raw["id"]!; self.workflow = workflow; self.arguments = arguments; self.evidence = evidence
        self.pid = Int32(pidValue); self.token = token; self.observedAt = observed; self.deadline = deadline
        try validate()
    }

    private func validate() throws {
        guard workflowKeys(evidence, ["selectedTracks", "expectedSelectedTrackToken"], ["anchor", "editSelection", "expectedEditCounterToken"]),
              let trackToken = evidence["expectedSelectedTrackToken"] as? String, trackToken.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
              let tracks = evidence["selectedTracks"] as? [WorkflowRecord], !tracks.isEmpty, tracks.count <= 16,
              tracks.allSatisfy({ workflowKeys($0, ["id", "name"]) && workflowText($0["id"]) != nil && workflowText($0["name"]) != nil }),
              Set(tracks.compactMap { $0["id"] as? String }).count == tracks.count,
              Set(tracks.compactMap { $0["name"] as? String }).count == tracks.count,
              let action = arguments["action"] as? String else { throw WorkflowIssue("invalid_request") }
        let ids = tracks.compactMap { $0["id"] as? String }
        if workflow != "track_structure" && tracks.count != 1 { throw WorkflowIssue("invalid_request") }
        if workflow == "clip_gain" {
            let common: Set<String> = ["action", "expected_clip"]
            let extra: Set<String>
            switch action { case "read", "clear_envelope": extra = []; case "set_absolute": extra = ["gain_db"]
            case "set_display": extra = ["view", "visible"]; case "set_bypass": extra = ["bypassed"]
            case "set_envelope_points": extra = ["points"]; default: throw WorkflowIssue("invalid_request") }
            guard workflowKeys(arguments, common.union(extra)), let clip = workflowObject(arguments["expected_clip"]),
                  workflowKeys(clip, ["track_id", "name", "start_sample", "end_sample"]), clip["track_id"] as? String == ids[0],
                  workflowText(clip["name"]) != nil, let start = workflowSample(clip["start_sample"]), let end = workflowSample(clip["end_sample"]), start < end,
                  let selection = workflowObject(evidence["editSelection"]), workflowKeys(selection, ["startSample", "endSample"]),
                  let selectionStart = workflowSample(selection["startSample"]), let selectionEnd = workflowSample(selection["endSample"]), selectionStart <= selectionEnd,
                  let counterToken = evidence["expectedEditCounterToken"] as? String, counterToken.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
                  evidence["anchor"] == nil else { throw WorkflowIssue("invalid_request") }
            if action == "set_absolute" && workflowNumber(arguments["gain_db"]) == nil { throw WorkflowIssue("invalid_request") }
            if action == "set_display" && (!(["line", "info"].contains(arguments["view"] as? String ?? "")) || workflowBool(arguments["visible"]) == nil) { throw WorkflowIssue("invalid_request") }
            if action == "set_bypass" && workflowBool(arguments["bypassed"]) == nil { throw WorkflowIssue("invalid_request") }
            if action == "set_envelope_points" {
                guard let points = arguments["points"] as? [WorkflowRecord], !points.isEmpty, points.count <= 16 else { throw WorkflowIssue("invalid_request") }
                var previous: Int64 = -1
                for point in points {
                    guard workflowKeys(point, ["sample", "gain_db"]), let time = workflowSample(point["sample"]), time >= start, time < end, time > previous,
                          workflowNumber(point["gain_db"]) != nil else { throw WorkflowIssue("invalid_request") }
                    previous = time
                }
            }
        } else if workflow == "send" || workflow == "plugin" {
            let base: Set<String> = workflow == "send" ? ["action", "track_id", "slot"] : ["action", "track_id", "slot", "plugin_name"]
            let extra: Set<String>
            if workflow == "send" {
                switch action { case "assign": extra = ["destination"]; case "read_level": extra = []; case "set_level": extra = ["value", "value_unit"]; default: throw WorkflowIssue("invalid_request") }
            } else {
                switch action { case "insert", "remove", "open": extra = []; case "read_parameter": extra = ["parameter_label"]; case "set_parameter": extra = ["parameter_label", "value"]; default: throw WorkflowIssue("invalid_request") }
            }
            guard workflowKeys(arguments, base.union(extra)), arguments["track_id"] as? String == ids[0],
                  let slot = arguments["slot"] as? String, ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"].contains(slot),
                  evidence.count == 2 else { throw WorkflowIssue("invalid_request") }
            if workflow == "plugin" {
                guard let name = workflowText(arguments["plugin_name"]), !workflowReservedPluginName(name) else { throw WorkflowIssue("invalid_request") }
            }
            if action == "read_parameter" || action == "set_parameter" { if workflowText(arguments["parameter_label"]) == nil { throw WorkflowIssue("invalid_request") } }
            if action == "set_parameter" && workflowNumber(arguments["value"]) == nil && workflowBool(arguments["value"]) == nil && workflowText(arguments["value"]) == nil { throw WorkflowIssue("invalid_request") }
            if action == "set_level" && (workflowNumber(arguments["value"]) == nil || !["db", "ax_value"].contains(arguments["value_unit"] as? String ?? "")) { throw WorkflowIssue("invalid_request") }
            if action == "assign" {
                guard let destination = workflowObject(arguments["destination"]), let kind = destination["kind"] as? String,
                      workflowText(destination["name"]) != nil else { throw WorkflowIssue("invalid_request") }
                if kind == "new_aux" { guard workflowKeys(destination, ["kind", "name", "format"]), ["mono", "stereo"].contains(destination["format"] as? String ?? "") else { throw WorkflowIssue("invalid_request") } }
                else if !["bus", "output"].contains(kind) || !workflowKeys(destination, ["kind", "name"]) { throw WorkflowIssue("invalid_request") }
            }
        } else if workflow == "track_structure" {
            guard let source = arguments["track_ids"] as? [String], source.count == ids.count, Set(source) == Set(ids) else { throw WorkflowIssue("invalid_request") }
            switch action {
            case "move_to_new_folder":
                guard let kind = arguments["folder_type"] as? String, workflowText(arguments["folder_name"]) != nil, evidence.count == 2 else { throw WorkflowIssue("invalid_request") }
                if kind == "basic" { guard workflowKeys(arguments, ["action", "track_ids", "folder_name", "folder_type"]) else { throw WorkflowIssue("invalid_request") } }
                else if kind == "routing" {
                    let formats = ["Mono", "Stereo", "LCR", "LCRS", "Quad", "5_0", "5_1", "5_0_2", "5_1_2", "5_0_4", "5_1_4", "6_0", "6_1", "7_0", "7_1", "7_0_SDDS", "7_1_SDDS", "7_0_2", "7_1_2", "7_0_4", "7_1_4", "7_0_6", "7_1_6", "9_0_4", "9_1_4", "9_0_6", "9_1_6", "1stOrderAmbisonics", "2ndOrderAmbisonics", "3rdOrderAmbisonics", "4thOrderAmbisonics", "5thOrderAmbisonics", "6thOrderAmbisonics", "7thOrderAmbisonics", "None", "2_1", "Overhead"].map { "TFormat_" + $0 }
                    guard workflowKeys(arguments, ["action", "track_ids", "folder_name", "folder_type", "folder_format", "assign_tracks_to_folder"]),
                          let format = arguments["folder_format"] as? String, formats.contains(format),
                          workflowBool(arguments["assign_tracks_to_folder"]) != nil else { throw WorkflowIssue("invalid_request") }
                }
                else { throw WorkflowIssue("invalid_request") }
            case "move_to_top_level":
                guard workflowKeys(arguments, ["action", "track_ids"]), evidence.count == 2 else { throw WorkflowIssue("invalid_request") }
            case "move_to_folder", "reorder":
                let field = action == "move_to_folder" ? "folder_id" : "anchor_track_id"
                let required: Set<String> = action == "move_to_folder" ? ["action", "track_ids", field] : ["action", "track_ids", field, "position"]
                guard workflowKeys(arguments, required), let anchor = workflowObject(evidence["anchor"]), workflowKeys(anchor, ["id", "name", "parentId"]),
                      workflowText(anchor["id"]) != nil, workflowText(anchor["name"]) != nil, anchor["id"] as? String == arguments[field] as? String,
                      !ids.contains(anchor["id"] as? String ?? ""), evidence.count == 3,
                      anchor["parentId"] is NSNull || anchor["parentId"] is String else { throw WorkflowIssue("invalid_request") }
                if action == "reorder" && !["before", "after"].contains(arguments["position"] as? String ?? "") { throw WorkflowIssue("invalid_request") }
            default: throw WorkflowIssue("invalid_request")
            }
        } else if action == "assign_object" {
            guard workflowKeys(arguments, ["action", "track_id", "object_name", "acknowledge_track_is_not_lfe"]),
                  arguments["track_id"] as? String == ids[0], workflowText(arguments["object_name"]) != nil,
                  workflowBool(arguments["acknowledge_track_is_not_lfe"]) == true, evidence.count == 2 else { throw WorkflowIssue("invalid_request") }
        } else {
            guard action == "create_map_and_assign", workflowKeys(arguments, ["action", "track_id", "output_name", "object_name", "renderer_id", "acknowledge_track_is_not_lfe"], ["object_group"]),
                  arguments["track_id"] as? String == ids[0], workflowText(arguments["output_name"]) != nil, workflowText(arguments["object_name"]) != nil,
                  let renderer = workflowInteger(arguments["renderer_id"]), renderer >= 1, renderer <= 128,
                  workflowBool(arguments["acknowledge_track_is_not_lfe"]) == true, evidence.count == 2,
                  arguments["object_group"] == nil || workflowText(arguments["object_group"]) != nil else { throw WorkflowIssue("invalid_request") }
        }
    }
}

struct WorkflowQuery {
    let scope: String
    let roles: [String]
    let labels: [String]
    let parent: String?
    let uniqueIncludingDisabled: Bool
    init(_ scope: String, _ roles: [String], _ labels: [String], parent: String? = nil, uniqueIncludingDisabled: Bool = false) {
        self.scope = scope; self.roles = roles; self.labels = labels; self.parent = parent
        self.uniqueIncludingDisabled = uniqueIncludingDisabled
    }
}
struct WorkflowNode { let id: String; let role: String; let value: Any?; let unit: String? }
protocol WorkflowHost {
    func check(_ request: WorkflowRequest, frontmost: Bool, owned: String?) throws
    func requireStoppedUnarmed(_ request: WorkflowRequest) throws
    func activate(_ request: WorkflowRequest) throws -> Bool
    func find(_ request: WorkflowRequest, _ query: WorkflowQuery) throws -> WorkflowNode?
    func read(_ request: WorkflowRequest, _ node: WorkflowNode) throws -> Any?
    /// 读已登记元素的当前值，不按选中状态重新定位（只用于目标动作改变了选中之后的读回）。
    func readRegistered(_ request: WorkflowRequest, _ node: WorkflowNode) throws -> Any?
    // Preparation resolves the destination and makes no mutations. Only the returned action may dispatch.
    func preparePress(_ request: WorkflowRequest, _ node: WorkflowNode) throws -> () throws -> Void
    func prepareSet(_ request: WorkflowRequest, _ node: WorkflowNode, _ value: Any) throws -> () throws -> Void
    func prepareDrag(_ request: WorkflowRequest, _ source: WorkflowNode, _ destination: WorkflowNode, _ position: String) throws -> () throws -> Void
    func checkPoint(_ request: WorkflowRequest, _ clip: WorkflowNode, _ point: WorkflowNode, _ sample: String) throws
    // Best effort: close a popup menu this workflow left open. Must never act while any dialog is open.
    func dismissMenus(_ request: WorkflowRequest)
}
extension WorkflowHost {
    func readRegistered(_ request: WorkflowRequest, _ node: WorkflowNode) throws -> Any? { try read(request, node) }
}
final class WorkflowRun {
    let request: WorkflowRequest
    let host: WorkflowHost
    var stages: [WorkflowRecord] = []
    var readback: WorkflowRecord = [:]
    var details: WorkflowRecord = [:]
    var foregroundEffect: Any = false
    private var attempted = Set<String>()
    private var targetAttempts = 0
    private var targetConfirmed = 0
    private(set) var owned: String?
    init(_ request: WorkflowRequest, _ host: WorkflowHost) { self.request = request; self.host = host }
    func guardContext(frontmost: Bool = true) throws { try host.check(request, frontmost: frontmost, owned: owned) }
    func activate() throws {
        try guardContext(frontmost: false)
        try host.requireStoppedUnarmed(request)
        stages.append(["phase": "guard", "effect": "navigation", "status": "observed"])
        do {
            let changed = try host.activate(request)
            foregroundEffect = changed
            stages.append(["phase": "activate", "effect": "foreground", "status": changed ? "acknowledged" : "not_needed"])
        } catch { foregroundEffect = NSNull(); stages.append(["phase": "activate", "effect": "foreground", "status": "uncertain"]); throw WorkflowIssue("context_not_safe", uncertain: true) }
        // 26.11.2 实机：刚切到前台的一小段时间里菜单状态还没稳定，会话令牌会短暂读不到。
        // 只在确实切过前台时等一等，且只容忍“会话读不到”和“焦点还没落定”这两种情况；这时还没有发出任何操作。
        if foregroundEffect as? Bool == true {
            let until = Date().addingTimeInterval(1.2)
            while true {
                do { try guardContext(); break }
                catch let issue as WorkflowIssue where (issue.code == "session_changed" || issue.code == "context_not_safe") && Date() < until {
                    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
                }
            }
            return
        }
        try guardContext()
    }
    func locate(_ query: WorkflowQuery) throws -> WorkflowNode {
        try guardContext()
        guard let node = try host.find(request, query) else {
            stages.append(["phase": "locate", "effect": "navigation", "status": "blocked", "detail_code": "unsupported_ui_structure"])
            throw WorkflowIssue("unsupported_ui_structure")
        }
        stages.append(["phase": "locate", "effect": "navigation", "status": "observed"])
        return node
    }
    func optional(_ query: WorkflowQuery) throws -> WorkflowNode? {
        try guardContext()
        return try host.find(request, query)
    }
    /// 目标动作本身会改变选中（如新建辅助轨会被一并选中）时的读回：不做选中检查，也不按选中重新定位。
    func observeAfterSelectionChange(_ node: WorkflowNode) throws -> Any? {
        let value = try host.readRegistered(request, node)
        stages.append(["phase": "readback", "effect": "navigation", "status": value == nil ? "blocked" : "observed"])
        return value
    }
    func observe(_ node: WorkflowNode) throws -> Any? {
        try guardContext()
        let value = try host.read(request, node)
        stages.append(["phase": targetAttempts > 0 ? "readback" : "locate", "effect": "navigation", "status": value == nil ? "blocked" : "observed"])
        return value
    }
    func checkPoint(_ clip: WorkflowNode, _ point: WorkflowNode, sample: String) throws {
        try guardContext(); try host.checkPoint(request, clip, point, sample)
    }
    func claimDialog(_ labels: [String]) throws -> WorkflowNode {
        // 26.11.2 实机：从发送菜单选“新轨道...”后，对话框要过几百毫秒才出现；只查一次会误判为结构不符。
        // 菜单收起到对话框出现之间，“关闭工程”已变灰而模态窗口还没出来，工程是否打开会短暂判断不了；
        // 等待期间把这种过渡状态当作“还没出现”，到期仍判断不了才报出。
        let query = WorkflowQuery("new_dialog", ["AXWindow", "AXSheet"], labels)
        let until = Date().addingTimeInterval(4.0)
        var found: WorkflowNode?
        while true {
            do { found = try host.find(request, query) }
            catch let issue as WorkflowIssue where ["session_open_state_unknown", "session_reports_closed", "session_token_unavailable"].contains(where: { issue.code.hasPrefix($0) }) && Date() < until { found = nil }
            if found != nil || Date() >= until { break }
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
        }
        guard let dialog = found else { throw WorkflowIssue("dialog_not_found") }
        own(dialog)
        try guardContext()
        return dialog
    }
    func dismissMenus() { host.dismissMenus(request) }
    func own(_ node: WorkflowNode) { owned = node.id }
    func releaseOwned() { owned = nil }
    func mark(_ axis: String, _ status: String, _ evidence: WorkflowRecord? = nil) {
        var entry: WorkflowRecord = ["status": status]; if let evidence { entry["evidence"] = evidence }; readback[axis] = entry
    }
    func press(_ node: WorkflowNode, phase: String, effect: String, key: String) throws { try mutate(node, nil, phase: phase, effect: effect, key: key) }
    func set(_ node: WorkflowNode, value: Any, phase: String, effect: String, key: String) throws { try mutate(node, value, phase: phase, effect: effect, key: key) }
    private func mutate(_ node: WorkflowNode, _ value: Any?, phase: String, effect: String, key: String) throws {
        try guardContext()
        guard attempted.insert(key).inserted else { throw WorkflowIssue("invalid_request") }
        if effect == "target" { targetAttempts += 1 }
        do {
            let dispatch: () throws -> Void
            if let value { dispatch = try host.prepareSet(request, node, value) }
            else { dispatch = try host.preparePress(request, node) }
            try host.requireStoppedUnarmed(request)
            try dispatch()
            if value != nil {
                // 26.11.2 实机：往文本框里输入（尤其是中文）之后，键盘焦点会短暂读不到。等它落定再继续；
                // 这里不抛错，落不定的话下一步自己的上下文检查会拒绝。
                let until = Date().addingTimeInterval(0.8)
                while (try? guardContext()) == nil && Date() < until { RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05)) }
            }
            if effect == "target" { targetConfirmed += 1 }
            if phase == "open_window" || phase == "open_dialog" { foregroundEffect = true }
            stages.append(["phase": phase, "effect": effect, "status": "acknowledged"])
        } catch {
            let issue = error as? WorkflowIssue ?? WorkflowIssue("outcome_unknown", uncertain: true)
            if !issue.uncertain {
                if effect == "target" { targetAttempts -= 1 }
                var stage: WorkflowRecord = ["phase": phase, "effect": effect, "status": "blocked", "detail_code": issue.code]
                if key.hasPrefix("point:") { stage["sample"] = String(key.dropFirst(6)) }
                stages.append(stage); throw issue
            }
            if phase == "open_window" || phase == "open_dialog" { foregroundEffect = NSNull() }
            var stage: WorkflowRecord = ["phase": phase, "effect": effect, "status": "uncertain"]
            if key.hasPrefix("point:") { stage["sample"] = String(key.dropFirst(6)) }
            stages.append(stage); throw issue
        }
        if key.hasPrefix("point:") { stages[stages.count - 1]["sample"] = String(key.dropFirst(6)) }
    }
    func drag(_ source: WorkflowNode, _ destination: WorkflowNode, position: String) throws {
        try guardContext(); guard attempted.insert("drag").inserted else { throw WorkflowIssue("invalid_request") }
        targetAttempts += 1
        do {
            let dispatch = try host.prepareDrag(request, source, destination, position)
            try host.requireStoppedUnarmed(request)
            try dispatch()
            targetConfirmed += 1
            stages.append(["phase": "drag", "effect": "target", "status": "acknowledged"])
        } catch {
            let issue = error as? WorkflowIssue ?? WorkflowIssue("outcome_unknown", uncertain: true)
            if !issue.uncertain { targetAttempts -= 1 }
            stages.append(["phase": "drag", "effect": "target", "status": issue.uncertain ? "uncertain" : "blocked", "detail_code": issue.code])
            throw issue
        }
    }
    func finish(read: Bool = false, already: Bool = false, required: [String]) -> WorkflowRecord {
        let verified = required.allSatisfy { (readback[$0] as? WorkflowRecord)?["status"] as? String == "matched" }
        let outcome = verified ? (read ? "observed" : already ? "already_satisfied" : "verified") : "delivered_unverified"
        return ["id": request.id, "ok": true, "delivered": targetAttempts > 0, "verified": verified, "outcome": outcome,
                "stages": stages, "foregroundEffect": foregroundEffect, "readback": readback, "details": details]
    }
    func fail(_ error: Error) -> WorkflowRecord {
        let issue = error as? WorkflowIssue ?? WorkflowIssue("unsupported_ui_structure")
        let unknown = issue.uncertain || targetAttempts > 0
        let delivered: Any = unknown ? NSNull() : false
        return ["id": request.id, "ok": false, "delivered": delivered, "verified": false,
                "outcome": unknown ? "outcome_unknown" : "not_sent", "error": issue.code == "readback_mismatch" ? issue.code : (unknown ? "outcome_unknown" : issue.code),
                "causeCode": issue.code, "stages": stages, "foregroundEffect": foregroundEffect, "readback": readback, "details": details]
    }
}

func workflowMatches(_ actual: Any?, _ expected: Any) -> Bool {
    guard let actual else { return false }
    if let a = actual as? NSNumber, let b = expected as? NSNumber {
        if CFGetTypeID(a) == CFBooleanGetTypeID() || CFGetTypeID(b) == CFBooleanGetTypeID() {
            return CFGetTypeID(a) == CFBooleanGetTypeID() && CFGetTypeID(b) == CFBooleanGetTypeID() && a.boolValue == b.boolValue
        }
        return a.doubleValue.isFinite && b.doubleValue.isFinite && a.doubleValue == b.doubleValue
    }
    if let a = actual as? String, let b = expected as? String { return a == b }
    return false
}
func workflowVerify(_ run: WorkflowRun, _ axis: String, _ node: WorkflowNode, expected: Any) throws {
    let observed = try run.observe(node)
    guard observed != nil else { run.mark(axis, "unavailable"); return }
    guard workflowMatches(observed, expected) else { run.mark(axis, "mismatch"); throw WorkflowIssue("readback_mismatch") }
    run.mark(axis, "matched", ["value": observed!])
}

@discardableResult
func workflowChoose(_ run: WorkflowRun, _ node: WorkflowNode, labels: [String], phase: String, effect: String, key: String) throws -> Bool {
    guard let before = try run.observe(node) as? String else { throw WorkflowIssue("unsupported_ui_structure") }
    if labels.contains(before) { return false }
    guard node.role == "AXPopUpButton" else { throw WorkflowIssue("unsupported_ui_structure") }
    try run.press(node, phase: "open_window", effect: "navigation", key: key + ":open")
    let item: WorkflowNode
    do { item = try run.locate(WorkflowQuery("popup_leaf", ["AXMenuItem"], labels, parent: node.id)) }
    catch {
        // 菜单已经展开但没有要的那一项：重选原来的值把菜单收起来（等于什么都没改），不把展开的菜单留在屏幕上。
        if let same = try? run.optional(WorkflowQuery("popup_leaf", ["AXMenuItem"], [before], parent: node.id)) {
            try? run.press(same, phase: "close_popup", effect: "navigation", key: key + ":restore")
        }
        throw error
    }
    try run.press(item, phase: phase, effect: effect, key: key + ":select")
    // 选完后菜单收起、按钮换值需要一点时间。
    let until = Date().addingTimeInterval(0.8)
    while true {
        if let after = try run.observe(node) as? String, labels.contains(after) { return true }
        guard Date() < until else { throw WorkflowIssue("readback_mismatch") }
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
    }
}

/// 走带按钮是否点亮。布尔值按原样；字符串里带 "selected" 一词算点亮（26.11.2 播放键实测），
/// 其他字符串（空串、"loop"、"Record Button"）算未点亮；读不到值返回 nil，由调用方拒绝。
/// 录音键点亮时的取值未实机确认，按同一约定判断；录音待命另由 PTSL 读回把关。
func workflowTransportToggleOn(_ value: Any?) -> Bool? {
    if let number = value as? NSNumber, !(value is String) {
        guard number.doubleValue == 0 || number.doubleValue == 1 else { return nil }
        return number.boolValue
    }
    guard let string = value as? String else { return nil }
    return string.lowercased().split(whereSeparator: { $0 == " " || $0 == "\t" || $0 == "\n" }).contains("selected")
}
