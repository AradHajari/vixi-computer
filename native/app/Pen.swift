// One pen stroke as window-routed mouse events: they go to one process and one window, never to the shared pointer.
import AppKit

struct PenError: Error {
  let code: String
  let message: String
}

/// The window server calls that have no public equivalent, resolved at run time.
private enum SkyLight {
  private static let handle = dlopen(
    "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)

  private static func symbol<T>(_ name: String, as type: T.Type) -> T? {
    dlsym(handle, name).map { unsafeBitCast($0, to: type) }
  }

  static let post = symbol(
    "SLEventPostToPid", as: (@convention(c) (pid_t, CGEvent) -> Void).self)
  static let setWindowLocation = symbol(
    "CGEventSetWindowLocation", as: (@convention(c) (CGEvent, CGPoint) -> Void).self)
  static let postRecord = symbol(
    "SLPSPostEventRecordTo",
    as: (@convention(c) (UnsafeRawPointer, UnsafePointer<UInt8>) -> Int32).self)
  static let mainConnection = symbol(
    "SLSMainConnectionID", as: (@convention(c) () -> Int32).self)
  static let windowOwner = symbol(
    "SLSGetWindowOwner",
    as: (@convention(c) (Int32, UInt32, UnsafeMutablePointer<Int32>) -> Int32).self)
  static let connectionProcess = symbol(
    "SLSGetConnectionPSN", as: (@convention(c) (Int32, UnsafeMutableRawPointer) -> Int32).self)

  /// Tells an app that it is active with `window` key, without raising it or taking the user's keyboard focus.
  static func activate(window: UInt32, _ active: Bool) {
    guard let postRecord, let mainConnection, let windowOwner, let connectionProcess else { return }
    var owner: Int32 = 0
    var process = [UInt8](repeating: 0, count: 8)
    guard windowOwner(mainConnection(), window, &owner) == 0,
      process.withUnsafeMutableBytes({ connectionProcess(owner, $0.baseAddress!) }) == 0
    else { return }
    var record = [UInt8](repeating: 0, count: 0xF8)
    record[0x04] = 0xF8
    record[0x08] = 0x0D
    withUnsafeBytes(of: window.littleEndian) { record.replaceSubrange(0x3C..<0x40, with: $0) }
    record[0x8A] = active ? 1 : 2
    _ = process.withUnsafeBytes { postRecord($0.baseAddress!, record) }
  }
}

struct PenJob {
  let window: UInt32
  let strokes: [[CGPoint]]
  /// Seconds from press to release of each stroke.
  let duration: Double
}

final class Pen {
  /// Time between two moves of the pen: apps that read input once per frame still see every point.
  private static let step = 1.0 / 120
  private static let gap = 0.03
  /// What an app takes to show a move. The cursor is told that much later, so that it stays with the ink and not ahead.
  private static let redraw = 0.025
  private let source = CGEventSource(stateID: .hidSystemState)
  private let gesture = Int64(DispatchTime.now().uptimeNanoseconds & 0x3FFF_FFFF)
  private let job: PenJob
  private let stopped: () -> Bool
  private let moved: (CGPoint) -> Void

  init(_ job: PenJob, stopped: @escaping () -> Bool, moved: @escaping (CGPoint) -> Void) {
    self.job = job
    self.stopped = stopped
    self.moved = moved
  }

  func draw() throws {
    guard AXIsProcessTrusted() else {
      throw PenError(code: "not_trusted", message: "Vixi Computer Use needs Accessibility")
    }
    guard SkyLight.post != nil, SkyLight.setWindowLocation != nil else {
      throw PenError(code: "unsupported", message: "this macOS version has no background pen input")
    }
    var target = try find()
    let pid = target.pid
    SkyLight.activate(window: job.window, true)
    defer {
      // Not if the user is in the app by now: they may have taken over in the middle of a stroke.
      if NSWorkspace.shared.frontmostApplication?.processIdentifier != pid {
        SkyLight.activate(window: job.window, false)
      }
    }
    Thread.sleep(forTimeInterval: 0.05)

    if Self.isChromium(target.pid) {
      // Chromium takes no input as a user's until it has seen a press: one far outside the window. Other apps get none, as
      // a paint app may take it for the start of a line.
      post(.mouseMoved, at: job.strokes[0][0], in: target, phase: 2, clicks: 0, touch: true)
      Thread.sleep(forTimeInterval: 0.015)
      post(.leftMouseDown, at: nil, in: target, phase: 1, touch: true)
      post(.leftMouseUp, at: nil, in: target, phase: 2, touch: true)
      Thread.sleep(forTimeInterval: 0.1)
    }

    for stroke in job.strokes {
      if stopped() { throw PenError(code: "stopped", message: "stopped") }
      target = try find()
      try draw(stroke, in: target)
      Thread.sleep(forTimeInterval: Self.gap)
    }
  }

