import Foundation

final class FakeHost: WorkflowHost {
    enum Transport { case stopped, playing, armed, unreadable }
    var values: [String: Any] = ["gain": 0.0, "point:10": 0.0, "point:20": 0.0]
    var writes: [String] = []
    var failSecond = false
    var unavailableAfterFirstPointWrite = false
    var blocked = false
    var insertionEnabled = false
    var deniedSample: String?
    var ignoreSet = false
    var changeAfterWrite = false
    var transport: Transport = .stopped
    var transportAfterFirstPointWrite: Transport?
    func check(_ request: WorkflowRequest, frontmost: Bool, owned: String?) throws { if blocked { throw WorkflowIssue("context_not_safe") } }
    func activate(_ request: WorkflowRequest) throws -> Bool { false }
    func requireStoppedUnarmed(_ request: WorkflowRequest) throws {
        guard case .stopped = transport else { throw WorkflowIssue("stopped_unarmed_transport_required") }
    }
    func find(_ request: WorkflowRequest, _ query: WorkflowQuery) throws -> WorkflowNode? {
        if query.scope == "clip" { return WorkflowNode(id: "clip", role: "AXGroup", value: nil, unit: nil) }
        if query.labels.contains("Clip Gain") { return WorkflowNode(id: "gain", role: "AXSlider", value: values["gain"], unit: "db") }
        if query.labels.contains("Clip Gain Envelope") { return WorkflowNode(id: "envelope", role: "AXGroup", value: nil, unit: nil) }
        for sample in ["10", "20", "30"] where query.labels.contains("Sample \(sample)") {
            guard let value = values["point:\(sample)"] else { return nil }
            return WorkflowNode(id: "point:\(sample)", role: "AXSlider", value: value, unit: "db")
        }
        if insertionEnabled && query.labels.contains("New Point at Sample 30") { return WorkflowNode(id: "insert:30", role: "AXGroup", value: nil, unit: nil) }
        if query.parent == "insert:30" && query.labels.contains("Gain") { return WorkflowNode(id: "gain:30", role: "AXSlider", value: values["gain:30"], unit: "db") }
        if query.parent == "insert:30" && query.labels.contains("Insert Point") { return WorkflowNode(id: "add:30", role: "AXButton", value: nil, unit: nil) }
        return nil
    }
    func read(_ request: WorkflowRequest, _ node: WorkflowNode) throws -> Any? {
        if unavailableAfterFirstPointWrite && node.id == "point:10" && writes.contains("point:10") { return nil }
        return values[node.id]
    }
    func preparePress(_ request: WorkflowRequest, _ node: WorkflowNode) throws -> () throws -> Void {
        return { [self] in
            writes.append(node.id)
            if node.id == "add:30" { values["point:30"] = values["gain:30"] }
        }
    }
    func prepareSet(_ request: WorkflowRequest, _ node: WorkflowNode, _ value: Any) throws -> () throws -> Void {
        return { [self] in
            writes.append(node.id)
            if failSecond && writes.count == 2 { throw WorkflowIssue("outcome_unknown", uncertain: true) }
            if !ignoreSet { values[node.id] = value }
            if node.id.hasPrefix("point:"),
               writes.filter({ $0.hasPrefix("point:") }).count == 1,
               let nextTransport = transportAfterFirstPointWrite {
                transport = nextTransport
            }
            if changeAfterWrite { blocked = true }
        }
    }
    func dismissMenus(_ request: WorkflowRequest) {}
    func prepareDrag(_ request: WorkflowRequest, _ source: WorkflowNode, _ destination: WorkflowNode, _ position: String) throws -> () throws -> Void {
        return { [self] in writes.append("drag") }
    }
    func checkPoint(_ request: WorkflowRequest, _ clip: WorkflowNode, _ point: WorkflowNode, _ sample: String) throws {
        if deniedSample == sample { throw WorkflowIssue("unsupported_ui_structure") }
    }
}
let now: Int64 = 1_700_000_000_000
let token = String(repeating: "a", count: 64)
let clip: WorkflowRecord = ["track_id": "track-1", "name": "Clip", "start_sample": "0", "end_sample": "100"]
func request(_ args: WorkflowRecord) -> WorkflowRecord {
    return ["id": "1", "op": "workflow", "workflowVersion": 1, "workflow": "clip_gain", "arguments": args,
            "targetEvidence": ["selectedTracks": [["id": "track-1", "name": "Track"]], "editSelection": ["startSample": "0", "endSample": "100"],
                               "expectedSelectedTrackToken": token, "expectedEditCounterToken": token],
            "expectedPid": 123, "expectedSessionToken": token, "acknowledgeForegroundControl": true,
            "transportState": "TransportStopped", "recordArmed": false, "transportObservedAt": now, "deadline": now + 8000]
}
func execute(_ raw: WorkflowRecord, _ host: FakeHost) throws -> WorkflowRecord {
    let parsed = try WorkflowRequest(raw, now: now), run = WorkflowRun(parsed, host)
    do { try run.activate(); return try runClipGainWorkflow(run) } catch { return run.fail(error) }
}
final class AtmosFixtureHost: WorkflowHost {
    enum ChannelControl { case unique, missing, ambiguous }
    var channelKind: String?
    init(channelKind: String? = "Object") { self.channelKind = channelKind }
    var channelControl: ChannelControl = .unique
    var popupUnreadable = false
    var channelAfterMenuSelection = "7"
    var hasExistingOutputAndObject = false
    var destinationReadbackUnavailableAfterWrite = false
    var readNodes: [String] = []
    var values: [String: Any] = [
        "track-format": "Mono", "renderer-mode": "External", "output-format": "Mono",
        "default-assignments": true, "output-buses": true, "channel-assignment": "1",
        "map-output": true, "destination": "Other Output", "object-path": "Other Object", "object-mode": false
    ]
    var writes: [String] = []
    var targetWrites: [String] = []
    var didCreateOutput = false
    var foundExactRendererMenuItem = false
    var defaultsReadBackFalse = false
    var popupOpenedAfterDefaultsConfirmation = false
    func check(_ request: WorkflowRequest, frontmost: Bool, owned: String?) throws {}
    func activate(_ request: WorkflowRequest) throws -> Bool { false }
    func requireStoppedUnarmed(_ request: WorkflowRequest) throws {}
    func find(_ request: WorkflowRequest, _ query: WorkflowQuery) throws -> WorkflowNode? {
        if query.scope == "track" && query.labels.contains("Track Format") {
            return WorkflowNode(id: "track-format", role: "AXStaticText", value: nil, unit: nil)
        }
        if query.scope == "track" && query.labels.contains("Object Output Path") {
            return WorkflowNode(id: "object-path", role: "AXPopUpButton", value: nil, unit: nil)
        }
        if query.scope == "track" && query.labels.contains("Bus/Object") {
            return WorkflowNode(id: "object-mode", role: "AXButton", value: nil, unit: nil)
        }
        if query.scope == "menu" && query.labels.contains("setup_io") {
            return WorkflowNode(id: "setup-io", role: "AXMenuItem", value: nil, unit: nil)
        }
        if query.scope == "new_dialog" {
            if query.labels.contains("I/O Setup") || query.labels.contains("I/O 设置") || query.labels.contains("输入/输出设置") {
                guard !didCreateOutput else { return nil }
                return WorkflowNode(id: "io-dialog", role: "AXWindow", value: nil, unit: nil)
            }
            if query.labels.contains("New Path") || query.labels.contains("新路径") {
                return WorkflowNode(id: "path-dialog", role: "AXSheet", value: nil, unit: nil)
            }
        }
        if query.scope == "popup_leaf" && query.parent == "object-path" && query.labels == ["Object 7"] {
            return WorkflowNode(id: "object-path-item", role: "AXMenuItem", value: nil, unit: nil)
        }
        if query.scope == "popup_leaf", query.parent == "channel-assignment" {
            precondition(query.uniqueIncludingDisabled)
            guard query.labels == ["7"] else { return nil }
            foundExactRendererMenuItem = true
            return WorkflowNode(id: "channel-item:7", role: "AXMenuItem", value: nil, unit: nil)
        }
        if query.scope == "child" && query.parent == "object:7" {
            if query.labels.contains("Map to Output") || query.labels.contains("映射到输出") {
                return WorkflowNode(id: "map-output", role: "AXCheckBox", value: nil, unit: nil)
            }
            if query.labels.contains("Output") || query.labels.contains("输出") {
                return WorkflowNode(id: "destination", role: "AXTextField", value: nil, unit: nil)
            }
        }
        if query.scope != "dialog" { return nil }
        if hasExistingOutputAndObject && query.parent == "object-table" && query.labels.contains("Object 7") {
            return WorkflowNode(id: "object:7", role: "AXRow", value: nil, unit: nil)
        }
        if query.parent == "io-dialog" {
            if (query.labels.contains("OK") || query.labels.contains("确定")) && query.roles.contains("AXButton") {
                return WorkflowNode(id: "commit-io", role: "AXButton", value: nil, unit: nil)
            }
            if (query.labels.contains("New Path") || query.labels.contains("新路径")) && query.roles.contains("AXButton") {
                return WorkflowNode(id: "new-path", role: "AXButton", value: nil, unit: nil)
            }
            if query.labels.contains("Renderer") && (query.roles.contains("AXStaticText") || query.roles.contains("AXTextField")) {
                return WorkflowNode(id: "renderer-mode", role: "AXStaticText", value: nil, unit: nil)
            }
            if (query.labels.contains("Output") || query.labels.contains("输出")) &&
                (query.roles.contains("AXRadioButton") || query.roles.contains("AXButton")) {
                return WorkflowNode(id: "output-page", role: "AXRadioButton", value: nil, unit: nil)
            }
            if (query.labels.contains("Output Paths") || query.labels.contains("输出路径")) &&
                (query.roles.contains("AXTable") || query.roles.contains("AXList")) {
                return WorkflowNode(id: "output-table", role: "AXTable", value: nil, unit: nil)
            }
            if (query.labels.contains("Renderer Objects") || query.labels.contains("渲染器对象")) &&
                (query.roles.contains("AXTable") || query.roles.contains("AXList")) {
                return WorkflowNode(id: "object-table", role: "AXTable", value: nil, unit: nil)
            }
            if (query.labels.contains("Renderer Channels") || query.labels.contains("渲染器声道")) &&
                (query.roles.contains("AXTable") || query.roles.contains("AXList")) {
                return WorkflowNode(id: "channel-table", role: "AXTable", value: nil, unit: nil)
            }
            if (query.labels.contains("Renderer") || query.labels.contains("渲染器")) &&
                (query.roles.contains("AXRadioButton") || query.roles.contains("AXButton")) {
                return WorkflowNode(id: "renderer-page", role: "AXRadioButton", value: nil, unit: nil)
            }
        }
        if query.parent == "path-dialog" {
            if query.labels.contains("New Path") || query.labels.contains("新路径") {
                return WorkflowNode(id: "new-path", role: "AXButton", value: nil, unit: nil)
            }
            if query.labels.contains("Name") || query.labels.contains("名称") {
                return WorkflowNode(id: "output-name", role: "AXTextField", value: nil, unit: nil)
            }
            if query.labels.contains("Format") || query.labels.contains("格式") {
                return WorkflowNode(id: "output-format", role: "AXPopUpButton", value: nil, unit: nil)
            }
            if query.labels.contains("Add Default Channel Assignments") || query.labels.contains("添加默认声道分配") {
                return WorkflowNode(id: "default-assignments", role: "AXCheckBox", value: nil, unit: nil)
            }
            if query.labels.contains("Automatically Create Associated Bus Paths") || query.labels.contains("自动创建相关总线路径") {
                return WorkflowNode(id: "output-buses", role: "AXCheckBox", value: nil, unit: nil)
            }
            if query.labels.contains("Create") || query.labels.contains("创建") {
                return WorkflowNode(id: "create-output", role: "AXButton", value: nil, unit: nil)
            }
            if query.roles.contains("AXPopUpButton") &&
                query.labels.contains(where: { ["Channel Assignment", "Channel Mapping", "Renderer Channel"].contains($0) }) {
                precondition(query.uniqueIncludingDisabled)
                switch channelControl {
                case .missing: return nil
                case .ambiguous: throw WorkflowIssue("target_ambiguous")
                case .unique: break
                }
                return WorkflowNode(id: "channel-assignment", role: "AXPopUpButton", value: nil, unit: nil)
            }
        }
        return nil
    }
    func read(_ request: WorkflowRequest, _ node: WorkflowNode) throws -> Any? {
        readNodes.append(node.id)
        if node.id == "output-table" {
            if hasExistingOutputAndObject {
                return [["name": "Object Output", "format": "Mono", "channels": [NSNumber(value: 7)]]] as [WorkflowRecord]
            }
            return [WorkflowRecord]()
        }
        if node.id == "object-table" {
            if hasExistingOutputAndObject {
                return [["name": "Object 7", "renderer_id": NSNumber(value: 7), "mapped": true, "output_name": "Object Output"]] as [WorkflowRecord]
            }
            return [WorkflowRecord]()
        }
        if node.id == "channel-table" {
            var row: WorkflowRecord = ["renderer_id": NSNumber(value: 7), "available": true]
            if let channelKind { row["kind"] = channelKind }
            return [row]
        }
        if node.id == "channel-assignment" && popupUnreadable { return nil }
        if node.id == "destination" && destinationReadbackUnavailableAfterWrite && targetWrites.contains(node.id) { return nil }
        if node.id == "default-assignments", (values[node.id] as? Bool) == false {
            defaultsReadBackFalse = true
        }
        return values[node.id]
    }
    func preparePress(_ request: WorkflowRequest, _ node: WorkflowNode) throws -> () throws -> Void {
        return { [self] in
            writes.append(node.id)
            if node.id == "channel-assignment" {
                popupOpenedAfterDefaultsConfirmation = defaultsReadBackFalse
            } else if node.id == "channel-item:7" {
                values["channel-assignment"] = channelAfterMenuSelection
            } else if node.id == "create-output" {
                targetWrites.append(node.id)
                didCreateOutput = true
            } else if node.id == "commit-io" || node.id == "object-mode" {
                targetWrites.append(node.id)
                if node.id == "object-mode" { values[node.id] = true }
            } else if node.id == "object-path-item" {
                targetWrites.append("object-path")
                values["object-path"] = "Object 7"
            }
        }
    }
    func prepareSet(_ request: WorkflowRequest, _ node: WorkflowNode, _ value: Any) throws -> () throws -> Void {
        return { [self] in
            writes.append(node.id)
            if ["create-output", "create-object", "destination", "map-output", "commit-io"].contains(node.id) {
                targetWrites.append(node.id)
            }
            values[node.id] = value
        }
    }
    func dismissMenus(_ request: WorkflowRequest) {}
    func prepareDrag(_ request: WorkflowRequest, _ source: WorkflowNode, _ destination: WorkflowNode, _ position: String) throws -> () throws -> Void {
        return { [self] in writes.append("drag") }
    }
    func checkPoint(_ request: WorkflowRequest, _ clip: WorkflowNode, _ point: WorkflowNode, _ sample: String) throws {}
}

