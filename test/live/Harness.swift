// What all parts of the live check need: the overlay's process, what it says, and what is to be seen.
import AppKit

/// The app's sources expect one.
let driver = Process()

private(set) var failures = 0
func check(_ what: String, _ isRight: Bool) {
  print(isRight ? "ok  " : "FAIL", what)
  if !isRight { failures += 1 }
}
func skip(_ what: String) { print("skip", what) }
func pause(_ seconds: Double) { Thread.sleep(forTimeInterval: seconds) }
/// Waits until something is so, for some seconds at most.
@discardableResult
func wait(_ seconds: Double = 4, until isSo: () -> Bool) -> Bool {
  let end = CACurrentMediaTime() + seconds
  while !isSo() {
    if CACurrentMediaTime() > end { return false }
    pause(0.01)
  }
  return true
}
func ui<T>(_ work: () -> T) -> T { DispatchQueue.main.sync(execute: work) }
func run<T>(_ work: @escaping () async throws -> T) -> T {
  let done = DispatchSemaphore(value: 0)
  var result: T?
  Task {
    result = try! await work()
    done.signal()
  }
  done.wait()
  return result!
}

/// Into the folder of the second argument, for somebody to look at.
func save(_ image: CGImage?, as name: String) {
  guard let image, CommandLine.arguments.count > 2 else { return }
  let file = URL(fileURLWithPath: CommandLine.arguments[2])
    .appendingPathComponent(name.replacingOccurrences(of: " ", with: "-") + ".png")
  try? NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])!.write(to: file)
}

/// Vixi's overlay, as the daemon runs it.
final class Overlay {
  private let process = Process()
  private let (input, output) = (Pipe(), Pipe())
  private var events: [[String: Any]] = []
  private let lock = NSLock()
  var pid: pid_t { process.processIdentifier }

  init(_ environment: [String: String] = [:], _ arguments: [String] = []) {
    process.executableURL = URL(fileURLWithPath: CommandLine.arguments[1])
    process.arguments = arguments
    process.environment = ProcessInfo.processInfo.environment.merging(environment) { $1 }
    process.standardInput = input
    process.standardOutput = output
    try! process.run()
    Thread.detachNewThread { [self] in
      var rest = Data()
      while case let more = output.fileHandleForReading.availableData, !more.isEmpty {
        rest += more
        while let end = rest.firstIndex(of: 10) {
          let event = try? JSONSerialization.jsonObject(with: rest[..<end]) as? [String: Any]
          rest = Data(rest[(end + 1)...])
          lock.withLock { events += event.map { [$0] } ?? [] }
        }
      }
    }
  }

  func say(_ message: [String: Any]) {
    input.fileHandleForWriting.write(try! JSONSerialization.data(withJSONObject: message) + Data([10]))
  }
  func use(_ window: Subject) { say(["op": "set", "windowId": window.id, "state": "active", "app": "Check"]) }
  func leave(_ window: Subject) { say(["op": "remove", "windowId": window.id]) }
  /// The last thing of a kind that it has said.
  func heard(_ kind: String) -> [String: Any]? {
    lock.withLock { events.last { $0["event"] as? String == kind } }
  }
  func end() { process.terminate() }
  /// The seconds that a processor has worked for it.
  var work: Double {
    var usage = rusage_info_current()
    _ = withUnsafeMutablePointer(to: &usage) {
      $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(pid, RUSAGE_INFO_CURRENT, $0) }
    }
    var clock = mach_timebase_info()
    mach_timebase_info(&clock)
    return Double(usage.ri_user_time + usage.ri_system_time) * Double(clock.numer) / Double(clock.denom) / 1e9
  }

  /// Its panels of which something is so, the largest first.
  private func panels(where isMeant: ([String: Any]) -> Bool) -> [CGWindowID] {
    let all = CGWindowListCopyWindowInfo([.optionAll], 0) as? [[String: Any]] ?? []
    let ours = all.filter { $0[kCGWindowOwnerPID as String] as? pid_t == pid && isMeant($0) }
      .compactMap { $0[kCGWindowNumber as String] as? CGWindowID }
    return ours.sorted { Desk.seen($0).frame.height > Desk.seen($1).frame.height }
  }
  func panels(on window: Subject) -> [CGWindowID] {
    panels { $0[kCGWindowName as String] as? String == "vixi:\(window.id)" }
  }
  /// The floating window, if it can be seen. Of one that is in no recording, only the public list says so to other programs.
  var floating: CGWindowID? {
    panels {
      $0[kCGWindowName as String] as? String == "Vixi Preview" && $0[kCGWindowIsOnscreen as String] as? Bool == true
        && $0[kCGWindowAlpha as String] as? Double ?? 0 > 0.02
    }.first
  }
}

/// The picture of a window for the live preview.
func look(at window: Subject, _ overlay: Overlay?, hash: String? = nil, ms: Double = 0, px: Double? = nil) -> [String: Any?] {
  Look.answer(
    Look.Request(pid: window.pid, windowId: window.id, overlay: overlay?.pid, hash: hash, sharp: false, ms: ms, px: px)
  ) { false }
}

/// Looks at it all the time, as the card in the chat does, until the end.
final class Looks {
  private let start = CACurrentMediaTime()
  private var all: [(at: Double, answer: [String: Any?])] = []
  private var isOver = false
  private let lock = NSLock()
  private let done = DispatchSemaphore(value: 0)

  init(at window: Subject, _ overlay: Overlay?, px: Double? = 700) {
    Thread.detachNewThread { [self] in
      while !lock.withLock({ isOver }) {
        let answer = look(at: window, overlay, ms: 1000, px: px)
        if answer["data"] != nil { all.append((CACurrentMediaTime(), answer)) }
      }
      done.signal()
    }
  }
  /// All pictures, and the longest time without one, also before the first and after the last.
  func end() -> (all: [(at: Double, answer: [String: Any?])], gap: Double) {
    let end = CACurrentMediaTime()
    lock.withLock { isOver = true }
    done.wait()
    let times = [start] + all.map(\.at) + [end]
    return (all, zip(times, times.dropFirst()).map { $1 - $0 }.max()!)
  }
}

func bitmap(_ answer: [String: Any?]) -> NSBitmapImageRep? {
  (answer["data"] as? String).flatMap { Data(base64Encoded: $0) }.flatMap { NSBitmapImageRep(data: $0) }
}

/// The Accessibility tree of the overlay, to press on something without a mouse.
func press(_ label: String, in overlay: Overlay) -> Bool {
  func find(_ element: AXUIElement) -> AXUIElement? {
    var value: CFTypeRef?
    AXUIElementCopyAttributeValue(element, kAXDescriptionAttribute as CFString, &value)
    if (value as? String)?.hasPrefix(label) == true { return element }
    AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value)
    return (value as? [AXUIElement])?.lazy.compactMap(find).first
  }
  var windows: CFTypeRef?
  AXUIElementCopyAttributeValue(AXUIElementCreateApplication(overlay.pid), kAXWindowsAttribute as CFString, &windows)
  guard let element = (windows as? [AXUIElement])?.lazy.compactMap(find).first else { return false }
  return AXUIElementPerformAction(element, kAXPressAction as CFString) == .success
}
