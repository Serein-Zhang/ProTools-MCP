import Foundation
import CoreGraphics

func row(_ id: Any, _ visible: Any, owner: Any = 42) -> [String: Any] {
    [kCGWindowOwnerPID as String: owner, kCGWindowNumber as String: id, kCGWindowIsOnscreen as String: visible]
}
var checks = 0
func check(_ value: Bool) { precondition(value, "visibility fixture failed at check \(checks + 1)"); checks += 1 }
let before = OwnedWindowVisibility.parse([row(10, true), row(20, true)], pid: 42, onscreenOnly: true)!
check(before.onscreenIDs == Set([10, 20]))
check(OwnedWindowVisibility.parse([row(10, true)], pid: 42, onscreenOnly: true)!.visible(targetID: 20, comparedTo: before) == false)
// A close ghost is still in optionAll; its explicit offscreen flag wins.
let ghost = OwnedWindowVisibility.parse([row(10, true), row(20, false)], pid: 42, onscreenOnly: false)!
check(ghost.allIDs.contains(20) && !ghost.onscreenIDs.contains(20))
check(ghost.visible(targetID: 20, comparedTo: before) == false)
check(before.visible(targetID: 20, comparedTo: before) == true)
// A newly owned visible window could be a replacement; absence is not proof.
check(OwnedWindowVisibility.parse([row(10, true), row(30, true)], pid: 42, onscreenOnly: true)!.visible(targetID: 20, comparedTo: before) == nil)
check(before.visible(targetID: 999, comparedTo: before) == nil)
check(OwnedWindowVisibility.parse(nil, pid: 42, onscreenOnly: true) == nil)
check(OwnedWindowVisibility.parse([[:]], pid: 42, onscreenOnly: true) == nil)
check(OwnedWindowVisibility.parse([[kCGWindowOwnerPID as String: 42, kCGWindowNumber as String: 20]], pid: 42, onscreenOnly: true) == nil)
check(OwnedWindowVisibility.parse([row(20, true), row(20, true)], pid: 42, onscreenOnly: true) == nil)
check(OwnedWindowVisibility.parse([row(20, 2)], pid: 42, onscreenOnly: true) == nil)
check(OwnedWindowVisibility.parse([row(20, false)], pid: 42, onscreenOnly: true) == nil)
check(OwnedWindowVisibility.parse([row(true, true)], pid: 42, onscreenOnly: true) == nil)
check(OwnedWindowVisibility.parse([row(0, true)], pid: 42, onscreenOnly: true) == nil)
check(OwnedWindowVisibility.parse([row(20.5, true)], pid: 42, onscreenOnly: true) == nil)
check(OwnedWindowVisibility.parse([row(20, true, owner: true)], pid: 42, onscreenOnly: true) == nil)
check(OwnedWindowVisibility.parse([row(20, true)], pid: 0, onscreenOnly: true) == nil)
check(OwnedWindowVisibility.parse([row(5, true, owner: 99), row(20, true)], pid: 42, onscreenOnly: true)!.onscreenIDs == Set([20]))
check(OwnedWindowVisibility.ownedIDs([[kCGWindowOwnerPID as String: 42, kCGWindowNumber as String: 20]], pid: 42) == Set([20]))
check(OwnedWindowVisibility.ownedIDs(nil, pid: 42) == nil)
check(OwnedWindowVisibility.ownedIDs([[:]], pid: 42) == nil)
check(OwnedWindowVisibility.ownedIDs([row(20, true), row(20, false)], pid: 42) == nil)
check(ghost.visible(targetID: 20, comparedTo: before, foreground: false, allOwnedIDs: ghost.allIDs) == nil)
check(ghost.visible(targetID: 20, comparedTo: before, foreground: false) == nil)
check(ghost.visible(targetID: 20, comparedTo: before, foreground: false, allOwnedIDs: Set([10])) == false)
check(before.visible(targetID: 20, comparedTo: before, foreground: false) == true)
print("{\"checks\":\(checks),\"passed\":true,\"AXReads\":0,\"eventsPosted\":0}")