func atmosRequest() -> WorkflowRecord {
    let args: WorkflowRecord = [
        "action": "create_map_and_assign", "track_id": "track-1", "output_name": "Object Output",
        "object_name": "Object 7", "renderer_id": 7, "acknowledge_track_is_not_lfe": true
    ]
    return [
        "id": "atmos-1", "op": "workflow", "workflowVersion": 1, "workflow": "atmos_object", "arguments": args,
        "targetEvidence": ["selectedTracks": [["id": "track-1", "name": "Track"]], "expectedSelectedTrackToken": token],
        "expectedPid": 123, "expectedSessionToken": token, "acknowledgeForegroundControl": true,
        "transportState": "TransportStopped", "recordArmed": false, "transportObservedAt": now, "deadline": now + 8000
    ]
}
func executeAtmos(_ raw: WorkflowRecord, _ host: AtmosFixtureHost) throws -> WorkflowRecord {
    let parsed = try WorkflowRequest(raw, now: now), run = WorkflowRun(parsed, host)
    do { try run.activate(); return try runAtmosWorkflow(run) } catch { return run.fail(error) }
}
final class PluginFixtureHost: WorkflowHost {
    let slotValue: Any?
    var writes: [String] = []
    var targetWrites: [String] = []
    init(slotValue: Any?) { self.slotValue = slotValue }
    func check(_ request: WorkflowRequest, frontmost: Bool, owned: String?) throws {}
    func activate(_ request: WorkflowRequest) throws -> Bool { false }
    func requireStoppedUnarmed(_ request: WorkflowRequest) throws {}
    func find(_ request: WorkflowRequest, _ query: WorkflowQuery) throws -> WorkflowNode? {
        if ["track", "track_popup"].contains(query.scope) && (query.labels.contains("Insert A") || query.labels.contains("插入 A") || query.labels.contains("插入分配 A")) {
            return WorkflowNode(id: "insert-slot", role: "AXPopUpButton", value: nil, unit: nil)
        }
        return nil
    }
    func read(_ request: WorkflowRequest, _ node: WorkflowNode) throws -> Any? { slotValue }
    func preparePress(_ request: WorkflowRequest, _ node: WorkflowNode) throws -> () throws -> Void {
        return { [self] in
            writes.append(node.id)
            if node.id == "plugin-item" { targetWrites.append(node.id) }
        }
    }
    func prepareSet(_ request: WorkflowRequest, _ node: WorkflowNode, _ value: Any) throws -> () throws -> Void {
        return { [self] in
            writes.append(node.id); targetWrites.append(node.id)
        }
    }
    func dismissMenus(_ request: WorkflowRequest) {}
    func prepareDrag(_ request: WorkflowRequest, _ source: WorkflowNode, _ destination: WorkflowNode, _ position: String) throws -> () throws -> Void {
        return { [self] in writes.append("drag") }
    }
    func checkPoint(_ request: WorkflowRequest, _ clip: WorkflowNode, _ point: WorkflowNode, _ sample: String) throws {}
}
func pluginRequest(_ pluginName: String) -> WorkflowRecord {
    let args: WorkflowRecord = ["action": "insert", "track_id": "track-1", "slot": "A", "plugin_name": pluginName]
    return [
        "id": "plugin-1", "op": "workflow", "workflowVersion": 1, "workflow": "plugin", "arguments": args,
        "targetEvidence": ["selectedTracks": [["id": "track-1", "name": "Track"]], "expectedSelectedTrackToken": token],
        "expectedPid": 123, "expectedSessionToken": token, "acknowledgeForegroundControl": true,
        "transportState": "TransportStopped", "recordArmed": false, "transportObservedAt": now, "deadline": now + 8000
    ]
}
func executePlugin(_ raw: WorkflowRecord, _ host: PluginFixtureHost) throws -> WorkflowRecord {
    let parsed = try WorkflowRequest(raw, now: now), run = WorkflowRun(parsed, host)
    do { try run.activate(); return try runPluginWorkflow(run) } catch { return run.fail(error) }
}

