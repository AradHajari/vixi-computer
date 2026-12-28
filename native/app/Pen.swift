// Pen strokes as window-routed mouse events.
import AppKit

struct PenJob {
  let window: UInt32
  let expectedPid: pid_t?
  let strokes: [[CGPoint]]
  /// Seconds from press to release of each stroke. Without it, the pen goes at its own speed.
  let duration: Double?

  private static let maxPoints = 100_000

  /// Each stroke as x, y, x, y and so on.
  init(window: UInt32, expectedPid: pid_t? = nil, strokes flat: [[Double]], ms: Double?) throws {
    guard flat.allSatisfy({ $0.count >= 4 && $0.count % 2 == 0 }) else {
      throw PenError(code: "invalid", message: "a stroke needs pairs of coordinates")
    }
    strokes = flat.map { flat in
      stride(from: 0, to: flat.count - 1, by: 2).map { CGPoint(x: flat[$0], y: flat[$0 + 1]) }
    }
    guard !strokes.isEmpty, strokes.reduce(0, { $0 + $1.count }) <= Self.maxPoints
    else { throw PenError(code: "invalid", message: "a stroke needs at least two points") }
    self.window = window
    self.expectedPid = expectedPid
    duration = ms.map { min(max($0, 0), 10_000) / 1000 }
  }
}

final class Pen {
  /// Points per second.
  private static let speed = 1200.0
  /// Before the first move and after the last one, for apps that look at the button once per frame.
  private static let rest = 0.016
  /// Freeform takes a press for a click at first, and draws from where the pen is about 0.14 s later.
  private static let restInFreeform = 0.17
  private let job: PenJob
  private let stopped: () -> Bool
  private let moved: (CGPoint) -> Void
  private var isInFreeform = false

  init(_ job: PenJob, stopped: @escaping () -> Bool, moved: @escaping (CGPoint) -> Void) {
    self.job = job
    self.stopped = stopped
    self.moved = moved
  }

  func draw() throws {
    var target = try find(job.strokes[0])
    let app = NSRunningApplication(processIdentifier: target.pid)
    isInFreeform = app?.bundleIdentifier == "com.apple.freeform"
    let order = Order(of: target)
    defer {
      target.waitForApp()
      order.restore()
    }
    try target.activate()
    target.prime(at: job.strokes[0][0])
    for stroke in job.strokes {
      if stopped() { throw PenError(code: "stopped", message: "stopped") }
      target = try find(stroke)
      if KeyWindow.isBlockedByUser(pid: target.pid, window: target.window) {
        throw PenError(
          code: "user_active",
          message: "another window of this app is in front. Wait until the user switches apps")
      }
      try draw(stroke, in: target)
    }
  }

  private func draw(_ stroke: [CGPoint], in target: Target) throws {
    guard let first = stroke.first else { return }
    target.mouse(.mouseMoved, at: first, phase: 2, clicks: 0)
    var at = first
    target.mouse(.leftMouseDown, at: first, phase: 3)
    // Whatever happens, the pen comes up: a button left down would turn the app's next move into a drag.
    defer {
      target.mouse(.leftMouseUp, at: at, phase: 3)
      Thread.sleep(forTimeInterval: Self.rest)
    }
    Thread.sleep(forTimeInterval: isInFreeform ? Self.restInFreeform : Self.rest)
    moved(first)

    let start = CACurrentMediaTime()
    let length = zip(stroke, stroke.dropFirst()).reduce(0) {
      $0 + hypot($1.0.x - $1.1.x, $1.0.y - $1.1.y)
    }
    let pace = (job.duration ?? length / Self.speed) / Double(stroke.count - 1)
    var i = 0
    while i < stroke.count - 1 {
      if stopped() { throw PenError(code: "stopped", message: "stopped") }
      // As far as the clock says, but around a bend no further than a straight line can stand for.
      let due = Int((CACurrentMediaTime() - start) / max(pace, 1e-6))
      var next = i + 1
      while next < min(due, stroke.count - 1), stroke[i...(next + 1)].isStraight { next += 1 }
      i = next
      at = stroke[i]
      target.mouse(.leftMouseDragged, at: at, phase: 3)
      target.endMove()
      target.waitForApp()
      moved(at)
      rest(until: start + Double(i) * pace)
    }
  }

  /// In short naps, as the button is down: Stop must not wait for a slow stroke.
  private func rest(until time: Double) {
    while !stopped(), case let left = time - CACurrentMediaTime(), left > 0 {
      Thread.sleep(forTimeInterval: min(left, 0.05))
    }
  }

  /// The window as it is now: it may have moved since the last stroke.
  private func find(_ stroke: [CGPoint]) throws -> Target {
    let target = try Target.find(job.window, expectedPid: job.expectedPid)
    let inside = CGRect(origin: .zero, size: target.frame.size)
    guard stroke.allSatisfy(inside.contains) else {
      throw PenError(code: "invalid", message: "a point lies outside the window")
    }
    return target
  }
}

extension ArraySlice<CGPoint> {
  /// Whether nobody could tell the line from the first point to the last one from the way through all of them.
  fileprivate var isStraight: Bool {
    guard let a = first, let b = last else { return true }
    let (dx, dy) = (b.x - a.x, b.y - a.y)
    let length = hypot(dx, dy)
    return allSatisfy { p in
      let away = hypot(p.x - a.x, p.y - a.y)
      let across = length > 0 ? abs(dx * (p.y - a.y) - dy * (p.x - a.x)) / length : away
      let along = dx * (p.x - a.x) + dy * (p.y - a.y)
      return across < 0.3 && along >= 0 && along <= length * length
    }
  }
}
