// Virtual HUI control surface for Pro Tools.
//
// HUI is the public MIDI control-surface protocol Pro Tools supports under
// Setup > Peripherals > MIDI Controllers. This helper publishes two virtual MIDI
// ports and speaks that protocol, so faders, mutes, solos and automation can be
// read and moved without any private API. It needs no privacy permission.
//
// One JSON object per stdin line, one JSON reply per stdout line.
//   {"id":1,"op":"status"}
// Writes carry expected_bank_token from status, and strip writes also carry expected_strip_name.
// Run with --selftest to exercise the MIDI plumbing against a simulated host.
import CoreMIDI
import Foundation

let selfTest = CommandLine.arguments.contains("--selftest")
let portSuffix = selfTest ? " \(UUID().uuidString)" : ""
let sourceName = "Pro Tools MCP HUI (to Pro Tools)" + portSuffix
let destinationName = "Pro Tools MCP HUI (from Pro Tools)" + portSuffix
let lock = NSLock()

struct Strip {
    var name = ""
    var fader: Int? = nil
    var faderHigh: Int? = nil
    var faderRevision = 0
    var leds: [Int: Bool] = [:]      // port -> lit
    var ledRevisions: [Int: Int] = [:]
    var vpot: Int? = nil
}
var strips = [Strip](repeating: Strip(), count: 8)
var otherLeds: [String: Bool] = [:]  // "zone:port" for zones above the strips
var lastPing: Double = 0
var pingCount = 0
var bytesReceived = 0
var selectedZone = 0
var bankToken = UUID().uuidString
var bankSettlesAt: Double = 0
var client = MIDIClientRef()
var source = MIDIEndpointRef()
var destination = MIDIEndpointRef()

func nowMs() -> Double { ProcessInfo.processInfo.systemUptime * 1000 }
func hostConnected() -> Bool { lastPing != 0 && nowMs() - lastPing < 3000 }

@discardableResult
func send(_ bytes: [UInt8]) -> Bool {
    var list = MIDIPacketList()
    let packet = MIDIPacketListInit(&list)
    _ = MIDIPacketListAdd(&list, MemoryLayout<MIDIPacketList>.size, packet, mach_absolute_time(), bytes.count, bytes)
    guard list.numPackets > 0 else { return false }
    return MIDIReceived(source, &list) == noErr
}

let stripPorts = [0: "fader_touch", 1: "select", 2: "mute", 3: "solo", 4: "auto", 5: "v_sel", 6: "insert", 7: "record_ready"]

// Host -> surface. Called with the state lock held across the packet list.
func handle(status: UInt8, _ a: UInt8, _ b: UInt8) {
    if status == 0x90 && a == 0x00 && b == 0x00 {
        if lastPing != 0 && !hostConnected() {
            bankToken = UUID().uuidString
            strips = [Strip](repeating: Strip(), count: 8)
            otherLeds = [:]
        }
        lastPing = nowMs(); pingCount += 1
        return
    }
    guard status == 0xB0 else { return }
    switch a {
    case 0x00...0x07: strips[Int(a)].faderHigh = Int(b)
    case 0x20...0x27:
        let index = Int(a - 0x20)
        if let high = strips[index].faderHigh {
            strips[index].fader = (high << 7) | Int(b)
            strips[index].faderRevision += 1
        }
    case 0x0C: selectedZone = Int(b)
    case 0x2C:
        let lit = b & 0x40 != 0, port = Int(b & 0x0F)
        if selectedZone < 8 {
            strips[selectedZone].leds[port] = lit
            strips[selectedZone].ledRevisions[port, default: 0] += 1
        } else { otherLeds["\(selectedZone):\(port)"] = lit }
    case 0x10...0x17: strips[Int(a - 0x10)].vpot = Int(b)
    default: break
    }
}