func rejects(_ raw: WorkflowRecord, code: String) {
    do { _ = try WorkflowRequest(raw, now: now); fatalError("accepted invalid workflow") }
    catch let error as WorkflowIssue { precondition(error.code == code) }
    catch { fatalError("unexpected parser error") }
}
let absolute: WorkflowRecord = ["action": "set_absolute", "expected_clip": clip, "gain_db": 3.0]
let host = FakeHost()
let success = try execute(request(absolute), host)
precondition(success["outcome"] as? String == "verified" && success["delivered"] as? Bool == true)
precondition(host.writes == ["gain"] && (host.values["gain"] as? Double) == 3.0)
let unchanged = try execute(request(absolute), host)
precondition(unchanged["outcome"] as? String == "already_satisfied" && host.writes == ["gain"])
let blocked = FakeHost(); blocked.blocked = true
let refused = try execute(request(absolute), blocked)
precondition(refused["outcome"] as? String == "not_sent" && blocked.writes.isEmpty)
let points: WorkflowRecord = ["action": "set_envelope_points", "expected_clip": clip,
                              "points": [["sample": "10", "gain_db": 1.0], ["sample": "20", "gain_db": 2.0]]]
let partial = FakeHost(); partial.failSecond = true
let unknown = try execute(request(points), partial)
precondition(unknown["outcome"] as? String == "outcome_unknown" && partial.writes == ["point:10", "point:20"])
let mismatchedPointReadback = FakeHost(); mismatchedPointReadback.ignoreSet = true
let mismatchedPointResult = try execute(request(points), mismatchedPointReadback)
precondition(mismatchedPointResult["outcome"] as? String == "outcome_unknown")
precondition(mismatchedPointResult["error"] as? String == "readback_mismatch" &&
             mismatchedPointResult["causeCode"] as? String == "readback_mismatch")
