// Virtual HUI control surface for Pro Tools.
//
// HUI is the public MIDI control-surface protocol Pro Tools supports under
// Setup > Peripherals > MIDI Controllers. This helper publishes two virtual MIDI
// ports and speaks that protocol, so faders, mutes, solos and automation can be
// read and moved without any private API. It needs no privacy permission.
//
// One JSON object per stdin line, one JSON reply per stdout line.
//   {"id":1,"op":"status"}
//   {"id":2,"op":"fader","channel":0,"value":12345,"touch":true}
//   {"id":3,"op":"ramp","channel":0,"points":[{"ms":0,"value":8000},{"ms":2000,"value":12000}]}
//   {"id":4,"op":"switch","zone":14,"port":4}            (press and release)
//   {"id":5,"op":"bank","direction":"right","by":"bank"}
//   {"id":6,"op":"vpot","channel":0,"delta":3}
// Run with --selftest to exercise the MIDI plumbing against a simulated host.
import CoreMIDI
import Foundation

let sourceName = "Pro Tools MCP HUI (to Pro Tools)"
let destinationName = "Pro Tools MCP HUI (from Pro Tools)"
let lock = NSLock()

struct Strip {
    var name = ""
    var fader: Int? = nil
    var faderHigh: Int? = nil
    var leds: [Int: Bool] = [:]      // port -> lit
    var vpot: Int? = nil
}
var strips = [Strip](repeating: Strip(), count: 8)
var otherLeds: [String: Bool] = [:]  // "zone:port" for zones above the strips
var lastPing: Double = 0
var pingCount = 0
var bytesReceived = 0
var selectedZone = 0
var client = MIDIClientRef()
var source = MIDIEndpointRef()
var destination = MIDIEndpointRef()

func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }

func send(_ bytes: [UInt8]) {
    var list = MIDIPacketList()
    let packet = MIDIPacketListInit(&list)
    _ = MIDIPacketListAdd(&list, MemoryLayout<MIDIPacketList>.size, packet, 0, bytes.count, bytes)
    MIDIReceived(source, &list)
}

let stripPorts = [0: "fader_touch", 1: "select", 2: "mute", 3: "solo", 4: "auto", 5: "v_sel", 6: "insert", 7: "record_ready"]