func handleSysEx(_ data: [UInt8]) {
    // F0 00 00 66 05 00 10 <channel> c1 c2 c3 c4 F7: four-character scribble strip.
    guard data.count >= 12, Array(data[0..<7]) == [0xF0, 0x00, 0x00, 0x66, 0x05, 0x00, 0x10] else { return }
    let channel = Int(data[7])
    guard channel < 8 else { return }
    let text = String(bytes: data[8..<12].map { $0 < 0x20 ? 0x20 : $0 }, encoding: .ascii) ?? ""
    let name = text.trimmingCharacters(in: .whitespaces)
    if strips[channel].name != name {
        strips[channel].name = name
        bankToken = UUID().uuidString
    }
}

var runningStatus: UInt8 = 0
var pending: [UInt8] = []
var sysex: [UInt8] = []
func feed(_ byte: UInt8) {
    bytesReceived += 1
    if byte == 0xF0 { sysex = [byte]; return }
    if !sysex.isEmpty {
        sysex.append(byte)
        if byte == 0xF7 { handleSysEx(sysex); sysex = [] } else if sysex.count > 512 { sysex = [] }
        return
    }
    if byte >= 0xF8 { return }                       // real-time bytes carry no HUI data
    if byte & 0x80 != 0 { runningStatus = byte; pending = []; return }
    pending.append(byte)
    let needed = (runningStatus & 0xF0 == 0xC0 || runningStatus & 0xF0 == 0xD0) ? 1 : 2
    if pending.count == needed {
        if needed == 2 { handle(status: runningStatus & 0xF0 | (runningStatus & 0x0F), pending[0], pending[1]) }
        pending = []
    }
}

func readPackets(_ list: UnsafePointer<MIDIPacketList>, _ consume: (UnsafeRawBufferPointer) -> Void) {
    let firstPacketOffset = MemoryLayout<MIDIPacketList>.offset(of: \MIDIPacketList.packet)!
    let dataOffset = MemoryLayout<MIDIPacket>.offset(of: \MIDIPacket.data)!
    var packet = UnsafeRawPointer(list).advanced(by: firstPacketOffset).assumingMemoryBound(to: MIDIPacket.self)
    for _ in 0..<list.pointee.numPackets {
        let data = UnsafeRawPointer(packet).advanced(by: dataOffset)
        consume(UnsafeRawBufferPointer(start: data, count: Int(packet.pointee.length)))
        packet = UnsafePointer(MIDIPacketNext(packet))
    }
}

func setUp() -> Bool {
    guard MIDIClientCreateWithBlock("Pro Tools MCP HUI" as CFString, &client, nil) == noErr else { return false }
    guard MIDISourceCreate(client, sourceName as CFString, &source) == noErr else { return false }
    let status = MIDIDestinationCreateWithBlock(client, destinationName as CFString, &destination) { list, _ in
        lock.lock()
        let previousPings = pingCount
        readPackets(list) { bytes in bytes.forEach(feed) }
        let newPings = pingCount - previousPings
        lock.unlock()
        for _ in 0..<newPings { send([0x90, 0x00, 0x7F]) }
    }
    return status == noErr
}

func faderBytes(_ channel: Int, _ value: Int) -> [UInt8] {
    [0xB0, UInt8(channel), UInt8((value >> 7) & 0x7F), 0xB0, UInt8(0x20 + channel), UInt8(value & 0x7F)]
}
func switchBytes(zone: Int, port: Int, press: Bool) -> [UInt8] {
    [0xB0, 0x0F, UInt8(zone), 0xB0, 0x2F, UInt8((press ? 0x40 : 0x00) | port)]
}
func statusObject() -> [String: Any] {
    lock.lock(); defer { lock.unlock() }
    let age = lastPing == 0 ? nil : nowMs() - lastPing
    return ["host_connected": hostConnected(), "last_ping_age_ms": age as Any? ?? NSNull(), "ping_count": pingCount,
            "bytes_received": bytesReceived, "send_port": sourceName, "receive_port": destinationName,
            "bank_token": bankToken,
            "feedback": strips.map { strip -> [String: Any] in
                let revisions = Dictionary(uniqueKeysWithValues: strip.ledRevisions.map { (stripPorts[$0.key] ?? "port_\($0.key)", $0.value) })
                return ["fader_revision": strip.faderRevision, "led_revisions": revisions]
            },
            "strips": strips.enumerated().map { index, strip -> [String: Any] in
                var leds: [String: Bool] = [:]
                for (port, lit) in strip.leds { leds[stripPorts[port] ?? "port_\(port)"] = lit }
                return ["channel": index, "name": strip.name, "fader": strip.fader as Any? ?? NSNull(), "leds": leds, "vpot": strip.vpot as Any? ?? NSNull()]
            },
            "other_leds": otherLeds]
}

