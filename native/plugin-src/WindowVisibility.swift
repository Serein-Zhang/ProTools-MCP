import Foundation
import CoreGraphics

// Pure interpretation of a complete WindowServer query. Missing/redacted
// ownership, IDs or visibility flags cannot establish a negative observation.
struct OwnedWindowVisibility {
    let allIDs: Set<Int>
    let onscreenIDs: Set<Int>

    static func ownedIDs(_ rows: [[String: Any]]?, pid: pid_t) -> Set<Int>? {
        guard let rows, pid > 0 else { return nil }
        var ids = Set<Int>()
        for row in rows {
            guard let owner = row[kCGWindowOwnerPID as String] as? NSNumber,
                  CFGetTypeID(owner) != CFBooleanGetTypeID(), owner.doubleValue.isFinite,
                  owner.doubleValue.rounded() == owner.doubleValue, owner.doubleValue >= 0,
                  owner.doubleValue <= Double(Int32.max) else { return nil }
            if owner.intValue != Int(pid) { continue }
            guard let id = row[kCGWindowNumber as String] as? NSNumber, CFGetTypeID(id) != CFBooleanGetTypeID(),
                  id.doubleValue.isFinite, id.doubleValue.rounded() == id.doubleValue,
                  id.doubleValue > 0, id.doubleValue <= Double(Int32.max), ids.insert(id.intValue).inserted else { return nil }
        }
        return ids
    }

    static func parse(_ rows: [[String: Any]]?, pid: pid_t, onscreenOnly: Bool) -> OwnedWindowVisibility? {
        guard let rows, pid > 0 else { return nil }
        func integer(_ value: Any?, minimum: Int) -> Int? {
            guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
                  n.doubleValue.isFinite, n.doubleValue.rounded() == n.doubleValue,
                  n.doubleValue >= Double(minimum), n.doubleValue <= Double(Int32.max) else { return nil }
            return n.intValue
        }
        var all = Set<Int>(), visible = Set<Int>()
        for row in rows {
            guard let owner = integer(row[kCGWindowOwnerPID as String], minimum: 0) else { return nil }
            if owner != Int(pid) { continue }
            guard let id = integer(row[kCGWindowNumber as String], minimum: 1),
                  let flag = row[kCGWindowIsOnscreen as String] as? NSNumber,
                  flag.doubleValue == 0 || flag.doubleValue == 1,
                  all.insert(id).inserted else { return nil }
            if flag.boolValue { visible.insert(id) }
            else if onscreenOnly { return nil }
        }
        return OwnedWindowVisibility(allIDs: all, onscreenIDs: visible)
    }

    // Mix absence needs a complete visible owned set, not an AX proxy for
    // every auxiliary window. A public nonempty non-Mix name can account for
    // an unmapped window; redacted/empty or Mix-named windows remain unknown.
    // Caller separately proves the same-session Edit anchor and no visible AX Mix.
    static func mixAbsenceEvidence(_ rows: [[String: Any]]?, pid: pid_t, mappedAXIDs: Set<Int>) -> Bool {
        guard let rows, parse(rows,pid:pid,onscreenOnly:true) != nil else { return false }
        for row in rows where (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid {
            guard let layer = row[kCGWindowLayer as String] as? NSNumber,
                  CFGetTypeID(layer) != CFBooleanGetTypeID(), layer.doubleValue.isFinite,
                  layer.doubleValue.rounded() == layer.doubleValue else { return false }
            if layer.intValue != 0 { continue }
            guard let id = row[kCGWindowNumber as String] as? NSNumber else { return false }
            if mappedAXIDs.contains(id.intValue) { continue }
            guard let title = row[kCGWindowName as String] as? String else { return false }
            let name = title.trimmingCharacters(in:.whitespacesAndNewlines).lowercased()
            guard !name.isEmpty, name != "mix", !name.hasPrefix("mix:") else { return false }
        }
        return true
    }

    // The old target disappearing does not establish closure if a new unknown
    // owned window appeared. Titles may be redacted; compare complete ID sets.
    func visible(targetID: Int, comparedTo before: OwnedWindowVisibility,
                 foreground: Bool = true, allOwnedIDs: Set<Int>? = nil) -> Bool? {
        guard before.onscreenIDs.contains(targetID) else { return nil }
        if onscreenIDs.contains(targetID) { return true }
        guard onscreenIDs.subtracting(before.onscreenIDs).isEmpty else { return nil }
        if !foreground {
            guard let allOwnedIDs, !allOwnedIDs.contains(targetID) else { return nil }
        }
        return false
    }
}