precondition(mismatchedPointReadback.writes == ["point:10"])
let unavailablePointReadback = FakeHost(); unavailablePointReadback.unavailableAfterFirstPointWrite = true
let unavailablePointResult = try execute(request(points), unavailablePointReadback)
precondition(unavailablePointResult["outcome"] as? String == "outcome_unknown")
precondition(unavailablePointResult["error"] as? String == "outcome_unknown" &&
             unavailablePointResult["causeCode"] as? String == "readback_unavailable")
precondition(unavailablePointReadback.writes == ["point:10"])
let unmappable = FakeHost(); unmappable.deniedSample = "20"
let notSent = try execute(request(points), unmappable)
precondition(notSent["outcome"] as? String == "not_sent" && unmappable.writes.isEmpty)
let mismatchHost = FakeHost(); mismatchHost.ignoreSet = true
let mismatch = try execute(request(absolute), mismatchHost)
precondition(mismatch["error"] as? String == "readback_mismatch" && mismatchHost.writes == ["gain"])
let switched = FakeHost(); switched.changeAfterWrite = true
let switchedResult = try execute(request(absolute), switched)
precondition(switchedResult["outcome"] as? String == "outcome_unknown" && switched.writes == ["gain"])
let inserting = FakeHost(); inserting.insertionEnabled = true; inserting.values["gain:30"] = 0.0
let insertionArgs: WorkflowRecord = ["action": "set_envelope_points", "expected_clip": clip,
                                     "points": [["sample": "30", "gain_db": 4.0]]]