func integer(_ value: Any?, _ range: ClosedRange<Int>) -> Int? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.rounded() == number.doubleValue,
          range.contains(number.intValue) else { return nil }
    return number.intValue
}

enum HuiSendError: String, Error {
    case hostDisconnected = "host_not_connected"
    case bankChanged = "hui_bank_changed"
    case bankSettling = "hui_bank_settling"
    case midiSendFailed = "midi_send_failed"
    case midiReleaseFailed = "midi_release_failed"
}

// Validate what CoreMIDI has reported and send under the same lock. Track names
// alone cannot detect a bank change when two tracks share a four-character label.
func checkedSend(_ request: [String: Any], channel: Int? = nil, bytes: [UInt8]? = nil, changesBank: Bool = false) throws -> Strip {
    lock.lock(); defer { lock.unlock() }
    guard hostConnected() else { throw HuiSendError.hostDisconnected }
    guard request["expected_bank_token"] as? String == bankToken else { throw HuiSendError.bankChanged }
    guard nowMs() >= bankSettlesAt else { throw HuiSendError.bankSettling }
    let strip = channel.map { strips[$0] } ?? Strip()
    if channel != nil {
        guard !strip.name.isEmpty, request["expected_strip_name"] as? String == strip.name else { throw HuiSendError.bankChanged }
    }
    if let bytes, !send(bytes) { throw HuiSendError.midiSendFailed }
    if changesBank {
        bankToken = UUID().uuidString
        bankSettlesAt = nowMs() + 400
    }
    return strip
}

func respond(_ request: [String: Any]) -> [String: Any] {
    let id = request["id"] ?? NSNull()
    do { return try perform(request, id: id) }
    catch { return ["id": id, "ok": false, "error": (error as? HuiSendError ?? .midiSendFailed).rawValue] }
}

