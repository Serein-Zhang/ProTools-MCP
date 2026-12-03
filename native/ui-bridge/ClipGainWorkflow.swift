import Foundation

func runClipGainWorkflow(_ run: WorkflowRun) throws -> WorkflowRecord {
    let args = run.request.arguments, clip = args["expected_clip"] as! WorkflowRecord
    let action = args["action"] as! String
    let target = try run.locate(WorkflowQuery("clip", ["AXGroup", "AXRow"], [clip["name"] as! String]))
    run.details = ["clip": clip, "gain_before_db": NSNull(), "gain_after_db": NSNull()]
    run.mark("clip_identity", "matched", ["name": clip["name"]!, "start_sample": clip["start_sample"]!, "end_sample": clip["end_sample"]!])
    if action == "read" || action == "set_absolute" {
        let control = try run.locate(WorkflowQuery("child", ["AXSlider", "AXTextField", "AXValueIndicator"], ["Clip Gain", "片段增益"], parent: target.id))
        guard control.unit == "db", let before = try run.observe(control) as? NSNumber else { throw WorkflowIssue("unsupported_ui_structure") }
        run.details["gain_before_db"] = before
        if action == "read" {
            run.details["gain_after_db"] = before; run.mark("gain", "matched", ["value": before, "unit": "db"])
            return run.finish(read: true, required: ["clip_identity", "gain"])
        }
        let wanted = args["gain_db"]!
        if workflowMatches(before, wanted) { run.details["gain_after_db"] = before; run.mark("gain", "matched", ["value": before, "unit": "db"]); return run.finish(already: true, required: ["clip_identity", "gain"]) }
        try run.set(control, value: wanted, phase: "apply", effect: "target", key: "clip-gain")
        try workflowVerify(run, "gain", control, expected: wanted)
        run.details["gain_after_db"] = try run.observe(control) ?? NSNull()
        return run.finish(required: ["clip_identity", "gain"])
    }
    if action == "set_display" || action == "set_bypass" {
        let view = args["view"] as? String
        let key = action == "set_bypass" ? "clip_gain_bypass" : view == "line" ? "clip_gain_line" : "clip_gain_info"
        let menu = try run.locate(WorkflowQuery("menu", ["AXMenuItem"], [key]))
        guard let before = try run.observe(menu) as? Bool else { throw WorkflowIssue("unsupported_ui_structure") }
        let wanted = (action == "set_bypass" ? args["bypassed"] : args["visible"]) as! Bool
        let axis = action == "set_bypass" ? "bypass" : "display"
        if before == wanted { run.mark(axis, "matched", ["value": before]); return run.finish(already: true, required: ["clip_identity", axis]) }
        try run.press(menu, phase: "apply", effect: "target", key: key)
        try workflowVerify(run, axis, menu, expected: wanted)
        return run.finish(required: ["clip_identity", axis])
    }
    let envelope = try run.locate(WorkflowQuery("child", ["AXGroup", "AXList"], ["Clip Gain Envelope", "片段增益包络"], parent: target.id))
    if action == "clear_envelope" {
        guard let before = try run.observe(envelope) as? [WorkflowRecord] else { throw WorkflowIssue("unsupported_ui_structure") }
        if before.isEmpty { run.mark("envelope", "matched", ["points": []]); return run.finish(already: true, required: ["clip_identity", "envelope"]) }
        let clear = try run.locate(WorkflowQuery("menu", ["AXMenuItem"], ["clip_gain_clear_envelope"]))
        try run.press(clear, phase: "apply", effect: "target", key: "clear-envelope")
        guard let after = try run.observe(envelope) as? [WorkflowRecord] else { run.mark("envelope", "unavailable"); return run.finish(required: ["clip_identity", "envelope"]) }
        guard after.isEmpty else { run.mark("envelope", "mismatch"); throw WorkflowIssue("readback_mismatch") }
        run.mark("envelope", "matched", ["points": []]); return run.finish(required: ["clip_identity", "envelope"])
    }
    let points = args["points"] as! [WorkflowRecord]
    struct PointPlan {
        var current: WorkflowNode?
        let insertion: WorkflowNode?
        let gain: WorkflowNode?
        let button: WorkflowNode?
    }
    // Resolve and hit-test all exact point targets before any point is changed.
    var plans = try points.map { point -> PointPlan in
        let sample = point["sample"] as! String
        let query = WorkflowQuery("child", ["AXSlider", "AXTextField", "AXValueIndicator"], ["Sample \(sample)", "采样 \(sample)"], parent: envelope.id)
        if let node = try run.optional(query) {
            guard node.unit == "db", try run.observe(node) is NSNumber else { throw WorkflowIssue("unsupported_ui_structure") }
            try run.checkPoint(target, node, sample: sample)
            return PointPlan(current: node, insertion: nil, gain: nil, button: nil)
        }
        let insertion = try run.locate(WorkflowQuery("child", ["AXGroup"], ["New Point at Sample \(sample)", "在采样 \(sample) 处新建点"], parent: envelope.id))
        let gain = try run.locate(WorkflowQuery("child", ["AXSlider", "AXTextField", "AXValueIndicator"], ["Gain", "增益"], parent: insertion.id))
        let button = try run.locate(WorkflowQuery("child", ["AXButton"], ["Insert Point", "插入点"], parent: insertion.id))
        guard gain.unit == "db", try run.observe(gain) is NSNumber else { throw WorkflowIssue("unsupported_ui_structure") }
        try run.checkPoint(target, insertion, sample: sample)
        return PointPlan(current: nil, insertion: insertion, gain: gain, button: button)
    }
    func verifyPoint(_ node: WorkflowNode?, sample: String, value: Any) throws {
        guard let node, let actual = try run.observe(node) else {
            run.mark("envelope", "unavailable", ["sample": sample])
            throw WorkflowIssue("readback_unavailable")
        }
        guard workflowMatches(actual, value) else {
            run.mark("envelope", "mismatch", ["sample": sample])
            throw WorkflowIssue("readback_mismatch")
        }
    }
    var changed = false
    for (index, point) in points.enumerated() {
        let sample = point["sample"] as! String, value = point["gain_db"]!
        if let node = plans[index].current {
            try run.checkPoint(target, node, sample: sample)
            if !workflowMatches(try run.observe(node), value) {
                try run.set(node, value: value, phase: "apply", effect: "target", key: "point:\(sample)"); changed = true
                try verifyPoint(node, sample: sample, value: value)
            }
        } else {
            let insertion = plans[index].insertion!, gain = plans[index].gain!, button = plans[index].button!
            try run.checkPoint(target, insertion, sample: sample)
            if !workflowMatches(try run.observe(gain), value) {
                try run.set(gain, value: value, phase: "set_fields", effect: "navigation", key: "point-gain:\(sample)")
            }
            guard workflowMatches(try run.observe(gain), value) else { throw WorkflowIssue("readback_mismatch") }
            try run.press(button, phase: "apply", effect: "target", key: "point:\(sample)"); changed = true
            let query = WorkflowQuery("child", ["AXSlider", "AXTextField", "AXValueIndicator"], ["Sample \(sample)", "采样 \(sample)"], parent: envelope.id)
            guard let node = try run.optional(query), node.unit == "db" else {
                run.mark("envelope", "unavailable", ["sample": sample])
                throw WorkflowIssue("readback_unavailable")
            }
            try run.checkPoint(target, node, sample: sample)
            try verifyPoint(node, sample: sample, value: value)
            plans[index].current = node
        }
    }
    for (index, point) in points.enumerated() {
        try verifyPoint(plans[index].current, sample: point["sample"] as! String, value: point["gain_db"]!)
    }
    run.mark("envelope", "matched", ["points": points]); return run.finish(already: !changed, required: ["clip_identity", "envelope"])
}