let inserted = try execute(request(insertionArgs), inserting)
precondition(inserted["outcome"] as? String == "verified" && inserting.writes == ["gain:30", "add:30"])
let unsafeTransportStates: [FakeHost.Transport] = [.playing, .armed, .unreadable]
for unsafeState in unsafeTransportStates {
    let host = FakeHost(); host.transportAfterFirstPointWrite = unsafeState
    let result = try execute(request(points), host)
    precondition(result["outcome"] as? String == "outcome_unknown")
    precondition(result["causeCode"] as? String == "stopped_unarmed_transport_required")
    precondition(host.writes == ["point:10"])
}
let initiallyUnsafe = FakeHost(); initiallyUnsafe.transport = .playing
let initiallyRefused = try execute(request(points), initiallyUnsafe)
precondition(initiallyRefused["outcome"] as? String == "not_sent")
precondition(initiallyRefused["causeCode"] as? String == "stopped_unarmed_transport_required")
precondition(initiallyUnsafe.writes.isEmpty)

let rejectedChannelKinds: [(String, String?)] = [
    ("missing", nil), ("empty", ""), ("bed", "Bed"), ("unknown", "Aux"), ("unrecognized localized", "物体")
]
for (_, kind) in rejectedChannelKinds {
    let host = AtmosFixtureHost(channelKind: kind)
    let result = try executeAtmos(atmosRequest(), host)
    precondition(result["outcome"] as? String == "not_sent")
    precondition(host.targetWrites.isEmpty && !host.didCreateOutput)
}
for kind in ["Object", " object ", "oBjEcT", "对象"] {
    let host = AtmosFixtureHost(channelKind: kind)
    let result = try executeAtmos(atmosRequest(), host)
    precondition(result["outcome"] as? String == "outcome_unknown")
    precondition(host.didCreateOutput && host.targetWrites == ["create-output"])
    precondition(host.defaultsReadBackFalse && host.popupOpenedAfterDefaultsConfirmation)
    precondition(host.foundExactRendererMenuItem && host.values["channel-assignment"] as? String == "7")
    guard let defaultsIndex = host.writes.firstIndex(of: "default-assignments"),
          let popupIndex = host.writes.firstIndex(of: "channel-assignment"),
          let selectionIndex = host.writes.firstIndex(of: "channel-item:7"),
          let createIndex = host.writes.firstIndex(of: "create-output") else { fatalError("missing output-creation step") }
    precondition(defaultsIndex < popupIndex && popupIndex < selectionIndex && selectionIndex < createIndex)
}
for (control, causeCode) in [(AtmosFixtureHost.ChannelControl.missing, "unsupported_ui_structure"),
                             (.ambiguous, "target_ambiguous")] {
    let host = AtmosFixtureHost(channelKind: "Object"); host.channelControl = control
    let result = try executeAtmos(atmosRequest(), host)
    precondition(result["outcome"] as? String == "not_sent")
    precondition(result["causeCode"] as? String == causeCode)
    precondition(host.targetWrites.isEmpty && !host.didCreateOutput)
}
let unreadableChannel = AtmosFixtureHost(channelKind: "Object"); unreadableChannel.popupUnreadable = true
let unreadableChannelResult = try executeAtmos(atmosRequest(), unreadableChannel)
precondition(unreadableChannelResult["outcome"] as? String == "not_sent")
precondition(unreadableChannel.targetWrites.isEmpty && !unreadableChannel.didCreateOutput)
let mismatchedChannel = AtmosFixtureHost(channelKind: "Object"); mismatchedChannel.channelAfterMenuSelection = "8"
let mismatchedChannelResult = try executeAtmos(atmosRequest(), mismatchedChannel)
precondition(mismatchedChannelResult["outcome"] as? String == "not_sent")
precondition(mismatchedChannel.targetWrites.isEmpty && !mismatchedChannel.didCreateOutput)
let unreadableExistingMapping = AtmosFixtureHost(channelKind: "Object")
unreadableExistingMapping.hasExistingOutputAndObject = true
unreadableExistingMapping.destinationReadbackUnavailableAfterWrite = true
let unreadableExistingMappingResult = try executeAtmos(atmosRequest(), unreadableExistingMapping)
precondition(unreadableExistingMappingResult["outcome"] as? String == "outcome_unknown")
precondition(unreadableExistingMappingResult["causeCode"] as? String == "readback_unavailable")
precondition(unreadableExistingMapping.targetWrites == ["destination"])
precondition(unreadableExistingMapping.values["map-output"] as? Bool == true)
precondition(!unreadableExistingMapping.writes.contains("commit-io"))
precondition(!unreadableExistingMapping.writes.contains("object-path") &&
             !unreadableExistingMapping.writes.contains("object-mode"))