func perform(_ request: [String: Any], id: Any) throws -> [String: Any] {
    func fail(_ code: String, details: [String: Any] = [:]) -> [String: Any] {
        ["id": id, "ok": false, "error": code].merging(details) { current, _ in current }
    }
    guard let op = request["op"] as? String else { return fail("invalid_request") }
    if op == "status" { return ["id": id, "ok": true, "state": statusObject()] }
    switch op {
    case "fader":
        guard let channel = integer(request["channel"], 0...7), let value = integer(request["value"], 0...16383) else { return fail("invalid_fader") }
        let useTouch = request["touch"] as? Bool ?? true
        let initial = (useTouch ? switchBytes(zone: channel, port: 0, press: true) : []) + faderBytes(channel, value)
        let before = try checkedSend(request, channel: channel, bytes: initial)
        if useTouch {
            Thread.sleep(forTimeInterval: 0.05)
            guard send(switchBytes(zone: channel, port: 0, press: false)) else {
                return fail(HuiSendError.midiReleaseFailed.rawValue, details: ["sent_messages": 1, "release_sent": false])
            }
        }
        return ["id": id, "ok": true, "sent": ["channel": channel, "value": value, "touch": useTouch],
                "before_value": before.fader as Any? ?? NSNull(), "before_revision": before.faderRevision]
    case "ramp":
        guard let channel = integer(request["channel"], 0...7), let raw = request["points"] as? [[String: Any]], raw.count >= 2, raw.count <= 2000 else { return fail("invalid_ramp") }
        var points: [(ms: Int, value: Int)] = []
        for point in raw {
            guard let ms = integer(point["ms"], 0...600_000), let value = integer(point["value"], 0...16383) else { return fail("invalid_ramp_point") }
            if let last = points.last, ms <= last.ms { return fail("ramp_points_not_increasing") }
            points.append((ms, value))
        }
        guard points[0].ms == 0 else { return fail("ramp_must_start_at_zero") }
        let start = nowMs(), last = points.last!
        var lastValue = points[0].value, segment = 0
        let initial = switchBytes(zone: channel, port: 0, press: true) + faderBytes(channel, lastValue)
        _ = try checkedSend(request, channel: channel, bytes: initial)
        var sent = 1
        let release = switchBytes(zone: channel, port: 0, press: false)
        do {
            while true {
                Thread.sleep(forTimeInterval: 0.02)
                let elapsed = nowMs() - start
                if elapsed >= Double(last.ms) { break }
                while segment + 2 < points.count && Double(points[segment + 1].ms) <= elapsed { segment += 1 }
                let a = points[segment], b = points[segment + 1]
                let fraction = max(0, min(1, (elapsed - Double(a.ms)) / Double(b.ms - a.ms)))
                let value = Int((Double(a.value) + Double(b.value - a.value) * fraction).rounded())
                _ = try checkedSend(request, channel: channel, bytes: value == lastValue ? nil : faderBytes(channel, value))
                if value != lastValue { lastValue = value; sent += 1 }
            }
            _ = try checkedSend(request, channel: channel, bytes: faderBytes(channel, last.value))
            sent += 1
        } catch {
            return fail((error as? HuiSendError ?? .midiSendFailed).rawValue, details: ["sent_messages": sent, "release_sent": send(release)])
        }
        Thread.sleep(forTimeInterval: 0.05)
        guard send(release) else { return fail(HuiSendError.midiReleaseFailed.rawValue, details: ["sent_messages": sent, "release_sent": false]) }
        return ["id": id, "ok": true, "sent_messages": sent, "duration_ms": nowMs() - start]
    case "switch":
        guard let zone = integer(request["zone"], 0...0x1D), let port = integer(request["port"], 0...7) else { return fail("invalid_switch") }
        let action = request["action"] as? String ?? "click"
        guard ["click", "press", "release"].contains(action) else { return fail("invalid_switch_action") }
        let before = try checkedSend(request, channel: zone < 8 ? zone : nil, bytes: switchBytes(zone: zone, port: port, press: action != "release"))
        if action == "click" {
            Thread.sleep(forTimeInterval: 0.03)
            guard send(switchBytes(zone: zone, port: port, press: false)) else {
                return fail(HuiSendError.midiReleaseFailed.rawValue, details: ["sent_messages": 1, "release_sent": false])
            }
        }
        return ["id": id, "ok": true, "sent": ["zone": zone, "port": port, "action": action],
                "before_value": before.leds[port] as Any? ?? NSNull(), "before_revision": before.ledRevisions[port] ?? 0]
    case "bank":
        guard let direction = request["direction"] as? String, ["left", "right"].contains(direction) else { return fail("invalid_bank") }
        let whole = (request["by"] as? String ?? "bank") == "bank"
        let port = direction == "left" ? (whole ? 1 : 0) : (whole ? 3 : 2)
        _ = try checkedSend(request, bytes: switchBytes(zone: 0x0A, port: port, press: true), changesBank: true)
        Thread.sleep(forTimeInterval: 0.03)
        guard send(switchBytes(zone: 0x0A, port: port, press: false)) else {
            return fail(HuiSendError.midiReleaseFailed.rawValue, details: ["sent_messages": 1, "release_sent": false])
        }
        return ["id": id, "ok": true, "sent": ["direction": direction, "by": whole ? "bank" : "channel"]]
    case "vpot":
        guard let channel = integer(request["channel"], 0...7), let delta = integer(request["delta"], -63...63), delta != 0 else { return fail("invalid_vpot") }
        _ = try checkedSend(request, channel: channel, bytes: [0xB0, UInt8(0x40 + channel), UInt8(delta > 0 ? 0x40 + delta : -delta)])
        return ["id": id, "ok": true, "sent": ["channel": channel, "delta": delta]]
    default: return fail("unknown_op")
    }
}

func emit(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object), let text = String(data: data, encoding: .utf8) else { return }
    print(text); fflush(stdout)
}