  private func draw(_ stroke: [CGPoint], in target: Target) throws {
    guard let first = stroke.first, let last = stroke.last else { return }
    post(.mouseMoved, at: first, in: target, phase: 2, clicks: 0)
    moved(first)
    var at = first
    post(.leftMouseDown, at: first, in: target, phase: 3)
    // Whatever happens, the pen comes up: a button left down would turn the app's next move into a drag.
    defer { post(.leftMouseUp, at: at, in: target, phase: 3) }
    Thread.sleep(forTimeInterval: 0.016)

    let start = CACurrentMediaTime()
    let pace = max(Self.step, job.duration / Double(max(1, stroke.count - 1)))
    let behind = Int((Self.redraw / pace).rounded())
    for (i, point) in stroke.dropFirst().enumerated() {
      if stopped() { throw PenError(code: "stopped", message: "stopped") }
      post(.leftMouseDragged, at: point, in: target, phase: 3)
      moved(stroke[max(0, i + 1 - behind)])
      at = point
      // Against the clock, so that a late wake-up does not slow the whole stroke down.
      Thread.sleep(until: Date(timeIntervalSinceNow: start + Double(i + 1) * pace - CACurrentMediaTime()))
    }
    at = last
    Thread.sleep(forTimeInterval: Self.redraw)
    moved(last)
  }

  private struct Target {
    let pid: pid_t
    let origin: CGPoint
  }

  /// Chrome, Electron and other apps built on Chromium carry its ICU data in their framework.
  private static func isChromium(_ pid: pid_t) -> Bool {
    let files = FileManager.default
    guard
      let frameworks = NSRunningApplication(processIdentifier: pid)?.bundleURL?
        .appendingPathComponent("Contents/Frameworks"),
      let names = try? files.contentsOfDirectory(atPath: frameworks.path)
    else { return false }
    return names.contains {
      files.fileExists(atPath: frameworks.appendingPathComponent("\($0)/Resources/icudtl.dat").path)
    }
  }

  /// The window as it is now: it may have moved since the last stroke.
  private func find() throws -> Target {
    guard
      let info =
        (CGWindowListCopyWindowInfo([.optionIncludingWindow], job.window) as? [[String: Any]])?
        .first,
      let pid = info[kCGWindowOwnerPID as String] as? pid_t,
      let box = info[kCGWindowBounds as String] as? NSDictionary,
      let frame = CGRect(dictionaryRepresentation: box)
    else { throw PenError(code: "not_found", message: "the window is gone") }
    let inside = CGRect(origin: .zero, size: frame.size)
    guard job.strokes.allSatisfy({ $0.allSatisfy(inside.contains) }) else {
      throw PenError(code: "invalid", message: "a point lies outside the window")
    }
    return Target(pid: pid, origin: frame.origin)
  }

  /// `at` is in the window's own points; nil is the primer far outside it. macOS 27 reads the stamped window location as
  /// window-local, earlier versions as a point on the screen.
  private func post(
    _ type: CGEventType, at point: CGPoint?, in target: Target, phase: Int64, clicks: Int64 = 1,
    touch: Bool = false
  ) {
    let outside = CGPoint(x: -1, y: -1)
    let screen = point.map { CGPoint(x: target.origin.x + $0.x, y: target.origin.y + $0.y) }
    guard
      let event = CGEvent(
        mouseEventSource: source, mouseType: type, mouseCursorPosition: screen ?? outside,
        mouseButton: .left)
    else { return }
    for (field, value) in [
      (0, phase), (1, clicks), (3, 0), (7, touch ? 3 : 0), (40, Int64(target.pid)),
      (51, Int64(job.window)), (91, Int64(job.window)), (92, Int64(job.window)), (58, gesture),
    ] {
      CGEventField(rawValue: UInt32(field)).map { event.setIntegerValueField($0, value: value) }
    }
    event.flags = []
    SkyLight.setWindowLocation?(event, (Self.localStamp ? point : screen) ?? outside)
    SkyLight.post?(target.pid, event)
  }

  private static let localStamp =
    ProcessInfo.processInfo.operatingSystemVersion.majorVersion >= 27
}