for name in ["No Insert", "no insert", "NO INSERT", "No Insert ", " No Insert", " nO iNsErT ", "无插入"] {
    let host = PluginFixtureHost(slotValue: "No Insert")
    do {
        _ = try executePlugin(pluginRequest(name), host)
        fatalError("accepted reserved plugin name")
    } catch let error as WorkflowIssue {
        precondition(error.code == "invalid_request")
    } catch {
        fatalError("unexpected plugin parser error")
    }
    precondition(host.writes.isEmpty && host.targetWrites.isEmpty)
}
for emptySlot in ["", " \t \n"] {
    let host = PluginFixtureHost(slotValue: emptySlot)
    let result = try executePlugin(pluginRequest("Compressor"), host)
    precondition(result["outcome"] as? String == "not_sent")
    precondition(host.targetWrites.isEmpty)
}
let existingPlugin = PluginFixtureHost(slotValue: "Compressor")
let existingPluginResult = try executePlugin(pluginRequest("Compressor"), existingPlugin)
precondition(existingPluginResult["outcome"] as? String == "already_satisfied")
precondition(existingPlugin.writes.isEmpty && existingPlugin.targetWrites.isEmpty)
var invalid = request(absolute); invalid["recordArmed"] = 0; rejects(invalid, code: "invalid_request")
invalid = request(absolute); invalid["coordinates"] = [1, 2]; rejects(invalid, code: "invalid_request")
invalid = request(absolute); invalid["deadline"] = now; rejects(invalid, code: "expired_deadline")
let duplicate: WorkflowRecord = ["action": "set_envelope_points", "expected_clip": clip,
                                 "points": [["sample": "10", "gain_db": 1.0], ["sample": "10", "gain_db": 2.0]]]