func acquireHuiLock(_ descriptor: Int32) -> String? {
    guard descriptor >= 0 else { return "hui_lock_unavailable" }
    if flock(descriptor, LOCK_EX | LOCK_NB) == 0 { return nil }
    return errno == EWOULDBLOCK ? "hui_in_use_by_another_client" : "hui_lock_unavailable"
}

if selfTest {
    guard setUp() else { emit(["ok": false, "error": "midi_setup_failed"]); exit(1) }
    // Play the host's part through real CoreMIDI ports: read what the surface sends, write what Pro Tools would.
    var hostIn = MIDIPortRef(), hostOut = MIDIPortRef()
    var fromSurface: [UInt8] = []
    let received = NSLock()
    MIDIInputPortCreateWithBlock(client, "selftest-in" as CFString, &hostIn) { list, _ in
        received.lock(); defer { received.unlock() }
        readPackets(list) { fromSurface.append(contentsOf: $0) }
    }
    MIDIOutputPortCreate(client, "selftest-out" as CFString, &hostOut)
    MIDIPortConnectSource(hostIn, source, nil)
    func withPackets(_ packets: [[UInt8]], _ consume: (UnsafePointer<MIDIPacketList>) -> Void) {
        let capacity = 1024
        let storage = UnsafeMutableRawPointer.allocate(byteCount: capacity, alignment: MemoryLayout<MIDIPacketList>.alignment)
        defer { storage.deallocate() }
        let list = storage.bindMemory(to: MIDIPacketList.self, capacity: 1)
        var current = MIDIPacketListInit(list)
        let start = mach_absolute_time()
        for (index, bytes) in packets.enumerated() {
            current = MIDIPacketListAdd(list, capacity, current, start + UInt64(index), bytes.count, bytes)
        }
        consume(UnsafePointer(list))
    }
    func host(_ bytes: [UInt8]) { withPackets([bytes]) { MIDISend(hostOut, destination, $0) } }
    func scribble(_ channel: UInt8, _ name: String) -> [UInt8] { [0xF0, 0, 0, 0x66, 5, 0, 0x10, channel] + Array(name.utf8) + [0xF7] }
    func guarded(_ fields: [String: Any], _ name: String = "DX 1") -> [String: Any] {
        fields.merging(["expected_bank_token": statusObject()["bank_token"]!, "expected_strip_name": name]) { current, _ in current }
    }
    func settle() { Thread.sleep(forTimeInterval: 0.15) }
    func take() -> [UInt8] { received.lock(); defer { fromSurface = []; received.unlock() }; return fromSurface }
    var checks: [String: Bool] = [:]
    let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let first = open(temp.path, O_CREAT | O_RDWR, 0o600), second = open(temp.path, O_RDWR)
    checks["refuses_contended_lock"] = acquireHuiLock(first) == nil && acquireHuiLock(second) == "hui_in_use_by_another_client"
    close(first)
    checks["acquires_lock_after_owner_exits"] = acquireHuiLock(second) == nil
    close(second); try? FileManager.default.removeItem(at: temp)

    let largeSysEx: [UInt8] = [0xF0] + Array(repeating: 1, count: 300) + [0xF7]
    let packetList = [[0x90, 0, 0], largeSysEx, [0xB0, 0x22, 0x10]]
    withPackets(packetList) { list in
        var collected: [[UInt8]] = []
        readPackets(list) { collected.append(Array($0)) }
        checks["reads_multiple_variable_length_packets"] = list.pointee.numPackets == 3 && collected == packetList
    }
    checks["refuses_without_host"] = respond(["id": 0, "op": "fader", "channel": 0, "value": 1]) ["error"] as? String == "host_not_connected"
    host([0x90, 0x00, 0x00]); settle()
    checks["answers_ping"] = take() == [0x90, 0x00, 0x7F]
    withPackets([[0xB0, 0x02, 0x55], [0xB0, 0x22, 0x10], [0xB0, 0x0C, 0x02, 0x2C, 0x42], scribble(2, "DX 1")]) {
        MIDISend(hostOut, destination, $0)
    }
    settle()
    let strip = (statusObject()["strips"] as! [[String: Any]])[2]
    checks["reads_fader"] = strip["fader"] as? Int == (0x55 << 7 | 0x10)
    checks["reads_mute_led_with_running_status"] = (strip["leds"] as? [String: Bool])?["mute"] == true
    checks["reads_name"] = strip["name"] as? String == "DX 1"
    _ = take()
    let fader = guarded(["id": 1, "op": "fader", "channel": 2, "value": 0x1234])
    let moved = respond(fader); settle()
    checks["sends_touched_fader"] = take() == switchBytes(zone: 2, port: 0, press: true) + faderBytes(2, 0x1234) + switchBytes(zone: 2, port: 0, press: false)
        && moved["before_revision"] as? Int == 1 && moved["before_value"] as? Int == (0x55 << 7 | 0x10)
    host(scribble(3, "MX 1")); settle()
    checks["refuses_bank_changed_with_same_target_name"] = respond(fader)["error"] as? String == "hui_bank_changed" && take().isEmpty
    _ = respond(guarded(["id": 2, "op": "switch", "zone": 14, "port": 4])); settle()
    checks["sends_switch_click"] = take() == [0xB0, 0x0F, 0x0E, 0xB0, 0x2F, 0x44, 0xB0, 0x0F, 0x0E, 0xB0, 0x2F, 0x04]
    let ramp = respond(guarded(["id": 3, "op": "ramp", "channel": 2, "points": [["ms": 0, "value": 0], ["ms": 200, "value": 1000]]])); settle()
    let rampBytes = take()
    checks["ramp_touches_moves_and_releases"] = ramp["ok"] as? Bool == true && Array(rampBytes.prefix(6)) == switchBytes(zone: 2, port: 0, press: true)
        && Array(rampBytes.suffix(6)) == switchBytes(zone: 2, port: 0, press: false)
        && Array(rampBytes.dropLast(6).suffix(6)) == faderBytes(2, 1000) && (ramp["sent_messages"] as? Int ?? 0) >= 4
    DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(70)) { host(scribble(2, "MX 2")) }
    let partial = respond(guarded(["id": 6, "op": "ramp", "channel": 2, "points": [["ms": 0, "value": 0], ["ms": 500, "value": 1000]]])); settle()
    let partialBytes = take()
    checks["ramp_stops_and_releases_when_bank_changes"] = partial["error"] as? String == "hui_bank_changed" && partial["release_sent"] as? Bool == true
        && Array(partialBytes.suffix(6)) == switchBytes(zone: 2, port: 0, press: false)
        && Array(partialBytes.dropLast(6).suffix(6)) != faderBytes(2, 1000)
    checks["rejects_bad_ramp"] = respond(["id": 4, "op": "ramp", "channel": 0, "points": [["ms": 5, "value": 0], ["ms": 9, "value": 1]]])["error"] as? String == "ramp_must_start_at_zero"
        && respond(["id": 5, "op": "fader", "channel": 8, "value": 0])["error"] as? String == "invalid_fader"
    emit(["selftest": checks, "ok": !checks.values.contains(false)])
    exit(checks.values.contains(false) ? 1 : 0)
}

// Only one process publishes the production ports. A waiting helper checks again
// on each new request, so the next status call can recover after the owner exits.
let folder = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/protools-mcp-control")
try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
let descriptor = open(folder.appendingPathComponent("hui.lock").path, O_CREAT | O_RDWR, 0o600)
var ready = false
// CoreMIDI delivers on its own thread; commands are handled in order on this one.
while let line = readLine(strippingNewline: true) {
    guard let data = line.data(using: .utf8), let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
        emit(["ok": false, "error": "invalid_json"]); continue
    }
    if !ready {
        let id = object["id"] ?? NSNull()
        if let error = acquireHuiLock(descriptor) {
            emit(["id": id, "ok": false, "error": error]); continue
        }
        guard setUp() else { emit(["id": id, "ok": false, "error": "midi_setup_failed"]); exit(1) }
        ready = true
    }
    emit(respond(object))
}