// Host -> surface. Called with complete messages; running status is resolved by the caller.
func handle(status: UInt8, _ a: UInt8, _ b: UInt8) {
    lock.lock(); defer { lock.unlock() }
    if status == 0x90 && a == 0x00 && b == 0x00 {
        lastPing = nowMs(); pingCount += 1
        send([0x90, 0x00, 0x7F])
        return
    }
    guard status == 0xB0 else { return }
    switch a {
    case 0x00...0x07: strips[Int(a)].faderHigh = Int(b)
    case 0x20...0x27:
        let index = Int(a - 0x20)
        if let high = strips[index].faderHigh { strips[index].fader = (high << 7) | Int(b) }
    case 0x0C: selectedZone = Int(b)
    case 0x2C:
        let lit = b & 0x40 != 0, port = Int(b & 0x0F)
        if selectedZone < 8 { strips[selectedZone].leds[port] = lit } else { otherLeds["\(selectedZone):\(port)"] = lit }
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
    lock.lock(); strips[channel].name = text.trimmingCharacters(in: .whitespaces); lock.unlock()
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

func setUp() -> Bool {
    guard MIDIClientCreateWithBlock("Pro Tools MCP HUI" as CFString, &client, nil) == noErr else { return false }
    guard MIDISourceCreate(client, sourceName as CFString, &source) == noErr else { return false }
    let status = MIDIDestinationCreateWithBlock(client, destinationName as CFString, &destination) { list, _ in
        var packet = list.pointee.packet
        for _ in 0..<list.pointee.numPackets {
            let count = Int(packet.length)
            withUnsafeBytes(of: packet.data) { raw in for i in 0..<min(count, raw.count) { feed(raw[i]) } }
            packet = MIDIPacketNext(&packet).pointee
        }
    }
    return status == noErr
}

func faderBytes(_ channel: Int, _ value: Int) -> [UInt8] {
    [0xB0, UInt8(channel), UInt8((value >> 7) & 0x7F), 0xB0, UInt8(0x20 + channel), UInt8(value & 0x7F)]
}
func switchBytes(zone: Int, port: Int, press: Bool) -> [UInt8] {
    [0xB0, 0x0F, UInt8(zone), 0xB0, 0x2F, UInt8((press ? 0x40 : 0x00) | port)]
}
func touch(_ channel: Int, _ down: Bool) { send(switchBytes(zone: channel, port: 0, press: down)) }

func statusObject() -> [String: Any] {
    lock.lock(); defer { lock.unlock() }
    let age = lastPing == 0 ? nil : nowMs() - lastPing
    return ["host_connected": age.map { $0 < 3000 } ?? false, "last_ping_age_ms": age as Any? ?? NSNull(), "ping_count": pingCount,
            "bytes_received": bytesReceived, "send_port": sourceName, "receive_port": destinationName,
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

func respond(_ request: [String: Any]) -> [String: Any] {
    let id = request["id"] ?? NSNull()
    func fail(_ code: String) -> [String: Any] { ["id": id, "ok": false, "error": code] }
    guard let op = request["op"] as? String else { return fail("invalid_request") }
    if op == "status" { return ["id": id, "ok": true, "state": statusObject()] }
    lock.lock(); let connected = lastPing != 0 && nowMs() - lastPing < 3000; lock.unlock()
    // Without a recent host ping nothing is listening; sending would be silently lost.
    guard connected else { return fail("host_not_connected") }
    switch op {
    case "fader":
        guard let channel = integer(request["channel"], 0...7), let value = integer(request["value"], 0...16383) else { return fail("invalid_fader") }
        let useTouch = request["touch"] as? Bool ?? true
        if useTouch { touch(channel, true) }
        send(faderBytes(channel, value))
        if useTouch { Thread.sleep(forTimeInterval: 0.05); touch(channel, false) }
        return ["id": id, "ok": true, "sent": ["channel": channel, "value": value, "touch": useTouch]]
    case "ramp":
        guard let channel = integer(request["channel"], 0...7), let raw = request["points"] as? [[String: Any]], raw.count >= 2, raw.count <= 2000 else { return fail("invalid_ramp") }
        var points: [(ms: Int, value: Int)] = []
        for point in raw {
            guard let ms = integer(point["ms"], 0...3_600_000), let value = integer(point["value"], 0...16383) else { return fail("invalid_ramp_point") }
            if let last = points.last, ms <= last.ms { return fail("ramp_points_not_increasing") }
            points.append((ms, value))
        }
        guard points[0].ms == 0 else { return fail("ramp_must_start_at_zero") }
        let interval = 0.02, start = nowMs()
        var sent = 0, lastValue = -1
        touch(channel, true)
        while true {
            let elapsed = nowMs() - start
            if elapsed >= Double(points.last!.ms) { break }
            var segment = 0
            while segment + 2 < points.count && Double(points[segment + 1].ms) <= elapsed { segment += 1 }
            let a = points[segment], b = points[segment + 1]
            let fraction = max(0, min(1, (elapsed - Double(a.ms)) / Double(b.ms - a.ms)))
            let value = Int((Double(a.value) + Double(b.value - a.value) * fraction).rounded())
            if value != lastValue { send(faderBytes(channel, value)); lastValue = value; sent += 1 }
            Thread.sleep(forTimeInterval: interval)
        }
        send(faderBytes(channel, points.last!.value)); sent += 1
        Thread.sleep(forTimeInterval: 0.05)
        touch(channel, false)
        return ["id": id, "ok": true, "sent_messages": sent, "duration_ms": nowMs() - start]
    case "switch":
        guard let zone = integer(request["zone"], 0...0x1D), let port = integer(request["port"], 0...7) else { return fail("invalid_switch") }
        let action = request["action"] as? String ?? "click"
        guard ["click", "press", "release"].contains(action) else { return fail("invalid_switch_action") }
        if action != "release" { send(switchBytes(zone: zone, port: port, press: true)) }
        if action == "click" { Thread.sleep(forTimeInterval: 0.03) }
        if action != "press" { send(switchBytes(zone: zone, port: port, press: false)) }
        return ["id": id, "ok": true, "sent": ["zone": zone, "port": port, "action": action]]
    case "bank":
        guard let direction = request["direction"] as? String, ["left", "right"].contains(direction) else { return fail("invalid_bank") }
        let whole = (request["by"] as? String ?? "bank") == "bank"
        let port = direction == "left" ? (whole ? 1 : 0) : (whole ? 3 : 2)
        send(switchBytes(zone: 0x0A, port: port, press: true)); Thread.sleep(forTimeInterval: 0.03); send(switchBytes(zone: 0x0A, port: port, press: false))
        return ["id": id, "ok": true, "sent": ["direction": direction, "by": whole ? "bank" : "channel"]]
    case "vpot":
        guard let channel = integer(request["channel"], 0...7), let delta = integer(request["delta"], -63...63), delta != 0 else { return fail("invalid_vpot") }
        send([0xB0, UInt8(0x40 + channel), UInt8(delta > 0 ? 0x40 + delta : -delta)])
        return ["id": id, "ok": true, "sent": ["channel": channel, "delta": delta]]
    default: return fail("unknown_op")
    }
}

func emit(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object), let text = String(data: data, encoding: .utf8) else { return }
    print(text); fflush(stdout)
}

// Several AI clients can each run this server. Two helpers would publish the same port
// names and both answer Pro Tools, so only the holder of this lock creates the ports.
if !CommandLine.arguments.contains("--selftest") {
    let folder = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/protools-mcp-control")
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let descriptor = open(folder.appendingPathComponent("hui.lock").path, O_CREAT | O_RDWR, 0o600)
    if descriptor < 0 || flock(descriptor, LOCK_EX | LOCK_NB) != 0 {
        while let line = readLine(strippingNewline: true) {
            let id = (line.data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any])?["id"] ?? NSNull()
            emit(["id": id, "ok": false, "error": "hui_in_use_by_another_client"])
        }
        exit(0)
    }
}

guard setUp() else { emit(["ok": false, "error": "midi_setup_failed"]); exit(1) }

if CommandLine.arguments.contains("--selftest") {
    // Play the host's part through real CoreMIDI ports: read what the surface sends, write what Pro Tools would.
    var hostIn = MIDIPortRef(), hostOut = MIDIPortRef()
    var fromSurface: [UInt8] = []
    let received = NSLock()
    MIDIInputPortCreateWithBlock(client, "selftest-in" as CFString, &hostIn) { list, _ in
        var packet = list.pointee.packet
        for _ in 0..<list.pointee.numPackets {
            let count = Int(packet.length)
            withUnsafeBytes(of: packet.data) { raw in received.lock(); for i in 0..<min(count, raw.count) { fromSurface.append(raw[i]) }; received.unlock() }
            packet = MIDIPacketNext(&packet).pointee
        }
    }
    MIDIOutputPortCreate(client, "selftest-out" as CFString, &hostOut)
    MIDIPortConnectSource(hostIn, source, nil)
    func host(_ bytes: [UInt8]) {
        var list = MIDIPacketList(); let packet = MIDIPacketListInit(&list)
        _ = MIDIPacketListAdd(&list, MemoryLayout<MIDIPacketList>.size, packet, 0, bytes.count, bytes)
        MIDISend(hostOut, destination, &list)
    }
    func settle() { Thread.sleep(forTimeInterval: 0.15) }
    func take() -> [UInt8] { received.lock(); defer { fromSurface = []; received.unlock() }; return fromSurface }
    var checks: [String: Bool] = [:]
    checks["refuses_without_host"] = respond(["id": 0, "op": "fader", "channel": 0, "value": 1]) ["error"] as? String == "host_not_connected"
    host([0x90, 0x00, 0x00]); settle()
    checks["answers_ping"] = take() == [0x90, 0x00, 0x7F]
    host([0xB0, 0x02, 0x55, 0xB0, 0x22, 0x10]); host([0xB0, 0x0C, 0x02, 0x2C, 0x42]); host([0xF0, 0x00, 0x00, 0x66, 0x05, 0x00, 0x10, 0x02, 0x44, 0x58, 0x20, 0x31, 0xF7]); settle()
    let strip = (statusObject()["strips"] as! [[String: Any]])[2]
    checks["reads_fader"] = strip["fader"] as? Int == (0x55 << 7 | 0x10)
    checks["reads_mute_led_with_running_status"] = (strip["leds"] as? [String: Bool])?["mute"] == true
    checks["reads_name"] = strip["name"] as? String == "DX 1"
    _ = take()
    _ = respond(["id": 1, "op": "fader", "channel": 3, "value": 0x1234]); settle()
    checks["sends_touched_fader"] = take() == [0xB0, 0x0F, 0x03, 0xB0, 0x2F, 0x40, 0xB0, 0x03, 0x24, 0xB0, 0x23, 0x34, 0xB0, 0x0F, 0x03, 0xB0, 0x2F, 0x00]
    _ = respond(["id": 2, "op": "switch", "zone": 14, "port": 4]); settle()
    checks["sends_switch_click"] = take() == [0xB0, 0x0F, 0x0E, 0xB0, 0x2F, 0x44, 0xB0, 0x0F, 0x0E, 0xB0, 0x2F, 0x04]
    let ramp = respond(["id": 3, "op": "ramp", "channel": 0, "points": [["ms": 0, "value": 0], ["ms": 200, "value": 1000]]]); settle()
    let rampBytes = take()
    checks["ramp_touches_moves_and_releases"] = ramp["ok"] as? Bool == true && rampBytes.prefix(6) == [0xB0, 0x0F, 0x00, 0xB0, 0x2F, 0x40] && rampBytes.suffix(6) == [0xB0, 0x0F, 0x00, 0xB0, 0x2F, 0x00]
        && Array(rampBytes.dropLast(6).suffix(6)) == faderBytes(0, 1000) && (ramp["sent_messages"] as? Int ?? 0) >= 4
    checks["rejects_bad_ramp"] = respond(["id": 4, "op": "ramp", "channel": 0, "points": [["ms": 5, "value": 0], ["ms": 9, "value": 1]]])["error"] as? String == "ramp_must_start_at_zero"
        && respond(["id": 5, "op": "fader", "channel": 8, "value": 0])["error"] as? String == "invalid_fader"
    emit(["selftest": checks, "ok": !checks.values.contains(false)])
    exit(checks.values.contains(false) ? 1 : 0)
}

// CoreMIDI delivers on its own thread; commands are handled in order on this one.
while let line = readLine(strippingNewline: true) {
    guard let data = line.data(using: .utf8), let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
        emit(["ok": false, "error": "invalid_json"]); continue
    }
    emit(respond(object))
}