rejects(request(duplicate), code: "invalid_request")
// 26.11.2 中文界面：空槽值是 "unassigned"；槽上显示的名字不带格式后缀时，带后缀的请求也算同一个插件。
let suffixed = PluginFixtureHost(slotValue: "EQ3 7-Band")
let suffixedResult = try executePlugin(pluginRequest("EQ3 7-Band (单声道)"), suffixed)
precondition(suffixedResult["outcome"] as? String == "already_satisfied" && suffixed.writes.isEmpty)
let unassigned = PluginFixtureHost(slotValue: "unassigned")
let unassignedResult = try executePlugin(pluginRequest("Compressor"), unassigned)
precondition(unassigned.writes == ["insert-slot"] && unassigned.targetWrites.isEmpty)
precondition(unassignedResult["outcome"] as? String == "not_sent" && unassignedResult["causeCode"] as? String == "target_not_found")
print("workflow parser and state machine fixtures passed")

// 走带按钮取值：Pro Tools 26.11.2 实机读到的字符串形态。
precondition(workflowTransportToggleOn("loop") == false)
precondition(workflowTransportToggleOn("loop selected") == true)
precondition(workflowTransportToggleOn("") == false)
precondition(workflowTransportToggleOn("Record Button") == false)
precondition(workflowTransportToggleOn("Record Button Selected") == true)
precondition(workflowTransportToggleOn(NSNumber(value: true)) == true)
precondition(workflowTransportToggleOn(NSNumber(value: false)) == false)
precondition(workflowTransportToggleOn(NSNumber(value: 0.5)) == nil)
precondition(workflowTransportToggleOn(nil) == nil)
